import { PermanentError } from "../documents/extract.js";
import { HARD_MAX_BYTES, type ChunkInput } from "../documents/chunk.js";
import { createHash } from "node:crypto";
import { config } from "../config.js";
import { AiTemporaryError, geminiClient, providerRetryDelayMs, requireAiConfig, toSafeAiError } from "./client.js";

/** Must match the chunks.embedding vector(1536) column. Requested from Gemini as outputDimensionality. */
export const EMBEDDING_DIMENSIONS = 1536;
/** The Gemini batch endpoint accepts at most 100 requests per call; we stay below that. */
export const MAX_BATCH_ITEMS = 96;
/** Keeps each request small. Chunks are at most 8,000 bytes and the model accepts 8,192 tokens (a token is >= 1 byte). */
export const MAX_BATCH_BYTES = 200_000;

/**
 * Embedding text convention for gemini-embedding-2, which has no task_type parameter: the task is written into the text.
 * Documents use "title: none | text: <chunk>"; questions use "task: question answering | query: <question>".
 * The prefix is added ONLY when building the request. Stored chunk content is never changed, and the retrieval milestone
 * must embed every user question with queryEmbeddingText() so queries and documents live in the same convention.
 * Changing either format means every stored vector must be re-embedded (npm run backfill:embeddings -- --reembed).
 */
export const documentEmbeddingText = (content: string) => `title: none | text: ${content}`;
export const queryEmbeddingText = (question: string) => `task: question answering | query: ${question}`;

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

function assertEmbeddable(texts: string[]) {
  texts.forEach((t, i) => {
    if (typeof t !== "string" || t.trim() === "") throw new PermanentError(`Chunk ${i} is empty and cannot be embedded.`);
    if (bytes(t) > HARD_MAX_BYTES) throw new PermanentError(`Chunk ${i} is larger than the ${HARD_MAX_BYTES}-byte limit and cannot be embedded.`);
  });
}

/** Groups inputs into bounded batches, keeping their order. */
export function planBatches(texts: string[], maxItems = MAX_BATCH_ITEMS, maxBytes = MAX_BATCH_BYTES): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  let size = 0;
  for (let i = 0; i < texts.length; i++) {
    const b = bytes(texts[i]);
    if (i > start && (i - start >= maxItems || size + b > maxBytes)) {
      out.push([start, i]);
      start = i;
      size = 0;
    }
    size += b;
  }
  if (texts.length > start) out.push([start, texts.length]);
  return out;
}

/**
 * Checks one response against what was asked for. Gemini returns embeddings in request order without an index,
 * so position is the mapping and the count must match exactly (a mismatch would attach vectors to the wrong chunks).
 */
export function validateEmbeddingResponse(res: unknown, expected: number): number[][] {
  const list = (res as any)?.embeddings;
  if (!Array.isArray(list) || list.length !== expected) throw new AiTemporaryError("The AI service returned an incomplete response.");
  return list.map((item: any) => {
    const v = item?.values;
    if (!Array.isArray(v)) throw new AiTemporaryError("The AI service returned a malformed response.");
    if (v.length !== EMBEDDING_DIMENSIONS) {
      throw new PermanentError(`The embedding model returned ${v.length} dimensions but ${EMBEDDING_DIMENSIONS} are required. Check GEMINI_EMBEDDING_MODEL.`);
    }
    for (const x of v) if (typeof x !== "number" || !Number.isFinite(x)) throw new AiTemporaryError("The AI service returned invalid numbers.");
    return v as number[];
  });
}

/**
 * Embeds texts and returns one 1536-number vector per text, in the same order.
 * Nothing is sent for empty input. Content is never truncated: an input over the size limit is an error.
 * `kind` picks the text convention above. `deadline` (epoch ms) bounds the whole call so a worker never outlives its lease.
 * Each text is sent as its own Content object; a plain list of strings would be aggregated into ONE embedding.
 */
export async function embedTexts(texts: string[], opts: { deadline?: number; kind?: "document" | "query" } = {}): Promise<number[][]> {
  if (texts.length === 0) return [];
  assertEmbeddable(texts);
  const { model } = requireAiConfig();
  const client = geminiClient();
  const format = opts.kind === "query" ? queryEmbeddingText : documentEmbeddingText;
  const prepared = texts.map(format);
  const result: number[][] = [];
  for (const [from, to] of planBatches(prepared)) {
    const input = prepared.slice(from, to);
    const left = opts.deadline === undefined ? undefined : opts.deadline - Date.now();
    if (left !== undefined && left <= 0) throw new AiTemporaryError("Embedding took too long and will be retried.");
    try {
      const res = await client.models.embedContent({
        model,
        contents: input.map((text) => ({ parts: [{ text }] })),
        config: {
          outputDimensionality: EMBEDDING_DIMENSIONS,
          ...(left === undefined ? {} : { abortSignal: AbortSignal.timeout(left) }),
        },
      });
      result.push(...validateEmbeddingResponse(res, input.length));
    } catch (e) {
      throw toSafeAiError(e);
    }
  }
  return result;
}

/** Returns the chunks with their embeddings attached. Zero chunks means zero requests. */
export async function embedChunks(chunks: ChunkInput[], opts: { deadline?: number } = {}): Promise<ChunkInput[]> {
  const vectors = await embedTexts(chunks.map((c) => c.content), opts);
  return chunks.map((c, i) => ({ ...c, embedding: vectors[i] }));
}

/* ------------------------------------------------------------------------------------------------------------------
 * Resumable background embedding of a document (worker only). Questions never use this path.
 * ---------------------------------------------------------------------------------------------------------------- */

/** SHA-256 (hex) of the exact text that is sent to the model for a chunk. Staged vectors are reused only on an exact match. */
export const embeddingInputSha256 = (content: string) => createHash("sha256").update(documentEmbeddingText(content), "utf8").digest("hex");

/** Not a failure: progress is saved and the job should run again after `delayMs` (a long rate-limit wait or an exhausted lease). */
export class EmbeddingRequeue extends AiTemporaryError {
  constructor(message: string, readonly delayMs: number) {
    super(message);
  }
}

/** Delay before retry number `tries` (1-based): exponential with 50-100% jitter, never shorter than what the server asked for. */
export function retryDelayMs(tries: number, serverDelayMs?: number, random = Math.random): number {
  const exp = Math.min(config.embedRetryMaxMs, config.embedRetryBaseMs * 2 ** (tries - 1));
  const jittered = exp * (0.5 + 0.5 * random());
  return Math.ceil(Math.max(jittered, serverDelayMs ?? 0));
}

/** Adaptive spacing between document batches. One per process (the worker is one process). */
const pacer = { gapMs: 0, lastEnd: 0 };
export const resetEmbedPacer = () => {
  pacer.gapMs = config.embedMinGapMs;
  pacer.lastEnd = 0;
};
resetEmbedPacer();
export const embedPacerGapMs = () => pacer.gapMs;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface StagedBatch {
  index: number;
  sha256: string;
  vector: number[];
}
export interface StagedEmbedOptions {
  /** Vectors already saved for this version, keyed by chunk index, with the hash/model/dimensions they were made with. */
  staged: Map<number, { sha256: string; model: string; dimensions: number; vector: number[] }>;
  /** Called after every successful batch; must save the vectors (and may throw to abort, e.g. when the lease is lost). */
  onBatch: (items: StagedBatch[]) => Promise<void>;
  /** Epoch ms after which no new request may start. Re-read before every request because the lease is extended. */
  deadline: () => number;
}

/**
 * Embeds only the chunks that have no valid staged vector, one bounded batch at a time, and returns every chunk with its
 * embedding. Each batch is retried here (the client's own retries are off): up to `embedBatchMaxTries` times for a rate
 * limit and 3 for server errors/timeouts, with exponential backoff, jitter and the server's requested delay as a minimum.
 * A wait that is too long for the worker to sleep through throws EmbeddingRequeue after the finished batches were saved.
 */
export async function embedChunksResumable(chunks: ChunkInput[], opts: StagedEmbedOptions): Promise<ChunkInput[]> {
  if (chunks.length === 0) return [];
  assertEmbeddable(chunks.map((c) => c.content));
  const { model } = requireAiConfig();
  const prepared = chunks.map((c) => documentEmbeddingText(c.content));
  const shas = chunks.map((c) => embeddingInputSha256(c.content));
  const vectors: (number[] | undefined)[] = chunks.map((_, i) => {
    const s = opts.staged.get(i);
    return s && s.sha256 === shas[i] && s.model === model && s.dimensions === EMBEDDING_DIMENSIONS && s.vector.length === EMBEDDING_DIMENSIONS ? s.vector : undefined;
  });
  const missing = vectors.flatMap((v, i) => (v ? [] : [i]));
  if (missing.length > 0) {
    const client = geminiClient({ attempts: 1 });
    const plan = planBatches(missing.map((i) => prepared[i]), config.embedBatchItems, config.embedBatchBytes);
    for (const [from, to] of plan) {
      const idx = missing.slice(from, to);
      const out = await embedOneBatch(client, model, idx.map((i) => prepared[i]), opts.deadline);
      const items = idx.map((index, k) => ({ index, sha256: shas[index], vector: out[k] }));
      await opts.onBatch(items);
      for (const it of items) vectors[it.index] = it.vector;
    }
  }
  return chunks.map((c, i) => ({ ...c, embedding: vectors[i]! }));
}

async function embedOneBatch(client: ReturnType<typeof geminiClient>, model: string, input: string[], deadline: () => number): Promise<number[][]> {
  for (let tries = 1; ; tries++) {
    // Respect the pacing gap, unless it is too long to sleep through.
    const gapWait = pacer.lastEnd + pacer.gapMs - Date.now();
    if (gapWait > 0) {
      if (gapWait > config.embedInlineWaitMs || Date.now() + gapWait >= deadline()) throw new EmbeddingRequeue("Waiting for the AI service rate limit; the job will continue shortly.", gapWait);
      await sleep(gapWait);
    }
    const left = deadline() - Date.now();
    if (left <= 0) throw new EmbeddingRequeue("The processing lease is nearly over; the job will continue shortly.", 0);
    try {
      const res = await client.models.embedContent({
        model,
        contents: input.map((text) => ({ parts: [{ text }] })),
        config: { outputDimensionality: EMBEDDING_DIMENSIONS, abortSignal: AbortSignal.timeout(left) },
      });
      const vectors = validateEmbeddingResponse(res, input.length);
      pacer.lastEnd = Date.now();
      pacer.gapMs = Math.max(config.embedMinGapMs, Math.floor(pacer.gapMs * 0.75));
      return vectors;
    } catch (e) {
      pacer.lastEnd = Date.now();
      const rateLimited = (e as any)?.status === 429;
      const serverDelay = rateLimited ? providerRetryDelayMs(e) : undefined;
      const safe = toSafeAiError(e);
      if (!(safe instanceof AiTemporaryError)) throw safe;
      if (rateLimited) pacer.gapMs = Math.min(config.embedMaxGapMs, Math.max(config.embedMinGapMs * 2, pacer.gapMs * 2));
      const maxTries = rateLimited ? config.embedBatchMaxTries : 3;
      if (tries >= maxTries) throw safe;
      const delay = retryDelayMs(tries, serverDelay);
      if (delay > config.embedInlineWaitMs || Date.now() + delay >= deadline()) {
        throw rateLimited || serverDelay ? new EmbeddingRequeue(safe.message, delay) : safe;
      }
      await sleep(delay);
    }
  }
}
