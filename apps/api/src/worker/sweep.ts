import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { storage } from "../storage.js";

/**
 * Removes files that nothing owns. Safe by construction:
 *  - a file referenced by a version row is never touched,
 *  - a ledger row is claimed with a conditional DELETE, so an upload that finishes concurrently wins,
 *  - grace periods are much longer than the maximum upload time.
 */
export async function sweepOnce(scope?: { userId?: string }) {
  const userId = scope?.userId ?? null;
  let removed = 0;

  // Ledger rows whose file already belongs to a version are just stale bookkeeping.
  await pool.query(
    `DELETE FROM storage_pending p
      WHERE EXISTS (SELECT 1 FROM document_versions v WHERE v.storage_key = p.storage_key)
        AND ($1::uuid IS NULL OR p.user_id = $1)`,
    [userId],
  );

  const { rows } = await pool.query(
    `DELETE FROM storage_pending p
      WHERE p.created_at < now() - make_interval(secs => $1)
        AND ($2::uuid IS NULL OR p.user_id = $2)
        AND NOT EXISTS (SELECT 1 FROM document_versions v WHERE v.storage_key = p.storage_key)
      RETURNING p.storage_key`,
    [config.ledgerGraceMs / 1000, userId],
  );
  for (const r of rows) {
    await storage.remove(r.storage_key);
    removed++;
  }

  if (!userId) {
    for (const t of await storage.listTmp()) {
      if (Date.now() - t.mtimeMs > config.tmpGraceMs) {
        await storage.removePath(t.path);
        removed++;
      }
    }
  }
  return removed;
}

/** Safety net: files under users/ that have no version row and no ledger row and are old enough. */
export async function reconcileOnce(scope?: { userId?: string }) {
  let removed = 0;
  const prefix = scope?.userId ? `users/${scope.userId}/` : "users/";
  for (const obj of await storage.listObjects()) {
    if (!obj.key.startsWith(prefix) || Date.now() - obj.mtimeMs <= config.orphanGraceMs) continue;
    const { rows } = await pool.query(
      `SELECT 1 FROM document_versions WHERE storage_key=$1 UNION ALL SELECT 1 FROM storage_pending WHERE storage_key=$1 LIMIT 1`,
      [obj.key],
    );
    if (rows.length === 0) {
      await storage.remove(obj.key);
      removed++;
    }
  }
  return removed;
}
