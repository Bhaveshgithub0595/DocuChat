import { api } from "./api";
import type { ConsentState, SearchResponse } from "./types";

export const getConsent = () => api<ConsentState>("/ai/consent");

export const acceptConsent = (version: number) =>
  api<ConsentState>("/ai/consent", { method: "POST", body: JSON.stringify({ version }) });

export const searchDocuments = (query: string, documentId: string | null) =>
  api<SearchResponse>("/ai/search", { method: "POST", body: JSON.stringify({ query, ...(documentId ? { documentId } : {}) }) });
