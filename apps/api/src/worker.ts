import { pool } from "./db/pool.js";
import { processAvailableJobs } from "./worker/queue.js";
import { runCleanupOnce, runVersionCleanupOnce } from "./worker/cleanup.js";
import { reconcileOnce, sweepOnce } from "./worker/sweep.js";
import { aiConfigLogLine } from "./ai/client.js";

const POLL_MS = 2000;
const SWEEP_MS = 5 * 60 * 1000;
const RECONCILE_MS = 60 * 60 * 1000;

let stopping = false;
let lastSweep = 0;
let lastReconcile = 0;

async function tick() {
  await processAvailableJobs();
  await runCleanupOnce();
  await runVersionCleanupOnce();
  const now = Date.now();
  if (now - lastSweep > SWEEP_MS) {
    lastSweep = now;
    await sweepOnce();
  }
  if (now - lastReconcile > RECONCILE_MS) {
    lastReconcile = now;
    await reconcileOnce();
  }
}

async function main() {
  console.log("[worker] started");
  console.log(`[worker] ${aiConfigLogLine()}`);
  while (!stopping) {
    try {
      await tick();
    } catch (e) {
      console.error("[worker] tick failed:", e);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  await pool.end();
  console.log("[worker] stopped");
}

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (stopping = true));
void main();
