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
import { removeChatContentForDocument } from "../chat/service.js";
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
  SELECT d.id, d.name, d.created_at, v.n, v.status, v.is_active, v.file_type, v.size_bytes, v.error, v.warning, v.page_count,
         v.created_at AS version_created_at,
         p.n AS pending_n, p.status AS pending_status, p.error AS pending_error,
         (SELECT count(*)::int FROM document_versions x
           WHERE x.document_id = d.id AND x.pruned_at IS NULL AND x.status IN ('ready', 'superseded')) AS version_count
  FROM documents d
  JOIN LATERAL (
    SELECT * FROM document_versions WHERE document_id = d.id AND pruned_at IS NULL ORDER BY is_active DESC, n DESC LIMIT 1
  ) v ON true
  LEFT JOIN LATERAL (
    SELECT n, status, error FROM document_versions
     WHERE document_id = d.id AND pruned_at IS NULL AND n > v.n AND status IN ('uploaded', 'processing', 'failed')
     ORDER BY n DESC LIMIT 1
  ) p ON v.is_active`;

const readyLike = (s: string) => s === "ready" || s === "active" || s === "superseded";

function toDto(r: any) {
  const failed = r.status === "failed";
  return {
    id: r.id,
    name: r.name,
    fileType: r.file_type,
    sizeBytes: Number(r.size_bytes),
    version: r.n,
    uploadedAt: r.version_created_at ?? r.created_at,
    status: failed ? "failed" : readyLike(r.status) ? "ready" : "processing",
    error: failed ? r.error : null,
    warning: r.warning,
    pageCount: r.page_count,
    versionCount: r.version_count ?? 1,
    // A newer version that is still being processed, or failed while the version above stays active.
    pendingVersion: r.pending_n
      ? { version: r.pending_n, status: r.pending_status === "failed" ? "failed" : "processing", error: r.pending_status === "failed" ? r.pending_error : null }
      : null,
  };
}

// Quota counts files that are physically stored: failed or retired versions stop counting once their file is removed.
async function usage(userId: string, db: { query: typeof pool.query } = pool) {
  const { rows } = await db.query(
    `SELECT (SELECT count(*)::int FROM documents WHERE user_id = $1 AND status = 'active') AS docs,
            (SELECT COALESCE(sum(v.size_bytes), 0)::bigint
               FROM document_versions v JOIN documents d ON d.id = v.document_id
              WHERE d.user_id = $1 AND d.status = 'active' AND v.file_deleted_at IS NULL) AS bytes`,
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
      await removeChatContentForDocument(client, uid(req), req.params.id);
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

// Version history (newest first). Retired versions are hidden; failed ones keep their reason but have no file any more.
documentsRouter.get("/:id/versions", async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) throw new HttpError(404, "not_found", "Document not found.");
    const owned = await pool.query("SELECT 1 FROM documents WHERE id = $1 AND user_id = $2 AND status = 'active'", [req.params.id, uid(req)]);
    if (owned.rowCount !== 1) throw new HttpError(404, "not_found", "Document not found.");
    const { rows } = await pool.query(
      `SELECT n, status, is_active, original_name, file_type, size_bytes, page_count, error, warning, created_at, activated_at, file_deleted_at
         FROM document_versions WHERE document_id = $1 AND pruned_at IS NULL ORDER BY n DESC`,
      [req.params.id],
    );
    res.json({
      versions: rows.map((r) => ({
        version: r.n,
        isActive: r.is_active,
        status: r.status === "failed" ? "failed" : readyLike(r.status) ? "ready" : "processing",
        fileName: r.original_name,
        fileType: r.file_type,
        sizeBytes: Number(r.size_bytes),
        pageCount: r.page_count,
        error: r.status === "failed" ? r.error : null,
        warning: r.warning,
        uploadedAt: r.created_at,
        activatedAt: r.activated_at,
        fileAvailable: readyLike(r.status) && !r.file_deleted_at,
      })),
    });
  } catch (e) {
    next(e);
  }
});

documentsRouter.get("/:id/file", async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) throw new HttpError(404, "not_found", "Document not found.");
    const wanted = req.query.version;
    if (wanted !== undefined && (typeof wanted !== "string" || !/^\d{1,9}$/.test(wanted))) throw new HttpError(404, "not_found", "Version not found.");
    const { rows } = await pool.query(
      `SELECT v.original_name, v.storage_key, v.file_type, v.size_bytes, v.status, v.file_deleted_at
       FROM documents d JOIN LATERAL (
         SELECT * FROM document_versions
          WHERE document_id = d.id AND pruned_at IS NULL AND ($3::int IS NULL OR n = $3)
          ORDER BY is_active DESC, n DESC LIMIT 1
       ) v ON true
       WHERE d.id = $1 AND d.user_id = $2 AND d.status = 'active'`,
      [req.params.id, uid(req), wanted === undefined ? null : Number(wanted)],
    );
    const r = rows[0];
    if (!r) throw new HttpError(404, "not_found", "Document not found.");
    if (!readyLike(r.status)) {
      const msg = r.status === "failed" ? "The file for this version is no longer available." : "This version is still being processed and cannot be opened yet.";
      throw new HttpError(404, "file_unavailable", msg);
    }
    if (r.file_deleted_at) throw new HttpError(404, "file_unavailable", "The file for this version is no longer available.");
    const type = r.file_type as FileType;
    const size = Number(r.size_bytes);

    // Only verified-ready PDF/TXT render inline; everything else downloads, so uploaded content can't run in our origin.
    const inline = readyLike(r.status) && (type === "pdf" || type === "txt");
    const filename = r.original_name.replace(/[\r\n"]/g, "_");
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
    try {
      await storage.ensureLocal(r.storage_key);
    } catch (err: any) {
      throw err.code === "ENOENT" ? new HttpError(404, "not_found", "File not found.") : err;
    }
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

const countConcurrent = (req: Request, res: Response, next: NextFunction) => {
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
};

const VERSION_BUSY = "Another version of this document is still being processed. Please wait until it finishes.";

// Cheap checks before any bytes are streamed. The authoritative checks repeat inside the transaction.
const precheck = (req: Request, _res: Response, next: NextFunction) => {
  req.setTimeout(config.uploadTimeoutMs);
  const len = Number(req.get("content-length") ?? 0);
  if (len > config.maxFileBytes + 64 * 1024) return next(new HttpError(413, "file_too_large", tooLarge()));
  const existing: string | undefined = req.params.id;
  (async () => {
    if (existing !== undefined) {
      if (!UUID.test(existing)) throw new HttpError(404, "not_found", "Document not found.");
      const { rows } = await pool.query(
        `SELECT EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = d.id AND v.status IN ('uploaded', 'processing')) AS busy
           FROM documents d WHERE d.id = $1 AND d.user_id = $2 AND d.status = 'active'`,
        [existing, uid(req)],
      );
      if (!rows[0]) throw new HttpError(404, "not_found", "Document not found.");
      if (rows[0].busy) throw new HttpError(409, "version_in_progress", VERSION_BUSY);
    }
    const u = await usage(uid(req));
    if (existing === undefined && u.docs >= config.maxUserDocs) {
      throw new HttpError(409, "quota_documents", `You have reached the limit of ${config.maxUserDocs} documents. Delete some to upload more.`);
    }
    if (u.bytes >= config.maxUserBytes) throw new HttpError(409, "quota_storage", "You have used all of your storage. Delete some documents to upload more.");
  })().then(() => next(), next);
};

const uploadChain = [uploadLimiter, countConcurrent, precheck];
documentsRouter.post("/", ...uploadChain, handleUpload);
documentsRouter.post("/:id/versions", ...uploadChain, handleUpload);

const tooLarge = () => `File is too large. The maximum size is ${Math.round(config.maxFileBytes / (1024 * 1024))} MB.`;

async function handleUpload(req: Request, res: Response, next: NextFunction) {
  const userId = uid(req);
  const existingDocId: string | undefined = req.params.id; // set when uploading a new version of an existing document
  const docId = existingDocId ?? crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const key = existingDocId ? `users/${userId}/${docId}/versions/${versionId}` : `users/${userId}/${docId}/v1/${versionId}`;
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
      let n = 1;
      if (existingDocId) {
        // Locking the document row serialises concurrent version uploads, activations and deletion.
        const own = await client.query("SELECT 1 FROM documents WHERE id=$1 AND user_id=$2 AND status='active' FOR UPDATE", [docId, userId]);
        if (own.rowCount !== 1) throw new HttpError(404, "not_found", "Document not found.");
        const busy = await client.query("SELECT 1 FROM document_versions WHERE document_id=$1 AND status IN ('uploaded','processing')", [docId]);
        if (busy.rowCount) throw new HttpError(409, "version_in_progress", VERSION_BUSY);
        n = (await client.query("SELECT COALESCE(max(n), 0) + 1 AS n FROM document_versions WHERE document_id=$1", [docId])).rows[0].n;
      } else if (u.docs >= config.maxUserDocs) {
        throw new HttpError(409, "quota_documents", `You have reached the limit of ${config.maxUserDocs} documents. Delete some to upload more.`);
      }
      if (u.bytes + file.size > config.maxUserBytes) throw new HttpError(409, "quota_storage", "This file would exceed your storage limit. Delete some documents to upload more.");
      if (!existingDocId) await client.query("INSERT INTO documents (id, user_id, name) VALUES ($1,$2,$3)", [docId, userId, name]);
      const v = await client.query(
        `INSERT INTO document_versions
           (id, document_id, user_id, n, status, storage_key, mime_type, original_name, file_type, size_bytes, sha256)
         VALUES ($1,$2,$3,$10,'uploaded',$4,$5,$6,$7,$8,$9) RETURNING id`,
        [versionId, docId, userId, key, FILE_TYPES[type].mime, name, type, file.size, file.sha256, n],
      );
      if (v.rowCount !== 1) throw new Error("version insert failed");
      // Ownership moves from the ledger to the version row atomically.
      const del = await client.query("DELETE FROM storage_pending WHERE storage_key=$1", [key]);
      if (del.rowCount !== 1) throw new HttpError(503, "upload_expired", "Upload took too long. Please try again.");
      await client.query("COMMIT");
      created = true;
      committed = false; // the version row now owns the file
    } catch (e: any) {
      await client.query("ROLLBACK").catch(() => {});
      if (e?.code === "23505" && e?.constraint === "document_versions_one_inflight") throw new HttpError(409, "version_in_progress", VERSION_BUSY);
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
