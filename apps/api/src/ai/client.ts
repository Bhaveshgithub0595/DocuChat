import { GoogleGenAI } from "@google/genai";
import { config } from "../config.js";
import { PermanentError } from "../documents/extract.js";

/** AI is not set up on the server. Retrying cannot help until an administrator fixes the configuration. */
export class AiNotConfiguredError extends PermanentError {
  constructor(detail = "the Gemini API key is missing") {
    super(`AI is not configured (${detail}). Ask the administrator to set it up, then upload the file again.`);
  }
}

/** A temporary provider problem (network, timeout, rate limit, server error). The worker retries these with backoff. */
export class AiTemporaryError extends Error {}

/** Checks the configuration and fails with a clear message. Never echoes the key. */
export function requireAiConfig(opts: { model: "embedding" | "chat" } = { model: "embedding" }) {
  const key = config.geminiApiKey;
  if (!key || !key.trim()) throw new AiNotConfiguredError();
  if (key !== key.trim() || /\s/.test(key) || /[^\x21-\x7e]/.test(key)) throw new AiNotConfiguredError("the Gemini API key has an invalid format");
  const model = opts.model === "embedding" ? config.geminiEmbeddingModel : config.geminiChatModel;
  if (!model || !model.trim() || /[^A-Za-z0-9._-]/.test(model)) throw new AiNotConfiguredError(`the ${opts.model} model name is empty or invalid`);
  if (config.geminiBaseUrl) {
    try {
      const u = new URL(config.geminiBaseUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("protocol");
    } catch {
      throw new AiNotConfiguredError("GEMINI_BASE_URL is not a valid http(s) URL");
    }
  }
  if (!Number.isFinite(config.geminiTimeoutMs) || config.geminiTimeoutMs <= 0) throw new AiNotConfiguredError("GEMINI_TIMEOUT_MS must be a positive number");
  return { apiKey: key, model };
}

/**
 * The only place that creates a Gemini client (official @google/genai SDK).
 * Retries are configured deliberately and only here: the SDK retries transient statuses (408, 429, 5xx) and network
 * failures with exponential backoff, at most `geminiMaxAttempts` requests in total. The application adds no second retry
 * layer inside a call; the worker's own job retry (with a longer backoff) is the only other layer.
 */
export function geminiClient() {
  const { apiKey } = requireAiConfig();
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      ...(config.geminiBaseUrl ? { baseUrl: config.geminiBaseUrl } : {}),
      timeout: config.geminiTimeoutMs,
      retryOptions: {
        attempts: config.geminiMaxAttempts,
        initialDelay: config.geminiRetryInitialDelaySec,
        maxDelay: config.geminiRetryMaxDelaySec,
        httpStatusCodes: [408, 429, 500, 502, 503, 504],
      },
    },
  });
}

/**
 * Converts any provider failure into one of our own safe errors. The provider's message, headers and request are never
 * copied, so nothing from the request (document text, credentials) can reach users or logs through it.
 */
export function toSafeAiError(e: unknown): Error {
  if (e instanceof PermanentError || e instanceof AiTemporaryError) return e;
  const safe = classifyProviderError(e);
  // Diagnostics only: HTTP status, error class names and our own safe message. Never the provider message, request or key.
  const status = (e as any)?.status;
  console.warn(
    `[ai] provider call failed: status=${typeof status === "number" ? status : "none"} cause=${String((e as any)?.name ?? "unknown").slice(0, 60)} -> ${safe.constructor.name}: ${safe.message}`,
  );
  return safe;
}

function classifyProviderError(e: unknown): Error {
  const status = typeof (e as any)?.status === "number" ? ((e as any).status as number) : undefined;
  if (status === 401 || status === 403) return new PermanentError("The AI service rejected the server's credentials. Ask the administrator to check the API key.");
  if (status === 404) return new PermanentError("The AI service does not know the configured model. Check GEMINI_EMBEDDING_MODEL and GEMINI_CHAT_MODEL.");
  if (status === 400 || status === 422) return new PermanentError("The AI service rejected the request. Check the configured model name and settings.");
  if (status === 429) return new AiTemporaryError("The AI service is rate limiting requests (the free tier has low limits).");
  if (status === 408 || (status !== undefined && status >= 500)) return new AiTemporaryError("The AI service had a temporary error.");
  if (status !== undefined) return new PermanentError("The AI service rejected the request.");
  if ((e as any)?.name === "AbortError" || (e as any)?.name === "TimeoutError") return new AiTemporaryError("The AI request was cancelled because it took too long.");
  return new AiTemporaryError("The AI service could not be reached.");
}
