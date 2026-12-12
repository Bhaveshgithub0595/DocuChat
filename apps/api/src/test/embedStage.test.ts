import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { providerRetryDelayMs } from "../ai/client.js";
import { EMBEDDING_DIMENSIONS, EmbeddingRequeue, embedChunksResumable, embeddingInputSha256, resetEmbedPacer, retryDelayMs } from "../ai/embed.js";
import { claimNextJob, failExhausted, processAvailableJobs } from "../worker/queue.js";
import { LeaseLostError, loadStaged, saveStagedBatch } from "../worker/stage.js";
import { errorBody, fakeGemini, vectorFor, vectorForChunk } from "./fakeGemini.js";
import { makePdf } from "./fixtures.js";
import { dropTestUsers, newUser, upload, uploadVersion, useTempUploadDir, type TestUser } from "./helpers.js";

let dir: string;
const original = { ...config };
beforeAll(() => {
  dir = useTempUploadDir();
});
afterEach(() => {
  Object.assign(config, original, { uploadDir: dir });
  resetEmbedPacer();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await dropTestUsers();
  fs.rmSync(dir, { recursive: true, force: true });
  await pool.end();
});

const quiet = () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
};
const rate = (retryDelay?: string) => () => ({
  status: 429,
  body: {
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "SECRET-PROVIDER-DETAIL",
      ...(retryDelay ? { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] } : {}),
    },
  },
});
const server503 = () => ({ status: 503, body: errorBody(503, "UNAVAILABLE") });

const pages = (n: number) => makePdf(Array.from({ length: n }, (_, i) => `page ${i + 1} unique content ${i + 1}`));
const ver = async (docId: string, n: number) => (await pool.query("SELECT * FROM document_versions WHERE document_id=$1 AND n=$2", [docId, n])).rows[0];
const stageRows = async (versionId: string) =>
  (await pool.query("SELECT chunk_index, content_sha256, model, dimensions FROM embedding_stage WHERE version_id=$1 ORDER BY chunk_index", [versionId])).rows;
const chunkRows = async (versionId: string) =>
  (await pool.query("SELECT chunk_index, content, embedding::text AS emb FROM chunks WHERE version_id=$1 ORDER BY chunk_index", [versionId])).rows;
const sentTexts = () => fakeGemini.embedRequests().map((r) => r.texts.length);

async function uploaded(u: TestUser, n: number, name = "big.pdf") {
  const res = await upload(u, pages(n), name).expect(201);
  return res.body.document.id as string;
}

const twoPerBatch = () => Object.assign(config, { embedBatchItems: 2 });

describe("retry delay rules", () => {
  it("never retries earlier than the server asked, whatever the jitter", () => {
    for (const r of [0, 0.5, 0.999999]) {
      expect(retryDelayMs(1, 5000, () => r)).toBeGreaterThanOrEqual(5000);
      expect(retryDelayMs(3, 30_000, () => r)).toBeGreaterThanOrEqual(30_000);
    }
  });
  it("uses exponential backoff with 50-100% jitter and a cap when the server gave no hint", () => {
    config.embedRetryBaseMs = 2000;
    config.embedRetryMaxMs = 60_000;
    expect(retryDelayMs(1, undefined, () => 0)).toBe(1000);
    expect(retryDelayMs(1, undefined, () => 0.999999)).toBeLessThanOrEqual(2000);
    expect(retryDelayMs(3, undefined, () => 0)).toBe(4000);
    expect(retryDelayMs(10, undefined, () => 0.999999)).toBeLessThanOrEqual(60_000);
    expect(retryDelayMs(10, undefined, () => 0)).toBeGreaterThanOrEqual(30_000);
  });
  it("reads the retry delay only from the structured error body, ignoring anything else", () => {
    const body = (d: unknown) => ({ message: JSON.stringify({ error: { details: d } }) });
    expect(providerRetryDelayMs(body([{ retryDelay: "23s" }]))).toBe(23_000);
    expect(providerRetryDelayMs(body([{ retryDelay: "1.5s" }]))).toBe(1500);
    expect(providerRetryDelayMs(body([{ retryDelay: "banana" }]))).toBeUndefined();
    expect(providerRetryDelayMs({ message: "plain text" })).toBeUndefined();
    expect(providerRetryDelayMs({ message: "{broken" })).toBeUndefined();
    expect(providerRetryDelayMs({ message: "{}", headers: { "retry-after": "7" } })).toBe(7000);
    expect(providerRetryDelayMs({ message: "{}", headers: new Headers({ "retry-after": "9" }) })).toBe(9000);
    expect(providerRetryDelayMs(undefined)).toBeUndefined();
  });
});

describe("resumable batch embedding", () => {
  it("retries only the failed batch after a 429 and never re-sends finished batches", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 6);
    fakeGemini.next(() => undefined); // batch 1 ok
    fakeGemini.next(rate()); // batch 2 is rate limited once
    await processAvailableJobs({ userId: u.id });
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true, chunk_count: 6, attempts: 1 });
    expect(sentTexts()).toEqual([2, 2, 2, 2]); // b1, b2 (429), b2 again, b3
    const inputs = fakeGemini.inputs();
    expect(new Set(inputs).size).toBe(inputs.length - 2); // exactly the failed batch was sent twice
    expect(inputs.slice(2, 4)).toEqual(inputs.slice(4, 6));
    expect(await stageRows(v.id)).toHaveLength(0);
    for (const r of await chunkRows(v.id)) expect(r.emb).not.toBeNull();
  });

  it("waits at least the server-requested delay before retrying", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    await uploaded(u, 2);
    let failedAt = 0;
    let retriedAt = 0;
    fakeGemini.next(() => {
      failedAt = Date.now();
      return rate("0.3s")();
    });
    fakeGemini.next((req) => {
      retriedAt = Date.now();
      return undefined;
    });
    await processAvailableJobs({ userId: u.id });
    expect(retriedAt - failedAt).toBeGreaterThanOrEqual(290);
  });

  it("makes exactly the configured number of requests per batch: SDK, application and worker retries do not multiply", async () => {
    quiet();
    twoPerBatch();
    config.geminiMaxAttempts = 3; // would multiply if the SDK retried the document path
    const u = await newUser();
    const id = await uploaded(u, 2);
    fakeGemini.next(rate(), 50);
    await processAvailableJobs({ userId: u.id, });
    expect(fakeGemini.embedRequests()).toHaveLength(config.embedBatchMaxTries);
    expect(await ver(id, 1)).toMatchObject({ status: "uploaded", attempts: 1, error: null });
  });

  it("saves finished batches, requeues without using an attempt for a long wait, then resumes only the rest", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 6);
    fakeGemini.next(() => undefined);
    fakeGemini.next(rate("5s")); // longer than the inline wait: the worker must not sleep through it
    const t0 = Date.now();
    await processAvailableJobs({ userId: u.id });
    expect(Date.now() - t0).toBeLessThan(3000);
    let v = await ver(id, 1);
    expect(v).toMatchObject({ status: "uploaded", attempts: 0, is_active: false, chunks_complete_at: null, embeddings_complete_at: null });
    expect(new Date(v.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 3000);
    expect((await stageRows(v.id)).map((r) => r.chunk_index)).toEqual([0, 1]);
    expect(await chunkRows(v.id)).toHaveLength(0);

    fakeGemini.reset();
    await pool.query("UPDATE document_versions SET next_attempt_at = now() WHERE id=$1", [v.id]);
    await processAvailableJobs({ userId: u.id });
    v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true, attempts: 1 });
    expect(sentTexts()).toEqual([2, 2]); // chunks 2-5 only
    expect(await stageRows(v.id)).toHaveLength(0);
    expect(await chunkRows(v.id)).toHaveLength(6);
  });

  it("resumes after a worker crash: saved batches are reused and only the lost one is paid for again", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 6);
    fakeGemini.next(() => undefined);
    fakeGemini.next(server503, 3); // batch 2 fails every try: job retry, batch 1 stays saved
    await processAvailableJobs({ userId: u.id });
    let v = await ver(id, 1);
    expect(v.status).toBe("uploaded");
    expect(await stageRows(v.id)).toHaveLength(2);

    // Make it look like a worker that died mid-job: processing, lease expired.
    await pool.query(
      "UPDATE document_versions SET status='processing', lease_token=gen_random_uuid(), locked_until=now() - interval '1 minute', next_attempt_at=now() WHERE id=$1",
      [v.id],
    );
    fakeGemini.reset();
    await processAvailableJobs({ userId: u.id });
    v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true, attempts: 2 });
    expect(sentTexts()).toEqual([2, 2]);
    expect(await stageRows(v.id)).toHaveLength(0);
  });

  it("reuses a staged vector only for the exact input hash, model and dimensions", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 4);
    const job = (await claimNextJob({ userId: u.id }))!;
    const bad = `[${vectorFor("not the real vector").join(",")}]`;
    const first = (s: string) => Number(s.slice(1).split(",")[0]);
    const sha = (s: string) => embeddingInputSha256(s);
    // Learn the real chunk texts from a throw-away embedding pass.
    const { extractedChunks } = await (async () => {
      const { processStoredFile } = await import("../documents/extract.js");
      const ex = await processStoredFile(job);
      return { extractedChunks: ex.chunks };
    })();
    const insert = (i: number, hash: string, model: string) =>
      pool.query(
        "INSERT INTO embedding_stage (version_id, user_id, chunk_index, content_sha256, model, dimensions, embedding) VALUES ($1,$2,$3,$4,$5,1536,$6::vector)",
        [job.id, job.user_id, i, hash, model, bad],
      );
    await insert(0, sha(extractedChunks[0].content), config.geminiEmbeddingModel); // valid: reused as stored
    await insert(1, sha("different text"), config.geminiEmbeddingModel); // wrong hash
    await insert(2, sha(extractedChunks[2].content), "some-other-model"); // wrong model
    await pool.query("UPDATE document_versions SET status='uploaded', lease_token=NULL, locked_until=NULL, attempts=0 WHERE id=$1", [job.id]);
    await processAvailableJobs({ userId: u.id });

    const v = await ver(id, 1);
    expect(v.status).toBe("ready");
    const sent = fakeGemini.inputs();
    expect(sent).toHaveLength(3); // chunks 1, 2, 3; chunk 0 came from staging
    expect(sent).not.toContain(`title: none | text: ${extractedChunks[0].content}`);
    const rows = await chunkRows(v.id);
    expect(first(rows[0].emb)).toBeCloseTo(vectorFor("not the real vector")[0], 5);
    expect(first(rows[1].emb)).toBeCloseTo(vectorForChunk(rows[1].content)[0], 5);
    expect(first(rows[2].emb)).toBeCloseTo(vectorForChunk(rows[2].content)[0], 5);
  });

  it("ignores staged vectors whose dimensions do not match", async () => {
    const chunk = { content: "hello world", chunk_index: 0 } as any;
    const staged = new Map([[0, { sha256: embeddingInputSha256("hello world"), model: config.geminiEmbeddingModel, dimensions: 768, vector: vectorFor("x", 768) }]]);
    const saved: number[] = [];
    const out = await embedChunksResumable([chunk], { staged, deadline: () => Date.now() + 10_000, onBatch: async (items) => void saved.push(...items.map((i) => i.index)) });
    expect(saved).toEqual([0]);
    expect(out[0].embedding).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("makes no request at all when everything is already staged", async () => {
    const chunk = { content: "hello world" } as any;
    const staged = new Map([[0, { sha256: embeddingInputSha256("hello world"), model: config.geminiEmbeddingModel, dimensions: EMBEDDING_DIMENSIONS, vector: vectorFor("v") }]]);
    const out = await embedChunksResumable([chunk], { staged, deadline: () => Date.now() + 10_000, onBatch: async () => {} });
    expect(out[0].embedding).toEqual(vectorFor("v"));
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("slows down after a 429 and speeds up again after successes", async () => {
    quiet();
    const { embedPacerGapMs } = await import("../ai/embed.js");
    const chunks = Array.from({ length: 6 }, (_, i) => ({ content: `chunk ${i}` }) as any);
    twoPerBatch();
    config.embedMinGapMs = 5;
    resetEmbedPacer();
    fakeGemini.next(rate());
    let gapAfter429 = 0;
    await embedChunksResumable(chunks, {
      staged: new Map(),
      deadline: () => Date.now() + 10_000,
      onBatch: async () => {
        if (!gapAfter429) gapAfter429 = embedPacerGapMs();
      },
    });
    expect(gapAfter429).toBeGreaterThan(5);
    expect(embedPacerGapMs()).toBeLessThan(gapAfter429);
  });

  it("asks for a requeue instead of sleeping when the deadline is too close", async () => {
    twoPerBatch();
    const chunks = [{ content: "a b c" } as any];
    await expect(embedChunksResumable(chunks, { staged: new Map(), deadline: () => Date.now() - 1, onBatch: async () => {} })).rejects.toBeInstanceOf(EmbeddingRequeue);
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("fails permanently on a rejected key without retrying, and clears the saved progress", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 4);
    fakeGemini.next(() => undefined);
    fakeGemini.next(() => ({ status: 401, body: errorBody(401, "UNAUTHENTICATED") }));
    await processAvailableJobs({ userId: u.id });
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "failed", is_active: false });
    expect(v.error).not.toContain("SECRET-PROVIDER-DETAIL");
    expect(fakeGemini.embedRequests()).toHaveLength(2);
    expect(await stageRows(v.id)).toHaveLength(0);
  });
});

describe("stage writes are lease guarded", () => {
  const item = (index: number, tag: string) => ({ index, sha256: embeddingInputSha256(tag), vector: vectorFor(tag) });

  async function claimed() {
    const u = await newUser();
    const id = await uploaded(u, 2);
    const job = (await claimNextJob({ userId: u.id }))!;
    return { u, id, job };
  }

  it("a worker with a stale lease token cannot write, and valid staged rows are untouched", async () => {
    const { job } = await claimed();
    await saveStagedBatch(job, config.geminiEmbeddingModel, [item(0, "good")]);
    const newer = { ...job, lease_token: (await pool.query("UPDATE document_versions SET lease_token=gen_random_uuid() WHERE id=$1 RETURNING lease_token", [job.id])).rows[0].lease_token };
    await expect(saveStagedBatch(job, config.geminiEmbeddingModel, [item(0, "evil"), item(1, "evil")])).rejects.toBeInstanceOf(LeaseLostError);
    const rows = await stageRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].content_sha256).toBe(embeddingInputSha256("good"));
    await saveStagedBatch(newer, config.geminiEmbeddingModel, [item(1, "fresh")]);
    expect(await stageRows(job.id)).toHaveLength(2);
  });

  it("an expired lease, a non-processing status and a deleted version cannot be written to", async () => {
    const { job } = await claimed();
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 second' WHERE id=$1", [job.id]);
    await expect(saveStagedBatch(job, config.geminiEmbeddingModel, [item(0, "a")])).rejects.toBeInstanceOf(LeaseLostError);
    await pool.query("UPDATE document_versions SET locked_until = now() + interval '1 minute', status='failed' WHERE id=$1", [job.id]);
    await expect(saveStagedBatch(job, config.geminiEmbeddingModel, [item(0, "a")])).rejects.toBeInstanceOf(LeaseLostError);
    await pool.query("DELETE FROM document_versions WHERE id=$1", [job.id]).catch(() => {});
    expect(await stageRows(job.id)).toHaveLength(0);
  });

  it("a valid save extends the lease (heartbeat) and a matching row is never rewritten", async () => {
    const { job } = await claimed();
    await pool.query("UPDATE document_versions SET locked_until = now() + interval '10 seconds' WHERE id=$1", [job.id]);
    await saveStagedBatch(job, config.geminiEmbeddingModel, [item(0, "same")]);
    const { rows } = await pool.query("SELECT locked_until > now() + make_interval(secs => $2) AS extended FROM document_versions WHERE id=$1", [job.id, config.leaseMs / 1000 - 5]);
    expect(rows[0].extended).toBe(true);
    const before = (await pool.query("SELECT created_at FROM embedding_stage WHERE version_id=$1", [job.id])).rows[0].created_at;
    await saveStagedBatch(job, config.geminiEmbeddingModel, [item(0, "same")]);
    expect((await pool.query("SELECT created_at FROM embedding_stage WHERE version_id=$1", [job.id])).rows[0].created_at).toEqual(before);
    expect((await loadStaged(job.id)).get(0)!.vector).toHaveLength(EMBEDDING_DIMENSIONS);
  });
});

describe("cleanup, time cap and version safety", () => {
  it("removes saved progress when processing fails for good (attempts used up)", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 4);
    for (let i = 0; i < config.maxJobAttempts; i++) {
      if (i === 0) fakeGemini.next(() => undefined);
      fakeGemini.next(server503, 3);
      await pool.query("UPDATE document_versions SET next_attempt_at = now() WHERE document_id=$1", [id]);
      await processAvailableJobs({ userId: u.id });
    }
    const v = await ver(id, 1);
    expect(v.status).toBe("failed");
    expect(await stageRows(v.id)).toHaveLength(0);
  });

  it("fails a version that exceeds the total processing time across requeues, and removes its progress", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 4);
    fakeGemini.next(() => undefined);
    fakeGemini.next(rate("5s"));
    await processAvailableJobs({ userId: u.id });
    let v = await ver(id, 1);
    expect(v.status).toBe("uploaded");
    expect(await stageRows(v.id)).toHaveLength(2);
    await pool.query("UPDATE document_versions SET started_at = now() - interval '31 minutes', next_attempt_at = now() WHERE id=$1", [v.id]);
    fakeGemini.reset();
    expect(await processAvailableJobs({ userId: u.id })).toBe(0);
    v = await ver(id, 1);
    expect(v).toMatchObject({ status: "failed", is_active: false });
    expect(v.error).toMatch(/longer than the allowed time/);
    expect(await stageRows(v.id)).toHaveLength(0);
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("a requeue or retry of a job that is already over the cap fails it instead of scheduling more work", async () => {
    quiet();
    const { requeueJob, retryJob } = await import("../worker/queue.js");
    const u = await newUser();
    const id = await uploaded(u, 2);
    let job = (await claimNextJob({ userId: u.id }))!;
    await saveStagedBatch(job, config.geminiEmbeddingModel, [{ index: 0, sha256: embeddingInputSha256("x"), vector: vectorFor("x") }]);
    expect(await requeueJob({ ...job, started_at: new Date(Date.now() - 31 * 60_000) }, 1000)).toBe(true);
    expect(await ver(id, 1)).toMatchObject({ status: "failed" });
    expect(await stageRows(job.id)).toHaveLength(0);

    const id2 = await uploaded(u, 2, "b.pdf");
    job = (await claimNextJob({ userId: u.id }))!;
    expect(await retryJob({ ...job, started_at: new Date(Date.now() - 31 * 60_000) })).toBe(true);
    expect((await ver(id2, 1)).error).toMatch(/longer than the allowed time/);
  });

  it("failExhausted removes saved progress of the versions it fails", async () => {
    const u = await newUser();
    const id = await uploaded(u, 2);
    const job = (await claimNextJob({ userId: u.id }))!;
    await saveStagedBatch(job, config.geminiEmbeddingModel, [{ index: 0, sha256: embeddingInputSha256("x"), vector: vectorFor("x") }]);
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 minute', attempts=$2 WHERE id=$1", [job.id, config.maxJobAttempts]);
    expect(await failExhausted({ userId: u.id })).toBe(1);
    expect(await stageRows(job.id)).toHaveLength(0);
    expect((await ver(id, 1)).status).toBe("failed");
  });

  it("deleting a document removes its saved progress", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 4);
    fakeGemini.next(() => undefined);
    fakeGemini.next(rate("5s"));
    await processAvailableJobs({ userId: u.id });
    const v = await ver(id, 1);
    expect(await stageRows(v.id)).toHaveLength(2);
    await pool.query("DELETE FROM documents WHERE id=$1", [id]); // what the cleanup worker finally does; the cascade must take the progress too
    expect(await stageRows(v.id)).toHaveLength(0);
  });

  it("keeps the previous version active and searchable while a new version is half embedded, and switches atomically at the end", async () => {
    quiet();
    twoPerBatch();
    const u = await newUser();
    const id = await uploaded(u, 2);
    await processAvailableJobs({ userId: u.id });
    const v1 = await ver(id, 1);
    const v1Chunks = await chunkRows(v1.id);
    await uploadVersion(u, id, pages(6), "big.pdf").expect(201);
    fakeGemini.reset();
    fakeGemini.next(() => undefined);
    fakeGemini.next(rate("5s"));
    await processAvailableJobs({ userId: u.id });

    const v2 = await ver(id, 2);
    expect(v2).toMatchObject({ status: "uploaded", is_active: false, chunks_complete_at: null, embeddings_complete_at: null });
    expect(await ver(id, 1)).toMatchObject({ status: "ready", is_active: true });
    expect(await chunkRows(v1.id)).toEqual(v1Chunks);
    expect(await chunkRows(v2.id)).toHaveLength(0); // staged vectors are not chunks, so retrieval cannot see them
    const eligible = await pool.query(
      `SELECT count(*)::int AS n FROM chunks c JOIN document_versions v ON v.id=c.version_id
        WHERE v.is_active AND v.chunks_complete_at IS NOT NULL AND v.embeddings_complete_at IS NOT NULL AND v.document_id=$1`,
      [id],
    );
    expect(eligible.rows[0].n).toBe(v1Chunks.length);

    await pool.query("UPDATE document_versions SET next_attempt_at = now() WHERE id=$1", [v2.id]);
    await processAvailableJobs({ userId: u.id });
    expect(await ver(id, 2)).toMatchObject({ status: "ready", is_active: true });
    expect(await ver(id, 1)).toMatchObject({ is_active: false });
    expect(await stageRows(v2.id)).toHaveLength(0);
    expect(await chunkRows(v2.id)).toHaveLength(6);
  });

  it("does not surface the provider message or any document text in logs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    twoPerBatch();
    const u = await newUser();
    await uploaded(u, 2);
    fakeGemini.next(rate("5s"));
    await processAvailableJobs({ userId: u.id });
    const logged = JSON.stringify([...warn.mock.calls, ...err.mock.calls]);
    expect(logged).not.toContain("SECRET-PROVIDER-DETAIL");
    expect(logged).not.toContain("unique content");
    expect(logged).not.toContain(config.geminiApiKey);
  });
});
