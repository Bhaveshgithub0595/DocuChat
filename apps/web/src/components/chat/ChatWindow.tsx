"use client";

import { useState } from "react";
import type { DocumentItem } from "@/lib/types";
import { SendIcon } from "@/components/ui/icons";
import { ChatWelcome, MessageBubble, type ChatMessage } from "./Messages";

// Chat isn't connected to the backend yet, so the composer is disabled until `enabled` is true.
export function ChatWindow({
  documents,
  messages = [],
  enabled = false,
  onSend,
}: {
  documents: DocumentItem[];
  messages?: ChatMessage[];
  enabled?: boolean;
  onSend?: (text: string, documentId: string) => void;
}) {
  const [documentId, setDocumentId] = useState("");
  const [text, setText] = useState("");
  const canSend = enabled && documentId !== "" && text.trim() !== "";

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSend) return;
    onSend?.(text.trim(), documentId);
    setText("");
  }

  return (
    <div className="flex h-[calc(100vh-13rem)] min-h-[28rem] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:h-[calc(100vh-11rem)]">
      <div className="flex flex-col gap-2 border-b border-slate-200 px-4 py-3 sm:flex-row sm:items-center">
        <label htmlFor="doc-select" className="text-sm font-medium text-slate-600">
          Chatting with
        </label>
        <select
          id="doc-select"
          value={documentId}
          onChange={(e) => setDocumentId(e.target.value)}
          disabled={documents.length === 0}
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-400 sm:max-w-xs"
        >
          <option value="">{documents.length === 0 ? "No documents uploaded yet" : "Select a document"}</option>
          {documents
            .filter((d) => d.status === "ready")
            .map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} (v{d.version})
              </option>
            ))}
        </select>
      </div>

      <div className="flex-1 overflow-y-auto bg-slate-50/60 p-4" aria-live="polite">
        {messages.length === 0 ? (
          <ChatWelcome />
        ) : (
          <div className="space-y-4">
            {messages.map((m) => (
              <MessageBubble key={m.id} message={m} />
            ))}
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
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!enabled}
            placeholder={enabled ? "Ask a question about your document…" : "Chat is not available yet"}
            className="max-h-32 min-h-[2.75rem] flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2.5 text-sm placeholder:text-slate-400 disabled:bg-slate-50"
          />
          <button
            type="submit"
            disabled={!canSend}
            aria-label="Send question"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <SendIcon className="h-5 w-5" />
          </button>
        </div>
        {!enabled && (
          <p className="mt-2 text-xs text-amber-700">
            Chat is not connected yet. It will be enabled after document upload and processing are built.
          </p>
        )}
      </form>
    </div>
  );
}
