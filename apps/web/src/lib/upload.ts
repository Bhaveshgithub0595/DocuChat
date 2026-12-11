import { API_URL, CSRF_HEADERS } from "./api";
import type { DocumentItem } from "./types";

export const ACCEPTED_EXTENSIONS = [".pdf", ".docx", ".txt"];

export interface UploadHandle {
  promise: Promise<DocumentItem>;
  cancel: () => void;
}

/** Uploads a new document, or (with documentId) a new version of an existing one. XMLHttpRequest because fetch can't report upload progress. */
export function uploadFile(file: File, onProgress: (percent: number) => void, documentId?: string): UploadHandle {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<DocumentItem>((resolve, reject) => {
    xhr.open("POST", documentId ? `${API_URL}/documents/${documentId}/versions` : `${API_URL}/documents`);
    xhr.withCredentials = true;
    for (const [k, v] of Object.entries(CSRF_HEADERS)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let body: { document?: DocumentItem; error?: string } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON error body */
      }
      if (xhr.status === 201 && body.document) resolve(body.document);
      else reject(new Error(body.error ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Network error. Please check your connection and try again."));
    xhr.onabort = () => reject(new Error("Upload cancelled."));
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
  return { promise, cancel: () => xhr.abort() };
}

export function validateFile(file: File, maxBytes: number): string | null {
  const lower = file.name.toLowerCase();
  if (!ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext))) return "Unsupported file type. Please upload a PDF, DOCX or TXT file.";
  if (file.size === 0) return "This file is empty.";
  if (file.size > maxBytes) return `This file is too large. The maximum size is ${Math.round(maxBytes / (1024 * 1024))} MB.`;
  return null;
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
