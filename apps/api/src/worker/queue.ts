import { config } from "../config.js";
import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";
import { PermanentError, processStoredFile } from "../documents/extract.js";
import { applyRetention } from "../documents/retention.js";
import { storeChunks } from "../documents/chunkstore.js";
import { EmbeddingRequeue, embedChunksResumable } from "../ai/embed.js";
import { AiTemporaryError } from "../ai/client.js";
import type { ChunkInput } from "../documents/chunk.js";
import { LeaseLostError, loadStaged, saveStagedBatch } from "./stage.js";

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
  /** First time any worker claimed this version; the processing cap counts from here across attempts and requeues. */
  started_at: Date;
}

/**
 * Versions that already used all their attempts become Failed instead of being retried forever.
 * This also covers jobs whose worker crashed on the last attempt (processing with an expired lease).
 */
export async function failExhausted(scope?: { userId?: string }) {
  // Saved embedding progress of the failed versions is removed in the same statement.
  const { rows } = await pool.query(
    `WITH f AS (
       UPDATE document_versions
          SET status='failed', error=CASE WHEN attempts >= $1 THEN 'Processing did not finish after several attempts.'
                                          ELSE 'Processing took longer than the allowed time.' END,
              finished_at=now(), locked_until=NULL, lease_token=NULL, next_cleanup_at=now()
        WHERE (attempts >= $1 OR started_at < now() - make_interval(secs => $3))
          AND (status='uploaded' OR (status='processing' AND locked_until < now()))
          AND ($2::uuid IS NULL OR user_id = $2)
        RETURNING id
     ), d AS (DELETE FROM embedding_stage WHERE version_id IN (SELECT id FROM f))
     SELECT count(*)::int AS n FROM f`,
    [config.maxJobAttempts, scope?.userId ?? null, config.processingCapMs / 1000],
  );
  return (rows[0]?.n as number) ?? 0;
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
     RETURNING v.id, v.document_id, v.user_id, v.storage_key, v.file_type, v.size_bytes, v.sha256, v.attempts, v.lease_token, v.started_at`,
    [config.maxJobAttempts, config.leaseMs / 1000, scope?.userId ?? null],
  );
  return rows[0] ?? null;
}

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Activates a processed version. Only the current lease holder, on a still-active document, can do this, and in one
 * transaction: the previously active version is superseded, this one becomes active and the document takes its file name.
 * The document row lock serialises this against other activations, new uploads and deletion.
 * A version older than the one already active is never activated (it is retired as superseded instead).
 */
export async function completeJob(job: Job, result: { pageCount: number | null; warning: string | null; chunks: ChunkInput[] }) {
  return inTransaction(async (client) => {
    const doc = await client.query("SELECT 1 FROM documents WHERE id=$1 AND status='active' FOR UPDATE", [job.document_id]);
    if (doc.rowCount !== 1) return false;

    const own = await client.query(
      `SELECT n, original_name FROM document_versions
        WHERE id=$1 AND lease_token=$2 AND status='processing' FOR UPDATE`,
      [job.id, job.lease_token],
    );
    if (own.rowCount !== 1) return false;
    const { n, original_name: name } = own.rows[0] as { n: number; original_name: string };

    // Chunks of this version are stored in the same transaction as its activation, so a failure leaves neither.
    await storeChunks(client, { versionId: job.id, documentId: job.document_id, userId: job.user_id, chunks: result.chunks }, { requireEmbeddings: true });

    const cur = await client.query("SELECT id, n FROM document_versions WHERE document_id=$1 AND is_active FOR UPDATE", [job.document_id]);
    if (cur.rows[0] && cur.rows[0].n > n) {
      await client.query(
        `UPDATE document_versions SET status='superseded', page_count=$2, warning=$3, error=NULL,
                finished_at=now(), locked_until=NULL, lease_token=NULL WHERE id=$1`,
        [job.id, result.pageCount, result.warning],
      );
    } else {
      if (cur.rows[0]) {
        await client.query("UPDATE document_versions SET is_active=false, status='superseded' WHERE id=$1", [cur.rows[0].id]);
      }
      await client.query(
        `UPDATE document_versions
            SET status='ready', is_active=true, page_count=$2, warning=$3, error=NULL,
                activated_at=now(), finished_at=now(), locked_until=NULL
          WHERE id=$1`,
        [job.id, result.pageCount, result.warning],
      );
      await client.query("UPDATE documents SET name=$2 WHERE id=$1", [job.document_id, name]);
    }
    await client.query("DELETE FROM embedding_stage WHERE version_id=$1", [job.id]);
    await applyRetention(client, job.document_id);
    return true;
  });
}

/** Marks the version Failed (its row and reason stay as history) and schedules removal of its file. The active version is untouched. */
export async function failJob(job: Job, message: string) {
  return inTransaction(async (client) => {
    await client.query("SELECT 1 FROM documents WHERE id=$1 FOR UPDATE", [job.document_id]);
    const { rowCount } = await client.query(
      `UPDATE document_versions
          SET status='failed', error=$3, finished_at=now(), locked_until=NULL, lease_token=NULL, next_cleanup_at=now()
        WHERE id=$1 AND lease_token=$2 AND status='processing'`,
      [job.id, job.lease_token, message],
    );
    if (rowCount !== 1) return false;
    await client.query("DELETE FROM embedding_stage WHERE version_id=$1", [job.id]);
    await applyRetention(client, job.document_id);
    return true;
  });
}

const overCap = (job: Job) => Date.now() - new Date(job.started_at).getTime() >= config.processingCapMs;
const CAP_MESSAGE = "Processing took longer than the allowed time. Please upload the file again.";

/** Temporary problem: queue again with exponential backoff, unless attempts or the overall processing time are used up. */
export async function retryJob(job: Job) {
  if (job.attempts >= config.maxJobAttempts) return failJob(job, "Processing failed after several attempts. Please upload the file again.");
  if (overCap(job)) return failJob(job, CAP_MESSAGE);
  const delaySecs = (config.retryBaseMs / 1000) * 2 ** (job.attempts - 1);
  const { rowCount } = await pool.query(
    `UPDATE document_versions
        SET status='uploaded', locked_until=NULL, lease_token=NULL, next_attempt_at = now() + make_interval(secs => $3)
      WHERE id=$1 AND lease_token=$2 AND status='processing'`,
    [job.id, job.lease_token, delaySecs],
  );
  return rowCount === 1;
}

/**
 * Saved progress exists and the provider asked us to wait (or the lease is nearly over): run again later without using up
 * a job attempt. The overall processing cap still applies, so this cannot go on forever. Saved vectors are kept.
 */
export async function requeueJob(job: Job, delayMs: number) {
  if (overCap(job)) return failJob(job, CAP_MESSAGE);
  const { rowCount } = await pool.query(
    `UPDATE document_versions
        SET status='uploaded', attempts = GREATEST(attempts - 1, 0), locked_until=NULL, lease_token=NULL,
            next_attempt_at = now() + make_interval(secs => $3)
      WHERE id=$1 AND lease_token=$2 AND status='processing'`,
    [job.id, job.lease_token, Math.max(delayMs, 1000) / 1000],
  );
  return rowCount === 1;
}

/** True while this worker still holds the lease, so it does not pay for embeddings it could not save. */
async function holdsLease(job: Job) {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM document_versions WHERE id=$1 AND lease_token=$2 AND status='processing' AND locked_until > now()",
    [job.id, job.lease_token],
  );
  return rowCount === 1;
}

export async function runJob(job: Job) {
  let timer: NodeJS.Timeout | undefined;
  const startedAt = Date.now();
  try {
    const extracted = await Promise.race([
      processStoredFile(job),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), config.jobTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!(await holdsLease(job))) return;
    if (overCap(job)) {
      await failJob(job, CAP_MESSAGE);
      return;
    }
    // Embeddings are made before the activation transaction, so no database lock is held during network calls. Every
    // finished batch is saved (with a lease check and a lease extension) so a retry or a crash resumes where it stopped.
    // The chunks are stored with the activation in completeJob. Zero chunks means no Gemini request at all.
    let leaseEnd = startedAt + config.leaseMs;
    const capEnd = new Date(job.started_at).getTime() + config.processingCapMs;
    const model = config.geminiEmbeddingModel;
    const chunks = await embedChunksResumable(extracted.chunks, {
      staged: await loadStaged(job.id),
      deadline: () => Math.min(leaseEnd - 20_000, capEnd),
      onBatch: async (items) => {
        await saveStagedBatch(job, model, items);
        leaseEnd = Date.now() + config.leaseMs;
      },
    });
    if (!(await completeJob(job, { ...extracted, chunks }))) return;
  } catch (e) {
    if (e instanceof LeaseLostError) {
      console.warn(`[worker] job ${job.id} lost its lease; another worker owns it now`);
    } else if (e instanceof PermanentError) await failJob(job, e.message);
    else if (e instanceof EmbeddingRequeue) {
      console.warn(`[worker] job ${job.id} paused for ${Math.round(e.delayMs / 1000)}s: ${e.message}`);
      await requeueJob(job, e.delayMs);
    } else {
      // AI errors are already sanitised; others are logged as before.
      console.error(`[worker] job ${job.id} attempt ${job.attempts} failed:`, e instanceof AiTemporaryError ? e.message : e);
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
