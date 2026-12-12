/**
 * Opt-in accuracy evaluation: synthetic documents -> the real upload, extraction, chunking, embedding,
 * retrieval, Gemini answer and citation-validation pipeline -> a graded report.
 * It calls the real Gemini API (about 20 chat + 20 query-embedding requests + a few document embeddings),
 * so it is NOT part of `npm test`. Run it with `npm run eval` after stopping the dev API and worker.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { aiConfigLogLine } from "../ai/client.js";
import { CONSENT_VERSION } from "../ai/consent.js";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { processAvailableJobs } from "../worker/queue.js";
import { dropTestUsers, newUser, ORIGIN, upload, uploadVersion, useTempUploadDir } from "../test/helpers.js";
import { falconReportPdf, HANDBOOK_TXT, leaseDocx, vendorHandbookDocx } from "./fixtures.js";
import { DOCS, QUESTIONS, type DocKey, type EvalQuestion } from "./questions.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const evalDir = path.resolve(here, "../../eval");
const PAUSE_MS = 5000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noCommas = (s: string) => s.replace(/(\d),(?=\d)/g, "$1");

interface Cite {
  n: number;
  documentId: string;
  documentName: string;
  version: number;
  pageStart: number | null;
  pageEnd: number | null;
  sectionPath: string | null;
  quote: string | null;
}
interface Outcome {
  q: EvalQuestion;
  httpStatus: number;
  attempts: number;
  seconds: number;
  outcome: string;
  text: string;
  cites: Cite[];
  answerOk: boolean;
  citationsOk: boolean;
  notes: string[];
}

function writeFixtures() {
  const dir = path.join(evalDir, "fixtures");
  fs.mkdirSync(dir, { recursive: true });
  const files: Record<string, Buffer | string> = {
    [DOCS.report]: falconReportPdf(),
    [DOCS.handbook]: HANDBOOK_TXT,
    [DOCS.vendor]: vendorHandbookDocx(),
    "Office_Lease_Terms_v1.docx": leaseDocx(1),
    "Office_Lease_Terms_v2.docx": leaseDocx(2),
  };
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
  return files;
}

function grade(q: EvalQuestion, outcome: string, text: string, cites: Cite[], ids: Record<DocKey, string>): Pick<Outcome, "answerOk" | "citationsOk" | "notes"> {
  const notes: string[] = [];
  let answerOk = true;
  const outcomeOk = q.outcome === "not_answered" ? outcome !== "answered" : outcome === q.outcome;
  if (!outcomeOk) {
    answerOk = false;
    notes.push(`outcome was "${outcome}", expected "${q.outcome}"`);
  }
  const t = noCommas(text);
  for (const re of q.mustMatch ?? []) if (!re.test(t)) (answerOk = false), notes.push(`answer does not match ${re}`);
  for (const re of q.mustNotMatch ?? []) if (re.test(t)) (answerOk = false), notes.push(`answer matches forbidden ${re}`);

  let citationsOk = true;
  if (q.outcome === "answered") {
    const expected = q.citations ?? [];
    for (const e of expected) {
      const hit = cites.some(
        (c) =>
          c.documentId === ids[e.doc] &&
          (e.page === undefined || (c.pageStart !== null && c.pageStart <= e.page && e.page <= (c.pageEnd ?? c.pageStart))) &&
          (e.version === undefined || c.version === e.version),
      );
      if (!hit) (citationsOk = false), notes.push(`missing citation: ${DOCS[e.doc]}${e.page ? ` p.${e.page}` : ""}${e.version ? ` v${e.version}` : ""}`);
    }
    if (!cites.length) (citationsOk = false), notes.push("answered without any citation");
    const allowed = new Set(expected.map((e) => ids[e.doc]));
    for (const c of cites) if (allowed.size && !allowed.has(c.documentId)) (citationsOk = false), notes.push(`unexpected citation to ${c.documentName}`);
    if (q.scope && cites.some((c) => c.documentId !== ids[q.scope!])) (citationsOk = false), notes.push("citation outside the selected document");
    if (cites.some((c) => c.documentName.endsWith(".txt") && c.pageStart !== null)) (citationsOk = false), notes.push("TXT citation has a page number");
  } else if (cites.length) {
    citationsOk = false;
    notes.push("refusal still shows citations");
  }
  return { answerOk, citationsOk, notes };
}

async function main() {
  console.log(aiConfigLogLine());
  if (!config.geminiApiKey || config.geminiBaseUrl) throw new Error("Set GEMINI_API_KEY (and no custom GEMINI_BASE_URL) so the evaluation uses the real Gemini API.");
  useTempUploadDir();
  writeFixtures();
  const user = await newUser();
  const hdr = (r: import("supertest").Test) => r.set("Origin", ORIGIN()).set("X-Requested-With", "docuchat");
  try {
    await hdr(user.agent.post("/ai/consent")).send({ version: CONSENT_VERSION }).expect(200);

    // Upload through the real API, process through the real worker code path (real Gemini embeddings).
    const ids = {} as Record<DocKey, string>;
    const up = async (key: DocKey, file: Buffer | string) => {
      const res = await upload(user, file, DOCS[key]).expect(201);
      ids[key] = res.body.document.id;
    };
    const fx = writeFixtures();
    await up("report", fx[DOCS.report]);
    await up("handbook", fx[DOCS.handbook]);
    await up("vendor", fx[DOCS.vendor]);
    await up("lease", fx["Office_Lease_Terms_v1.docx"]);
    await processAvailableJobs({ userId: user.id });
    await uploadVersion(user, ids.lease, fx["Office_Lease_Terms_v2.docx"], DOCS.lease).expect(201);
    await processAvailableJobs({ userId: user.id });
    const docs = (await user.agent.get("/documents").expect(200)).body.documents as { id: string; name?: string; originalName?: string; status: string; version?: number; activeVersion?: number }[];
    console.log("Documents:", docs.map((d) => `${d.name ?? d.originalName}=${d.status}`).join(", "));
    if (docs.some((d) => d.status !== "ready")) throw new Error("A document did not finish processing; see the statuses above.");
    const chunkCount = (await pool.query("SELECT count(*)::int AS n FROM chunks WHERE user_id=$1", [user.id])).rows[0].n;
    console.log(`Chunks stored: ${chunkCount}\n`);

    const results: Outcome[] = [];
    for (const q of QUESTIONS) {
      let res: import("supertest").Response | undefined;
      let attempts = 0;
      const started = Date.now();
      const conversationId = randomUUID();
      const clientRequestId = randomUUID();
      while (attempts < 3) {
        attempts++;
        res = await hdr(user.agent.post("/ai/chat")).send({ conversationId, clientRequestId, message: q.question, documentId: q.scope ? ids[q.scope] : undefined });
        if (res.status === 200 || ![429, 503].includes(res.status)) break;
        await sleep(20000);
      }
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      const a = res!.status === 200 ? res!.body.messages.find((m: { role: string }) => m.role === "assistant") : null;
      const o: Outcome = a
        ? { q, httpStatus: 200, attempts, seconds, outcome: a.outcome, text: a.text, cites: a.citations, ...grade(q, a.outcome, a.text, a.citations, ids) }
        : { q, httpStatus: res!.status, attempts, seconds, outcome: "-", text: `HTTP ${res!.status} ${res!.body?.code ?? ""}`, cites: [], answerOk: false, citationsOk: false, notes: ["request failed"] };
      results.push(o);
      console.log(`${o.answerOk && o.citationsOk ? "PASS" : "FAIL"}  Q${q.id} [${q.category}] ${q.question}`);
      if (!(o.answerOk && o.citationsOk)) console.log(`      ${o.notes.join("; ")}`);
      await sleep(PAUSE_MS);
    }

    const report = render(results);
    fs.mkdirSync(path.join(evalDir, "results"), { recursive: true });
    fs.writeFileSync(path.join(evalDir, "results", "latest.md"), report);
    const pass = results.filter((r) => r.answerOk && r.citationsOk).length;
    console.log(`\n${pass}/${results.length} fully correct (answer and citations). Report: apps/api/eval/results/latest.md`);
    process.exitCode = pass === results.length ? 0 : 1;
  } finally {
    await dropTestUsers();
    fs.rmSync(config.uploadDir, { recursive: true, force: true });
    await pool.end();
  }
}

const cite = (c: Cite) => `[${c.n}] ${c.documentName} v${c.version}${c.pageStart !== null ? `, p.${c.pageStart}${c.pageEnd && c.pageEnd !== c.pageStart ? `-${c.pageEnd}` : ""}` : ""}${c.sectionPath ? `, ${c.sectionPath}` : ""}`;

function render(results: Outcome[]): string {
  const pass = results.filter((r) => r.answerOk && r.citationsOk).length;
  const lines = [
    "# Evaluation results (synthetic documents, real Gemini)",
    "",
    `Chat model: ${config.geminiChatModel}; embedding model: ${config.geminiEmbeddingModel}. Generated ${new Date().toISOString().slice(0, 10)}.`,
    `**${pass} of ${results.length}** questions had a correct answer and correct citations.`,
    "",
    "| # | Category | Answer | Citations | Outcome |",
    "|---|---|---|---|---|",
    ...results.map((r) => `| ${r.q.id} | ${r.q.category} | ${r.answerOk ? "correct" : "WRONG"} | ${r.citationsOk ? "correct" : "WRONG"} | ${r.outcome} |`),
    "",
  ];
  for (const r of results) {
    lines.push(
      `## Q${r.q.id}. ${r.q.question}`,
      `- Category: ${r.q.category}${r.q.scope ? ` (filtered to ${DOCS[r.q.scope]})` : ""}`,
      `- Expected: ${r.q.expected}`,
      `- Actual (${r.outcome}, ${r.seconds}s${r.attempts > 1 ? `, ${r.attempts} attempts` : ""}): ${r.text}`,
      `- Citations: ${r.cites.length ? r.cites.map(cite).join("; ") : "none"}`,
      `- Verdict: answer ${r.answerOk ? "correct" : "WRONG"}, citations ${r.citationsOk ? "correct" : "WRONG"}${r.notes.length ? ` (${r.notes.join("; ")})` : ""}`,
      "",
    );
  }
  return lines.join("\n");
}

main().catch(async (e) => {
  console.error("Evaluation could not run:", e instanceof Error ? e.message : e);
  await dropTestUsers().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(2);
});
