import crypto from "node:crypto";
import fs from "node:fs";
import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { HttpError } from "../errors.js";
import { storage } from "../storage.js";
import { requireAuth, type AuthedRequest } from "../middleware/auth.js";
import { csrfGuard } from "../middleware/csrf.js";
import { FILE_TYPES, checkContent, typeFromName, type FileType } from "../documents/sniff.js";

export const documentsRouter = Router();
documentsRouter.use(requireAuth, csrfGuard);

const uid = (req: Request) => (req as AuthedRequest).userId;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Safe display name: basename only, no control characters, bounded length. */
export function cleanName(raw: string) {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return Array.from(cleaned).slice(0, 200).join("");
}

const SELECT_DOC = `
  SELECT d.id, d.name, d.created_at, v.n, v.status, v.is_active, v.file_type, v.size_bytes, v.error, v.warning, v.page_count
  FROM documents d
  JOIN LATERAL (
    SELECT * FROM document_versions WHERE document_id = d.id ORDER BY is_active DESC, n DESC LIMIT 1
  ) v ON true`;

function toDto(r: any) {
  const failed = r.status === "failed";
  return {
    id: r.id,
    name: r.name,
    fileType: r.file_type,
    sizeBytes: Number(r.size_bytes),
    version: r.n,
    uploadedAt: r.created_at,
    status: failed ? "failed" : r.status === "ready" || r.status === "active" ? "ready" : "processing",
    error: failed ? r.error : null,
    warning: r.warning,
    pageCount: r.page_count,
  };
}

async function usage(userId: string, db: { query: typeof pool.query } = pool) {
  const { rows } = await db.query(
    `SELECT count(DISTINCT d.id)::int AS docs, COALESCE(sum(v.size_bytes), 0)::bigint AS bytes
     FROM documents d JOIN document_versions v ON v.document_id = d.id
     WHERE d.user_id = $1 AND d.status = 'active'`,
    [userId],
  );
  return { docs: rows[0].docs as number, bytes: Number(rows[0].bytes) };
}

documentsRouter.get("/", async (req, res, next) => {
  try {
    const { rows } = await pool.query(`${SELECT_DOC} WHERE d.user_id = $1 AND d.status = 'active' ORDER BY d.created_at DESC`, [uid(req)]);
    const u = await usage(uid(req));
    res.json({
      documents: rows.map(toDto),
      usage: {
        documents: u.docs,
        maxDocuments: config.maxUserDocs,
        bytes: u.bytes,
        maxBytes: config.maxUserBytes,
        maxFileBytes: config.maxFileBytes,
      },
    });
  } catch (e) {
    next(e);
  }
});

documentsRouter.get("/:id", async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) throw new HttpError(404, "not_found", "Document not found.");
    const { rows } = await pool.query(`${SELECT_DOC} WHERE d.id = $1 AND d.user_id = $2 AND d.status = 'active'`, [req.params.id, uid(req)]);
    if (!rows[0]) throw new HttpError(404, "not_found", "Document not found.");
    res.json({ document: toDto(rows[0]) });
  } catch (e) {
    next(e);
  }
});

// Soft delete: the document disappears from every query immediately; the worker removes file + rows and retries on failure.
documentsRouter.delete("/:id", async (req, res, next) => {
  const client = await pool.connect();
  try {
    if (!UUID.test(req.params.id)) throw new HttpError(404, "not_found", "Document not found.");
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT status FROM documents WHERE id=$1 AND user_id=$2 FOR UPDATE", [req.params.id, uid(req)]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      throw new HttpError(404, "not_found", "Document not found.");
    }
    if (rows[0].status === "active") {
      await client.query("UPDATE documents SET status='deleting', deleted_at=now(), next_cleanup_at=now() WHERE id=$1", [req.params.id]);
      await client.query("INSERT INTO deletion_audit (document_id, user_id, step, ok, attempt) VALUES ($1,$2,'requested',true,0)", [
        req.params.id,
        uid(req),
      ]);
    }
    await client.query("COMMIT");
    res.status(202).json({ status: "deleting" });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    next(e);
  } finally {
    client.release();
  }
});

documentsRouter.get("/:id/file", async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) throw new HttpError(404, "not_found", "Document not found.");
    const { rows } = await pool.query(
      `SELECT d.name, v.storage_key, v.file_type, v.size_bytes, v.status
       FROM documents d JOIN LATERAL (
         SELECT * FROM document_versions WHERE document_id = d.id ORDER BY is_active DESC, n DESC LIMIT 1
       ) v ON true
       WHERE d.id = $1 AND d.user_id = $2 AND d.status = 'active'`,
      [req.params.id, uid(req)],
    );
    const r = rows[0];
    if (!r) throw new HttpError(404, "not_found", "Document not found.");
    const type = r.file_type as FileType;
    const size = Number(r.size_bytes);

    // Only verified-ready PDF/TXT render inline; everything else downloads, so uploaded content can't run in our origin.
    const inline = r.status === "ready" && (type === "pdf" || type === "txt");
    const filename = r.name.replace(/[\r\n"]/g, "_");
    res.setHeader("Content-Type", type === "txt" ? "text/plain; charset=utf-8" : FILE_TYPES[type].mime);
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    res.setHeader("Accept-Ranges", "bytes");

    let range: { start: number; end: number } | undefined;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.get("range") ?? "");
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        res.status(416).setHeader("Content-Range", `bytes */${size}`).end();
        return;
      }
      range = { start, end };
      res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    res.setHeader("Content-Length", String(range ? range.end - range.start + 1 : size));
    const stream = storage.openRead(r.storage_key, range);
    stream.on("error", (err: any) => {
      if (!res.headersSent) next(err.code === "ENOENT" ? new HttpError(404, "not_found", "File not found.") : err);
      else res.destroy(err);
    });
    stream.pipe(res);
  } catch (e) {
    next(e);
  }
});

// ---- Upload ----

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => config.uploadsPerHour,
  keyGenerator: (req) => uid(req),
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  handler: (_req, _res, next) => next(new HttpError(429, "rate_limited", "Too many uploads. Please try again later.")),
});

// Single API process only; documented as a known limit.
const inFlight = new Map<string, number>();

interface Written {
  path: string;
  size: number;
  sha256: string;
}

// Custom multer engine: stream to a temp file while hashing and counting; never buffer in memory.
const engine: multer.StorageEngine = {
  _handleFile(req, file, cb) {
    const tmp = storage.newTmpPath();
    storage
      .prepareTmp()
      .then(() => {
        const out = fs.createWriteStream(tmp, { flags: "wx" });
        const hash = crypto.createHash("sha256");
        let size = 0;
        file.stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          hash.update(chunk);
        });
        const fail = (err: Error) => {
          out.destroy();
          void storage.removePath(tmp);
          cb(err);
        };
        file.stream.on("error", fail);
        out.on("error", fail);
        out.on("finish", () => {
          if ((file.stream as any).truncated) return fail(new multer.MulterError("LIMIT_FILE_SIZE", file.fieldname));
          cb(null, { path: tmp, size, sha256: hash.digest("hex") } as Written as any);
        });
        file.stream.pipe(out);
      })
      .catch(cb);
  },
  _removeFile(_req, file, cb) {
    storage.removePath((file as any).path).then(() => cb(null), cb);
  },
};

documentsRouter.post(
  "/",
  uploadLimiter,
  (req, res, next) => {
    const id = uid(req);
    const n = inFlight.get(id) ?? 0;
    if (n >= config.concurrentUploadsPerUser) return next(new HttpError(429, "too_many_uploads", "Too many uploads in progress."));
    inFlight.set(id, n + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = (inFlight.get(id) ?? 1) - 1;
      if (cur <= 0) inFlight.delete(id);
      else inFlight.set(id, cur);
    };
    res.on("close", release);
    next();
  },
  (req, res, next) => {
    req.setTimeout(config.uploadTimeoutMs);
    const len = Number(req.get("content-length") ?? 0);
    if (len > config.maxFileBytes + 64 * 1024) return next(new HttpError(413, "file_too_large", tooLarge()));
    usage(uid(req))
      .then((u) => {
        if (u.docs >= config.maxUserDocs) throw new HttpError(409, "quota_documents", `You have reached the limit of ${config.maxUserDocs} documents. Delete some to upload more.`);
        if (u.bytes >= config.maxUserBytes) throw new HttpError(409, "quota_storage", "You have used all of your storage. Delete some documents to upload more.");
        next();
      })
      .catch(next);
  },
  handleUpload,
);

const tooLarge = () => `File is too large. The maximum size is ${Math.round(config.maxFileBytes / (1024 * 1024))} MB.`;

async function handleUpload(req: Request, res: Response, next: NextFunction) {
  const userId = uid(req);
  const docId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const key = `users/${userId}/${docId}/v1/${versionId}`;
  let tmpPath: string | undefined;
  let committed = false;
  let ledger = false;
  let created = false;

  try {
    // Record the intended file location first so a crash can never leave an untracked file behind.
    await pool.query("INSERT INTO storage_pending (storage_key, user_id) VALUES ($1,$2)", [key, userId]);
    ledger = true;

    const upload = multer({
      storage: engine,
      limits: { fileSize: config.maxFileBytes, files: 1, fields: 0 },
      defParamCharset: "utf8",
    }).single("file");
    await new Promise<void>((resolve, reject) => upload(req, res, (err) => (err ? reject(err) : resolve())));

    const file = req.file as (Express.Multer.File & Written) | undefined;
    if (!file) throw new HttpError(400, "no_file", "No file was uploaded.");
    tmpPath = file.path;

    const name = cleanName(file.originalname);
    const type = typeFromName(name);
    if (!type) throw new HttpError(415, "unsupported_type", "Unsupported file type. Please upload a PDF, DOCX or TXT file.");
    if (file.size === 0) throw new HttpError(400, "empty_file", "The file is empty.");
    if (!(await checkContent(tmpPath, type))) {
      throw new HttpError(415, "content_mismatch", `This file doesn't look like a valid ${FILE_TYPES[type].label} file.`);
    }

    await storage.commit(tmpPath, key);
    tmpPath = undefined;
    committed = true;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize per-user so concurrent uploads can't overshoot the quota.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      const u = await usage(userId, client);
      if (u.docs >= config.maxUserDocs) throw new HttpError(409, "quota_documents", `You have reached the limit of ${config.maxUserDocs} documents. Delete some to upload more.`);
      if (u.bytes + file.size > config.maxUserBytes) throw new HttpError(409, "quota_storage", "This file would exceed your storage limit. Delete some documents to upload more.");
      await client.query("INSERT INTO documents (id, user_id, name) VALUES ($1,$2,$3)", [docId, userId, name]);
      const v = await client.query(
        `INSERT INTO document_versions
           (id, document_id, user_id, n, status, storage_key, mime_type, original_name, file_type, size_bytes, sha256)
         VALUES ($1,$2,$3,1,'uploaded',$4,$5,$6,$7,$8,$9) RETURNING id`,
        [versionId, docId, userId, key, FILE_TYPES[type].mime, name, type, file.size, file.sha256],
      );
      if (v.rowCount !== 1) throw new Error("version insert failed");
      // Ownership moves from the ledger to the version row atomically.
      const del = await client.query("DELETE FROM storage_pending WHERE storage_key=$1", [key]);
      if (del.rowCount !== 1) throw new HttpError(503, "upload_expired", "Upload took too long. Please try again.");
      await client.query("COMMIT");
      created = true;
      committed = false; // the version row now owns the file
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    const { rows } = await pool.query(`${SELECT_DOC} WHERE d.id = $1`, [docId]);
    res.status(201).json({ document: toDto(rows[0]) });
  } catch (e) {
    if (committed) await storage.remove(key).catch(() => {});
    if (tmpPath) await storage.removePath(tmpPath).catch(() => {});
    if (ledger && !created) await pool.query("DELETE FROM storage_pending WHERE storage_key=$1", [key]).catch(() => {});
    next(e);
  }
}
