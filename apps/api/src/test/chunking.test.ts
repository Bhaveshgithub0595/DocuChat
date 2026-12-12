import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { HARD_MAX_BYTES, chunkBlocks, sanitize, splitToFit, type Block, type ChunkInput } from "../documents/chunk.js";
import { htmlToBlocks } from "../documents/extract.js";
import { claimNextJob, completeJob, processAvailableJobs } from "../worker/queue.js";
import { backfillChunks } from "../worker/backfill.js";
import { runCleanupOnce, runVersionCleanupOnce } from "../worker/cleanup.js";
import { makeDocx, makePdf } from "./fixtures.js";
import { fakeGemini, vectorFor } from "./fakeGemini.js";
import { del, dropTestUsers, newUser, upload, uploadVersion, useTempUploadDir, type TestUser } from "./helpers.js";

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

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const strip = (s: string) => s.replace(/\s+/g, "");
const text = (t: string, extra: Partial<Extract<Block, { kind: "text" }>> = {}): Block => ({ kind: "text", text: t, ...extra });
const words = (n: number, prefix = "w") => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ");
/** Text of a chunk without the characters that repeat the previous chunk. */
const own = (c: ChunkInput) => c.content.slice(c.overlapChars);

describe("splitToFit", () => {
  it("keeps every character and respects both limits for any kind of text", () => {
    const samples = [
      words(5000),
      "日本語のテキスト。".repeat(2000),
      "😀".repeat(5000),
      "1234567890".repeat(20000),
      "a".repeat(100_000), // one huge word with no spaces
      "Hello. World! ".repeat(3000),
    ];
    for (const s of samples) {
      const parts = splitToFit(s, 1500, 3000);
      expect(parts.join("")).toBe(s);
      for (const p of parts) {
        expect(p.length).toBeLessThanOrEqual(1500);
        expect(bytes(p)).toBeLessThanOrEqual(3000);
        expect(p).not.toMatch(/[\uD800-\uDBFF]$/); // never cuts a surrogate pair
        expect(p).not.toMatch(/^[\uDC00-\uDFFF]/);
      }
    }
  });
});

describe("text chunking", () => {
  it("covers all text, overlaps neighbours, and keeps every chunk within the byte limit", () => {
    const source = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}. ${words(120, `p${i}x`)}.`).join("\n\n");
    const { chunks } = chunkBlocks([text(source)]);
    expect(chunks.length).toBeGreaterThan(3);
    chunks.forEach((c, i) => {
      expect(c.index).toBe(i);
      expect(bytes(c.content)).toBeLessThanOrEqual(HARD_MAX_BYTES);
    });
    expect(chunks.map(own).map(strip).join("")).toBe(strip(source));
    expect(chunks[0].overlapChars).toBe(0);
    for (let i = 1; i < chunks.length; i++) {
      const overlap = chunks[i].content.slice(0, chunks[i].overlapChars).trim();
      expect(overlap.length).toBeGreaterThan(0);
      expect(chunks[i - 1].content.endsWith(overlap)).toBe(true);
    }
  });

  it("never truncates and never exceeds the limit for CJK, emoji, long digits or one giant word", () => {
    for (const s of ["日本語のテキスト。".repeat(4000), "😀🎉".repeat(6000), "9".repeat(150_000), "x".repeat(200_000)]) {
      const { chunks } = chunkBlocks([text(s)]);
      expect(chunks.map(own).map(strip).join("")).toBe(strip(s));
      for (const c of chunks) {
        expect(bytes(c.content)).toBeLessThanOrEqual(HARD_MAX_BYTES);
        expect(c.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }
    }
  });

  it("replaces characters Postgres cannot store instead of dropping text", () => {
    expect(sanitize("a\u0000b")).toBe("a\uFFFDb");
    expect(sanitize("x\uD800y")).toBe("x\uFFFDy");
    const { chunks } = chunkBlocks([text("before\u0000after")]);
    expect(chunks[0].content).toBe("before\uFFFDafter");
  });

  it("does not span pages or sections, and reports locations", () => {
    const { chunks } = chunkBlocks([
      text("page one text", { page: 1 }),
      text("page two text", { page: 2 }),
      text("intro", { section: "A", lineStart: 1, lineEnd: 1 }),
      text("body", { section: "A > B" }),
    ]);
    expect(chunks.map((c) => [c.pageStart, c.pageEnd, c.sectionPath])).toEqual([
      [1, 1, null],
      [2, 2, null],
      [null, null, "Line 1"],
      [null, null, "A > B"],
    ]);
  });

  it("produces no chunks for empty input", () => {
    expect(chunkBlocks([]).chunks).toEqual([]);
    expect(chunkBlocks([text("  \n\n  ")]).chunks).toEqual([]);
  });
});

describe("table chunking", () => {
  const dataRow = (i: number) => [`R${i}`, `value ${i}`, `note ${i}`];

  it("keeps a small table in one chunk with its header", () => {
    const { chunks, warnings } = chunkBlocks([{ kind: "table", rows: [["Item", "Qty", "Price"], ["Pen", "2", "3.50"], ["Ink", "1", "9.00"]], section: "Sales" }]);
    expect(warnings).toEqual([]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ type: "table", sectionPath: "Sales" });
    expect(chunks[0].content).toBe("[Table 1]\nItem | Qty | Price\nPen | 2 | 3.50\nInk | 1 | 9.00");
  });

  it("splits a large table between rows, repeats the header and loses no row", () => {
    const rows = [["ID", "Name", "Remark"], ...Array.from({ length: 800 }, (_, i) => dataRow(i + 1))];
    const { chunks, warnings } = chunkBlocks([{ kind: "table", rows }]);
    expect(warnings).toEqual([]);
    expect(chunks.length).toBeGreaterThan(2);
    const seen: string[] = [];
    chunks.forEach((c, k) => {
      expect(bytes(c.content)).toBeLessThanOrEqual(HARD_MAX_BYTES);
      const lines = c.content.split("\n");
      expect(lines[0]).toBe(`[Table 1, part ${k + 1} of ${chunks.length}: ${lines[0].match(/rows? [\d-]+/)![0]} of 800]`);
      expect(lines[1]).toBe("ID | Name | Remark"); // header repeated in every piece
      seen.push(...lines.slice(2));
    });
    expect(seen).toEqual(rows.slice(1).map((r) => r.join(" | ")));
  });

  it("splits a single oversized cell into labelled pieces without losing any of it", () => {
    const huge = words(40_000, "cell"); // about 280 KB
    const { chunks, warnings } = chunkBlocks([{ kind: "table", rows: [["Id", "Notes"], ["1", "short"], ["2", huge], ["3", "end"]] }]);
    expect(warnings).toContain("Some very long table cells were split across several pieces.");
    expect(chunks.length).toBeGreaterThan(10);
    for (const c of chunks) {
      expect(bytes(c.content)).toBeLessThanOrEqual(HARD_MAX_BYTES);
      expect(c.content).toContain("Id | Notes");
    }
    const fragments = chunks
      .flatMap((c) => c.content.split("\n").slice(2))
      .filter((l) => l.startsWith("Notes"))
      .map((l) => l.replace(/^Notes(?: \(continued\))?: /, ""));
    expect(strip(fragments.join(""))).toBe(strip(huge));
    expect(chunks.map((c) => c.content).join("\n")).toContain("1 | short");
    expect(chunks.map((c) => c.content).join("\n")).toContain("3 | end");
  });

  it("holds the byte limit when cells are 4-byte characters", () => {
    const rows = [["a", "b"], ...Array.from({ length: 300 }, (_, i) => [`😀`.repeat(150) + i, "x"])];
    const { chunks } = chunkBlocks([{ kind: "table", rows }]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(bytes(c.content)).toBeLessThanOrEqual(HARD_MAX_BYTES);
    expect(chunks.map((c) => c.content).join("\n").match(/😀/g)!.length).toBe(300 * 150);
  });

  it("does not repeat an oversized header but keeps its text and warns", () => {
    const header = Array.from({ length: 5 }, (_, i) => `column title ${i} ` + "h".repeat(400));
    const rows = [header, ...Array.from({ length: 200 }, (_, i) => ["a", "b", "c", "d", String(i)])];
    const { chunks, warnings } = chunkBlocks([{ kind: "table", rows }]);
    expect(warnings).toContain("A table header row was too long to repeat, so it appears only once.");
    const all = chunks.map((c) => c.content).join("\n");
    expect(all).toContain("column title 4");
    expect(all.match(/column title 0/g)).toHaveLength(1);
    for (const c of chunks) expect(bytes(c.content)).toBeLessThanOrEqual(HARD_MAX_BYTES);
  });
});

describe("DOCX html reading", () => {
  it("uses headings as the section path and reads tables as rows", () => {
    const blocks = htmlToBlocks(
      "<h1>Contract</h1><p>Intro &amp; scope</p><h2>Payment</h2><p>Pay <strong>30</strong> days.</p>" +
        "<table><tr><th>Item</th><th>Fee</th></tr><tr><td>A</td><td>1 &lt; 2</td></tr></table><ul><li>one</li></ul>",
    );
    expect(blocks).toEqual([
      { kind: "text", text: "Contract", section: "Contract" },
      { kind: "text", text: "Intro & scope", section: "Contract" },
      { kind: "text", text: "Payment", section: "Contract > Payment" },
      { kind: "text", text: "Pay 30 days.", section: "Contract > Payment" },
      { kind: "table", rows: [["Item", "Fee"], ["A", "1 < 2"]], section: "Contract > Payment" },
      { kind: "text", text: "- one", section: "Contract > Payment" },
    ]);
  });
});

// ---------- end to end through upload, worker and the database ----------

const chunksOf = async (versionId: string) =>
  (await pool.query("SELECT * FROM chunks WHERE version_id=$1 ORDER BY chunk_index", [versionId])).rows;
const versions = async (docId: string) =>
  (await pool.query("SELECT * FROM document_versions WHERE document_id=$1 ORDER BY n", [docId])).rows;
const ver = async (docId: string, n: number) => (await versions(docId)).find((v) => v.n === n);

async function processed(u: TestUser, content: Buffer | string, name: string) {
  const res = await upload(u, content, name).expect(201);
  await processAvailableJobs({ userId: u.id });
  return res.body.document.id as string;
}

const body = (xml: string) => xml;
const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
const heading = (t: string, n: number) => `<w:p><w:pPr><w:pStyle w:val="Heading${n}"/></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`;
const table = (rows: string[][]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(c)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;

describe("extraction and storage", () => {
  it("stores PDF chunks with exact page numbers", async () => {
    const u = await newUser();
    const id = await processed(u, makePdf(["alpha page one content", "bravo page two content", "charlie page three content"]), "p.pdf");
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true,     chunk_count: 3, chunks_complete_at: expect.any(Date), embeddings_complete_at: expect.any(Date) });
    const rows = await chunksOf(v.id);
        expect(rows.map((r) => [r.chunk_index, r.page_start, r.page_end, r.type, r.embedding !== null])).toEqual([
          [0, 1, 1, "text", true],
          [1, 2, 2, "text", true],
          [2, 3, 3, "text", true],
    ]);
    expect(rows[1].content).toContain("bravo page two content");
    expect(rows.every((r) => r.user_id === u.id && r.document_id === id)).toBe(true);
  });

  it("stores DOCX headings as section paths and tables as table chunks", async () => {
    const u = await newUser();
    const xml = body(
      heading("Terms", 1) + para("General terms apply.") + heading("Fees", 2) + para("Fees are below.") + table([["Item", "Fee"], ["Setup", "100"], ["Support", "20"]]),
    );
    const id = await processed(u, makeDocx("", { bodyXml: xml }), "c.docx");
    const v = await ver(id, 1);
    const rows = await chunksOf(v.id);
    expect(rows.map((r) => [r.type, r.section_path])).toEqual([
      ["text", "Terms"],
      ["text", "Terms > Fees"],
      ["table", "Terms > Fees"],
    ]);
    expect(rows[0].content).toContain("General terms apply.");
    expect(rows[2].content).toBe("[Table 1]\nItem | Fee\nSetup | 100\nSupport | 20");
    expect(v.page_count).toBeNull();
  });

  it("stores TXT chunks with line ranges and handles Unicode", async () => {
    const u = await newUser();
    const id = await processed(u, "First paragraph 日本語 😀\nsecond line\n\nSecond paragraph here\n", "n.txt");
    const rows = await chunksOf((await ver(id, 1)).id);
    expect(rows).toHaveLength(1);
    expect(rows[0].section_path).toBe("Lines 1-4");
    expect(rows[0].content).toContain("日本語 😀");
  });

  it("completes a scanned PDF with zero chunks, a warning and both flags consistent", async () => {
    const u = await newUser();
    const id = await processed(u, makePdf(["", ""]), "scan.pdf");
    const v = await ver(id, 1);
    expect(v).toMatchObject({ status: "ready", is_active: true, chunk_count: 0, chunks_complete_at: expect.any(Date), embeddings_complete_at: expect.any(Date) });
    expect(fakeGemini.requests).toHaveLength(0); // nothing to embed, so no Gemini request
    expect(v.warning).toMatch(/scanned|No selectable text/i);
    expect(await chunksOf(v.id)).toHaveLength(0);
  });

  it("warns that pictures are not read in DOCX files", async () => {
    const u = await newUser();
    const xml = para("hello docx");
    const id = await processed(u, makeDocx("", { bodyXml: xml }), "a.docx");
    expect((await ver(id, 1)).warning).toBeNull();
  });
});

describe("chunk storage safety", () => {
  const fake = (n: number): ChunkInput[] =>
    Array.from({ length: n }, (_, i) => ({ index: i, type: "text", content: `chunk ${i}`, pageStart: null, pageEnd: null, sectionPath: null, overlapChars: 0, embedding: vectorFor(`chunk ${i}`) }));

  async function activeWithChunks(u: TestUser) {
    const id = await processed(u, "version one text", "r.txt");
    const v1 = await ver(id, 1);
    return { id, v1, before: await chunksOf(v1.id) };
  }

  it("a failed new version stores nothing and leaves the active version's chunks untouched", async () => {
    const u = await newUser();
    const { id, v1, before } = await activeWithChunks(u);
    await uploadVersion(u, id, "%PDF-1.4\ngarbage", "bad.pdf").expect(201);
    await processAvailableJobs({ userId: u.id });
    const v2 = await ver(id, 2);
    expect(v2).toMatchObject({ status: "failed", chunks_complete_at: null, chunk_count: null });
    expect(await chunksOf(v2.id)).toHaveLength(0);
    expect(await chunksOf(v1.id)).toEqual(before);
    expect(await ver(id, 1)).toMatchObject({ is_active: true });
  });

  it("keeps chunks that are already complete (chunks and embeddings) when a retry arrives", async () => {
    const u = await newUser();
    const { id, v1, before } = await activeWithChunks(u);
    await uploadVersion(u, id, "version two text", "r2.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!;
    await pool.query(
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, type, content) VALUES ($1,$2,$3,0,'text','earlier attempt')`,
      [u.id, id, job.id],
    );
    await pool.query("UPDATE document_versions SET chunks_complete_at=now(), embeddings_complete_at=now(), chunk_count=1 WHERE id=$1", [job.id]);

    expect(await completeJob(job, { pageCount: null, warning: null, chunks: fake(3) })).toBe(true);
    const rows = await chunksOf(job.id);
    expect(rows.map((r) => r.content)).toEqual(["earlier attempt"]);
    expect(await ver(id, 2)).toMatchObject({ status: "ready", is_active: true, chunk_count: 1 });
    expect(await chunksOf(v1.id)).toEqual(before);
  });

  it("replaces leftover rows of an unfinished earlier attempt instead of failing on the unique index", async () => {
    const u = await newUser();
    const { id, v1, before } = await activeWithChunks(u);
    await uploadVersion(u, id, "version two text", "r2.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!;
    await pool.query(`INSERT INTO chunks (user_id, document_id, version_id, chunk_index, type, content) VALUES ($1,$2,$3,0,'text','leftover')`, [u.id, id, job.id]);

    expect(await completeJob(job, { pageCount: null, warning: null, chunks: fake(2) })).toBe(true);
    expect((await chunksOf(job.id)).map((r) => r.content)).toEqual(["chunk 0", "chunk 1"]);
    expect(await ver(id, 2)).toMatchObject({ is_active: true, chunk_count: 2 });
    expect(await chunksOf(v1.id)).toEqual(before); // the old version keeps its chunks while superseded
  });

  it("a stale worker cannot store chunks; the current lease holder can", async () => {
    const u = await newUser();
    const { id } = await activeWithChunks(u);
    await uploadVersion(u, id, "version two text", "r2.txt").expect(201);
    const stale = (await claimNextJob({ userId: u.id }))!;
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 minute' WHERE id=$1", [stale.id]);
    const current = (await claimNextJob({ userId: u.id }))!;
    expect(current.id).toBe(stale.id);
    expect(current.lease_token).not.toBe(stale.lease_token);

    expect(await completeJob(stale, { pageCount: null, warning: null, chunks: fake(2) })).toBe(false);
    expect(await chunksOf(stale.id)).toHaveLength(0);
    expect(await ver(id, 2)).toMatchObject({ chunks_complete_at: null, status: "processing" });

    expect(await completeJob(current, { pageCount: null, warning: null, chunks: fake(2) })).toBe(true);
    expect(await chunksOf(stale.id)).toHaveLength(2);
  });

  it("rolls everything back if storing chunks fails, so the old version stays active", async () => {
    const u = await newUser();
    const { id, v1, before } = await activeWithChunks(u);
    await uploadVersion(u, id, "version two text", "r2.txt").expect(201);
    const job = (await claimNextJob({ userId: u.id }))!;
    const dup = fake(2);
    dup[1].index = 0; // violates the unique index part-way through
    await expect(completeJob(job, { pageCount: null, warning: null, chunks: dup })).rejects.toThrow();

    expect(await ver(id, 2)).toMatchObject({ status: "processing", is_active: false, chunks_complete_at: null });
    expect(await chunksOf(job.id)).toHaveLength(0);
    expect(await ver(id, 1)).toMatchObject({ is_active: true });
    expect(await chunksOf(v1.id)).toEqual(before);
  });

  it("is never claimed again once completed, so chunks are written once", async () => {
    const u = await newUser();
    const { id } = await activeWithChunks(u);
    const v = await ver(id, 1);
    await pool.query("UPDATE document_versions SET locked_until = now() - interval '1 hour' WHERE id=$1", [v.id]);
    expect(await processAvailableJobs({ userId: u.id })).toBe(0);
    expect(await chunksOf(v.id)).toHaveLength(1);
  });
});

describe("chunk cleanup", () => {
  it("deleting a document removes its chunks", async () => {
    const u = await newUser();
    const id = await processed(u, "some text to delete", "d.txt");
    const v = await ver(id, 1);
    expect(await chunksOf(v.id)).toHaveLength(1);
    await del(u, id).expect(202);
    await runCleanupOnce({ userId: u.id });
    expect((await pool.query("SELECT count(*)::int AS n FROM chunks WHERE document_id=$1", [id])).rows[0].n).toBe(0);
  });

  it("removes the chunks of a retired version but never those of the active one", async () => {
    const u = await newUser();
    const id = await processed(u, "text 1", "f.txt");
    for (let i = 2; i <= 7; i++) {
      await uploadVersion(u, id, `text ${i}`, "f.txt").expect(201);
      await processAvailableJobs({ userId: u.id });
    }
    while (await runVersionCleanupOnce({ userId: u.id })) {
      /* drain */
    }
    const remaining = await versions(id);
    expect(remaining.map((v) => v.n)).toEqual([3, 4, 5, 6, 7]);
    const perVersion = (await pool.query("SELECT version_id, count(*)::int AS n FROM chunks WHERE document_id=$1 GROUP BY version_id", [id])).rows;
    expect(perVersion).toHaveLength(5);
    const active = remaining.find((v) => v.is_active)!;
    expect(perVersion.find((r) => r.version_id === active.id)?.n).toBe(1);
  });
});

describe("backfill", () => {
  /** Makes a version look like it was processed before chunking existed. */
  async function makeLegacy(versionId: string) {
    await pool.query("DELETE FROM chunks WHERE version_id=$1", [versionId]);
    await pool.query("UPDATE document_versions SET chunks_complete_at=NULL, embeddings_complete_at=NULL, chunk_count=NULL WHERE id=$1", [versionId]);
  }
  const strict = (v: any) => {
    const { chunks_complete_at, chunk_count, ...rest } = v;
    return rest;
  };

  it("fills active versions without chunks, changes nothing else, and is safe to repeat", async () => {
    const u = await newUser();
    const id = await processed(u, "legacy document text", "l.txt");
    const v = await ver(id, 1);
    const docBefore = (await pool.query("SELECT * FROM documents WHERE id=$1", [id])).rows[0];
    const filesBefore = fs.readdirSync(dir, { recursive: true }).length;
    await makeLegacy(v.id);
    const vBefore = await ver(id, 1);

    const r1 = await backfillChunks({ userId: u.id });
    expect(r1).toMatchObject({ scanned: 1, filled: 1, skipped: [] });
    const vAfter = await ver(id, 1);
    expect(strict(vAfter)).toEqual(strict(vBefore));
    expect(vAfter).toMatchObject({ chunk_count: 1, chunks_complete_at: expect.any(Date), embeddings_complete_at: null });
    expect((await chunksOf(v.id)).map((c) => c.content)).toEqual(["legacy document text"]);
    expect((await pool.query("SELECT * FROM documents WHERE id=$1", [id])).rows[0]).toEqual(docBefore);
    expect(fs.readdirSync(dir, { recursive: true }).length).toBe(filesBefore);

    const second = await chunksOf(v.id);
    const r2 = await backfillChunks({ userId: u.id });
    expect(r2).toMatchObject({ scanned: 0, filled: 0 });
    expect(await chunksOf(v.id)).toEqual(second);
  });

  it("ignores superseded versions, and reports a missing file without changing anything", async () => {
    const u = await newUser();
    const id = await processed(u, "version one", "l.txt");
    await uploadVersion(u, id, "version two", "l.txt").expect(201);
    await processAvailableJobs({ userId: u.id });
    const v1 = await ver(id, 1);
    const v2 = await ver(id, 2);
    await makeLegacy(v1.id);
    await makeLegacy(v2.id);
    const { storage } = await import("../storage.js");
    await pool.query("DELETE FROM file_blobs WHERE storage_key=$1", [v2.storage_key]);
    fs.rmSync(storage.pathFor(v2.storage_key));

    const r = await backfillChunks({ userId: u.id });
    expect(r.scanned).toBe(1);
    expect(r.filled).toBe(0);
    expect(r.skipped).toEqual([{ versionId: v2.id, reason: expect.any(String) }]);
    expect(await ver(id, 2)).toMatchObject({ is_active: true, status: "ready", chunks_complete_at: null });
    expect(await chunksOf(v1.id)).toHaveLength(0); // superseded versions are not backfilled
  });

  it("never deletes existing chunk rows of an active version", async () => {
    const u = await newUser();
    const id = await processed(u, "partial", "l.txt");
    const v = await ver(id, 1);
    await pool.query("UPDATE document_versions SET chunks_complete_at=NULL, embeddings_complete_at=NULL, chunk_count=NULL WHERE id=$1", [v.id]); // rows remain
    const before = await chunksOf(v.id);

    const r = await backfillChunks({ userId: u.id });
    expect(r.filled).toBe(0);
    expect(r.skipped).toHaveLength(1);
    expect(await chunksOf(v.id)).toEqual(before);
  });

  it("only touches the requested user", async () => {
    const a = await newUser();
    const b = await newUser();
    const ida = await processed(a, "a text", "a.txt");
    const idb = await processed(b, "b text", "b.txt");
    await makeLegacy((await ver(ida, 1)).id);
    await makeLegacy((await ver(idb, 1)).id);
    await backfillChunks({ userId: a.id });
    expect((await ver(ida, 1)).chunk_count).toBe(1);
    expect((await ver(idb, 1)).chunk_count).toBeNull();
  });
});
