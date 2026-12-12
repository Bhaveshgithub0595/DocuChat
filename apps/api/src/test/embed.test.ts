import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { AiNotConfiguredError, AiTemporaryError, aiConfigLogLine, describeAiConfig, requireAiConfig } from "../ai/client.js";
import { EMBEDDING_DIMENSIONS, MAX_BATCH_BYTES, MAX_BATCH_ITEMS, documentEmbeddingText, embedChunks, embedTexts, planBatches, queryEmbeddingText } from "../ai/embed.js";
import { PermanentError } from "../documents/extract.js";
import { backfillEmbeddings } from "../worker/backfill.js";
import { claimNextJob, completeJob, processAvailableJobs, runJob } from "../worker/queue.js";
import { DIMS, docText, errorBody, fakeGemini, okBody, queryText, vectorFor, vectorForChunk } from "./fakeGemini.js";
import { makePdf } from "./fixtures.js";
import { dropTestUsers, newUser, upload, uploadVersion, useTempUploadDir, type TestUser } from "./helpers.js";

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

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
const noRetries = () => Object.assign(config, { geminiMaxAttempts: 1 });
const texts = (n: number, size = 20) => Array.from({ length: n }, (_, i) => `text ${i} `.padEnd(size, "x"));
const reply = (status: number, apiStatus = "ERROR") => () => ({ status, body: errorBody(status, apiStatus) });

describe("configuration", () => {
  it("fails clearly, without echoing anything, when the API key is missing or blank", async () => {
    for (const key of ["", "   "]) {
      config.geminiApiKey = key;
      expect(() => requireAiConfig()).toThrow(AiNotConfiguredError);
      expect(() => requireAiConfig()).toThrow(/AI is not configured/);
    }
    await expect(embedTexts(["hello"])).rejects.toThrow(/AI is not configured/);
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("rejects an invalid key format, bad model names, a bad base URL and a bad timeout, without printing the key", () => {
    config.geminiApiKey = "bad key with spaces";
    let err: Error | undefined;
    try {
      requireAiConfig();
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(AiNotConfiguredError);
    expect(err!.message).not.toContain("bad key");

    Object.assign(config, original, { geminiEmbeddingModel: " " });
    expect(() => requireAiConfig()).toThrow(/embedding model name is empty or invalid/);
    Object.assign(config, original, { geminiEmbeddingModel: "models/../x?y" });
    expect(() => requireAiConfig()).toThrow(/embedding model name is empty or invalid/);
    Object.assign(config, original, { geminiChatModel: "" });
    expect(() => requireAiConfig({ model: "chat" })).toThrow(/chat model name is empty or invalid/);
    Object.assign(config, original, { geminiBaseUrl: "not a url" });
    expect(() => requireAiConfig()).toThrow(/GEMINI_BASE_URL/);
    Object.assign(config, original, { geminiBaseUrl: "ftp://example.com" });
    expect(() => requireAiConfig()).toThrow(/GEMINI_BASE_URL/);
    Object.assign(config, original, { geminiTimeoutMs: -5 });
    expect(() => requireAiConfig()).toThrow(/GEMINI_TIMEOUT_MS/);
  });

  it("summarises the AI configuration for startup logs without the key", () => {
    config.geminiApiKey = "secret-key-value-123";
    config.geminiChatModel = "gemini-3.5-flash-lite";
    const line = aiConfigLogLine();
    expect(line).toContain("gemini-3.5-flash-lite");
    expect(line).toContain("configured");
    expect(JSON.stringify(describeAiConfig())).not.toContain("secret-key-value-123");
    expect(line).not.toContain("secret-key-value-123");
    config.geminiApiKey = "";
    expect(aiConfigLogLine()).toContain("NOT configured");
  });

  it("reads model names and timeout from the environment and has the agreed defaults", async () => {
    const saved = { ...process.env };
    try {
      for (const k of ["GEMINI_CHAT_MODEL", "GEMINI_EMBEDDING_MODEL", "GEMINI_TIMEOUT_MS", "GEMINI_BASE_URL"]) delete process.env[k];
      vi.resetModules();
      let c = (await import("../config.js")).config;
      expect([c.geminiChatModel, c.geminiEmbeddingModel, c.geminiTimeoutMs, c.geminiBaseUrl]).toEqual(["gemini-3.5-flash-lite", "gemini-embedding-2", 60000, ""]);

      process.env.GEMINI_CHAT_MODEL = "gemini-2.5-pro";
      process.env.GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
      process.env.GEMINI_TIMEOUT_MS = "1234";
      vi.resetModules();
      c = (await import("../config.js")).config;
      expect([c.geminiChatModel, c.geminiEmbeddingModel, c.geminiTimeoutMs]).toEqual(["gemini-2.5-pro", "gemini-embedding-001", 1234]);

      process.env.GEMINI_TIMEOUT_MS = "not-a-number";
      vi.resetModules();
      expect((await import("../config.js")).config.geminiTimeoutMs).toBe(60000);
    } finally {
      process.env = saved;
    }
  });

  it("sends the configured model and the key (as a header, never in the URL) only to the configured endpoint", async () => {
    config.geminiEmbeddingModel = "gemini-embedding-2";
    await embedTexts(["hello"]);
    const r = fakeGemini.requests[0];
    expect(r.path).toContain("models/gemini-embedding-2:");
    expect(r.path).not.toContain("test-key-not-real");
    expect(r.key).toBe("test-key-not-real");
  });
});

describe("embedding", () => {
  it("returns exact 1536-dimension vectors in input order", async () => {
    const input = texts(5);
    const out = await embedTexts(input);
    expect(out).toHaveLength(5);
    out.forEach((v, i) => {
      expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
      expect(v).toEqual(vectorForChunk(input[i]));
    });
  });

  it("sends one independent request item per chunk, asks for 1536 dimensions and applies the document prefix", async () => {
    const input = ["alpha", "beta", "gamma"];
    await embedTexts(input);
    expect(fakeGemini.requests).toHaveLength(1);
    const body = fakeGemini.requests[0].body;
    // One Content per chunk, never one Content with several parts (that would aggregate into a single embedding).
    expect(fakeGemini.requests[0].texts).toEqual(input.map(docText));
    const items: any[] = body.requests ?? [body];
    expect(items.length === 3 || items[0].contents?.length === 3).toBe(true);
    expect(JSON.stringify(body)).toContain('"outputDimensionality":1536');
    expect(fakeGemini.requests[0].path).toMatch(/:(batchEmbedContents|embedContent)$/);
  });

  it("uses one documented text convention for documents and questions, without changing the stored text", async () => {
    expect(documentEmbeddingText("some chunk")).toBe("title: none | text: some chunk");
    expect(queryEmbeddingText("what is the notice period?")).toBe("task: question answering | query: what is the notice period?");
    expect(await embedTexts(["what is the notice period?"], { kind: "query" })).toEqual([vectorFor(queryText("what is the notice period?"))]);
    expect(fakeGemini.inputs()).toEqual([queryText("what is the notice period?")]);
    const chunks = [{ index: 0, type: "text" as const, content: "stored text", pageStart: null, pageEnd: null, sectionPath: null, overlapChars: 0 }];
    const out = await embedChunks(chunks);
    expect(out[0].content).toBe("stored text"); // prefix is only in the request
    expect(fakeGemini.inputs().at(-1)).toBe(docText("stored text"));
  });

  it("splits large inputs into bounded batches and keeps the order across them", async () => {
    const input = texts(250);
    const out = await embedTexts(input);
    expect(fakeGemini.requests.map((r) => r.texts.length)).toEqual([MAX_BATCH_ITEMS, MAX_BATCH_ITEMS, 250 - 2 * MAX_BATCH_ITEMS]);
    expect(MAX_BATCH_ITEMS).toBeLessThanOrEqual(100);
    expect(out.map((v) => v[0])).toEqual(input.map((t) => vectorForChunk(t)[0]));
    expect(fakeGemini.inputs()).toEqual(input.map(docText));
  });

  it("also bounds batches by total size", () => {
    const big = "x".repeat(7900);
    const batches = planBatches(Array(60).fill(big));
    for (const [a, b] of batches) expect((b - a) * 7900).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(batches[0][0]).toBe(0);
    expect(batches.at(-1)![1]).toBe(60);
    batches.slice(1).forEach(([a], i) => expect(a).toBe(batches[i][1])); // contiguous, nothing lost
  });

  it("makes no request for empty input", async () => {
    expect(await embedTexts([])).toEqual([]);
    expect(await embedChunks([])).toEqual([]);
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("makes no request for empty input even when AI is not configured", async () => {
    config.geminiApiKey = "";
    expect(await embedChunks([])).toEqual([]);
  });

  it("never sends empty, whitespace-only or oversized text, and never truncates", async () => {
    await expect(embedTexts(["ok", "  \n "])).rejects.toBeInstanceOf(PermanentError);
    await expect(embedTexts(["ok", ""])).rejects.toBeInstanceOf(PermanentError);
    await expect(embedTexts(["x".repeat(8001)])).rejects.toThrow(/larger than/);
    await expect(embedTexts(["😀".repeat(2001)])).rejects.toThrow(/larger than/); // 8004 bytes
    expect(fakeGemini.requests).toHaveLength(0);
    await embedTexts(["x".repeat(8000)]);
    expect(fakeGemini.requests[0].texts[0]).toBe(docText("x".repeat(8000)));
  });

  it("rejects malformed responses instead of saving them", async () => {
    noRetries();
    const bad: unknown[] = [
      { embeddings: [] }, // too few
      { embeddings: [{ values: vectorFor("a") }] }, // one fewer than asked (also what an aggregated embedding looks like)
      { embeddings: [{ values: vectorFor("a") }, { values: vectorFor("b") }, { values: vectorFor("c") }] }, // too many
      { embeddings: [{ values: vectorFor("a") }, {}] }, // no values
      { embeddings: [{ values: vectorFor("a") }, { values: "not an array" }] },
      { nothing: true },
    ];
    for (const body of bad) {
      fakeGemini.next(() => ({ body }));
      await expect(embedTexts(["a", "b"])).rejects.toBeInstanceOf(AiTemporaryError);
    }
    fakeGemini.next(() => ({ raw: "<html>gateway</html>" }));
    await expect(embedTexts(["a", "b"])).rejects.toBeInstanceOf(Error);
  });

  it("rejects wrong dimensions as a permanent configuration error", async () => {
    fakeGemini.next((req) => ({ body: okBody(req.texts, 1024) }));
    const err = await embedTexts(["a"]).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.message).toMatch(/1024 dimensions but 1536/);
    expect(fakeGemini.requests).toHaveLength(1);
  });

  it("rejects non-numeric or non-finite values", async () => {
    noRetries();
    for (const bad of ["x", null, true, {}]) {
      fakeGemini.next((req) => {
        const body = okBody(req.texts);
        (body.embeddings[0].values as unknown[])[7] = bad;
        return { body };
      });
      await expect(embedTexts(["a"])).rejects.toThrow(/invalid numbers/);
    }
    fakeGemini.next((req) => ({ raw: JSON.stringify(okBody(req.texts)).replace("-0.", "-1e999") })); // JSON parses to -Infinity
    await expect(embedTexts(["a"])).rejects.toBeInstanceOf(Error);
    fakeGemini.next((req) => ({ raw: JSON.stringify(okBody(req.texts)).replace(/-?0\.\d+/, "null") })); // NaN cannot be sent in JSON; null is what it becomes
    await expect(embedTexts(["a"])).rejects.toThrow(/invalid numbers/);
  });
});

describe("provider failures", () => {
  it("retries a temporary server error and then succeeds, within the bounded attempts", async () => {
    Object.assign(config, { geminiMaxAttempts: 3 });
    fakeGemini.next(reply(503, "UNAVAILABLE"), 2);
    const out = await embedTexts(["hello"]);
    expect(out[0]).toEqual(vectorForChunk("hello"));
    expect(fakeGemini.requests).toHaveLength(3);
  });

  it("retries a rate limit (429) a bounded number of times and then gives up safely", async () => {
    Object.assign(config, { geminiMaxAttempts: 3 });
    fakeGemini.next(reply(429, "RESOURCE_EXHAUSTED"));
    expect(await embedTexts(["hello"])).toHaveLength(1);
    expect(fakeGemini.requests).toHaveLength(2);

    fakeGemini.reset();
    fakeGemini.next(reply(429, "RESOURCE_EXHAUSTED"), 10);
    const err = await embedTexts(["hello"]).catch((e) => e);
    expect(err).toBeInstanceOf(AiTemporaryError);
    expect(err.message).toMatch(/rate limiting/);
    expect(err.message).not.toContain("SECRET-PROVIDER-DETAIL");
    expect(fakeGemini.requests).toHaveLength(3); // 3 attempts in total, then it gives up
  });

  it("retries a 5xx error a bounded number of times and reports a temporary error", async () => {
    Object.assign(config, { geminiMaxAttempts: 3 });
    fakeGemini.next(reply(500, "INTERNAL"), 10);
    const err = await embedTexts(["hello"]).catch((e) => e);
    expect(err).toBeInstanceOf(AiTemporaryError);
    expect(err.message).not.toContain("SECRET-PROVIDER-DETAIL");
    expect(fakeGemini.requests).toHaveLength(3);
  });

  it("does not retry permanent errors and never leaks provider text", async () => {
    Object.assign(config, { geminiMaxAttempts: 3 });
    for (const [status, apiStatus, text] of [
      [401, "UNAUTHENTICATED", /rejected the server's credentials/],
      [403, "PERMISSION_DENIED", /rejected the server's credentials/],
      [400, "INVALID_ARGUMENT", /rejected the request/],
      [404, "NOT_FOUND", /does not know the configured model/],
    ] as const) {
      fakeGemini.reset();
      fakeGemini.next(reply(status, apiStatus), 5);
      const err = await embedTexts(["hello"]).catch((e) => e);
      expect(err).toBeInstanceOf(PermanentError);
      expect(err.message).toMatch(text);
      expect(err.message).not.toContain("SECRET-PROVIDER-DETAIL");
      expect(fakeGemini.requests).toHaveLength(1);
    }
  });

  it("times out a slow provider and reports a temporary error", async () => {
    Object.assign(config, { geminiMaxAttempts: 1, geminiTimeoutMs: 200 });
    fakeGemini.next(() => ({ delayMs: 1500, body: okBody(["a"]) }));
    const t = Date.now();
    await expect(embedTexts(["a"])).rejects.toBeInstanceOf(AiTemporaryError);
    expect(Date.now() - t).toBeLessThan(1400);
  });

  it("stops at the overall deadline instead of running past the worker lease", async () => {
    await expect(embedTexts(texts(300), { deadline: Date.now() - 1 })).rejects.toBeInstanceOf(AiTemporaryError);
    expect(fakeGemini.requests).toHaveLength(0);
    fakeGemini.next(() => ({ delayMs: 1500, body: okBody(["a"]) }));
    noRetries();
    const t = Date.now();
    await expect(embedTexts(["a"], { deadline: Date.now() + 200 })).rejects.toBeInstanceOf(AiTemporaryError);
    expect(Date.now() - t).toBeLessThan(1400);
  });

  it("reports an unreachable provider and a dropped connection as temporary, without leaking details", async () => {
    noRetries();
    config.geminiBaseUrl = "http://127.0.0.1:1";
    let err = await embedTexts(["a"]).catch((e) => e);
    expect(err).toBeInstanceOf(AiTemporaryError);
    expect(err.message).toBe("The AI service could not be reached.");

    Object.assign(config, original, { geminiMaxAttempts: 1 });
    fakeGemini.next(() => ({ drop: true }));
    err = await embedTexts(["a"]).catch((e) => e);
    expect(err).toBeInstanceOf(AiTemporaryError);
    expect(err.message).not.toMatch(/127\.0\.0\.1/);
  });
});

// ---------- worker and versioning ----------

const versions = async (docId: string) => (await pool.query("SELECT * FROM document_versions WHERE document_id=$1 ORDER BY n", [docId])).rows;
const ver = async (docId: string, n: number) => (await versions(docId)).find((v) => v.n === n);
const rowsOf = async (versionId: string) =>
  (await pool.query("SELECT id, chunk_index, content, embedding::text AS emb FROM chunks WHERE version_id=$1 ORDER BY chunk_index", [versionId])).rows;
const firstValues = (emb: string) => emb.slice(1, -1).split(",").slice(0, 5).map(Number);

async function processed(u: TestUser, content: Buffer | string, name: string) {
  const res = await upload(u, content, name).expect(201);
  await processAvailableJobs({ userId: u.id });
  return res.body.document.id as string;
}
const threePages = () => makePdf(["alpha page one", "bravo page two", "charlie page three"]);

describe("worker integration", () => {
  it("embeds every chunk, stores each vector against its own chunk and sets the marker", async () => {
    const u = await newUser();
    const id = await processed(u, threePages(), "p.pdf");
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true, chunk_count: 3, chunks_complete_at: expect.any(Date), embeddings_complete_at: expect.any(Date) });
    const rows = await rowsOf(v.id);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.emb).not.toBeNull();
      expect(r.emb.slice(1, -1).split(",")).toHaveLength(DIMS);
      const want = vectorForChunk(r.content).slice(0, 5);
      firstValues(r.emb).forEach((x, i) => expect(x).toBeCloseTo(want[i], 5));
      expect(r.content.startsWith("title:")).toBe(false); // the prefix never reaches the stored text
    }
    expect(rows.map((r) => r.chunk_index)).toEqual([0, 1, 2]);
    expect(fakeGemini.requests).toHaveLength(1);
    expect(fakeGemini.inputs()).toEqual(rows.map((r) => docText(r.content)));
  });

  it("completes a zero-chunk (scanned) PDF with both markers and no Gemini request, even without a key", async () => {
    config.geminiApiKey = "";
    const u = await newUser();
    const id = await processed(u, makePdf(["", ""]), "scan.pdf");
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true, chunk_count: 0, chunks_complete_at: expect.any(Date), embeddings_complete_at: expect.any(Date) });
    expect(v.warning).toMatch(/scanned|No selectable text/i);
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("fails the version with a clear message when AI is not configured, and never marks it complete", async () => {
    config.geminiApiKey = "";
    const u = await newUser();
    const id = await processed(u, threePages(), "p.pdf");
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "failed", is_active: false, chunks_complete_at: null, embeddings_complete_at: null, chunk_count: null });
    expect(v.error).toMatch(/AI is not configured/);
    expect(await rowsOf(v.id)).toHaveLength(0);
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("a failed embedding leaves the old active version, its chunks and embeddings untouched", async () => {
    const u = await newUser();
    const id = await processed(u, threePages(), "p.pdf");
    const v1 = await ver(id, 1);
    const before = await rowsOf(v1.id);
    const requestsBefore = fakeGemini.requests.length;

    fakeGemini.next(reply(401, "UNAUTHENTICATED"));
    await uploadVersion(u, id, threePages(), "p2.pdf").expect(201);
    quiet();
    await processAvailableJobs({ userId: u.id });

    const v2 = await ver(id, 2);
    expect(v2).toMatchObject({ status: "failed", is_active: false, chunks_complete_at: null, embeddings_complete_at: null });
    expect(v2.error).toMatch(/rejected the server's credentials/);
    expect(v2.error).not.toContain("SECRET-PROVIDER-DETAIL");
    expect(await rowsOf(v2.id)).toHaveLength(0);
    expect(await ver(id, 1)).toMatchObject({ status: "ready", is_active: true, embeddings_complete_at: v1.embeddings_complete_at });
    expect(await rowsOf(v1.id)).toEqual(before);
    expect(fakeGemini.requests.length).toBe(requestsBefore + 1);
  });

  it("retries a temporary embedding failure later without duplicate chunks or corrupt vectors", async () => {
    noRetries();
    quiet();
    const u = await newUser();
    const id = await processed(u, "first version text", "r.txt");
    const v1 = await ver(id, 1);
    const before = await rowsOf(v1.id);

    fakeGemini.next(reply(503, "UNAVAILABLE"), 3); // all 3 tries of the batch fail, so the job is retried later
    await uploadVersion(u, id, "second version text", "r.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    let v2 = await ver(id, 2);
    expect(v2).toMatchObject({ status: "uploaded", is_active: false, chunks_complete_at: null, embeddings_complete_at: null, attempts: 1 });
    expect(await rowsOf(v2.id)).toHaveLength(0);
    expect(await ver(id, 1)).toMatchObject({ is_active: true });

    await pool.query("UPDATE document_versions SET next_attempt_at = now() WHERE id=$1", [v2.id]);
    await processAvailableJobs({ userId: u.id });
    v2 = await ver(id, 2);
    expect(v2).toMatchObject({ status: "ready", is_active: true, chunk_count: 1, embeddings_complete_at: expect.any(Date), attempts: 2 });
    const rows = await rowsOf(v2.id);
    expect(rows).toHaveLength(1);
    firstValues(rows[0].emb).forEach((x, i) => expect(x).toBeCloseTo(vectorForChunk("second version text").slice(0, 5)[i], 5));
    expect(await rowsOf(v1.id)).toEqual(before); // superseded, not modified
  });

  it("gives up with a clear failure after the maximum attempts and keeps the old version", async () => {
    noRetries();
    quiet();
    const u = await newUser();
    const id = await processed(u, "first version text", "r.txt");
    await uploadVersion(u, id, "second version text", "r.txt").expect(201);
    for (let i = 0; i < config.maxJobAttempts; i++) {
      fakeGemini.next(reply(503, "UNAVAILABLE"), 3);
      await pool.query("UPDATE document_versions SET next_attempt_at = now() WHERE document_id=$1 AND n=2", [id]);
      await processAvailableJobs({ userId: u.id });
    }
    expect(await ver(id, 2)).toMatchObject({ status: "failed", embeddings_complete_at: null, chunks_complete_at: null });
    expect(await ver(id, 1)).toMatchObject({ status: "ready", is_active: true });
  });

  it("a stale worker neither embeds nor writes anything once its lease is gone", async () => {
    const u = await newUser();
    const id = await processed(u, "first version text", "r.txt");
    await uploadVersion(u, id, "second version text", "r.txt").expect(201);
    const stale = (await claimNextJob({ userId: u.id }))!;
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 minute' WHERE id=$1", [stale.id]);
    const current = (await claimNextJob({ userId: u.id }))!;
    const before = fakeGemini.requests.length;

    await runJob(stale); // pre-check: lease is gone, so no Gemini request is made
    expect(fakeGemini.requests.length).toBe(before);
    expect(await rowsOf(stale.id)).toHaveLength(0);

    const vec = vectorFor("x");
    const chunk = { index: 0, type: "text" as const, content: "x", pageStart: null, pageEnd: null, sectionPath: null, overlapChars: 0, embedding: vec };
    expect(await completeJob(stale, { pageCount: null, warning: null, chunks: [chunk] })).toBe(false); // lease check in the transaction
    expect(await rowsOf(stale.id)).toHaveLength(0);
    expect(await ver(id, 2)).toMatchObject({ status: "processing", embeddings_complete_at: null });

    expect(await completeJob(current, { pageCount: null, warning: null, chunks: [chunk] })).toBe(true);
    expect(await ver(id, 2)).toMatchObject({ is_active: true, embeddings_complete_at: expect.any(Date) });
  });

  it("refuses to complete or activate a version whose chunks are not all embedded", async () => {
    const u = await newUser();
    const id = await processed(u, "first version text", "r.txt");
    const v1 = await ver(id, 1);
    await uploadVersion(u, id, "second version text", "r.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!;
    const base = { index: 0, type: "text" as const, content: "x", pageStart: null, pageEnd: null, sectionPath: null, overlapChars: 0 };
    const good = { ...base, embedding: vectorFor("x") };
    const bads = [
      [{ ...base }],
      [{ ...base, embedding: vectorFor("x").slice(0, 10) }],
      [{ ...base, embedding: vectorFor("x").map((n, i) => (i === 3 ? NaN : n)) }],
      [good, { ...base, index: 1 }],
    ];
    for (const chunks of bads) {
      await expect(completeJob(job, { pageCount: null, warning: null, chunks })).rejects.toThrow(/valid embedding/);
      expect(await ver(id, 2)).toMatchObject({ status: "processing", is_active: false, chunks_complete_at: null, embeddings_complete_at: null });
      expect(await rowsOf(job.id)).toHaveLength(0);
      expect(await ver(id, 1)).toMatchObject({ is_active: true, embeddings_complete_at: v1.embeddings_complete_at });
    }
  });

  it("replaces chunks left by an earlier attempt that never finished embedding", async () => {
    const u = await newUser();
    const id = await processed(u, "first version text", "r.txt");
    await uploadVersion(u, id, "second version text", "r.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!;
    await pool.query(`INSERT INTO chunks (user_id, document_id, version_id, chunk_index, type, content) VALUES ($1,$2,$3,0,'text','old')`, [u.id, id, job.id]);
    await pool.query("UPDATE document_versions SET chunks_complete_at=now(), chunk_count=1 WHERE id=$1", [job.id]); // chunked but never embedded
    const chunk = { index: 0, type: "text" as const, content: "new", pageStart: null, pageEnd: null, sectionPath: null, overlapChars: 0, embedding: vectorFor("new") };
    expect(await completeJob(job, { pageCount: null, warning: null, chunks: [chunk] })).toBe(true);
    const rows = await rowsOf(job.id);
    expect(rows.map((r) => r.content)).toEqual(["new"]);
    expect(rows[0].emb).not.toBeNull();
    expect(await ver(id, 2)).toMatchObject({ is_active: true, embeddings_complete_at: expect.any(Date) });
  });

  it("the database refuses an embeddings marker without the chunks marker", async () => {
    const u = await newUser();
    const id = await processed(u, "text", "r.txt");
    const v = await ver(id, 1);
    await expect(pool.query("UPDATE document_versions SET chunks_complete_at=NULL, chunk_count=NULL WHERE id=$1", [v.id])).rejects.toThrow();
  });
});

describe("embedding backfill", () => {
  async function legacy(u: TestUser, content: string) {
    const id = await processed(u, content, "l.txt");
    const v = await ver(id, 1);
    await pool.query("UPDATE chunks SET embedding=NULL WHERE version_id=$1", [v.id]);
    await pool.query("UPDATE document_versions SET embeddings_complete_at=NULL WHERE id=$1", [v.id]);
    fakeGemini.reset();
    return { id, v };
  }

  it("embeds existing chunks of an active version, touches nothing else and is safe to repeat", async () => {
    const u = await newUser();
    const { id, v } = await legacy(u, "legacy text");
    const before = (await pool.query("SELECT id, content, chunk_index FROM chunks WHERE version_id=$1", [v.id])).rows;
    const vBefore = await ver(id, 1);

    expect(await backfillEmbeddings({ userId: u.id })).toMatchObject({ scanned: 1, filled: 1, skipped: [] });
    const after = await ver(id, 1);
    expect(after).toMatchObject({ embeddings_complete_at: expect.any(Date), is_active: true, status: "ready" });
    expect({ ...after, embeddings_complete_at: null }).toEqual({ ...vBefore, embeddings_complete_at: null });
    expect((await pool.query("SELECT id, content, chunk_index FROM chunks WHERE version_id=$1", [v.id])).rows).toEqual(before);
    expect((await rowsOf(v.id))[0].emb).not.toBeNull();

    const n = fakeGemini.requests.length;
    expect(await backfillEmbeddings({ userId: u.id })).toMatchObject({ scanned: 0, filled: 0 });
    expect(fakeGemini.requests.length).toBe(n);
  });

  it("marks zero-chunk versions without any request, and leaves a version unmarked when embedding fails", async () => {
    const u = await newUser();
    const empty = await legacy(u, "   \n  "); // no text at all
    expect(empty.v.chunk_count).toBe(0);
    expect(await backfillEmbeddings({ userId: u.id })).toMatchObject({ filled: 1 });
    expect(fakeGemini.requests).toHaveLength(0);

    const u2 = await newUser();
    const { id, v } = await legacy(u2, "needs embedding");
    noRetries();
    fakeGemini.next(reply(503, "UNAVAILABLE"));
    const r = await backfillEmbeddings({ userId: u2.id });
    expect(r.filled).toBe(0);
    expect(r.skipped).toHaveLength(1);
    expect(await ver(id, 1)).toMatchObject({ embeddings_complete_at: null, is_active: true });
    expect((await rowsOf(v.id))[0].emb).toBeNull();
  });

  it("--reembed replaces vectors from another model atomically, keeps text and activation, and is repeatable", async () => {
    const u = await newUser();
    const id = await processed(u, threePages(), "p.pdf");
    const v = await ver(id, 1);
    const stale = vectorFor("vector from the old provider");
    await pool.query("UPDATE chunks SET embedding=$2::vector(1536) WHERE version_id=$1", [v.id, `[${stale.join(",")}]`]);
    const textBefore = (await pool.query("SELECT id, content, chunk_index, page_start FROM chunks WHERE version_id=$1 ORDER BY chunk_index", [v.id])).rows;
    fakeGemini.reset();

    // A normal run does not touch a version that is already marked complete.
    expect(await backfillEmbeddings({ userId: u.id })).toMatchObject({ scanned: 0 });
    expect(fakeGemini.requests).toHaveLength(0);

    // A failed re-embed changes nothing.
    noRetries();
    fakeGemini.next(reply(503, "UNAVAILABLE"));
    const failed = await backfillEmbeddings({ userId: u.id, reembed: true });
    expect(failed).toMatchObject({ scanned: 1, filled: 0 });
    for (const r of await rowsOf(v.id)) firstValues(r.emb).forEach((x, i) => expect(x).toBeCloseTo(stale.slice(0, 5)[i], 5));

    Object.assign(config, original, { uploadDir: dir });
    expect(await backfillEmbeddings({ userId: u.id, reembed: true })).toMatchObject({ scanned: 1, filled: 1, skipped: [] });
    for (const r of await rowsOf(v.id)) {
      const want = vectorForChunk(r.content).slice(0, 5);
      firstValues(r.emb).forEach((x, i) => expect(x).toBeCloseTo(want[i], 5));
    }
    expect((await pool.query("SELECT id, content, chunk_index, page_start FROM chunks WHERE version_id=$1 ORDER BY chunk_index", [v.id])).rows).toEqual(textBefore);
    expect(await ver(id, 1)).toMatchObject({ status: "ready", is_active: true, embeddings_complete_at: expect.any(Date) });

    expect(await backfillEmbeddings({ userId: u.id, reembed: true })).toMatchObject({ scanned: 1, filled: 1 }); // repeat-safe
    expect((await rowsOf(v.id)).length).toBe(3);
  });
});
