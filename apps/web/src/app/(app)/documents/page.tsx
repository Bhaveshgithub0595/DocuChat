"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useDocuments } from "@/lib/documents";
import type { DocumentItem } from "@/lib/types";
import { uploadFile, validateFile, type UploadHandle } from "@/lib/upload";
import { PageHeader } from "@/components/layout/PageHeader";
import { UploadDropzone } from "@/components/documents/UploadDropzone";
import { UploadQueue, type UploadEntry } from "@/components/documents/UploadQueue";
import { DocumentList } from "@/components/documents/DocumentList";
import { EmptyState } from "@/components/ui/EmptyState";
import { DocumentIcon } from "@/components/ui/icons";

const MAX_PARALLEL_UPLOADS = 2;

export default function DocumentsPage() {
  const { documents, usage, loading, error, refresh, remove } = useDocuments();
  const [uploads, setUploads] = useState<UploadEntry[]>([]);
  const handles = useRef(new Map<string, UploadHandle>());

  const patch = useCallback((key: string, change: Partial<UploadEntry>) => {
    setUploads((prev) => prev.map((u) => (u.key === key ? { ...u, ...change } : u)));
  }, []);
  const drop = useCallback((key: string) => {
    handles.current.delete(key);
    setUploads((prev) => prev.filter((u) => u.key !== key));
  }, []);

  const waiting = useRef<{ key: string; file: File; documentId?: string }[]>([]);
  const active = useRef(0);
  const pumpRef = useRef<() => void>(() => {});
  // Files stay in memory (this tab only) so a failed upload or a failed processing run can be retried with one click.
  const entryFiles = useRef(new Map<string, { file: File; documentId?: string }>());
  const sentFiles = useRef(new Map<string, File>());

  // The API allows a few uploads at once per user, so extra files wait their turn here.
  const pump = useCallback(() => {
    while (active.current < MAX_PARALLEL_UPLOADS && waiting.current.length > 0) {
      const { key, file, documentId } = waiting.current.shift()!;
      active.current++;
      const handle = uploadFile(file, (percent) => patch(key, { percent, waiting: false }), documentId);
      handles.current.set(key, handle);
      patch(key, { waiting: false });
      handle.promise
        .then(async (doc) => {
          sentFiles.current.set(doc.id, file);
          entryFiles.current.delete(key);
          await refresh(); // the new document now shows up as Processing
          drop(key);
        })
        .catch((e: Error) => {
          if (e.message === "Upload cancelled.") {
            entryFiles.current.delete(key);
            drop(key);
          } else patch(key, { error: e.message, retryable: true });
        })
        .finally(() => {
          active.current--;
          pumpRef.current();
        });
    }
  }, [patch, drop, refresh]);
  useEffect(() => {
    pumpRef.current = pump;
  }, [pump]);

  const start = useCallback(
    (file: File, target?: DocumentItem) => {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const problem = usage ? validateFile(file, usage.maxFileBytes) : null;
      const label = target ? `${file.name} (new version of ${target.name})` : file.name;
      setUploads((prev) => [...prev, { key, name: label, size: file.size, percent: 0, error: problem, waiting: !problem }]);
      if (problem) return;
      entryFiles.current.set(key, { file, documentId: target?.id });
      waiting.current.push({ key, file, documentId: target?.id });
      pump();
    },
    [usage, pump],
  );

  const retryUpload = useCallback(
    (key: string) => {
      const saved = entryFiles.current.get(key);
      if (!saved) return;
      patch(key, { error: null, percent: 0, waiting: true, retryable: false });
      waiting.current.push({ key, file: saved.file, documentId: saved.documentId });
      pump();
    },
    [patch, pump],
  );

  // Returns false when the file is no longer in memory (for example after a page reload) so the list asks for it again.
  const retryDocument = useCallback(
    (doc: DocumentItem) => {
      const file = sentFiles.current.get(doc.id);
      if (!file) return false;
      start(file, doc);
      return true;
    },
    [start],
  );

  useEffect(() => {
    for (const d of documents) if (d.status === "ready" && d.pendingVersion?.status !== "failed") sentFiles.current.delete(d.id);
  }, [documents]);

  const cancel = useCallback(
    (key: string) => {
      const queued = waiting.current.findIndex((w) => w.key === key);
      if (queued >= 0) {
        waiting.current.splice(queued, 1);
        drop(key);
      } else handles.current.get(key)?.cancel();
    },
    [drop],
  );

  return (
    <>
      <PageHeader title="Documents" description="Upload documents and ask questions about them." />
      <UploadDropzone usage={usage} onFiles={(files) => files.forEach((f) => start(f))} />
      <UploadQueue items={uploads} onCancel={cancel} onDismiss={drop} onRetry={retryUpload} />

      <h2 className="mb-3 mt-10 text-sm font-semibold uppercase tracking-wide text-slate-500">Your documents</h2>
      {error && documents.length === 0 ? (
        <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-inset ring-red-200">
          {error}
        </p>
      ) : loading ? null : documents.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
          <EmptyState
            icon={<DocumentIcon className="h-6 w-6" />}
            title="No documents yet"
            description="Documents you upload will appear here with their version, status and actions."
          />
        </div>
      ) : (
        <DocumentList documents={documents} onDelete={remove} onNewVersion={(doc, file) => start(file, doc)} onRetry={retryDocument} />
      )}
    </>
  );
}
