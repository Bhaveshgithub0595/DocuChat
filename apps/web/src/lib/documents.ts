"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { DocumentItem, Usage } from "./types";

const POLL_MS = 2000;

interface DocumentsResponse {
  documents: DocumentItem[];
  usage: Usage;
}

export function useDocuments() {
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const hiddenIds = useRef(new Set<string>()); // deleted ids, so an in-flight poll can't bring them back

  const refresh = useCallback(async () => {
    try {
      const data = await api<DocumentsResponse>("/documents");
      setDocuments(data.documents.filter((d) => !hiddenIds.current.has(d.id)));
      setUsage(data.usage);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load documents.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Poll only while something (a document or a new version of one) is still being processed.
  const anyProcessing = documents.some((d) => d.status === "processing" || d.pendingVersion?.status === "processing");
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [anyProcessing, refresh]);

  const remove = useCallback(
    async (doc: DocumentItem) => {
      await api(`/documents/${doc.id}`, { method: "DELETE" });
      hiddenIds.current.add(doc.id);
      setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
      void refresh();
    },
    [refresh],
  );

  return { documents, usage, loading, error, refresh, remove };
}
