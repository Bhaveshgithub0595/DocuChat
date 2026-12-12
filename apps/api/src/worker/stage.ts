import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { EMBEDDING_DIMENSIONS, type StagedBatch } from "../ai/embed.js";

/** The worker no longer holds the lease for this version (it expired and another worker took over, or the version changed). */
export class LeaseLostError extends Error {
  constructor() {
    super("The processing lease was lost.");
  }
}

interface LeaseRef {
  id: string;
  lease_token: string;
}

/** Vectors saved earlier for this version. Which of them may be reused is decided by the caller (hash, model, dimensions). */
export async function loadStaged(versionId: string) {
  const { rows } = await pool.query(
    "SELECT chunk_index, content_sha256, model, dimensions, embedding::text AS embedding FROM embedding_stage WHERE version_id=$1",
    [versionId],
  );
  const out = new Map<number, { sha256: string; model: string; dimensions: number; vector: number[] }>();
  for (const r of rows) out.set(r.chunk_index, { sha256: r.content_sha256, model: r.model, dimensions: r.dimensions, vector: JSON.parse(r.embedding) });
  return out;
}

/**
 * Saves one finished batch and extends the lease, in one short transaction. The first statement locks the version row only
 * if this worker still holds a live lease on a processing version, so a stale worker can neither write nor extend anything.
 * A saved row for the same hash/model/dimensions is never touched; a row made from different input is replaced.
 * No lock is held while talking to Gemini: this runs only after a response has arrived.
 */
export async function saveStagedBatch(job: LeaseRef & { user_id: string }, model: string, items: StagedBatch[]) {
  if (items.length === 0) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lease = await client.query(
      `UPDATE document_versions SET locked_until = now() + make_interval(secs => $3)
        WHERE id=$1 AND lease_token=$2 AND status='processing' AND locked_until > now()`,
      [job.id, job.lease_token, config.leaseMs / 1000],
    );
    if (lease.rowCount !== 1) {
      await client.query("ROLLBACK");
      throw new LeaseLostError();
    }
    await client.query(
      `INSERT INTO embedding_stage (version_id, user_id, chunk_index, content_sha256, model, dimensions, embedding)
       SELECT $1, $2, t.i, t.h, $3, $4, t.v::vector
         FROM unnest($5::int[], $6::text[], $7::text[]) AS t(i, h, v)
       ON CONFLICT (version_id, chunk_index) DO UPDATE
          SET content_sha256 = EXCLUDED.content_sha256, model = EXCLUDED.model, dimensions = EXCLUDED.dimensions,
              embedding = EXCLUDED.embedding, created_at = now()
        WHERE embedding_stage.content_sha256 <> EXCLUDED.content_sha256
           OR embedding_stage.model <> EXCLUDED.model
           OR embedding_stage.dimensions <> EXCLUDED.dimensions`,
      [
        job.id,
        job.user_id,
        model,
        EMBEDDING_DIMENSIONS,
        items.map((i) => i.index),
        items.map((i) => i.sha256),
        items.map((i) => `[${i.vector.join(",")}]`),
      ],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
