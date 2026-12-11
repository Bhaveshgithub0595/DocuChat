import type { PoolClient } from "pg";

export const KEEP_VERSIONS = 5;
export const KEEP_FAILED = 5;

/**
 * Marks versions that fall outside the retention window as pruned. Must run inside the caller's transaction,
 * after the document row has been locked. Pruned versions disappear from the API at once; the worker removes
 * their file and row afterwards.
 *  - Ready/superseded versions: the latest KEEP_VERSIONS by number are kept.
 *  - Failed versions (history only, their file is already gone): the latest KEEP_FAILED are kept.
 *  - The active version and anything in flight are never touched.
 */
export async function applyRetention(client: Pick<PoolClient, "query">, documentId: string) {
  await client.query(
    `UPDATE document_versions
        SET pruned_at = now(), next_cleanup_at = now()
      WHERE document_id = $1 AND pruned_at IS NULL AND NOT is_active
        AND status IN ('ready', 'superseded')
        AND id NOT IN (SELECT id FROM document_versions
                        WHERE document_id = $1 AND pruned_at IS NULL AND status IN ('ready', 'superseded')
                        ORDER BY n DESC LIMIT $2)`,
    [documentId, KEEP_VERSIONS],
  );
  await client.query(
    `UPDATE document_versions
        SET pruned_at = now(), next_cleanup_at = now()
      WHERE document_id = $1 AND pruned_at IS NULL AND NOT is_active AND status = 'failed'
        AND id NOT IN (SELECT id FROM document_versions
                        WHERE document_id = $1 AND pruned_at IS NULL AND status = 'failed'
                        ORDER BY n DESC LIMIT $2)`,
    [documentId, KEEP_FAILED],
  );
}
