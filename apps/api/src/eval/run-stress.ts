/**
 * Opt-in large-PDF stress/pilot test with the real Gemini API (synthetic data only). NOT part of `npm test`.
 *   npm run eval:stress                 -> 40-page pilot, 10-request budget
 *   STRESS_PAGES=250 STRESS_BUDGET=150 npm run eval:stress   -> full run (only after review)
 * Stop the dev API and worker first. Every Gemini HTTP call is counted (path, size, status, latency; never keys or
 * content) and the run stops sending once the budget is used up.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAGES = Number(process.env.STRESS_PAGES ?? 40);
const BUDGET = Number(process.env.STRESS_BUDGET ?? 10);
const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Call {
  at: number;
  op: string;
  status: number | "network-error" | "budget-stop";
  ms: number;
  bytes: number;
  phase: string;
  items: number;
  firstSha: string;
}
const calls: Call[] = [];
let budgetHit = false;
let phase = "indexing";
let pausedLogs = 0;
const origWarn = console.warn;
console.warn = (...a: unknown[]) => {
  if (typeof a[0] === "string" && a[0].includes("paused for")) pausedLogs++;
  origWarn(...a);
};

// Counts every request to the Gemini host. Installed before the application modules are loaded.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : (input as Request).url);
  if (!/generativelanguage\.googleapis\.com$/.test(url.hostname)) return realFetch(input, init);
  const op = url.pathname.replace(/^.*\/models\//, "").replace(/^.*:/, "") || url.pathname;
  const body = init?.body;
  const bytes = typeof body === "string" ? Buffer.byteLength(body) : 0;
  let items = 0;
  let firstSha = "";
  try {
    const j = JSON.parse(typeof body === "string" ? body : "{}");
    const reqs: any[] = Array.isArray(j.requests) ? j.requests : [j];
    items = reqs.length;
    const first = reqs[0]?.content?.parts?.[0]?.text ?? reqs[0]?.contents?.[0]?.parts?.[0]?.text ?? "";
    firstSha = first ? createHash("sha256").update(first).digest("hex").slice(0, 8) : "";
  } catch {
    /* size only */
  }
  const extra = { phase, items, firstSha };
  if (calls.filter((c) => c.status !== "budget-stop").length >= BUDGET) {
    budgetHit = true;
    calls.push({ at: Date.now(), op, status: "budget-stop", ms: 0, bytes, ...extra });
    throw new Error("Request budget reached; call not sent.");
  }
  const t = Date.now();
  try {
    const res = await realFetch(input, init);
    calls.push({ at: t, op, status: res.status, ms: Date.now() - t, bytes, ...extra });
    return res;
  } catch (e) {
    calls.push({ at: t, op, status: "network-error", ms: Date.now() - t, bytes, ...extra });
    throw e;
  }
}) as typeof fetch;

async function main() {
  const { config } = await import("../config.js");
  const { pool } = await import("../db/pool.js");
  const { aiConfigLogLine } = await import("../ai/client.js");
  const { CONSENT_VERSION } = await import("../ai/consent.js");
  const { processAvailableJobs } = await import("../worker/queue.js");
  const { searchPassages } = await import("../retrieval/search.js");
  const { dropTestUsers, newUser, ORIGIN, upload, useTempUploadDir } = await import("../test/helpers.js");
  const { stressPdf } = await import("./fixtures.js");

  console.log(aiConfigLogLine());
  if (!config.geminiApiKey || config.geminiBaseUrl) throw new Error("Set GEMINI_API_KEY (and no custom GEMINI_BASE_URL) so the test uses the real Gemini API.");
  console.log(`Pages: ${PAGES}; Gemini request budget: ${BUDGET}`);
  const dir = useTempUploadDir();
  const user = await newUser();
  const lines: string[] = [];
  const log = (s = "") => (console.log(s), lines.push(s));
  let exit = 0;
  try {
    await user.agent.post("/ai/consent").set("Origin", ORIGIN()).set("X-Requested-With", "docuchat").send({ version: CONSENT_VERSION }).expect(200);
    const { pdf, facts } = stressPdf(PAGES);
    const up = await upload(user, pdf, "Site_Operations_Handbook.pdf").expect(201);
    const docId = up.body.document.id as string;
    log(`Generated PDF: ${PAGES} pages, ${(pdf.length / 1024).toFixed(0)} KB`);

    // Real worker code path (extract, chunk, embed, activate); loop only to honour the job's own retry back-off.
    const started = Date.now();
    let status = "";
    const trail: string[] = [];
    for (let i = 0; i < 150 && !budgetHit; i++) {
      await processAvailableJobs({ userId: user.id });
      const s = (await pool.query("SELECT status, attempts, next_attempt_at, (SELECT count(*)::int FROM embedding_stage WHERE version_id=v.id) AS staged FROM document_versions v WHERE document_id=$1 ORDER BY n DESC LIMIT 1", [docId])).rows[0];
      status = s.status;
      trail.push(`+${((Date.now() - started) / 1000).toFixed(1)}s status=${s.status} attempts=${s.attempts} staged_rows=${s.staged}${s.status === "uploaded" ? ` next_attempt_in=${Math.round((new Date(s.next_attempt_at).getTime() - Date.now()) / 1000)}s` : ""}`);
      if (status === "ready" || status === "failed") break;
      await sleep(5000);
    }
    phase = "retrieval-questions";
    log(`- Worker passes (status after each): ${trail.length}`);
    trail.forEach((t) => log(`  - ${t}`));
    log(`- Requeues (long waits that saved progress): ${pausedLogs}`);
    const processingSeconds = Math.round((Date.now() - started) / 100) / 10;
    const v = (await pool.query("SELECT status, attempts, error, warning, page_count, is_active FROM document_versions WHERE document_id=$1 ORDER BY n DESC LIMIT 1", [docId])).rows[0];
    const c = (await pool.query("SELECT count(*)::int AS chunks, count(embedding)::int AS embedded, count(*) FILTER (WHERE type='table')::int AS tables, coalesce(sum(length(content)),0)::int AS chars, coalesce(max(length(content)),0)::int AS biggest FROM chunks WHERE user_id=$1", [user.id])).rows[0];

    log("\n## Processing");
    log(`- Result: ${v.status}${v.error ? ` (error: ${v.error})` : ""}, attempts ${v.attempts}, active ${v.is_active}, pages recorded ${v.page_count}${v.warning ? `, warning: ${v.warning}` : ""}`);
    log(`- Wall-clock from first worker run to final status: ${processingSeconds}s`);
    log(`- Chunks stored: ${c.chunks} (${c.tables} table chunks, ${c.chunks - c.tables} text chunks); with embedding: ${c.embedded}; characters: ${c.chars}; largest chunk: ${c.biggest}`);
    log(`- Approximate input tokens embedded (chars/4): ${Math.round(c.chars / 4)}`);

    const embedCalls = calls.filter((x) => /embed/i.test(x.op));
    let retrieval: string[] = [];
    if (v.status === "ready") {
      const waitS = Number(process.env.STRESS_QUOTA_WAIT_S ?? 0);
      if (waitS > 0 && !budgetHit) {
        log(`- Waiting ${waitS}s for quota recovery before the retrieval questions`);
        await sleep(waitS * 1000);
      }
      for (const f of facts) {
        if (budgetHit) break;
        const t = Date.now();
        let rank = -1;
        let detail = "";
        try {
          const res = await searchPassages(user.id, { query: f.question, limit: 6 });
          const results = res.results;
          rank = results.findIndex((p) => p.pageStart !== null && p.pageStart <= f.page && f.page <= (p.pageEnd ?? p.pageStart)) + 1;
          const hit = results[rank - 1];
          const contains = results.findIndex((p) => p.text.includes(f.expected.split(",")[0]));
          detail = `top-6 pages: ${results.map((p) => (p.pageStart === p.pageEnd || p.pageEnd === null ? `${p.pageStart}` : `${p.pageStart}-${p.pageEnd}`)).join(", ")}; passage with the answer text at rank ${contains >= 0 ? contains + 1 : "none"}${hit ? `; matched by ${hit.matchedBy.join("+")}` : ""}`;
        } catch (e) {
          detail = `search failed: ${e instanceof Error ? e.message : e}`;
        }
        retrieval.push(`- ${f.id}: "${f.question}" expected page ${f.page} (${f.expected}) -> ${rank > 0 ? `FOUND at rank ${rank} of 6` : "NOT in top 6"}; ${detail}; ${Date.now() - t}ms`);
        await sleep(3000);
      }
      log("\n## Retrieval (top 6, hybrid vector + keyword)");
      retrieval.forEach((l) => log(l));
      if (retrieval.some((l) => l.includes("NOT in top 6") || l.includes("search failed"))) exit = 1;
    } else exit = 1;

    log("\n## Gemini HTTP calls");
    log(`- Total sent: ${calls.filter((x) => x.status !== "budget-stop").length} of budget ${BUDGET}${budgetHit ? " (BUDGET REACHED; later calls were blocked)" : ""}`);
    log(`- Embedding calls during processing: ${embedCalls.length}; non-200 responses: ${calls.filter((x) => x.status !== 200 && x.status !== "budget-stop").length}; rate-limit (429): ${calls.filter((x) => x.status === 429).length}`);
    calls.forEach((x, i) => log(`  ${i + 1}. +${((x.at - calls[0].at) / 1000).toFixed(1)}s [${x.phase}] ${x.op} (${x.items} item${x.items === 1 ? "" : "s"}, first-text hash ${x.firstSha || "n/a"}) -> ${x.status} in ${x.ms}ms, request ${(x.bytes / 1024).toFixed(0)} KB`));
    const sent = calls.filter((x) => x.phase === "indexing" && x.status === 200 && x.firstSha);
    const hashes = sent.map((x) => x.firstSha);
    log(`- Successful indexing batches: ${sent.length}; any successful batch sent again: ${hashes.length !== new Set(hashes).size ? "YES" : "no"}`);
    const done = calls.filter((x) => typeof x.status === "number");
    if (done.length) log(`- Latency: min ${Math.min(...done.map((x) => x.ms))}ms, max ${Math.max(...done.map((x) => x.ms))}ms`);

    const title = PAGES >= 100 ? "Stress test" : "Pilot";
    fs.mkdirSync(path.resolve(here, "../../eval/results"), { recursive: true });
    fs.writeFileSync(path.resolve(here, "../../eval/results", process.env.STRESS_OUT ?? "stress.md"), `# ${title}: ${PAGES}-page synthetic PDF, real Gemini (${config.geminiEmbeddingModel})\n\n${lines.join("\n")}\n`);
  } finally {
    await dropTestUsers();
    fs.rmSync(dir, { recursive: true, force: true });
    const left = (await pool.query("SELECT (SELECT count(*) FROM chunks WHERE user_id=$1)::int AS chunks, (SELECT count(*) FROM documents WHERE user_id=$1)::int AS docs, (SELECT count(*) FROM users WHERE id=$1)::int AS users", [user.id])).rows[0];
    console.log(`\nCleanup: users ${left.users}, documents ${left.docs}, chunks ${left.chunks} left; temp dir removed: ${!fs.existsSync(dir)}`);
    await pool.end();
  }
  process.exitCode = exit;
}

main().catch((e) => {
  console.error("Stress run could not complete:", e instanceof Error ? e.message : e);
  process.exit(2);
});
