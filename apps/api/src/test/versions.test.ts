import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { storage } from "../storage.js";
import { claimNextJob, completeJob, processAvailableJobs } from "../worker/queue.js";
import { runCleanupOnce, runVersionCleanupOnce } from "../worker/cleanup.js";
import { makePdf } from "./fixtures.js";
import { del, dropTestUsers, listFiles, newUser, ORIGIN, upload, uploadVersion, useTempUploadDir, type TestUser } from "./helpers.js";

let dir: string;
const original = { ...config };

beforeAll(() => {
  dir = useTempUploadDir();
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

const BAD_PDF = "%PDF-1.4\nthis is garbage";

async function firstVersion(u: TestUser, content: Buffer | string = "version one text", name = "report.txt") {
  const res = await upload(u, content, name).expect(201);
  await processAvailableJobs({ userId: u.id });
  return res.body.document.id as string;
}
const rows = async (docId: string) =>
  (await pool.query("SELECT * FROM document_versions WHERE document_id=$1 ORDER BY n", [docId])).rows;
const row = async (docId: string, n: number) => (await rows(docId)).find((r) => r.n === n);
const listDoc = async (u: TestUser, docId: string) => (await u.agent.get("/documents")).body.documents.find((d: any) => d.id === docId);
const fileOf = (u: TestUser, docId: string, n?: number) => u.agent.get(`/documents/${docId}/file${n ? `?version=${n}` : ""}`);

describe("uploading a new version", () => {
  it("keeps the current version active and unchanged while the new one is processing", async () => {
    const u = await newUser();
    const id = await firstVersion(u, "version one text", "report.txt");

    const res = await uploadVersion(u, id, "version two text", "report-final.txt").expect(201);
    expect(res.body.document).toMatchObject({ id, version: 1, name: "report.txt", status: "ready", pendingVersion: { version: 2, status: "processing" } });
    expect((await row(id, 1)).is_active).toBe(true);
    expect((await row(id, 2))).toMatchObject({ status: "uploaded", is_active: false });
    expect((await fileOf(u, id).expect(200)).text).toBe("version one text");
    expect(await listDoc(u, id)).toMatchObject({ version: 1, name: "report.txt" });
  });

  it("activates the new version only after processing, supersedes the old one and updates the name", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "version two text", "report-final.txt").expect(201);
    await processAvailableJobs({ userId: u.id });

    expect(await row(id, 1)).toMatchObject({ status: "superseded", is_active: false });
    expect(await row(id, 2)).toMatchObject({ status: "ready", is_active: true });
    expect(await listDoc(u, id)).toMatchObject({ version: 2, name: "report-final.txt", status: "ready", pendingVersion: null, versionCount: 2 });
    expect((await fileOf(u, id).expect(200)).text).toBe("version two text");
    expect((await fileOf(u, id, 1).expect(200)).text).toBe("version one text"); // older retained version is still viewable

    const hist = (await u.agent.get(`/documents/${id}/versions`).expect(200)).body.versions;
    expect(hist.map((v: any) => [v.version, v.isActive, v.status, v.fileName])).toEqual([
      [2, true, "ready", "report-final.txt"],
      [1, false, "ready", "report.txt"],
    ]);
  });

  it("allows a different supported file type", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, makePdf(["A page with real text"]), "report.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    expect(await listDoc(u, id)).toMatchObject({ version: 2, fileType: "pdf", name: "report.pdf", pageCount: 1 });
  });

  it("rejects an invalid new version without touching the current one", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "just text", "fake.pdf").expect(415);
    await uploadVersion(u, id, "x", "tool.exe").expect(415);
    expect(await rows(id)).toHaveLength(1);
    expect((await row(id, 1)).is_active).toBe(true);
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(1);
  });
});

describe("failed new versions", () => {
  it("leaves the old version active and usable, and keeps the failure in history", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, BAD_PDF, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });

    expect(await row(id, 1)).toMatchObject({ status: "ready", is_active: true });
    expect(await row(id, 2)).toMatchObject({ status: "failed", is_active: false });
    expect(await listDoc(u, id)).toMatchObject({
      version: 1,
      name: "report.txt",
      status: "ready",
      pendingVersion: { version: 2, status: "failed", error: expect.stringMatching(/corrupt/i) },
    });
    expect((await fileOf(u, id).expect(200)).text).toBe("version one text");

    const hist = (await u.agent.get(`/documents/${id}/versions`).expect(200)).body.versions;
    expect(hist[0]).toMatchObject({ version: 2, status: "failed", isActive: false, error: expect.stringMatching(/corrupt/i), fileName: "broken.pdf" });
  });

  it("removes the failed version's file through cleanup but keeps its row", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, BAD_PDF, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    const failed = await row(id, 2);
    expect(fs.existsSync(storage.pathFor(failed.storage_key))).toBe(true);

    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(1);
    expect(fs.existsSync(storage.pathFor(failed.storage_key))).toBe(false);
    expect(await row(id, 2)).toMatchObject({ status: "failed", file_deleted_at: expect.any(Date), next_cleanup_at: null });
    const hist = (await u.agent.get(`/documents/${id}/versions`).expect(200)).body.versions;
    expect(hist[0]).toMatchObject({ version: 2, status: "failed", fileAvailable: false, error: expect.any(String) });
    await fileOf(u, id, 2).expect(404);
    expect((await fileOf(u, id).expect(200)).text).toBe("version one text");
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(0); // nothing left to do
  });

  it("allows a new upload after a failure", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, BAD_PDF, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    await uploadVersion(u, id, "fixed text", "fixed.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    expect(await listDoc(u, id)).toMatchObject({ version: 3, name: "fixed.txt", pendingVersion: null });
  });

  it("a failed first version stays failed and a later version can still make the document usable", async () => {
    const u = await newUser();
    const res = await upload(u, BAD_PDF, "bad.pdf").expect(201);
    const id = res.body.document.id;
    await processAvailableJobs({ userId: u.id });
    expect(await listDoc(u, id)).toMatchObject({ status: "failed", version: 1 });
    await uploadVersion(u, id, "good text", "good.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    expect(await listDoc(u, id)).toMatchObject({ status: "ready", version: 2, name: "good.txt" });
  });
});

describe("one version in progress at a time", () => {
  it("rejects a second version while one is queued or processing", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    const res = await uploadVersion(u, id, "three", "three.txt").expect(409);
    expect(res.body.code).toBe("version_in_progress");
    await claimNextJob({ userId: u.id }); // now processing
    await uploadVersion(u, id, "three", "three.txt").expect(409);
    expect(await rows(id)).toHaveLength(2);
  });

  it("simultaneous uploads create exactly one version and leave no stray file", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    const results = await Promise.all([
      uploadVersion(u, id, "two A", "a.txt"),
      uploadVersion(u, id, "two B", "b.txt"),
      uploadVersion(u, id, "two C", "c.txt"),
    ]);
    const codes = results.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(2);
    expect((await rows(id)).map((r) => r.n)).toEqual([1, 2]);
    const files = listFiles(dir).filter((f) => f.includes(id));
    expect(files).toHaveLength(2);
    const { rowCount } = await pool.query("SELECT 1 FROM storage_pending WHERE user_id=$1", [u.id]);
    expect(rowCount).toBe(0);
  });

  it("does not let the database hold two in-flight versions", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    const v1 = await row(id, 1);
    await expect(
      pool.query(
        `INSERT INTO document_versions (document_id, user_id, n, status, storage_key, mime_type, original_name, file_type, size_bytes, sha256)
         VALUES ($1,$2,3,'uploaded','k-${Date.now()}','text/plain','x.txt','txt',1,'x')`,
        [id, v1.user_id],
      ),
    ).rejects.toMatchObject({ constraint: "document_versions_one_inflight" });
  });
});

describe("activation ordering", () => {
  it("a late-finishing older version never replaces a newer active version", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!; // version 2 is being processed
    const v1 = await row(id, 1);
    // Simulate a newer version (3) having become active while version 2 was still running.
    await pool.query("UPDATE document_versions SET is_active=false, status='superseded' WHERE id=$1", [v1.id]);
    await pool.query(
      `INSERT INTO document_versions (document_id, user_id, n, status, is_active, storage_key, mime_type, original_name, file_type, size_bytes, sha256)
       VALUES ($1,$2,3,'ready',true,$3,'text/plain','three.txt','txt',5,'x')`,
      [id, v1.user_id, `users/${v1.user_id}/${id}/versions/fake3`],
    );

    expect(await completeJob(job, { pageCount: null, warning: null, chunks: [] })).toBe(true);
    expect(await row(id, 2)).toMatchObject({ status: "superseded", is_active: false });
    expect(await row(id, 3)).toMatchObject({ status: "ready", is_active: true });
    expect((await pool.query("SELECT name FROM documents WHERE id=$1", [id])).rows[0].name).toBe("report.txt"); // name not taken from the older file
  });

  it("never activates when the document is being deleted", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!;
    await del(u, id).expect(202);
    expect(await completeJob(job, { pageCount: null, warning: null, chunks: [] })).toBe(false);
    expect((await row(id, 2)).is_active).toBe(false);
  });
});

describe("retention", () => {
  it("keeps the latest 5 versions, hides and removes older ones, and never removes the active one", async () => {
    const u = await newUser();
    const id = await firstVersion(u, "text 1", "f.txt");
    for (let n = 2; n <= 7; n++) {
      await uploadVersion(u, id, `text ${n}`, "f.txt").expect(201);
      await processAvailableJobs({ userId: u.id });
    }
    // Retired versions are hidden immediately, even before the worker removes them.
    const hist = (await u.agent.get(`/documents/${id}/versions`).expect(200)).body.versions;
    expect(hist.map((v: any) => v.version)).toEqual([7, 6, 5, 4, 3]);
    expect(hist[0].isActive).toBe(true);
    await fileOf(u, id, 1).expect(404);
    expect(await listDoc(u, id)).toMatchObject({ version: 7, versionCount: 5 });

    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(2);
    expect((await rows(id)).map((r) => r.n)).toEqual([3, 4, 5, 6, 7]);
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(5);
    expect((await fileOf(u, id).expect(200)).text).toBe("text 7");
    expect((await fileOf(u, id, 3).expect(200)).text).toBe("text 3");
  });

  it("keeps only the latest 5 failed records and does not count them against the 5 good versions", async () => {
    const u = await newUser();
    const id = await firstVersion(u, "good one", "f.txt");
    for (let n = 2; n <= 8; n++) {
      await uploadVersion(u, id, BAD_PDF, "bad.pdf").expect(201);
      await processAvailableJobs({ userId: u.id });
    }
    const hist = (await u.agent.get(`/documents/${id}/versions`).expect(200)).body.versions;
    expect(hist.map((v: any) => v.version)).toEqual([8, 7, 6, 5, 4, 1]);
    await runVersionCleanupOnce({ userId: u.id });
    expect((await rows(id)).map((r) => r.n)).toEqual([1, 4, 5, 6, 7, 8]);
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(1); // only the good version still has a file
  });

  it("deleting the document removes every version's file", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(2);
    await del(u, id).expect(202);
    await runCleanupOnce({ userId: u.id });
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(0);
    expect(await rows(id)).toHaveLength(0);
  });
});

describe("version cleanup safety", () => {
  it("never removes the active version or one that is being processed", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    await claimNextJob({ userId: u.id }); // version 2 processing
    await pool.query("UPDATE document_versions SET pruned_at=now(), next_cleanup_at=now() WHERE document_id=$1", [id]);
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(0);
    expect(await rows(id)).toHaveLength(2);
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(2);
  });

  it("recovers when the file was already deleted but the database was not updated", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, BAD_PDF, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    const failed = await row(id, 2);
    fs.rmSync(storage.pathFor(failed.storage_key)); // the worker crashed right after this step
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(1);
    expect((await row(id, 2)).file_deleted_at).not.toBeNull();
  });

  it("finishes removing a retired version whose file is already gone", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "two", "two.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    const v1 = await row(id, 1);
    await pool.query("UPDATE document_versions SET pruned_at=now(), next_cleanup_at=now() WHERE id=$1", [v1.id]);
    fs.rmSync(storage.pathFor(v1.storage_key));
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(1);
    expect(await row(id, 1)).toBeUndefined();
    expect(await row(id, 2)).toMatchObject({ is_active: true });
  });

  it("is repeatable and records each audit step once", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, BAD_PDF, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    const failed = await row(id, 2);
    await runVersionCleanupOnce({ userId: u.id });
    await pool.query("UPDATE document_versions SET next_cleanup_at=now() WHERE id=$1", [failed.id]);
    await runVersionCleanupOnce({ userId: u.id }); // a repeated run
    const { rows: audit } = await pool.query("SELECT step FROM deletion_audit WHERE version_id=$1 ORDER BY at", [failed.id]);
    expect(audit.map((a) => a.step)).toEqual(["file_deleted", "completed"]);
  });

  it("retries a real file-system error with backoff and finishes later", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, BAD_PDF, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    const failed = await row(id, 2);

    const spy = vi.spyOn(storage, "remove").mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(0);
    let r = await row(id, 2);
    expect(r).toMatchObject({ cleanup_attempts: 1, file_deleted_at: null, cleanup_locked_until: null });
    expect(r.cleanup_error).toMatch(/EACCES/);
    expect(r.next_cleanup_at.getTime()).toBeGreaterThan(Date.now());
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(0); // backed off, not retried immediately
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    await pool.query("UPDATE document_versions SET next_cleanup_at=now() WHERE id=$1", [failed.id]);
    expect(await runVersionCleanupOnce({ userId: u.id })).toBe(1);
    r = await row(id, 2);
    expect(r).toMatchObject({ cleanup_attempts: 0, cleanup_error: null });
    expect(r.file_deleted_at).not.toBeNull();
  });
});

describe("quota with versions", () => {
  it("counts every retained file, and stops counting a failed version once its file is removed", async () => {
    const u = await newUser();
    const first = "a".repeat(100);
    const id = await firstVersion(u, first, "q.txt");
    const bad = BAD_PDF + "x".repeat(100 - BAD_PDF.length);
    await uploadVersion(u, id, bad, "broken.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    config.maxUserBytes = 250;

    expect((await u.agent.get("/documents")).body.usage.bytes).toBe(200); // the failed file is still on disk
    const blocked = await uploadVersion(u, id, "b".repeat(100), "next.txt").expect(409);
    expect(blocked.body.code).toBe("quota_storage");

    await runVersionCleanupOnce({ userId: u.id });
    expect((await u.agent.get("/documents")).body.usage.bytes).toBe(100);
    await uploadVersion(u, id, "b".repeat(100), "next.txt").expect(201);
    expect((await u.agent.get("/documents")).body.usage.bytes).toBe(200);
  });

  it("counts old versions toward the limit", async () => {
    const u = await newUser();
    const id = await firstVersion(u, "a".repeat(100), "q.txt");
    await uploadVersion(u, id, "b".repeat(100), "q2.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    config.maxUserBytes = 250;
    await uploadVersion(u, id, "c".repeat(100), "q3.txt").expect(409);
    expect((await u.agent.get("/documents")).body.usage.bytes).toBe(200);
  });
});

describe("ownership and request safety", () => {
  it("other users cannot upload to, list or read versions of someone else's document", async () => {
    const a = await newUser();
    const b = await newUser();
    const id = await firstVersion(a);
    await uploadVersion(b, id, "evil", "evil.txt").expect(404);
    await b.agent.get(`/documents/${id}/versions`).expect(404);
    await fileOf(b, id).expect(404);
    await fileOf(b, id, 1).expect(404);
    expect(await rows(id)).toHaveLength(1);
    expect(listFiles(dir).filter((f) => f.includes(id))).toHaveLength(1);
  });

  it("does not serve versions that are uploading or processing, but serves ready, active and superseded ones", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await uploadVersion(u, id, "version two text", "two.txt").expect(201);

    // v2 is 'uploaded'
    expect((await fileOf(u, id, 2).expect(404)).body.error?.code ?? "file_unavailable").toBe("file_unavailable");
    await pool.query("UPDATE document_versions SET status='processing' WHERE document_id=$1 AND n=2", [id]);
    await fileOf(u, id, 2).expect(404);
    expect((await fileOf(u, id, 1).expect(200)).text).toBe("version one text"); // active stays available
    expect((await fileOf(u, id).expect(200)).text).toBe("version one text");

    await pool.query("UPDATE document_versions SET status='uploaded' WHERE document_id=$1 AND n=2", [id]);
    await processAvailableJobs({ userId: u.id });
    expect((await fileOf(u, id, 2).expect(200)).text).toBe("version two text"); // active
    expect((await fileOf(u, id, 1).expect(200)).text).toBe("version one text"); // superseded
  });

  it("requires login, the CSRF header and a valid id/version", async () => {
    const a = await newUser();
    const id = await firstVersion(a);
    const request = (await import("supertest")).default;
    const { app } = await import("./helpers.js");
    await request(app).post(`/documents/${id}/versions`).set("Origin", ORIGIN()).set("X-Requested-With", "docuchat").attach("file", Buffer.from("x"), "x.txt").expect(401);
    await a.agent.post(`/documents/${id}/versions`).set("Origin", ORIGIN()).attach("file", Buffer.from("x"), "x.txt").expect(403);
    await uploadVersion(a, "not-a-uuid", "x", "x.txt").expect(404);
    await fileOf(a, id, 99).expect(404);
    await a.agent.get(`/documents/${id}/file?version=abc`).expect(404);
    await a.agent.get(`/documents/not-a-uuid/versions`).expect(404);
    expect(await rows(id)).toHaveLength(1);
  });

  it("cannot add a version to a document that is being deleted", async () => {
    const u = await newUser();
    const id = await firstVersion(u);
    await del(u, id).expect(202);
    await uploadVersion(u, id, "late", "late.txt").expect(404);
  });
});
