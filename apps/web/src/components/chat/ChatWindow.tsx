"use client";

import { useEffect, useRef, useState } from "react";
import type { ConsentState, DocumentItem, SearchResponse } from "@/lib/types";
import { acceptConsent, getConsent, searchDocuments } from "@/lib/retrieval";
import { SendIcon } from "@/components/ui/icons";
import { ChatWelcome, MessageBubble } from "./Messages";
import { ConsentNotice } from "./ConsentNotice";
import { PassageList } from "./PassageList";

interface Entry {
  id: number;
  question: string;
  scope: string;
  state: "loading" | "done" | "error";
  response?: SearchResponse;
  error?: string;
}

// Retrieval only: a question returns the matching passages from the user's documents. No answer is generated yet.
export function ChatWindow({ documents }: { documents: DocumentItem[] }) {
  const [documentId, setDocumentId] = useState("");
  const [text, setText] = useState("");
  const [consent, setConsent] = useState<ConsentState | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const nextId = useRef(1);
  const end = useRef<HTMLDivElement>(null);
  const busy = entries.some((e) => e.state === "loading");
  const readyDocs = documents.filter((d) => d.status === "ready");
  const canSend = !!consent?.accepted && !busy && text.trim() !== "" && readyDocs.length > 0;

  useEffect(() => {
    getConsent()
      .then(setConsent)
      .catch((e) => setConsentError(e instanceof Error ? e.message : "Could not load the data-use notice."));
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [entries]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSend) return;
    const question = text.trim();
    const id = nextId.current++;
    const scope = documentId ? (readyDocs.find((d) => d.id === documentId)?.name ?? "selected document") : "all your documents";
    setText("");
    setEntries((list) => [...list, { id, question, scope, state: "loading" }]);
    try {
      const response = await searchDocuments(question, documentId || null);
      setEntries((list) => list.map((x) => (x.id === id ? { ...x, state: "done", response } : x)));
    } catch (err) {
      const error = err instanceof Error ? err.message : "Search failed.";
      setEntries((list) => list.map((x) => (x.id === id ? { ...x, state: "error", error } : x)));
    }
  }

  async function accept() {
    if (!consent) return;
    setConsent(await acceptConsent(consent.disclosure.version));
  }

  return (
    <div className="flex h-[calc(100vh-13rem)] min-h-[28rem] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:h-[calc(100vh-11rem)]">
      <div className="flex flex-col gap-2 border-b border-slate-200 px-4 py-3 sm:flex-row sm:items-center">
        <label htmlFor="doc-select" className="text-sm font-medium text-slate-600">
          Search in
        </label>
        <select
          id="doc-select"
          value={documentId}
          onChange={(e) => setDocumentId(e.target.value)}
          disabled={readyDocs.length === 0}
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-400 sm:max-w-xs"
        >
          <option value="">{readyDocs.length === 0 ? "No ready documents yet" : "All my documents"}</option>
          {readyDocs.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name} (v{d.version})
            </option>
          ))}
        </select>
      </div>

      <div className="flex-1 overflow-y-auto bg-slate-50/60 p-4" aria-live="polite">
        {consentError ? (
          <p role="alert" className="text-sm text-red-700">
            {consentError}
          </p>
        ) : consent && !consent.accepted ? (
          <ConsentNotice disclosure={consent.disclosure} onAccept={accept} />
        ) : entries.length === 0 ? (
          <ChatWelcome />
        ) : (
          <div className="space-y-4">
            {entries.map((x) => (
              <div key={x.id} className="space-y-2">
                <MessageBubble message={{ id: String(x.id), role: "user", text: x.question }} />
                <div className="text-sm">
                  {x.state === "loading" && <p className="text-slate-500">Searching {x.scope}…</p>}
                  {x.state === "error" && (
                    <p role="alert" className="text-red-700">
                      {x.error}
                    </p>
                  )}
                  {x.state === "done" && x.response && <PassageList response={x.response} />}
                </div>
              </div>
            ))}
            <div ref={end} />
          </div>
        )}
      </div>

      <form onSubmit={submit} className="border-t border-slate-200 p-3">
        <div className="flex items-end gap-2">
          <label htmlFor="question" className="sr-only">
            Your question
          </label>
          <textarea
            id="question"
            rows={1}
            maxLength={1000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            disabled={!consent?.accepted || readyDocs.length === 0}
            placeholder={consent?.accepted ? "Ask a question about your documents…" : "Accept the data-use notice to search"}
            className="max-h-32 min-h-[2.75rem] flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2.5 text-sm placeholder:text-slate-400 disabled:bg-slate-50"
          />
          <button
            type="submit"
            disabled={!canSend}
            aria-label="Search"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <SendIcon className="h-5 w-5" />
          </button>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Questions are sent to Google Gemini (free tier). Use dummy or public documents only. Answer generation is not built yet.
        </p>
      </form>
    </div>
  );
}
