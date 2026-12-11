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

export interface RetrievedPassage {
  chunkId: string;
  documentId: string;
  documentName: string;
  version: number;
  chunkIndex: number;
  type: "text" | "table" | "figure";
  pageStart: number | null; // null when the file has no pages (e.g. TXT)
  pageEnd: number | null;
  sectionPath: string | null;
  text: string;
  similarity: number;
  matchedBy: ("vector" | "keyword")[];
  score: number;
}

export interface SearchResponse {
  status: "ok" | "no_searchable_content" | "no_matches";
  results: RetrievedPassage[];
}
