import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { storage } from "../storage.js";
import { claimNextJob, completeJob, failExhausted, processAvailableJobs, retryJob } from "../worker/queue.js";
import { runCleanupOnce } from "../worker/cleanup.js";
import { reconcileOnce, sweepOnce } from "../worker/sweep.js";
import { makeDocx, makePdf } from "./fixtures.js";
import { del, dropTestUsers, newUser, upload, useTempUploadDir, type TestUser } from "./helpers.js";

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

async function uploaded(u: TestUser, content: Buffer | string, name: string) {
  const res = await upload(u, content, name).expect(201);
  const id: string = res.body.document.id;
  const { rows } = await pool.query("SELECT id, storage_key FROM document_versions WHERE document_id=$1", [id]);
  return { docId: id, versionId: rows[0].id as string, key: rows[0].storage_key as string };
}
const version = async (versionId: string) => (await pool.query("SELECT * FROM document_versions WHERE id=$1", [versionId])).rows[0];

describe("processing outcomes", () => {
  it("completes PDF, DOCX and TXT and activates them", async () => {
    const u = await newUser();
    const p = await uploaded(u, makePdf(["First page has some text", "Second page also has text"]), "a.pdf");
    const d = await uploaded(u, makeDocx("Hello world"), "a.docx");
    const t = await uploaded(u, "some text here", "a.txt");
    expect(await processAvailableJobs({ userId: u.id })).toBe(3);
    expect(await version(p.versionId)).toMatchObject({ status: "ready", is_active: true, page_count: 2, warning: null });
    expect(await version(d.versionId)).toMatchObject({ status: "ready", is_active: true, warning: null });
    expect(await version(t.versionId)).toMatchObject({ status: "ready", is_active: true });
    const list = await u.agent.get("/documents").expect(200);
    expect(list.body.documents.every((x: any) => x.status === "ready")).toBe(true);
  });

  it("completes a scanned (no text) PDF with a warning instead of failing", async () => {
    const u = await newUser();
    const s = await uploaded(u, makePdf(["", ""]), "scan.pdf");
    await processAvailableJobs({ userId: u.id });
    const v = await version(s.versionId);
    expect(v.status).toBe("ready");
    expect(v.page_count).toBe(2);
    expect(v.warning).toMatch(/scanned|image/i);
  });

  it("warns when only some pages have text", async () => {
    const u = await newUser();
    const s = await uploaded(u, makePdf(["", "", "A page that has real text"]), "mixed.pdf");
    await processAvailableJobs({ userId: u.id });
    expect((await version(s.versionId)).warning).toMatch(/2 of 3 pages/);
  });

  it("fails corrupted and encrypted PDFs, and over-long PDFs, without retrying", async () => {
    const u = await newUser();
    const bad = await uploaded(u, "%PDF-1.4\nthis is garbage", "bad.pdf");
    const enc = await uploaded(u, makePdf(["secret text here ok"], { encrypted: true }), "enc.pdf");
    config.maxPdfPages = 1;
    const long = await uploaded(u, makePdf(["page one text ok", "page two text ok"]), "long.pdf");
    await processAvailableJobs({ userId: u.id });
    const b = await version(bad.versionId);
    expect(b).toMatchObject({ status: "failed", attempts: 1, is_active: false });
    expect(b.error).toMatch(/corrupt/i);
    expect((await version(enc.versionId)).error).toMatch(/password|encrypt/i);
    expect((await version(long.versionId)).error).toMatch(/pages/);
    const list = (await u.agent.get("/documents")).body.documents;
    expect(list.every((x: any) => x.status === "failed" && x.error)).toBe(true);
  });

  it("fails when the stored file was altered", async () => {
    const u = await newUser();
    const t = await uploaded(u, "original", "t.txt");
    fs.writeFileSync(storage.pathFor(t.key), "tampered");
    await processAvailableJobs({ userId: u.id });
    expect((await version(t.versionId)).error).toMatch(/integrity/);
  });
});

describe("job ownership and retries", () => {
  it("two workers never claim the same job", async () => {
    const u = await newUser();
    await uploaded(u, "x", "1.txt");
    const claims = await Promise.all(Array.from({ length: 5 }, () => claimNextJob({ userId: u.id })));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it("a stale worker cannot complete or fail a job that was reclaimed", async () => {
    const u = await newUser();
    const t = await uploaded(u, "x", "1.txt");
    const first = (await claimNextJob({ userId: u.id }))!;
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 second' WHERE id=$1", [t.versionId]);
    const second = (await claimNextJob({ userId: u.id }))!;
    expect(second.id).toBe(first.id);
    expect(second.lease_token).not.toBe(first.lease_token);
    expect(second.attempts).toBe(2);

    expect(await completeJob(first, { pageCount: null, warning: null, chunks: [] })).toBe(false);
    expect((await version(t.versionId)).status).toBe("processing");
    expect(await completeJob(second, { pageCount: null, warning: null, chunks: [] })).toBe(true);
    expect(await retryJob(first)).toBe(false);
    expect((await version(t.versionId)).status).toBe("ready");
  });

  it("does not take over a job whose lease is still valid", async () => {
    const u = await newUser();
    await uploaded(u, "x", "1.txt");
    expect(await claimNextJob({ userId: u.id })).not.toBeNull();
    expect(await claimNextJob({ userId: u.id })).toBeNull();
  });

  it("retries temporary errors with backoff, then fails after the maximum attempts", async () => {
    const u = await newUser();
    const t = await uploaded(u, "x", "1.txt");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(storage, "read").mockRejectedValue(Object.assign(new Error("io"), { code: "EIO" }));

    await processAvailableJobs({ userId: u.id });
    let v = await version(t.versionId);
    expect(v).toMatchObject({ status: "uploaded", attempts: 1 });
    expect(new Date(v.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 20_000);

    for (let i = 2; i <= config.maxJobAttempts; i++) {
      await pool.query("UPDATE document_versions SET next_attempt_at=now() WHERE id=$1", [t.versionId]);
      await processAvailableJobs({ userId: u.id });
    }
    v = await version(t.versionId);
    expect(v).toMatchObject({ status: "failed", attempts: config.maxJobAttempts });
    // never picked up again
    await pool.query("UPDATE document_versions SET next_attempt_at=now() WHERE id=$1", [t.versionId]);
    expect(await claimNextJob({ userId: u.id })).toBeNull();
  });

  it("fails a job whose worker crashed on its last attempt instead of retrying forever", async () => {
    const u = await newUser();
    const t = await uploaded(u, "x", "1.txt");
    await pool.query(
      "UPDATE document_versions SET status='processing', attempts=$2, lease_token=gen_random_uuid(), locked_until=now() - interval '1 minute' WHERE id=$1",
      [t.versionId, config.maxJobAttempts],
    );
    expect(await failExhausted({ userId: u.id })).toBe(1);
    expect((await version(t.versionId)).status).toBe("failed");
  });

  it("never activates a document that was deleted while it was processing", async () => {
    const u = await newUser();
    const t = await uploaded(u, "x", "1.txt");
    const job = (await claimNextJob({ userId: u.id }))!;
    await del(u, t.docId).expect(202);
    expect(await completeJob(job, { pageCount: null, warning: null, chunks: [] })).toBe(false);
    expect((await version(t.versionId)).is_active).toBe(false);
  });

  it("waits for a live processing lease before cleaning up a deleted document", async () => {
    const u = await newUser();
    const t = await uploaded(u, "x", "1.txt");
    await claimNextJob({ userId: u.id });
    await del(u, t.docId).expect(202);
    expect(await runCleanupOnce({ userId: u.id })).toBe(0);
    expect(fs.existsSync(storage.pathFor(t.key))).toBe(true);
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 second' WHERE id=$1", [t.versionId]);
    expect(await runCleanupOnce({ userId: u.id })).toBe(1);
    expect(fs.existsSync(storage.pathFor(t.key))).toBe(false);
  });
});

describe("orphan sweeper", () => {
  const putFile = (key: string) => {
    const p = storage.pathFor(key);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "data");
    return p;
  };

  it("removes abandoned ledger entries but leaves in-flight uploads and owned files alone", async () => {
    const u = await newUser();
    const owned = await uploaded(u, "keep me", "keep.txt");
    const abandoned = `users/${u.id}/abandoned/v1/aaa`;
    const inflight = `users/${u.id}/inflight/v1/bbb`;
    const abandonedPath = putFile(abandoned);
    const inflightPath = putFile(inflight);
    await pool.query("INSERT INTO storage_pending (storage_key, user_id, created_at) VALUES ($1,$2, now() - interval '3 hours')", [abandoned, u.id]);
    await pool.query("INSERT INTO storage_pending (storage_key, user_id) VALUES ($1,$2)", [inflight, u.id]);

    await sweepOnce({ userId: u.id });
    expect(fs.existsSync(abandonedPath)).toBe(false);
    expect(fs.existsSync(inflightPath)).toBe(true);
    expect(fs.existsSync(storage.pathFor(owned.key))).toBe(true);
    expect((await pool.query("SELECT 1 FROM storage_pending WHERE storage_key=$1", [inflight])).rowCount).toBe(1);
  });

  it("reconcile removes old unowned files only", async () => {
    const u = await newUser();
    const owned = await uploaded(u, "keep me", "keep.txt");
    const orphan = putFile(`users/${u.id}/orphan/v1/ccc`);
    const young = putFile(`users/${u.id}/young/v1/ddd`);
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(orphan, old, old);
    fs.utimesSync(storage.pathFor(owned.key), old, old);

    await reconcileOnce({ userId: u.id });
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(storage.pathFor(owned.key))).toBe(true);
  });
});
