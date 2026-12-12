import fs from "node:fs";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { storage } from "../storage.js";
import { processAvailableJobs } from "../worker/queue.js";
import { runCleanupOnce } from "../worker/cleanup.js";
import { makeDocx, makePdf } from "./fixtures.js";
import { app, del, dropTestUsers, listFiles, newUser, ORIGIN, upload, useTempUploadDir, type TestUser } from "./helpers.js";

let dir: string;
let a: TestUser;
let b: TestUser;
const original = { ...config };

beforeAll(async () => {
  dir = useTempUploadDir();
  a = await newUser();
  b = await newUser();
});
afterEach(() => {
  Object.assign(config, original, { uploadDir: dir });
  vi.restoreAllMocks();
});
afterAll(async () => {
  await dropTestUsers();
  fs.rmSync(dir, { recursive: true, force: true });
  await pool.end();
});

const pdf = () => makePdf(["Hello this is a test page"]);

describe("upload validation", () => {
  it("requires login", async () => {
    await request(app).post("/documents").set("Origin", ORIGIN()).set("X-Requested-With", "docuchat").attach("file", pdf(), "a.pdf").expect(401);
    await request(app).get("/documents").expect(401);
  });

  it("accepts a valid PDF, DOCX and TXT and stores them for the user", async () => {
    for (const [content, name, type] of [
      [pdf(), "report.pdf", "pdf"],
      [makeDocx("Hello"), "contract.docx", "docx"],
      ["plain text café ✓", "notes.txt", "txt"],
    ] as const) {
      const res = await upload(a, content, name).expect(201);
      expect(res.body.document).toMatchObject({ name, fileType: type, version: 1, status: "processing" });
      const { rows } = await pool.query("SELECT user_id, storage_key, sha256, size_bytes FROM document_versions WHERE document_id=$1", [res.body.document.id]);
      expect(rows[0].user_id).toBe(a.id);
      expect(fs.existsSync(storage.pathFor(rows[0].storage_key))).toBe(true);
      expect((await pool.query("SELECT 1 FROM file_blobs WHERE storage_key=$1", [rows[0].storage_key])).rowCount).toBe(1);
    }
    const list = await a.agent.get("/documents").expect(200);
    expect(list.body.documents.length).toBeGreaterThanOrEqual(3);
    expect(list.body.usage.maxFileBytes).toBe(config.maxFileBytes);
  });

  it("serves a file that only exists in the database (uploaded on another machine) and removes it on delete", async () => {
    const res = await upload(a, pdf(), "remote.pdf").expect(201);
    const { rows } = await pool.query("SELECT storage_key FROM document_versions WHERE document_id=$1", [res.body.document.id]);
    const key = rows[0].storage_key;
    fs.rmSync(storage.pathFor(key));
    expect((await storage.read(key)).length).toBeGreaterThan(0);
    expect(fs.existsSync(storage.pathFor(key))).toBe(true);
    await storage.remove(key);
    expect((await pool.query("SELECT 1 FROM file_blobs WHERE storage_key=$1", [key])).rowCount).toBe(0);
    await expect(storage.read(key)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unsupported extensions, empty files and content that does not match", async () => {
    await upload(a, "x", "malware.exe").expect(415);
    await upload(a, "", "empty.txt").expect(400);
    await upload(a, "not a pdf", "fake.pdf").expect(415);
    await upload(a, Buffer.from([0, 1, 2, 3, 0, 0]), "binary.txt").expect(415);
    await upload(a, "plain", "fake.docx").expect(415);
    await upload(a, makeDocx("x", { omitDocument: true }), "notword.docx").expect(415);
  });

  it("rejects zip bombs", async () => {
    await upload(a, makeDocx("x", { fakeSize: 900 * 1024 * 1024 }), "bomb.docx").expect(415);
  });

  it("rejects oversize files and leaves nothing behind", async () => {
    config.maxFileBytes = 1024;
    const res = await upload(a, "a".repeat(5000), "big.txt").expect(413);
    expect(res.body.code).toBe("file_too_large");
    await new Promise((r) => setTimeout(r, 100));
    const tmp = await storage.listTmp();
    expect(tmp).toHaveLength(0);
  });

  it("blocks cross-site requests (CSRF)", async () => {
    await a.agent.post("/documents").set("Origin", "http://evil.example").set("X-Requested-With", "docuchat").attach("file", pdf(), "a.pdf").expect(403);
    await a.agent.post("/documents").set("Origin", ORIGIN()).attach("file", pdf(), "a.pdf").expect(403);
  });

  it("strips path parts from names", async () => {
    const res = await upload(a, "hello", "..\\..\\evil/../name.txt").expect(201);
    expect(res.body.document.name).toBe("name.txt");
  });
});

describe("quotas", () => {
  it("limits the number of documents and total storage", async () => {
    const u = await newUser();
    config.maxUserDocs = 2;
    await upload(u, "one", "1.txt").expect(201);
    await upload(u, "two", "2.txt").expect(201);
    const res = await upload(u, "three", "3.txt").expect(409);
    expect(res.body.code).toBe("quota_documents");
    config.maxUserDocs = 50;
    config.maxUserBytes = 10;
    await upload(u, "this is more than ten bytes", "4.txt").expect(409);
  });

  it("holds under concurrent uploads", async () => {
    const u = await newUser();
    config.maxUserDocs = 2;
    config.concurrentUploadsPerUser = 10;
    const results = await Promise.all([1, 2, 3, 4].map((i) => upload(u, `doc ${i}`, `c${i}.txt`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM documents WHERE user_id=$1", [u.id]);
    expect(rows[0].n).toBe(2);
  });
});

describe("privacy", () => {
  it("never shows or serves one user's documents to another", async () => {
    const res = await upload(a, "secret", "private.txt").expect(201);
    const id = res.body.document.id;
    await a.agent.get(`/documents/${id}`).expect(200);
    await b.agent.get(`/documents/${id}`).expect(404);
    await b.agent.get(`/documents/${id}/file`).expect(404);
    await del(b, id).expect(404);
    const list = await b.agent.get("/documents").expect(200);
    expect(list.body.documents.find((d: any) => d.id === id)).toBeUndefined();
    await a.agent.get("/documents/not-a-uuid").expect(404);
  });
});

describe("file download", () => {
  it("serves bytes with safe headers and supports ranges", async () => {
    const res = await upload(a, "0123456789", "range.txt").expect(201);
    const id = res.body.document.id;
    await a.agent.get(`/documents/${id}/file`).expect(404); // not processed yet: never served
    await processAvailableJobs({ userId: a.id });
    const full = await a.agent.get(`/documents/${id}/file`).expect(200);
    expect(full.headers["x-content-type-options"]).toBe("nosniff");
    expect(full.headers["cache-control"]).toMatch(/no-store/);
    const part = await a.agent.get(`/documents/${id}/file`).set("Range", "bytes=2-4").expect(206);
    expect(part.text ?? part.body.toString()).toBe("234");
    await a.agent.get(`/documents/${id}/file`).set("Range", "bytes=50-60").expect(416);
  });

  it("renders PDFs inline only once they are ready", async () => {
    const u = await newUser();
    const res = await upload(u, pdf(), "ready.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    const file = await u.agent.get(`/documents/${res.body.document.id}/file`).expect(200);
    expect(file.headers["content-disposition"]).toMatch(/^inline/);
    expect(file.headers["content-type"]).toBe("application/pdf");
  });
});

describe("deletion", () => {
  it("hides the document immediately, then cleanup removes file, rows and keeps the audit trail", async () => {
    const u = await newUser();
    const res = await upload(u, "bye", "bye.txt").expect(201);
    const id = res.body.document.id;
    const { rows } = await pool.query("SELECT storage_key FROM document_versions WHERE document_id=$1", [id]);
    const file = storage.pathFor(rows[0].storage_key);
    expect(fs.existsSync(file)).toBe(true);

    await del(u, id).expect(202);
    await u.agent.get(`/documents/${id}`).expect(404);
    await u.agent.get(`/documents/${id}/file`).expect(404);
    expect((await u.agent.get("/documents")).body.documents).toHaveLength(0);
    await del(u, id).expect(202); // idempotent
    expect(fs.existsSync(file)).toBe(true); // physical cleanup still pending

    expect(await runCleanupOnce({ userId: u.id })).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    const left = await pool.query("SELECT (SELECT count(*) FROM documents WHERE id=$1)::int d, (SELECT count(*) FROM document_versions WHERE document_id=$1)::int v", [id]);
    expect(left.rows[0]).toEqual({ d: 0, v: 0 });
    const audit = await pool.query("SELECT step FROM deletion_audit WHERE document_id=$1 ORDER BY at", [id]);
    expect(audit.rows.map((r) => r.step)).toEqual(["requested", "file_deleted", "rows_deleted", "completed"]);
  });

  it("retries when file removal fails, and the document stays unavailable meanwhile", async () => {
    const u = await newUser();
    const id = (await upload(u, "stubborn", "s.txt").expect(201)).body.document.id;
    await del(u, id).expect(202);

    const spy = vi.spyOn(storage, "remove").mockRejectedValueOnce(new Error("disk busy"));
    expect(await runCleanupOnce({ userId: u.id })).toBe(0);
    await u.agent.get(`/documents/${id}`).expect(404);
    let d = await pool.query("SELECT status, cleanup_attempts, last_error, next_cleanup_at > now() AS later FROM documents WHERE id=$1", [id]);
    expect(d.rows[0]).toMatchObject({ status: "deleting", cleanup_attempts: 1, last_error: "disk busy", later: true });

    await pool.query("UPDATE documents SET next_cleanup_at = now() WHERE id=$1", [id]);
    expect(await runCleanupOnce({ userId: u.id })).toBe(1);
    expect(spy).toHaveBeenCalledTimes(2);
    d = await pool.query("SELECT 1 FROM documents WHERE id=$1", [id]);
    expect(d.rowCount).toBe(0);
    const audit = await pool.query("SELECT ok FROM deletion_audit WHERE document_id=$1 AND step='file_deleted' ORDER BY at", [id]);
    expect(audit.rows.map((r) => r.ok)).toEqual([false, true]);
  });

  it("audit rows are append-only", async () => {
    const u = await newUser();
    const id = (await upload(u, "x", "x.txt").expect(201)).body.document.id;
    await del(u, id).expect(202);
    await expect(pool.query("UPDATE deletion_audit SET ok=false WHERE document_id=$1", [id])).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM deletion_audit WHERE document_id=$1", [id])).rejects.toThrow(/append-only/);
    await runCleanupOnce({ userId: u.id });
  });
});

describe("failure safety", () => {
  it("removes the stored file if the database insert fails", async () => {
    const u = await newUser();
    const before = listFiles(dir).length;
    const realConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    // pool.query() calls connect(callback) internally; only the explicit promise-style connect() used for the transaction fails.
    const spy = vi.spyOn(pool, "connect").mockImplementation(((...args: unknown[]) =>
      args.length === 0 ? Promise.reject(new Error("db down")) : realConnect(...args)) as never);
    await upload(u, "hello", "h.txt").expect(500);
    spy.mockRestore();
    expect(listFiles(dir).length).toBe(before);
    const { rows } = await pool.query("SELECT 1 FROM storage_pending WHERE user_id=$1", [u.id]);
    expect(rows).toHaveLength(0);
  });
});
