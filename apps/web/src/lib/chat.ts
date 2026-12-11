import { api } from "./api";
import type { ChatExchange, ChatMessage, Conversation } from "./types";

export const sendChat = (input: { conversationId: string; clientRequestId: string; message: string; documentId: string | null }) =>
  api<ChatExchange>("/ai/chat", {
    method: "POST",
    body: JSON.stringify({ ...input, documentId: input.documentId || undefined }),
  });

export const listConversations = () => api<{ conversations: Conversation[] }>("/ai/conversations").then((r) => r.conversations);

export const loadConversation = (id: string) => api<{ conversation: Conversation; messages: ChatMessage[] }>(`/ai/conversations/${id}`);

export const deleteConversation = (id: string) => api<void>(`/ai/conversations/${id}`, { method: "DELETE" });
