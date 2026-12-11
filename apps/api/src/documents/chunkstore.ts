import type { PoolClient } from "pg";
import type { ChunkInput } from "./chunk.js";

const BATCH = 100;

const DIMENSIONS = 1536;
const isVector = (e: unknown): e is number[] => Array.isArray(e) && e.length === DIMENSIONS && e.every((x) => typeof x === "number" && Number.isFinite(x));

/**
 * Stores the chunks of one version and marks it chunked. Must run inside the caller's transaction, after the document
 * row and the version row have been locked.
 *
 * With `requireEmbeddings` (the worker) every chunk must carry a valid 1536-number embedding; they are written together
 * with the chunks and `embeddings_complete_at` is set in the same statement as `chunks_complete_at`. A zero-chunk
 * version has nothing to embed and gets both markers.
 *
 * Idempotent: a version whose work is already complete is left alone. Otherwise leftovers of THIS version are replaced.
 * Only this version's chunks are ever touched, and never those of a version that is active.
 * Returns true when chunks were written.
 */
export async function storeChunks(
  client: Pick<PoolClient, "query">,
  v: { versionId: string; documentId: string; userId: string; chunks: ChunkInput[] },
  opts: { allowActive?: boolean; requireEmbeddings?: boolean } = {},
): Promise<boolean> {
  const state = await client.query(
    "SELECT chunks_complete_at, embeddings_complete_at, is_active FROM document_versions WHERE id = $1 FOR UPDATE",
    [v.versionId],
  );
  if (state.rowCount !== 1) throw new Error("version not found");
  const { chunks_complete_at: chunked, embeddings_complete_at: embedded } = state.rows[0];
  if (embedded) return false;
  if (chunked && !opts.requireEmbeddings) return false;
  if (opts.requireEmbeddings && !v.chunks.every((c) => isVector(c.embedding))) {
    throw new Error("every chunk needs a valid embedding before the version can be completed");
  }
  if (state.rows[0].is_active) {
    // Only the backfill may fill an active version, and only when it has no chunk rows at all: nothing is ever deleted from it.
    if (!opts.allowActive) throw new Error("refusing to rewrite the chunks of an active version");
    const existing = await client.query("SELECT 1 FROM chunks WHERE version_id = $1 LIMIT 1", [v.versionId]);
    if (existing.rowCount) throw new Error("active version already has chunk rows without a completion marker");
  } else {
    await client.query("DELETE FROM chunks WHERE version_id = $1", [v.versionId]);
  }
  for (let i = 0; i < v.chunks.length; i += BATCH) {
    const part = v.chunks.slice(i, i + BATCH);
    await client.query(
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, type, content, page_start, page_end, section_path, embedding)
       SELECT $1::uuid, $2::uuid, $3::uuid, t.idx, t.type, t.content, t.ps, t.pe, t.sp, t.emb::vector(1536)
         FROM unnest($4::int[], $5::text[], $6::text[], $7::int[], $8::int[], $9::text[], $10::text[]) AS t(idx, type, content, ps, pe, sp, emb)`,
      [
        v.userId,
        v.documentId,
        v.versionId,
        part.map((c) => c.index),
        part.map((c) => c.type),
        part.map((c) => c.content),
        part.map((c) => c.pageStart),
        part.map((c) => c.pageEnd),
        part.map((c) => c.sectionPath),
        part.map((c) => (opts.requireEmbeddings && c.embedding ? `[${c.embedding.join(",")}]` : null)),
      ],
    );
  }
  await client.query(
    `UPDATE document_versions
        SET chunks_complete_at = now(), chunk_count = $2,
            embeddings_complete_at = CASE WHEN $3::boolean THEN now() ELSE NULL END
      WHERE id = $1`,
    [v.versionId, v.chunks.length, !!opts.requireEmbeddings],
  );
  return true;
}
