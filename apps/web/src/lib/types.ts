export type DocumentStatus = "uploading" | "processing" | "ready" | "failed";
export type FileType = "pdf" | "docx" | "txt";

export interface PendingVersion {
  version: number;
  status: "processing" | "failed";
  error: string | null;
}

export interface DocumentItem {
  id: string;
  name: string;
  fileType: FileType;
  sizeBytes: number;
  version: number; // the active version (or the latest one if none is active yet)
  uploadedAt: string; // ISO date
  status: Exclude<DocumentStatus, "uploading">; // "uploading" only exists in the browser while the file is being sent
  error: string | null;
  warning: string | null;
  pageCount: number | null;
  versionCount: number;
  pendingVersion: PendingVersion | null; // a newer version still processing, or one that failed while the version above stays active
}

export interface VersionItem {
  version: number;
  isActive: boolean;
  status: "ready" | "processing" | "failed";
  fileName: string;
  fileType: FileType;
  sizeBytes: number;
  pageCount: number | null;
  error: string | null;
  warning: string | null;
  uploadedAt: string;
  activatedAt: string | null;
  fileAvailable: boolean;
}

export interface Usage {
  documents: number;
  maxDocuments: number;
  bytes: number;
  maxBytes: number;
  maxFileBytes: number;
}

export interface User {
  id: string;
  email: string;
  name?: string | null;
}

export interface ConsentDisclosure {
  version: number;
  title: string;
  points: string[];
}

export interface ConsentState {
  accepted: boolean;
  acceptedAt: string | null;
  disclosure: ConsentDisclosure;
}

export type AnswerOutcome = "answered" | "insufficient_evidence" | "unrelated" | "unsupported";

/** A source under an answer. Built by the server from a passage that was retrieved for that question. */
export interface Citation {
  n: number;
  chunkId: string;
  documentId: string;
  documentName: string;
  version: number;
  chunkIndex: number;
  pageStart: number | null; // null when the file has no pages (e.g. TXT)
  pageEnd: number | null;
  sectionPath: string | null;
  quote: string | null; // a verified word-for-word excerpt, or null
  excerpt: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  outcome: AnswerOutcome | null;
  citations: Citation[];
  scope: { documentId: string; documentName: string } | null;
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatExchange {
  conversation: Conversation;
  messages: ChatMessage[];
  replayed?: boolean;
}
