import { pool } from "./db/pool.js";
import { backfillEmbeddings } from "./worker/backfill.js";

// One-off command: npm run backfill:embeddings [-- --reembed]
// (run backfill:chunks first for documents that predate chunking). --reembed replaces vectors made by another provider/model.
const reembed = process.argv.includes("--reembed");
backfillEmbeddings({ reembed })
  .then((r) => {
    console.log(`Active versions ${reembed ? "to re-embed" : "without embeddings"}: ${r.scanned}. Filled: ${r.filled}. Skipped: ${r.skipped.length}.`);
    for (const s of r.skipped) console.log(`  skipped ${s.versionId}: ${s.reason}`);
    process.exitCode = r.skipped.length ? 1 : 0;
  })
  .catch((e) => {
    console.error("Backfill failed:", (e as Error).message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
