import { pool } from "../db/pool.js";
import { processStoredFile, PermanentError } from "../documents/extract.js";
import { storeChunks } from "../documents/chunkstore.js";
import { embedTexts } from "../ai/embed.js";

export interface BackfillReport {
  scanned: number;
  filled: number;
  skipped: { versionId: string; reason: string }[];
}

/**
 * One-off: stores chunks for ACTIVE versions that were processed before chunking existed.
 * Safe to run repeatedly: versions that already have chunks are not selected, and each one is re-checked under lock.
 * It reads the stored file and writes only chunk rows and the chunk markers. It never changes document status, activation,
 * names, warnings or files.
 */
export async function backfillChunks(scope?: { userId?: string }): Promise<BackfillReport> {
  const { rows } = await pool.query(
    `SELECT v.id, v.document_id, v.user_id, v.storage_key, v.file_type, v.size_bytes, v.sha256
       FROM document_versions v JOIN documents d ON d.id = v.document_id
      WHERE v.is_active AND v.chunks_complete_at IS NULL AND v.pruned_at IS NULL AND v.file_deleted_at IS NULL
        AND d.status = 'active' AND ($1::uuid IS NULL OR v.user_id = $1)
      ORDER BY v.created_at`,
    [scope?.userId ?? null],
  );
  const report: BackfillReport = { scanned: rows.length, filled: 0, skipped: [] };
  for (const v of rows) {
    let extracted;
    try {
      extracted = await processStoredFile(v);
    } catch (e) {
      report.skipped.push({ versionId: v.id, reason: e instanceof PermanentError ? e.message : `could not read the file (${(e as Error).message})` });
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const doc = await client.query("SELECT 1 FROM documents WHERE id=$1 AND status='active' FOR UPDATE", [v.document_id]);
      const still = await client.query("SELECT 1 FROM document_versions WHERE id=$1 AND is_active AND chunks_complete_at IS NULL", [v.id]);
      if (doc.rowCount !== 1 || still.rowCount !== 1) {
        await client.query("ROLLBACK");
        report.skipped.push({ versionId: v.id, reason: "no longer active or already chunked" });
        continue;
      }
      const wrote = await storeChunks(client, { versionId: v.id, documentId: v.document_id, userId: v.user_id, chunks: extracted.chunks }, { allowActive: true });
      await client.query("COMMIT");
      if (wrote) report.filled++;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      report.skipped.push({ versionId: v.id, reason: (e as Error).message });
    } finally {
      client.release();
    }
  }
  return report;
}

/**
 * One-off: embeds the chunks of ACTIVE versions that were chunked before embeddings existed (and sets
 * embeddings_complete_at). Writes only the embedding column of chunks that have none, plus that marker.
 * Safe to repeat. Zero-chunk versions get the marker without any request.
 *
 * With `reembed: true` (npm run backfill:embeddings -- --reembed) every active chunked version is embedded again and its
 * existing vectors are replaced, all of a version's vectors in one transaction (all old or all new, never a mix). Use it
 * after changing the embedding provider, model or text convention: vectors from different models are not comparable.
 * Chunk text, metadata, document status and activation are never touched. Repeating it is harmless (it just embeds again).
 */
export async function backfillEmbeddings(scope?: { userId?: string; reembed?: boolean }): Promise<BackfillReport> {
  const reembed = scope?.reembed === true;
  const { rows } = await pool.query(
    `SELECT v.id, v.document_id, v.chunk_count
       FROM document_versions v JOIN documents d ON d.id = v.document_id
      WHERE v.is_active AND v.chunks_complete_at IS NOT NULL AND ($2::boolean OR v.embeddings_complete_at IS NULL)
        AND d.status = 'active' AND ($1::uuid IS NULL OR v.user_id = $1)
      ORDER BY v.created_at`,
    [scope?.userId ?? null, reembed],
  );
  const report: BackfillReport = { scanned: rows.length, filled: 0, skipped: [] };
  for (const v of rows) {
    try {
      const chunks = (await pool.query("SELECT id, content FROM chunks WHERE version_id=$1 ORDER BY chunk_index", [v.id])).rows;
      if (chunks.length !== v.chunk_count) throw new Error("chunk rows do not match the recorded chunk count");
      const vectors = await embedTexts(chunks.map((c) => c.content));
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const doc = await client.query("SELECT 1 FROM documents WHERE id=$1 AND status='active' FOR UPDATE", [v.document_id]);
        const still = await client.query(
          "SELECT 1 FROM document_versions WHERE id=$1 AND is_active AND chunks_complete_at IS NOT NULL AND ($2::boolean OR embeddings_complete_at IS NULL) FOR UPDATE",
          [v.id, reembed],
        );
        if (doc.rowCount !== 1 || still.rowCount !== 1) {
          await client.query("ROLLBACK");
          report.skipped.push({ versionId: v.id, reason: "no longer active or already embedded" });
          continue;
        }
        for (let i = 0; i < chunks.length; i++) {
          await client.query("UPDATE chunks SET embedding = $2::vector(1536) WHERE id = $1 AND version_id = $3 AND ($4::boolean OR embedding IS NULL)", [
            chunks[i].id,
            `[${vectors[i].join(",")}]`,
            v.id,
            reembed,
          ]);
        }
        await client.query("UPDATE document_versions SET embeddings_complete_at = now() WHERE id=$1", [v.id]);
        await client.query("COMMIT");
        report.filled++;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      report.skipped.push({ versionId: v.id, reason: (e as Error).message });
    }
  }
  return report;
}
