import "dotenv/config";
import path from "node:path";

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
};

// Read at call time (not destructured at import) so tests can adjust limits.
export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://cwyd:cwyd@localhost:5432/cwyd",
  jwtSecret: process.env.JWT_SECRET || "dev-only-secret-change-me",
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
  isProd: process.env.NODE_ENV === "production",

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
  // These grace periods must stay well above uploadTimeoutMs so files that are still arriving are never swept.
  ledgerGraceMs: 2 * 60 * 60 * 1000,
  tmpGraceMs: 2 * 60 * 60 * 1000,
  orphanGraceMs: 24 * 60 * 60 * 1000,
};

if (config.isProd && config.jwtSecret === "dev-only-secret-change-me") {
  throw new Error("JWT_SECRET must be set in production");
}
