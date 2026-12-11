import { pool } from "../db/pool.js";
import { processStoredFile, PermanentError } from "../documents/extract.js";
import { storeChunks } from "../documents/chunkstore.js";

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
