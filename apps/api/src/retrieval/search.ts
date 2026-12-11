import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { HttpError } from "../errors.js";
import { embedTexts, EMBEDDING_DIMENSIONS } from "../ai/embed.js";
import { AiNotConfiguredError, AiTemporaryError } from "../ai/client.js";
import { PermanentError } from "../documents/extract.js";

export const DEFAULT_LIMIT = 8;
export const MAX_LIMIT = 20;
export const MAX_QUERY_CHARS = 1000;
/** How many candidates each method (vector, keyword) contributes before fusion. */
export const CANDIDATE_POOL = 30;
/** Reciprocal Rank Fusion constant from the original RRF paper (Cormack et al. 2009). */
export const RRF_K = 60;
/** Interactive requests must not hang; the SDK may retry inside this budget. */
const QUERY_EMBED_BUDGET_MS = 30_000;

export interface RetrievedPassage {
  chunkId: string;
  documentId: string;
  documentName: string;
  version: number;
  chunkIndex: number;
  type: "text" | "table" | "figure";
  /** Null when the source has no pages (e.g. TXT). Never guessed. */
  pageStart: number | null;
  pageEnd: number | null;
  sectionPath: string | null;
  text: string;
  /** Cosine similarity to the question, -1..1. Always computed, whichever method found the passage. */
  similarity: number;
  matchedBy: ("vector" | "keyword")[];
  /** Reciprocal-rank-fusion score; only meaningful for ordering within one response. */
  score: number;
}

export interface SearchResult {
  status: "ok" | "no_searchable_content" | "no_matches";
  results: RetrievedPassage[];
}

/**
 * The ONLY place that decides which chunks may be retrieved. Every search goes through this one filter, so isolation rules
 * cannot differ between the vector and keyword paths:
 *   - the chunk, its version and its document all belong to the requesting user ($1);
 *   - the document is not being deleted; the version is the document's active version and is not pruned;
 *   - both completion markers are set and the chunk has an embedding;
 *   - optionally one document ($2).
 * MATERIALIZED forces an exact scan of just this user's eligible chunks. The HNSW index is deliberately not used: an
 * approximate index applies filters after the nearest-neighbour search and can return fewer (or no) rows for a selective
 * filter, which would silently hide matching passages. Per-user volumes are small (upload quotas), so exact search is cheap.
 */
const ELIGIBLE = `
  eligible AS MATERIALIZED (
    SELECT c.id, c.document_id, c.chunk_index, c.type, c.content, c.page_start, c.page_end, c.section_path,
           c.embedding, c.tsv, d.name AS document_name, v.n AS version
      FROM chunks c
      JOIN document_versions v ON v.id = c.version_id AND v.document_id = c.document_id AND v.user_id = c.user_id
      JOIN documents d ON d.id = c.document_id AND d.user_id = c.user_id
     WHERE c.user_id = $1
       AND d.status = 'active' AND d.deleted_at IS NULL
       AND v.is_active AND v.pruned_at IS NULL
       AND v.chunks_complete_at IS NOT NULL AND v.embeddings_complete_at IS NOT NULL
       AND c.embedding IS NOT NULL
       AND ($2::uuid IS NULL OR c.document_id = $2::uuid)
  )`;

/**
 * Hybrid search: the nearest passages by meaning (pgvector cosine distance) and the best keyword matches (Postgres
 * full text, the existing chunks.tsv index) are merged with Reciprocal Rank Fusion, score = sum of 1 / (60 + rank).
 * RRF needs only ranks, so the two incompatible score scales never have to be calibrated against each other.
 * Keyword search uses OR between the question's words so a natural-language question still matches, and plainto_tsquery,
 * which can never produce operators from user input.
 * A passage found only by meaning is kept when similarity > retrievalMinSimilarity; a passage that shares a keyword is always kept.
 */
const SEARCH_SQL = `
  WITH ${ELIGIBLE},
  q AS (SELECT replace(plainto_tsquery('english', $4::text)::text, ' & ', ' | ')::tsquery AS tq),
  vec AS (
    SELECT id, row_number() OVER (ORDER BY embedding <=> $3::vector(${EMBEDDING_DIMENSIONS}), id) AS rnk
      FROM eligible
     ORDER BY embedding <=> $3::vector(${EMBEDDING_DIMENSIONS}), id
     LIMIT $5::int
  ),
  kw AS (
    SELECT e.id, row_number() OVER (ORDER BY ts_rank_cd(e.tsv, q.tq) DESC, e.id) AS rnk
      FROM eligible e, q
     WHERE e.tsv @@ q.tq
     ORDER BY ts_rank_cd(e.tsv, q.tq) DESC, e.id
     LIMIT $5::int
  ),
  fused AS (
    SELECT COALESCE(vec.id, kw.id) AS id,
           vec.id IS NOT NULL AS by_vector, kw.id IS NOT NULL AS by_keyword,
           COALESCE(1.0 / ($6::int + vec.rnk), 0) + COALESCE(1.0 / ($6::int + kw.rnk), 0) AS score
      FROM vec FULL JOIN kw ON kw.id = vec.id
  )
  SELECT e.id, e.document_id, e.document_name, e.version, e.chunk_index, e.type, e.page_start, e.page_end, e.section_path,
         e.content, f.by_vector, f.by_keyword, f.score,
         1 - (e.embedding <=> $3::vector(${EMBEDDING_DIMENSIONS})) AS similarity
    FROM fused f JOIN eligible e ON e.id = f.id
   WHERE f.by_keyword OR 1 - (e.embedding <=> $3::vector(${EMBEDDING_DIMENSIONS})) > $7::float8
   ORDER BY f.score DESC, e.document_name, e.version, e.chunk_index
   LIMIT $8::int`;

const toVectorLiteral = (v: number[]) => `[${v.join(",")}]`;

/** Turns provider failures into safe API errors. Provider text, keys and document content never reach the client. */
export function safeAiError(e: unknown): Error {
  if (e instanceof AiNotConfiguredError) return new HttpError(503, "ai_not_configured", "Search is unavailable because the AI service is not configured.");
  if (e instanceof AiTemporaryError) return new HttpError(503, "ai_unavailable", "The AI service is temporarily unavailable or busy. Please try again shortly.");
  if (e instanceof PermanentError) return new HttpError(502, "ai_error", "The AI service could not process this request.");
  return e instanceof Error ? e : new Error("search failed");
}

/**
 * Finds the passages of the user's own documents that best match a question. Consent must already have been checked
 * by the caller (requireConsent): this function sends the question to Gemini.
 */
export async function searchPassages(
  userId: string,
  input: { query: string; documentId?: string | null; limit?: number },
): Promise<SearchResult> {
  const query = input.query.trim();
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const documentId = input.documentId ?? null;

  if (documentId) {
    // Same answer for "does not exist" and "belongs to someone else" so ids cannot be probed.
    const owned = await pool.query("SELECT 1 FROM documents WHERE id = $1 AND user_id = $2 AND status = 'active' AND deleted_at IS NULL", [documentId, userId]);
    if (!owned.rowCount) throw new HttpError(404, "document_not_found", "Document not found.");
  }

  // Nothing searchable (no documents, still processing, no text): answer without sending the question to Google.
  const any = await pool.query(`WITH ${ELIGIBLE} SELECT 1 FROM eligible LIMIT 1`, [userId, documentId]);
  if (!any.rowCount) return { status: "no_searchable_content", results: [] };

  let vector: number[];
  try {
    [vector] = await embedTexts([query], { kind: "query", deadline: Date.now() + QUERY_EMBED_BUDGET_MS });
  } catch (e) {
    throw safeAiError(e);
  }

  const { rows } = await pool.query(SEARCH_SQL, [
    userId,
    documentId,
    toVectorLiteral(vector),
    query,
    CANDIDATE_POOL,
    RRF_K,
    config.retrievalMinSimilarity,
    limit,
  ]);
  const results: RetrievedPassage[] = rows.map((r) => ({
    chunkId: r.id,
    documentId: r.document_id,
    documentName: r.document_name,
    version: r.version,
    chunkIndex: r.chunk_index,
    type: r.type,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    sectionPath: r.section_path,
    text: r.content,
    similarity: Number(Number(r.similarity).toFixed(4)),
    matchedBy: [...(r.by_vector ? (["vector"] as const) : []), ...(r.by_keyword ? (["keyword"] as const) : [])],
    score: Number(Number(r.score).toFixed(6)),
  }));
  return { status: results.length ? "ok" : "no_matches", results };
}
