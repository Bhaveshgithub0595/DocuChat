import "dotenv/config";
import path from "node:path";

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * Decides the Secure flag of the login cookie. Outside production it follows COOKIE_SECURE (default false). In production
 * it defaults to true, and an insecure cookie is allowed only for a plain-http loopback origin (local Docker): any other
 * WEB_ORIGIN with COOKIE_SECURE=false, or an unrecognised COOKIE_SECURE value, is a startup error rather than a silent downgrade.
 */
export function cookieSecureFor(env: NodeJS.ProcessEnv): boolean {
  const raw = env.COOKIE_SECURE;
  if (env.NODE_ENV !== "production") return raw === "true";
  if (raw !== undefined && raw !== "" && raw !== "true" && raw !== "false") throw new Error('COOKIE_SECURE must be "true" or "false"');
  const secure = raw === undefined || raw === "" ? true : raw === "true";
  if (secure) return true;
  let local = false;
  try {
    const u = new URL(env.WEB_ORIGIN ?? "http://localhost:3000");
    local = u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    /* invalid origin: not local */
  }
  if (!local) throw new Error("COOKIE_SECURE=false is only allowed in production for a plain-http localhost WEB_ORIGIN. Set COOKIE_SECURE=true when serving over HTTPS.");
  return false;
}

// Read at call time (not destructured at import) so tests can adjust limits.
export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://cwyd:cwyd@localhost:5432/cwyd",
  jwtSecret: process.env.JWT_SECRET || "dev-only-secret-change-me",
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
  isProd: process.env.NODE_ENV === "production",
  // Number of reverse proxies in front of the API (0 = none). Docker Compose sets 1 (the Next.js proxy).
  trustProxy: Number.isInteger(Number(process.env.TRUST_PROXY)) ? Number(process.env.TRUST_PROXY) : 0,
  // Cookies are Secure in production. COOKIE_SECURE=false is accepted in production only for a plain-http localhost origin
  // (local Docker); any other origin must use true, otherwise the process refuses to start (see cookieSecureFor).
  cookieSecure: cookieSecureFor(process.env),

  uploadDir: path.resolve(process.cwd(), process.env.UPLOAD_DIR ?? "uploads"),
  maxFileBytes: num(process.env.MAX_FILE_BYTES, 50 * 1024 * 1024),
  maxUserDocs: num(process.env.MAX_USER_DOCS, 50),
  maxUserBytes: num(process.env.MAX_USER_BYTES, 500 * 1024 * 1024),
  maxPdfPages: num(process.env.MAX_PDF_PAGES, 500),
  uploadsPerHour: num(process.env.UPLOADS_PER_HOUR, 30),
  concurrentUploadsPerUser: 3,
  uploadTimeoutMs: 30 * 60 * 1000,

  // Google Gemini (backend only). The key is never sent to the browser or logged.
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  geminiChatModel: process.env.GEMINI_CHAT_MODEL || "gemini-3.5-flash-lite",
  geminiEmbeddingModel: process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-2",
  // Optional override (for a proxy or a local fake in tests); empty means the official endpoint.
  geminiBaseUrl: process.env.GEMINI_BASE_URL ?? "",
  geminiTimeoutMs: num(process.env.GEMINI_TIMEOUT_MS, 60 * 1000),
  // Total requests per call including the first (the SDK retries 408/429/5xx/network errors between them).
  geminiMaxAttempts: 3,
  geminiRetryInitialDelaySec: 2,
  geminiRetryMaxDelaySec: 20,

  // Retrieval. A passage found only by meaning (no shared keyword) is dropped when its cosine similarity to the question
  // is not above this. 0 means "only drop passages with no positive relation"; calibrate with real documents before raising it.
  retrievalMinSimilarity: Math.min(num(process.env.RETRIEVAL_MIN_SIMILARITY, 0), 0.99),

  // Background worker
  maxJobAttempts: 3,
  leaseMs: 5 * 60 * 1000,
  jobTimeoutMs: 3 * 60 * 1000,
  retryBaseMs: 30 * 1000,
  // Total time one version may spend in processing across ALL attempts, rate-limit requeues and crashes (from its first claim).
  processingCapMs: 30 * 60 * 1000,
  // Background document embedding (never used for questions, which must stay fast). Smaller batches than the API maximum,
  // because the free tier throttles large bursts; the pacer below adapts further when a 429 happens.
  embedBatchItems: 32,
  embedBatchBytes: 80_000,
  // Tries per batch (the SDK's own retries are switched off for this path, so these are the only HTTP retries).
  embedBatchMaxTries: 6,
  embedRetryBaseMs: 2000,
  embedRetryMaxMs: 60_000,
  // Minimum pause between batches; doubles (up to the max) after a 429 and shrinks again after successes.
  embedMinGapMs: 2000,
  embedMaxGapMs: 30_000,
  // A wait longer than this is not slept inside the worker: progress is saved and the job is requeued instead.
  embedInlineWaitMs: 20_000,
  // These grace periods must stay well above uploadTimeoutMs so files that are still arriving are never swept.
  ledgerGraceMs: 2 * 60 * 60 * 1000,
  tmpGraceMs: 2 * 60 * 60 * 1000,
  orphanGraceMs: 24 * 60 * 60 * 1000,
};

if (config.isProd && config.jwtSecret === "dev-only-secret-change-me") {
  throw new Error("JWT_SECRET must be set in production");
}
