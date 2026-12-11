import { PermanentError } from "../documents/extract.js";
import { HARD_MAX_BYTES, type ChunkInput } from "../documents/chunk.js";
import { AiTemporaryError, geminiClient, requireAiConfig, toSafeAiError } from "./client.js";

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

/** Groups inputs into bounded batches, keeping their order. */
export function planBatches(texts: string[]): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  let size = 0;
  for (let i = 0; i < texts.length; i++) {
    const b = bytes(texts[i]);
    if (i > start && (i - start >= MAX_BATCH_ITEMS || size + b > MAX_BATCH_BYTES)) {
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
  texts.forEach((t, i) => {
    if (typeof t !== "string" || t.trim() === "") throw new PermanentError(`Chunk ${i} is empty and cannot be embedded.`);
    if (bytes(t) > HARD_MAX_BYTES) throw new PermanentError(`Chunk ${i} is larger than the ${HARD_MAX_BYTES}-byte limit and cannot be embedded.`);
  });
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
