import { Router, type Request } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { HttpError } from "../errors.js";
import { requireAuth, type AuthedRequest } from "../middleware/auth.js";
import { csrfGuard } from "../middleware/csrf.js";
import { getConsent, recordConsent, requireConsent } from "../ai/consent.js";
import { deleteConversation, getConversation, listConversations, sendMessage } from "../chat/service.js";
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY_CHARS, searchPassages } from "../retrieval/search.js";

export const aiRouter = Router();
aiRouter.use(requireAuth, csrfGuard);

const uid = (req: Request) => (req as AuthedRequest).userId;

const searchBody = z
  .object({
    query: z.string().trim().min(1).max(MAX_QUERY_CHARS),
    documentId: z.string().uuid().nullish(),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
  })
  .strict();

// Every search costs a Gemini request, and the free tier has low quotas, so each user gets a small budget.
const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => uid(req),
  handler: (_req, res) => res.status(429).json({ error: "Too many searches. Please wait a moment.", code: "rate_limited" }),
});

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => uid(req),
  handler: (_req, res) => res.status(429).json({ error: "Too many questions. Please wait a moment.", code: "rate_limited" }),
});

const chatBody = z
  .object({
    conversationId: z.string().uuid(),
    clientRequestId: z.string().uuid(),
    message: z.string().trim().min(1).max(MAX_QUERY_CHARS),
    documentId: z.string().uuid().nullish(),
  })
  .strict();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const convId = (req: Request) => {
  if (!UUID.test(req.params.id)) throw new HttpError(404, "conversation_not_found", "Conversation not found.");
  return req.params.id;
};

aiRouter.post("/chat", chatLimiter, async (req, res, next) => {
  try {
    const parsed = chatBody.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", `Send a conversationId, a clientRequestId (both UUIDs) and a message of 1-${MAX_QUERY_CHARS} characters.`);
    }
    await requireConsent(uid(req));
    res.json(await sendMessage(uid(req), parsed.data));
  } catch (e) {
    next(e);
  }
});

aiRouter.get("/conversations", async (req, res, next) => {
  try {
    res.json({ conversations: await listConversations(uid(req)) });
  } catch (e) {
    next(e);
  }
});

aiRouter.get("/conversations/:id", async (req, res, next) => {
  try {
    res.json(await getConversation(uid(req), convId(req)));
  } catch (e) {
    next(e);
  }
});

aiRouter.delete("/conversations/:id", async (req, res, next) => {
  try {
    await deleteConversation(uid(req), convId(req));
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

aiRouter.get("/consent", async (req, res, next) => {
  try {
    res.json(await getConsent(uid(req)));
  } catch (e) {
    next(e);
  }
});

aiRouter.post("/consent", async (req, res, next) => {
  try {
    res.json(await recordConsent(uid(req), req.body?.version));
  } catch (e) {
    next(e);
  }
});

/** Retrieval only: returns the matching passages with their source information. It does not generate an answer. */
aiRouter.post("/search", searchLimiter, async (req, res, next) => {
  try {
    const parsed = searchBody.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", `Send a question (1-${MAX_QUERY_CHARS} characters), optionally a documentId and a limit (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`);
    }
    await requireConsent(uid(req));
    res.json(await searchPassages(uid(req), parsed.data));
  } catch (e) {
    next(e);
  }
});
