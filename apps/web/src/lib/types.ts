export type DocumentStatus = "uploaded" | "processing" | "ready" | "failed";

export interface DocumentItem {
  id: string;
  name: string;
  fileType: "pdf" | "docx" | "xlsx";
  version: number;
  uploadedAt: string; // ISO date
  status: DocumentStatus;
}

export interface User {
  id: string;
  email: string;
  name?: string | null;
}
