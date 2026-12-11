import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { storage } from "../storage.js";

const BACKOFF_CAP_SECS = 3600;

async function audit(documentId: string, userId: string, step: string, ok: boolean, attempt: number, detail?: string) {
  await pool.query("INSERT INTO deletion_audit (document_id, user_id, step, ok, attempt, detail, at) VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp())", [
    documentId,
    userId,
    step,
    ok,
    attempt,
    detail ?? null,
  ]);
}

async function claimDeleting(scope?: { userId?: string }) {
  // Skips documents another worker holds, and documents whose version is being processed under a live lease.
  const { rows } = await pool.query(
    `UPDATE documents SET locked_until = now() + make_interval(secs => $1)
      WHERE id = (
        SELECT d.id FROM documents d
         WHERE d.status = 'deleting'
           AND d.next_cleanup_at <= now()
           AND (d.locked_until IS NULL OR d.locked_until < now())
           AND NOT EXISTS (SELECT 1 FROM document_versions v
                            WHERE v.document_id = d.id AND v.status = 'processing' AND v.locked_until > now())
           AND ($2::uuid IS NULL OR d.user_id = $2)
         ORDER BY d.next_cleanup_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
      RETURNING id, user_id, cleanup_attempts`,
    [config.leaseMs / 1000, scope?.userId ?? null],
  );
  return rows[0] as { id: string; user_id: string; cleanup_attempts: number } | undefined;
}

/** Physically removes files and database rows of documents the user deleted. Failures are retried with backoff, never abandoned. */
export async function runCleanupOnce(scope?: { userId?: string }) {
  let done = 0;
  for (;;) {
    const doc = await claimDeleting(scope);
    if (!doc) return done;
    const attempt = doc.cleanup_attempts + 1;
    try {
      const { rows } = await pool.query("SELECT storage_key FROM document_versions WHERE document_id=$1", [doc.id]);
      for (const r of rows) await storage.remove(r.storage_key); // already-missing files are fine
      await audit(doc.id, doc.user_id, "file_deleted", true, attempt);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM documents WHERE id=$1", [doc.id]); // versions and chunks cascade
        const ins = "INSERT INTO deletion_audit (document_id, user_id, step, ok, attempt, at) VALUES ($1,$2,$3,true,$4,clock_timestamp())";
        await client.query(ins, [doc.id, doc.user_id, "rows_deleted", attempt]);
        await client.query(ins, [doc.id, doc.user_id, "completed", attempt]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
      done++;
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 500);
      const delay = Math.min(BACKOFF_CAP_SECS, 60 * 2 ** doc.cleanup_attempts);
      if (attempt >= 5) console.error(`[worker] cleanup of document ${doc.id} still failing after ${attempt} attempts: ${msg}`);
      await pool
        .query(
          `UPDATE documents SET cleanup_attempts=$2, last_error=$3, locked_until=NULL,
                  next_cleanup_at = now() + make_interval(secs => $4) WHERE id=$1`,
          [doc.id, attempt, msg, delay],
        )
        .catch(() => {});
      await audit(doc.id, doc.user_id, "file_deleted", false, attempt, msg).catch(() => {});
    }
  }
}
