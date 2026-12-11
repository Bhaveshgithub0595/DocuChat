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

async function claimVersionCleanup(scope?: { userId?: string }) {
  // Never the active version, never one that is queued or being processed, and not versions of documents being
  // deleted (the document cleanup above removes those).
  const { rows } = await pool.query(
    `UPDATE document_versions SET cleanup_locked_until = now() + make_interval(secs => $1)
      WHERE id = (
        SELECT v.id FROM document_versions v
          JOIN documents d ON d.id = v.document_id AND d.status = 'active'
         WHERE v.next_cleanup_at <= now()
           AND (v.cleanup_locked_until IS NULL OR v.cleanup_locked_until < now())
           AND NOT v.is_active
           AND v.status NOT IN ('uploaded', 'processing')
           AND (v.pruned_at IS NOT NULL OR (v.status = 'failed' AND v.file_deleted_at IS NULL))
           AND ($2::uuid IS NULL OR v.user_id = $2)
         ORDER BY v.next_cleanup_at
         LIMIT 1
         FOR UPDATE OF v SKIP LOCKED)
      RETURNING id, document_id, user_id, storage_key, pruned_at, cleanup_attempts`,
    [config.leaseMs / 1000, scope?.userId ?? null],
  );
  return rows[0] as
    | { id: string; document_id: string; user_id: string; storage_key: string; pruned_at: Date | null; cleanup_attempts: number }
    | undefined;
}

// Recorded at most once per version and step, so a retry after a crash never duplicates history.
const AUDIT_ONCE = `INSERT INTO deletion_audit (document_id, version_id, user_id, step, ok, attempt, at)
  SELECT $1::uuid, $2::uuid, $3::uuid, $4::text, true, $5::int, clock_timestamp()
   WHERE NOT EXISTS (SELECT 1 FROM deletion_audit WHERE version_id = $2::uuid AND step = $4::text AND ok)`;

/**
 * Removes the physical file of failed versions (their row stays as history) and the file and row of retired versions.
 * Every step is repeatable: a file that is already gone counts as removed, so a crash between the file removal and
 * the database update just lets the next run finish the job. Failures back off and are retried, never abandoned.
 */
export async function runVersionCleanupOnce(scope?: { userId?: string }) {
  let done = 0;
  for (;;) {
    const v = await claimVersionCleanup(scope);
    if (!v) return done;
    const attempt = v.cleanup_attempts + 1;
    try {
      await storage.remove(v.storage_key); // already-missing files are fine
      await pool.query(AUDIT_ONCE, [v.document_id, v.id, v.user_id, "file_deleted", attempt]);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (v.pruned_at) {
          await client.query(
            "DELETE FROM document_versions WHERE id=$1 AND NOT is_active AND status NOT IN ('uploaded','processing')",
            [v.id],
          );
          await client.query(AUDIT_ONCE, [v.document_id, v.id, v.user_id, "rows_deleted", attempt]);
        } else {
          await client.query(
            `UPDATE document_versions
                SET file_deleted_at = COALESCE(file_deleted_at, now()), next_cleanup_at = NULL,
                    cleanup_locked_until = NULL, cleanup_attempts = 0, cleanup_error = NULL
              WHERE id=$1`,
            [v.id],
          );
        }
        await client.query(AUDIT_ONCE, [v.document_id, v.id, v.user_id, "completed", attempt]);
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
      const delay = Math.min(BACKOFF_CAP_SECS, 60 * 2 ** v.cleanup_attempts);
      if (attempt >= 5) console.error(`[worker] cleanup of version ${v.id} still failing after ${attempt} attempts: ${msg}`);
      await pool
        .query(
          `UPDATE document_versions SET cleanup_attempts=$2, cleanup_error=$3, cleanup_locked_until=NULL,
                  next_cleanup_at = now() + make_interval(secs => $4) WHERE id=$1`,
          [v.id, attempt, msg, delay],
        )
        .catch(() => {});
    }
  }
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
