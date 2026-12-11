import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { CONSENT_VERSION } from "../ai/consent.js";
import { processAvailableJobs } from "../worker/queue.js";
import { makePdf } from "./fixtures.js";
import { errorBody, fakeGemini, queryText, vectorFor, vectorForChunk } from "./fakeGemini.js";
import request from "supertest";
import { app, del, dropTestUsers, newUser, ORIGIN, upload, uploadVersion, useTempUploadDir, type TestUser } from "./helpers.js";

let dir: string;
const original = { ...config };
beforeAll(() => {
  dir = useTempUploadDir();
});
afterEach(() => {
  Object.assign(config, original, { uploadDir: dir });
});
afterAll(async () => {
  await dropTestUsers();
  fs.rmSync(dir, { recursive: true, force: true });
  await pool.end();
});

const post = (u: TestUser, path: string, body?: unknown) =>
  u.agent.post(path).set("Origin", ORIGIN()).set("X-Requested-With", "docuchat").send(body as object);
const search = (u: TestUser, body: unknown) => post(u, "/ai/search", body);

async function consenting() {
  const u = await newUser();
  await post(u, "/ai/consent", { version: CONSENT_VERSION }).expect(200);
  return u;
}
async function processed(u: TestUser, content: Buffer | string, name: string) {
  const res = await upload(u, content, name).expect(201);
  await processAvailableJobs({ userId: u.id });
  return res.body.document.id as string;
}
/** Makes the fake return exactly the stored vector of `content` for the next question, so that passage is the closest in meaning. */
const questionMeans = (content: string) =>
  fakeGemini.next(() => ({ body: { embeddings: [{ values: vectorForChunk(content) }] } }));
const PAGES = ["alpha page one", "bravo page two", "charlie page three"];
const threePages = () => makePdf(PAGES);
const chunkRows = async (docId: string) =>
  (await pool.query("SELECT id, chunk_index, content, page_start, page_end, section_path FROM chunks WHERE document_id=$1 ORDER BY chunk_index", [docId])).rows;

describe("privacy consent", () => {
  it("requires login and starts unaccepted, with the disclosure naming Google and the free-tier data use", async () => {
    await request(app).get("/ai/consent").expect(401);
    const u = await newUser();
    const res = await u.agent.get("/ai/consent").expect(200);
    expect(res.body.accepted).toBe(false);
    expect(res.body.acceptedAt).toBeNull();
    const text = JSON.stringify(res.body.disclosure);
    expect(text).toMatch(/Google/);
    expect(text).toMatch(/free tier/i);
    expect(text).toMatch(/improve its products/i);
    expect(text).toMatch(/questions/i);
    expect(text).toMatch(/excerpts/i);
  });

  it("sends nothing to Gemini until the user has accepted, then persists the acceptance for that user only", async () => {
    const a = await newUser();
    const b = await newUser();
    const id = await processed(a, "Refunds are paid within 14 days.", "policy.txt");
    const blocked = await search(a, { query: "refund period", documentId: id }).expect(403);
    expect(blocked.body.code).toBe("consent_required");
    expect(fakeGemini.requests.filter((r) => r.texts.some((t) => t.startsWith("task:")))).toHaveLength(0);

    await post(a, "/ai/consent", { version: CONSENT_VERSION }).expect(200);
    const state = (await a.agent.get("/ai/consent").expect(200)).body;
    expect(state.accepted).toBe(true);
    expect(new Date(state.acceptedAt).getTime()).toBeGreaterThan(0);
    await search(a, { query: "refund period" }).expect(200);

    expect((await b.agent.get("/ai/consent").expect(200)).body.accepted).toBe(false);
    await search(b, { query: "refund period" }).expect(403);
  });

  it("rejects consent to an outdated or invalid disclosure version and an old acceptance stops counting", async () => {
    const u = await newUser();
    for (const version of [CONSENT_VERSION + 1, 0, "1", null, undefined]) {
      await post(u, "/ai/consent", { version }).expect(409);
    }
    expect((await u.agent.get("/ai/consent")).body.accepted).toBe(false);
    await post(u, "/ai/consent", { version: CONSENT_VERSION }).expect(200);
    await pool.query("UPDATE users SET ai_consent_version = $2 WHERE id = $1", [u.id, CONSENT_VERSION - 1 || 99]);
    expect((await u.agent.get("/ai/consent")).body.accepted).toBe(false);
    await search(u, { query: "anything" }).expect(403);
  });

  it("applies the CSRF guard to consent and search", async () => {
    const u = await newUser();
    await u.agent.post("/ai/consent").send({ version: CONSENT_VERSION }).expect(403);
    await u.agent.post("/ai/search").send({ query: "x" }).expect(403);
  });
});

describe("input validation", () => {
  it("requires authentication", async () => {
    await request(app).post("/ai/search").set("Origin", ORIGIN()).set("X-Requested-With", "docuchat").send({ query: "x" }).expect(401);
  });

  it("rejects malformed requests with a 400 and never calls Gemini", async () => {
    const u = await consenting();
    const bad: unknown[] = [
      {},
      { query: "" },
      { query: "   " },
      { query: 42 },
      { query: "x".repeat(1001) },
      { query: "ok", documentId: "not-a-uuid" },
      { query: "ok", limit: 0 },
      { query: "ok", limit: 21 },
      { query: "ok", limit: 1.5 },
      { query: "ok", userId: "someone-else" },
      [],
    ];
    for (const body of bad) {
      const res = await search(u, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.code).toBe("invalid_request");
    }
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("handles quotes, operators and SQL-looking text as plain words", async () => {
    const u = await consenting();
    await processed(u, "The notice period is thirty days.", "n.txt");
    for (const q of [`'; DROP TABLE chunks; --`, `notice & !period | (days) <-> :*`, `"unterminated quote`, "!!!", "æ—¥æœ¬èªžã®è³ªå•", "a".repeat(1000)]) {
      const res = await search(u, { query: q });
      expect(res.status, q).toBe(200);
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM chunks WHERE user_id=$1", [u.id])).rows[0].n).toBeGreaterThan(0);
  });

  it("limits how many searches one user can make per minute", async () => {
    const u = await consenting();
    for (let i = 0; i < 30; i++) await search(u, { query: "q" }).expect(200);
    const res = await search(u, { query: "q" }).expect(429);
    expect(res.body.code).toBe("rate_limited");
  });
});

describe("query embedding", () => {
  it("embeds the question once with the shared query format, the configured model and 1536 dimensions", async () => {
    const u = await consenting();
    await processed(u, threePages(), "p.pdf");
    fakeGemini.reset();
    await search(u, { query: "  What is bravo?  " }).expect(200);
    expect(fakeGemini.requests).toHaveLength(1);
    const r = fakeGemini.requests[0];
    expect(r.path).toContain("gemini-embedding-2:batchEmbedContents");
    expect(r.key).toBe("test-key-not-real");
    expect(r.texts).toEqual([queryText("What is bravo?")]);
    expect(r.body.requests[0].outputDimensionality).toBe(1536);
  });

  it("does not send the question to Gemini when there is nothing searchable", async () => {
    const u = await consenting();
    const empty = await search(u, { query: "anything" }).expect(200);
    expect(empty.body).toEqual({ status: "no_searchable_content", results: [] });
    // A document that is still waiting for the worker is not searchable either.
    await upload(u, "pending text", "pending.txt").expect(201);
    expect((await search(u, { query: "pending" }).expect(200)).body.status).toBe("no_searchable_content");
    expect(fakeGemini.requests).toHaveLength(0);
  });
});

describe("ranking and source metadata", () => {
  it("returns the passage closest in meaning first, with its exact page, version and text", async () => {
    const u = await consenting();
    const id = await processed(u, threePages(), "report.pdf");
    const rows = await chunkRows(id);
    questionMeans(rows[1].content);
    const res = await search(u, { query: "something that shares no words" }).expect(200);
    expect(res.body.status).toBe("ok");
    const top = res.body.results[0];
    expect(top).toMatchObject({
      chunkId: rows[1].id,
      documentId: id,
      documentName: "report.pdf",
      version: 1,
      chunkIndex: 1,
      type: "text",
      pageStart: 2,
      pageEnd: 2,
      sectionPath: rows[1].section_path,
      text: rows[1].content,
    });
    expect(top.similarity).toBeGreaterThan(0.999);
    expect(top.matchedBy).toContain("vector");
    expect(res.body.results.map((r: any) => r.chunkIndex)[0]).toBe(1);
    // Every field a later citation needs is present, and nothing internal leaks.
    const json = JSON.stringify(res.body);
    expect(json).not.toMatch(/embedding|test-key-not-real|user_id|storage/i);
    expect(Object.keys(top).sort()).toEqual(
      ["chunkId", "chunkIndex", "documentId", "documentName", "matchedBy", "pageEnd", "pageStart", "score", "sectionPath", "similarity", "text", "type", "version"].sort(),
    );
  });

  it("finds an exact keyword even when the meaning vector points elsewhere, and ranks it first", async () => {
    const u = await consenting();
    const id = await processed(u, threePages(), "report.pdf");
    const rows = await chunkRows(id);
    questionMeans(rows[0].content); // meaning says page 1, the word says page 3
    const res = await search(u, { query: "charlie" }).expect(200);
    const byIndex = res.body.results.map((r: any) => r.chunkIndex);
    expect(byIndex).toContain(0);
    expect(byIndex).toContain(2);
    const kw = res.body.results.find((r: any) => r.chunkIndex === 2);
    expect(kw.matchedBy).toContain("keyword");
    expect(kw.pageStart).toBe(3);
    expect(res.body.results.find((r: any) => r.chunkIndex === 0).matchedBy).toEqual(["vector"]);
  });

  it("keeps natural-language questions matching on their content words", async () => {
    const u = await consenting();
    await processed(u, "Employees receive twenty vacation days per year.\n\nThe office is closed on public holidays.", "hr.txt");
    const res = await search(u, { query: "How many vacation days do employees get?" }).expect(200);
    expect(res.body.results[0].matchedBy).toContain("keyword");
    expect(res.body.results[0].text).toContain("vacation");
  });

  it("does not invent page numbers for text files", async () => {
    const u = await consenting();
    const id = await processed(u, "Plain text policy about parking permits.", "parking.txt");
    const res = await search(u, { query: "parking permits", documentId: id }).expect(200);
    expect(res.body.results[0]).toMatchObject({ documentName: "parking.txt", pageStart: null, pageEnd: null, version: 1 });
  });

  it("respects the limit and returns a stable order", async () => {
    const u = await consenting();
    await processed(u, threePages(), "report.pdf");
    const a = await search(u, { query: "page", limit: 2 }).expect(200);
    const b = await search(u, { query: "page", limit: 2 }).expect(200);
    expect(a.body.results).toHaveLength(2);
    expect(a.body.results.map((r: any) => r.chunkId)).toEqual(b.body.results.map((r: any) => r.chunkId));
    expect(a.body.results[0].score).toBeGreaterThanOrEqual(a.body.results[1].score);
  });
});

describe("weak matches", () => {
  it("drops passages found only by meaning when similarity is not above the configured minimum, but keeps keyword matches", async () => {
    const u = await consenting();
    const id = await processed(u, threePages(), "report.pdf");
    config.retrievalMinSimilarity = 0.5;
    const none = await search(u, { query: "completely unrelated zebra question" }).expect(200);
    expect(none.body).toEqual({ status: "no_matches", results: [] });

    const kwOnly = await search(u, { query: "charlie" }).expect(200);
    expect(kwOnly.body.results.map((r: any) => r.chunkIndex)).toEqual([2]);

    questionMeans((await chunkRows(id))[1].content);
    const near = await search(u, { query: "zebra" }).expect(200);
    expect(near.body.results.map((r: any) => r.chunkIndex)).toEqual([1]);
  });

  it("by default only drops passages with no positive similarity", async () => {
    const u = await consenting();
    await processed(u, threePages(), "report.pdf");
    const res = await search(u, { query: "zebra" }).expect(200);
    for (const r of res.body.results) expect(r.similarity).toBeGreaterThan(0);
  });
});

describe("user and document isolation", () => {
  it("never returns another user's passages, even for the same words or a guessed document id", async () => {
    const a = await consenting();
    const b = await consenting();
    const aId = await processed(a, "The secretword clause belongs to Alice only.", "alice.txt");
    const bId = await processed(b, "The secretword clause belongs to Bob only.", "bob.txt");

    const resB = await search(b, { query: "secretword clause" }).expect(200);
    expect(resB.body.results.length).toBeGreaterThan(0);
    for (const r of resB.body.results) {
      expect(r.documentId).toBe(bId);
      expect(r.text).not.toContain("Alice");
    }
    // The vector path must be isolated too: ask for exactly Alice's chunk by meaning.
    questionMeans((await chunkRows(aId))[0].content);
    const viaVector = await search(b, { query: "unrelated" }).expect(200);
    expect(JSON.stringify(viaVector.body)).not.toContain("Alice");

    fakeGemini.reset();
    const probe = await search(b, { query: "secretword", documentId: aId }).expect(404);
    const missing = await search(b, { query: "secretword", documentId: "00000000-0000-4000-8000-000000000000" }).expect(404);
    expect(probe.body).toEqual(missing.body);
    expect(probe.body.code).toBe("document_not_found");
    expect(fakeGemini.requests).toHaveLength(0);
  });

  it("restricts results to the selected document, and searches all of the user's documents otherwise", async () => {
    const u = await consenting();
    const one = await processed(u, "The warranty lasts two years.", "warranty.txt");
    const two = await processed(u, "The warranty claim form is available online.", "claims.txt");
    const scoped = await search(u, { query: "warranty", documentId: one }).expect(200);
    expect(new Set(scoped.body.results.map((r: any) => r.documentId))).toEqual(new Set([one]));
    const all = await search(u, { query: "warranty" }).expect(200);
    expect(new Set(all.body.results.map((r: any) => r.documentId))).toEqual(new Set([one, two]));
  });
});

describe("versions and completion markers", () => {
  it("searches only the active version; a new version becomes searchable only once it is processed", async () => {
    const u = await consenting();
    const id = await processed(u, "Contract term: oldmarker applies for 12 months.", "contract.txt");
    expect((await search(u, { query: "oldmarker", documentId: id })).body.results[0]).toMatchObject({ version: 1 });

    await uploadVersion(u, id, "Contract term: newmarker applies for 24 months.", "contract.txt").expect(201);
    const during = await search(u, { query: "oldmarker newmarker", documentId: id }).expect(200);
    expect(during.body.results.map((r: any) => r.version)).toEqual([1]);

    await processAvailableJobs({ userId: u.id });
    const after = await search(u, { query: "oldmarker newmarker", documentId: id }).expect(200);
    expect(after.body.results.length).toBeGreaterThan(0);
    for (const r of after.body.results) {
      expect(r.version).toBe(2);
      expect(r.text).not.toContain("oldmarker");
    }
    const stillThere = (await pool.query("SELECT count(*)::int AS n FROM chunks WHERE document_id=$1", [id])).rows[0].n;
    expect(stillThere).toBeGreaterThanOrEqual(2); // the old version's chunks exist, they are just not eligible
  });

  it("ignores a version whose chunk or embedding marker is missing, and chunks without an embedding", async () => {
    const u = await consenting();
    const id = await processed(u, threePages(), "report.pdf");
    const run = async () => (await search(u, { query: "alpha bravo charlie", documentId: id }).expect(200)).body;
    expect((await run()).results).toHaveLength(3);

    await pool.query("UPDATE chunks SET embedding = NULL WHERE document_id = $1 AND chunk_index = 0", [id]);
    expect((await run()).results.map((r: any) => r.chunkIndex).sort()).toEqual([1, 2]);

    await pool.query("UPDATE document_versions SET embeddings_complete_at = NULL WHERE document_id = $1", [id]);
    expect((await run()).status).toBe("no_searchable_content");

    await pool.query("UPDATE document_versions SET chunks_complete_at = NULL, chunk_count = NULL WHERE document_id = $1", [id]);
    expect((await run()).status).toBe("no_searchable_content");
  });

  it("ignores an inactive version even when it is fully processed", async () => {
    const u = await consenting();
    const id = await processed(u, "Inactive version text with ghostword.", "g.txt");
    await pool.query("UPDATE document_versions SET is_active = false, status = 'superseded' WHERE document_id = $1", [id]);
    expect((await search(u, { query: "ghostword" }).expect(200)).body.status).toBe("no_searchable_content");
  });

  it("makes a document unavailable the moment its deletion is requested", async () => {
    const u = await consenting();
    const id = await processed(u, "Deletable text with vanishword.", "d.txt");
    expect((await search(u, { query: "vanishword" }).expect(200)).body.results.length).toBeGreaterThan(0);
    await del(u, id).expect(202);
    const after = await search(u, { query: "vanishword" }).expect(200);
    expect(after.body).toEqual({ status: "no_searchable_content", results: [] });
    await search(u, { query: "vanishword", documentId: id }).expect(404);

    // Even before the worker has cleaned anything up, a document marked as deleting is never returned.
    const id2 = await processed(u, "Second text with vanishword.", "d2.txt");
    await pool.query("UPDATE documents SET status = 'deleting', deleted_at = now() WHERE id = $1", [id2]);
    expect((await search(u, { query: "vanishword" }).expect(200)).body.status).toBe("no_searchable_content");
  });
});

describe("provider failures", () => {
  async function ready() {
    const u = await consenting();
    await processed(u, "Some searchable text about gaskets.", "g.txt");
    config.geminiMaxAttempts = 1;
    return u;
  }
  const noLeak = (body: unknown) => {
    const s = JSON.stringify(body);
    expect(s).not.toMatch(/SECRET-PROVIDER-DETAIL|test-key-not-real|127\.0\.0\.1|gemini-embedding/i);
  };

  it.each([
    [429, "RESOURCE_EXHAUSTED", 503, "ai_unavailable"],
    [500, "INTERNAL", 503, "ai_unavailable"],
    [503, "UNAVAILABLE", 503, "ai_unavailable"],
    [401, "UNAUTHENTICATED", 502, "ai_error"],
    [404, "NOT_FOUND", 502, "ai_error"],
  ])("maps a %i from Gemini to a safe %i %s error", async (code, status, http, appCode) => {
    const u = await ready();
    fakeGemini.next(() => ({ status: code, body: errorBody(code, status) }));
    const res = await search(u, { query: "gaskets" });
    expect(res.status).toBe(http);
    expect(res.body.code).toBe(appCode);
    noLeak(res.body);
  });

  it("maps a network failure to a safe temporary error", async () => {
    const u = await ready();
    fakeGemini.next(() => ({ drop: true }));
    const res = await search(u, { query: "gaskets" }).expect(503);
    expect(res.body.code).toBe("ai_unavailable");
    noLeak(res.body);
  });

  it("reports a missing API key as not configured without contacting Gemini", async () => {
    const u = await ready();
    config.geminiApiKey = "";
    fakeGemini.reset();
    const res = await search(u, { query: "gaskets" }).expect(503);
    expect(res.body.code).toBe("ai_not_configured");
    expect(fakeGemini.requests).toHaveLength(0);
    noLeak(res.body);
  });

  it("rejects a response with the wrong vector size instead of searching with it", async () => {
    const u = await ready();
    fakeGemini.next(() => ({ body: { embeddings: [{ values: vectorFor("x", 768) }] } }));
    const res = await search(u, { query: "gaskets" }).expect(502);
    expect(res.body.code).toBe("ai_error");
  });
});
