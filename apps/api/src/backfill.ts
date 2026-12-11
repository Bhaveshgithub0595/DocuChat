import { pool } from "./db/pool.js";
import { backfillChunks } from "./worker/backfill.js";

// One-off command: npm run backfill:chunks
backfillChunks()
  .then((r) => {
    console.log(`Active versions without chunks: ${r.scanned}. Filled: ${r.filled}. Skipped: ${r.skipped.length}.`);
    for (const s of r.skipped) console.log(`  skipped ${s.versionId}: ${s.reason}`);
    process.exitCode = r.skipped.length ? 1 : 0;
  })
  .catch((e) => {
    console.error("Backfill failed:", e);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
