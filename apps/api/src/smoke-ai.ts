import { describeAiConfig, AiNotConfiguredError } from "./ai/client.js";
import { EMBEDDING_DIMENSIONS, embedTexts } from "./ai/embed.js";
import { generateAnswer } from "./ai/answer.js";
import type { RetrievedPassage } from "./retrieval/search.js";

/**
 * Real-Gemini smoke check. One command: npm run smoke:ai (from the repo root or apps/api).
 * It sends ONLY the synthetic text below to Google: 2 embedding requests and 2 chat requests. No database, no user data.
 * It checks that the configured models exist and accept the exact requests the app makes (the automated tests use a fake
 * Gemini and cannot detect a retired model or a rejected request format). Prints model names and results, never the key.
 */
const PASSAGE =
  "Policy P-1 (synthetic). Refunds are paid within 30 days of the return request. Shipping fees are not refunded.";

const passage: RetrievedPassage = {
  chunkId: "smoke-1",
  documentId: "smoke-doc",
  documentName: "smoke-policy.txt",
  version: 1,
  chunkIndex: 0,
  type: "text",
  pageStart: null,
  pageEnd: null,
  sectionPath: null,
  text: PASSAGE,
  similarity: 1,
  matchedBy: ["vector"],
  score: 1,
};

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    // toSafeAiError already removed provider text; this prints only our own safe message.
    check(name, false, e instanceof Error ? e.message : "unknown error");
    return undefined;
  }
}

async function main() {
  const cfg = describeAiConfig();
  console.log(`Chat model: ${cfg.chatModel}\nEmbedding model: ${cfg.embeddingModel}\nAPI key configured: ${cfg.keyConfigured}\n`);
  if (!cfg.keyConfigured) throw new AiNotConfiguredError();

  const [doc] = (await step("embed document text", () => embedTexts([PASSAGE], { kind: "document" }))) ?? [];
  if (doc) check("embedding has the expected dimensions", doc.length === EMBEDDING_DIMENSIONS, `${doc.length}`);

  const queries = await step("embed query text", () => embedTexts(["How long do refunds take?", "What is the capital of Australia?"], { kind: "query" }));
  if (doc && queries) {
    const [near, far] = [dot(doc, queries[0]), dot(doc, queries[1])];
    check("related question is closer to the passage than an unrelated one", near > far, `${near.toFixed(3)} vs ${far.toFixed(3)}`);
  }

  const answered = await step("chat: answerable question", () => generateAnswer("How long do refunds take?", [passage], []));
  if (answered) {
    check("answerable question is answered with a validated citation", answered.outcome === "answered" && answered.citations.length === 1, answered.outcome);
    check("answer states the 30 days", /30/.test(answered.text));
  }

  const refused = await step("chat: unrelated question", () => generateAnswer("What is the capital of Australia?", [passage], []));
  if (refused) check("unrelated question is not answered from the passage", refused.outcome !== "answered", refused.outcome);

  console.log(failed ? `\n${failed} check(s) FAILED. Check GEMINI_API_KEY, GEMINI_CHAT_MODEL and GEMINI_EMBEDDING_MODEL in apps/api/.env.` : "\nAll smoke checks passed.");
}

main()
  .catch((e) => {
    failed++;
    console.log(`FAIL  ${e instanceof Error ? e.message : "unexpected error"}`);
  })
  .finally(() => {
    process.exitCode = failed ? 1 : 0;
  });
