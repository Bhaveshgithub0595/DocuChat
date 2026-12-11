import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { PermanentError, processStoredFile } from "../documents/extract.js";

export interface Job {
  id: string;
  document_id: string;
  user_id: string;
  storage_key: string;
  file_type: "pdf" | "docx" | "txt";
  size_bytes: string;
  sha256: string;
  attempts: number;
  lease_token: string;
}

/**
 * Versions that already used all their attempts become Failed instead of being retried forever.
 * This also covers jobs whose worker crashed on the last attempt (processing with an expired lease).
 */
export async function failExhausted(scope?: { userId?: string }) {
  const { rowCount } = await pool.query(
    `UPDATE document_versions
        SET status='failed', error='Processing did not finish after several attempts.',
            finished_at=now(), locked_until=NULL, lease_token=NULL
      WHERE attempts >= $1
        AND (status='uploaded' OR (status='processing' AND locked_until < now()))
        AND ($2::uuid IS NULL OR user_id = $2)`,
    [config.maxJobAttempts, scope?.userId ?? null],
  );
  return rowCount ?? 0;
}

/** Atomically claim one job (new, retry due, or abandoned by a crashed worker). Each claim gets a fresh lease token. */
export async function claimNextJob(scope?: { userId?: string }): Promise<Job | null> {
  await failExhausted(scope);
  const { rows } = await pool.query(
    `WITH c AS (
       SELECT v.id FROM document_versions v
       JOIN documents d ON d.id = v.document_id AND d.status = 'active'
       WHERE v.attempts < $1
         AND v.next_attempt_at <= now()
         AND (v.status = 'uploaded' OR (v.status = 'processing' AND v.locked_until < now()))
         AND ($3::uuid IS NULL OR v.user_id = $3)
       ORDER BY v.next_attempt_at
       LIMIT 1
       FOR UPDATE OF v SKIP LOCKED
     )
     UPDATE document_versions v
        SET status='processing', attempts = v.attempts + 1, lease_token = gen_random_uuid(),
            locked_until = now() + make_interval(secs => $2), started_at = COALESCE(v.started_at, now())
       FROM c WHERE v.id = c.id
     RETURNING v.id, v.document_id, v.user_id, v.storage_key, v.file_type, v.size_bytes, v.sha256, v.attempts, v.lease_token`,
    [config.maxJobAttempts, config.leaseMs / 1000, scope?.userId ?? null],
  );
  return rows[0] ?? null;
}

/** Only the current lease holder, on a still-active document, can mark a version ready. */
export async function completeJob(job: Job, result: { pageCount: number | null; warning: string | null }) {
  const { rowCount } = await pool.query(
    `UPDATE document_versions v
        SET status='ready', is_active=true, page_count=$3, warning=$4, error=NULL,
            activated_at=now(), finished_at=now(), locked_until=NULL
      WHERE v.id=$1 AND v.lease_token=$2 AND v.status='processing'
        AND EXISTS (SELECT 1 FROM documents d WHERE d.id = v.document_id AND d.status = 'active')`,
    [job.id, job.lease_token, result.pageCount, result.warning],
  );
  return rowCount === 1;
}

export async function failJob(job: Job, message: string) {
  const { rowCount } = await pool.query(
    `UPDATE document_versions
        SET status='failed', error=$3, finished_at=now(), locked_until=NULL, lease_token=NULL
      WHERE id=$1 AND lease_token=$2 AND status='processing'`,
    [job.id, job.lease_token, message],
  );
  return rowCount === 1;
}

/** Temporary problem: queue again with exponential backoff, unless attempts are used up. */
export async function retryJob(job: Job) {
  if (job.attempts >= config.maxJobAttempts) return failJob(job, "Processing failed after several attempts. Please upload the file again.");
  const delaySecs = (config.retryBaseMs / 1000) * 2 ** (job.attempts - 1);
  const { rowCount } = await pool.query(
    `UPDATE document_versions
        SET status='uploaded', locked_until=NULL, lease_token=NULL, next_attempt_at = now() + make_interval(secs => $3)
      WHERE id=$1 AND lease_token=$2 AND status='processing'`,
    [job.id, job.lease_token, delaySecs],
  );
  return rowCount === 1;
}

export async function runJob(job: Job) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      processStoredFile(job),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), config.jobTimeoutMs);
      }),
    ]);
    await completeJob(job, result);
  } catch (e) {
    if (e instanceof PermanentError) await failJob(job, e.message);
    else {
      console.error(`[worker] job ${job.id} attempt ${job.attempts} failed:`, e);
      await retryJob(job);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Process queued jobs until none are due. Returns how many were run. */
export async function processAvailableJobs(scope?: { userId?: string }) {
  let n = 0;
  for (;;) {
    const job = await claimNextJob(scope);
    if (!job) return n;
    await runJob(job);
    n++;
  }
}
