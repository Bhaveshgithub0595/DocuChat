export type DocumentStatus = "uploading" | "processing" | "ready" | "failed";
export type FileType = "pdf" | "docx" | "txt";

export interface DocumentItem {
  id: string;
  name: string;
  fileType: FileType;
  sizeBytes: number;
  version: number;
  uploadedAt: string; // ISO date
  status: Exclude<DocumentStatus, "uploading">; // "uploading" only exists in the browser while the file is being sent
  error: string | null;
  warning: string | null;
  pageCount: number | null;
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
