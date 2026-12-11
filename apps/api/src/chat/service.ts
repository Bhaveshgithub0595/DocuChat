import { pool } from "../db/pool.js";
import { HttpError } from "../errors.js";
import { AnswerFormatError, FIXED_TEXT, NO_DOCUMENTS_TEXT, generateAnswer, type Citation, type GeneratedAnswer, type HistoryItem, type Outcome } from "../ai/answer.js";
import { safeAiError, searchPassages } from "../retrieval/search.js";

/** Passages sent to the model per question. Fewer keeps the prompt focused and the free-tier token use low. */
export const CHAT_PASSAGES = 6;
export const MAX_MESSAGES_PER_CONVERSATION = 200;
const TITLE_CHARS = 60;

export interface MessageDto {
  id: string;
  role: "user" | "assistant";
  text: string;
  outcome: Outcome | null;
  citations: Citation[];
  /** For a user message: the document the question was limited to, if any. */
  scope: { documentId: string; documentName: string } | null;
  createdAt: string;
}
export interface ConversationDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

const toConversation = (r: any): ConversationDto => ({
  id: r.id,
  title: r.title,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});
const toMessage = (r: any): MessageDto => ({
  id: r.id,
  role: r.role,
  text: r.content?.text ?? "",
  outcome: r.outcome,
  citations: r.role === "assistant" ? r.citations : [],
  scope: r.content?.scope ?? null,
  createdAt: new Date(r.created_at).toISOString(),
});
const MESSAGE_COLUMNS = "id, role, content, outcome, citations, created_at";

const notFound = () => new HttpError(404, "conversation_not_found", "Conversation not found.");

export function titleFrom(message: string) {
  const flat = message.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join("").trim()}…` : flat;
}

export async function listConversations(userId: string): Promise<ConversationDto[]> {
  const { rows } = await pool.query("SELECT id, title, created_at, updated_at FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC, id LIMIT 100", [userId]);
  return rows.map(toConversation);
}

export async function getConversation(userId: string, id: string) {
  const conv = await pool.query("SELECT id, title, created_at, updated_at FROM conversations WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!conv.rowCount) throw notFound();
  const { rows } = await pool.query(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = $1 AND user_id = $2 ORDER BY seq`, [id, userId]);
  return { conversation: toConversation(conv.rows[0]), messages: rows.map(toMessage) };
}

export async function deleteConversation(userId: string, id: string) {
  const res = await pool.query("DELETE FROM conversations WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!res.rowCount) throw notFound();
}

/**
 * Deletes every saved answer that cites a document (and the question it answered), then conversations left empty.
 * Called inside the transaction that marks the document as deleting, so a deleted document leaves no excerpts or
 * answers derived from it in chat history. Runs on the caller's connection.
 */
export async function removeChatContentForDocument(client: { query: typeof pool.query }, userId: string, documentId: string) {
  await client.query(
    `WITH gone AS (
       DELETE FROM messages
        WHERE user_id = $1 AND role = 'assistant' AND citations @> jsonb_build_array(jsonb_build_object('documentId', $2::text))
        RETURNING conversation_id, client_request_id
     )
     DELETE FROM messages m USING gone g
      WHERE m.user_id = $1 AND m.role = 'user' AND m.conversation_id = g.conversation_id AND m.client_request_id = g.client_request_id`,
    [userId, documentId],
  );
  await client.query(
    "DELETE FROM conversations c WHERE c.user_id = $1 AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)",
    [userId],
  );
}

/** The saved question + answer pair of one request, or null when that request was never completed. */
async function savedExchange(userId: string, conversationId: string, requestId: string) {
  const { rows } = await pool.query(
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = $1 AND user_id = $2 AND client_request_id = $3 ORDER BY seq`,
    [conversationId, userId, requestId],
  );
  if (rows.length !== 2) return null;
  const conv = await pool.query("SELECT id, title, created_at, updated_at FROM conversations WHERE id = $1 AND user_id = $2", [conversationId, userId]);
  return { conversation: toConversation(conv.rows[0]), messages: rows.map(toMessage) };
}

export interface SendInput {
  conversationId: string;
  clientRequestId: string;
  message: string;
  documentId?: string | null;
}

/**
 * Answers one question and saves it. Consent must already have been checked (this sends the question and excerpts to Google).
 *
 * Order matters for safety: everything that can fail (retrieval, generation, validation) happens BEFORE anything is
 * written, and the question, the answer and the conversation are then saved in ONE transaction. A failed or rejected
 * generation therefore leaves the history untouched and the same request can simply be sent again. `clientRequestId`
 * makes that retry idempotent: if the answer was already saved, it is returned instead of being generated again.
 */
export async function sendMessage(userId: string, input: SendInput) {
  const { conversationId, clientRequestId } = input;
  const message = input.message.trim();
  const documentId = input.documentId ?? null;

  const existing = await pool.query("SELECT user_id FROM conversations WHERE id = $1", [conversationId]);
  if (existing.rowCount && existing.rows[0].user_id !== userId) throw notFound(); // same answer as "does not exist"
  if (existing.rowCount) {
    const done = await savedExchange(userId, conversationId, clientRequestId);
    if (done) return { ...done, replayed: true };
    const count = await pool.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1", [conversationId]);
    if (count.rows[0].n >= MAX_MESSAGES_PER_CONVERSATION) {
      throw new HttpError(409, "conversation_full", "This conversation is full. Please start a new chat.");
    }
  }

  const history: HistoryItem[] = existing.rowCount
    ? (
        await pool.query(
          "SELECT role, content->>'text' AS text FROM messages WHERE conversation_id = $1 AND user_id = $2 ORDER BY seq DESC LIMIT 6",
          [conversationId, userId],
        )
      ).rows
        .reverse()
        .map((r) => ({ role: r.role, text: r.text ?? "" }))
    : [];

  // Retrieval enforces ownership, the active version, and the completion markers (see retrieval/search.ts).
  const found = await searchPassages(userId, { query: message, documentId, limit: CHAT_PASSAGES });
  let answer: GeneratedAnswer;
  if (found.results.length === 0) {
    // Nothing relevant was retrieved, so no excerpt exists to send and no generation request is made.
    answer = {
      outcome: "insufficient_evidence",
      text: found.status === "no_searchable_content" ? NO_DOCUMENTS_TEXT : FIXED_TEXT.insufficient_evidence,
      citations: [],
    };
  } else {
    try {
      answer = await generateAnswer(message, found.results, history);
    } catch (e) {
      if (e instanceof AnswerFormatError) {
        console.warn(`[ai] unusable model answer: ${e.message.slice(0, 200)}`);
        throw new HttpError(502, "ai_invalid_response", "The AI service returned an unusable answer. Please try again.");
      }
      throw safeAiError(e);
    }
  }

  const scope = documentId ? { documentId, documentName: found.results[0]?.documentName ?? (await documentName(userId, documentId)) } : null;
  return persist(userId, { conversationId, clientRequestId, message, scope, answer });
}

async function documentName(userId: string, documentId: string) {
  const { rows } = await pool.query("SELECT name FROM documents WHERE id = $1 AND user_id = $2", [documentId, userId]);
  return rows[0]?.name ?? "";
}

async function persist(
  userId: string,
  p: { conversationId: string; clientRequestId: string; message: string; scope: MessageDto["scope"]; answer: GeneratedAnswer },
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [p.conversationId, userId, titleFrom(p.message)]);
    // Locking the conversation row serialises concurrent sends to the same conversation.
    const lock = await client.query("SELECT user_id FROM conversations WHERE id = $1 FOR UPDATE", [p.conversationId]);
    if (lock.rows[0]?.user_id !== userId) throw notFound();

    const dup = await client.query("SELECT 1 FROM messages WHERE conversation_id = $1 AND client_request_id = $2 AND role = 'assistant'", [p.conversationId, p.clientRequestId]);
    if (dup.rowCount) {
      // A parallel identical request finished first: return its saved result and add nothing.
      await client.query("ROLLBACK");
      const done = await savedExchange(userId, p.conversationId, p.clientRequestId);
      if (done) return { ...done, replayed: true };
      throw new HttpError(409, "conflict", "Please try again.");
    }

    if (p.answer.citations.length) {
      // The cited documents must still exist and the cited versions must still be the active ones. The share lock
      // blocks a concurrent delete, so an answer can never be saved for a document that was just removed.
      const ids = [...new Set(p.answer.citations.map((c) => c.documentId))];
      const live = await client.query(
        `SELECT d.id, v.n FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.is_active
          WHERE d.id = ANY($1::uuid[]) AND d.user_id = $2 AND d.status = 'active' AND d.deleted_at IS NULL FOR SHARE OF d, v`,
        [ids, userId],
      );
      const active = new Map(live.rows.map((r) => [r.id, r.n]));
      if (p.answer.citations.some((c) => active.get(c.documentId) !== c.version)) {
        throw new HttpError(409, "sources_changed", "Your documents changed while the answer was being prepared. Please ask again.");
      }
    }

    await client.query(
      "INSERT INTO messages (user_id, conversation_id, client_request_id, role, content) VALUES ($1, $2, $3, 'user', $4::jsonb)",
      [userId, p.conversationId, p.clientRequestId, JSON.stringify({ text: p.message, ...(p.scope ? { scope: p.scope } : {}) })],
    );
    await client.query(
      "INSERT INTO messages (user_id, conversation_id, client_request_id, role, content, outcome, citations) VALUES ($1, $2, $3, 'assistant', $4::jsonb, $5, $6::jsonb)",
      [userId, p.conversationId, p.clientRequestId, JSON.stringify({ text: p.answer.text }), p.answer.outcome, JSON.stringify(p.answer.citations)],
    );
    await client.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [p.conversationId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if ((e as any)?.code === "23505") {
      const done = await savedExchange(userId, p.conversationId, p.clientRequestId);
      if (done) return { ...done, replayed: true };
    }
    throw e;
  } finally {
    client.release();
  }
  const done = await savedExchange(userId, p.conversationId, p.clientRequestId);
  if (!done) throw new Error("saved exchange not found");
  return { ...done, replayed: false };
}
