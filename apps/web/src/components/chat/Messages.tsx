"use client";

import { useState } from "react";
import { API_URL } from "@/lib/api";
import type { ChatMessage as Message, Citation } from "@/lib/types";
import { QuoteIcon } from "@/components/ui/icons";

export function pageLabel(c: Pick<Citation, "pageStart" | "pageEnd">): string | null {
  if (c.pageStart === null) return null; // never invent a page for files that have none
  return c.pageEnd !== null && c.pageEnd !== c.pageStart ? `Pages ${c.pageStart}–${c.pageEnd}` : `Page ${c.pageStart}`;
}

/** Opens the cited version of the file; PDFs jump to the cited page. */
export function sourceUrl(c: Citation): string {
  const page = c.pageStart !== null ? `#page=${c.pageStart}` : "";
  return `${API_URL}/documents/${c.documentId}/file?version=${c.version}${page}`;
}

export function UserBubble({ text, scope }: { text: string; scope?: string | null }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-3 text-sm leading-relaxed text-white">{text}</div>
      {scope && <span className="text-xs text-slate-400">in {scope}</span>}
    </div>
  );
}

function SourceItem({ c, open, onToggle }: { c: Citation; open: boolean; onToggle: () => void }) {
  const page = pageLabel(c);
  return (
    <li id={`src-${c.chunkId}`} className="rounded-lg border border-slate-200 bg-white">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-start gap-2 px-3 py-2 text-left text-xs text-slate-600 hover:bg-indigo-50/50"
      >
        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[11px] font-semibold text-indigo-700">{c.n}</span>
        <span className="min-w-0 flex-1">
          <span className="font-medium text-slate-800">{c.documentName}</span>
          <span className="ml-2">v{c.version}</span>
          {page && <span className="ml-2">{page}</span>}
          {c.sectionPath && <span className="ml-2">{c.sectionPath}</span>}
        </span>
        <span aria-hidden className="text-slate-400">
          {open ? "−" : "+"}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-slate-100 px-3 py-2 text-sm">
          {c.quote ? (
            <blockquote className="border-l-2 border-indigo-300 pl-3 text-slate-800">
              <span className="block text-[11px] font-medium uppercase tracking-wide text-slate-400">Quoted from the document</span>“{c.quote}”
            </blockquote>
          ) : (
            <p className="text-xs text-slate-500">No exact quote was verified for this source. The start of the passage is shown instead.</p>
          )}
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-slate-500">{c.excerpt}</p>
          <a
            href={sourceUrl(c)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block text-xs font-medium text-indigo-700 hover:underline"
          >
            Open {c.documentName}
            {page ? ` at ${page.toLowerCase()}` : ""}
          </a>
        </div>
      )}
    </li>
  );
}

/** The answer text with [n] markers turned into buttons that open the matching source. */
function AnswerText({ text, onCite }: { text: string; onCite: (n: number) => void }) {
  const parts = text.split(/(\[\d+\])/g);
  return (
    <p className="whitespace-pre-wrap break-words">
      {parts.map((part, i) => {
        const m = /^\[(\d+)\]$/.exec(part);
        return m ? (
          <button
            key={i}
            type="button"
            onClick={() => onCite(Number(m[1]))}
            aria-label={`Show source ${m[1]}`}
            className="mx-1 inline-block rounded bg-indigo-100 px-1.5 py-px align-baseline text-xs font-semibold text-indigo-700 hover:bg-indigo-200"
          >
            [{m[1]}]
          </button>
        ) : (
          <span key={i}>{part}</span>
        );
      })}
    </p>
  );
}

export function AnswerBubble({ message }: { message: Message }) {
  const [showSources, setShowSources] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const cites = message.citations;
  const muted = message.outcome !== "answered";

  const cite = (n: number) => {
    setShowSources(true);
    setOpen((s) => new Set(s).add(n));
  };
  const toggle = (n: number) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });

  return (
    <div className="flex justify-start">
      <div
        className={`w-full max-w-[90%] rounded-2xl rounded-bl-sm border px-4 py-3 text-sm leading-relaxed shadow-sm ${
          muted ? "border-slate-200 bg-slate-50 text-slate-600" : "border-slate-200 bg-white text-slate-800"
        }`}
      >
        <AnswerText text={message.text} onCite={cite} />
        {cites.length > 0 && (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => setShowSources((v) => !v)}
              aria-expanded={showSources}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 hover:underline"
            >
              <QuoteIcon className="h-3.5 w-3.5" />
              {showSources ? "Hide sources" : `Sources (${cites.length})`}
            </button>
            {showSources && (
              <ul className="mt-2 space-y-2">
                {cites.map((c) => (
                  <SourceItem key={c.chunkId} c={c} open={open.has(c.n)} onToggle={() => toggle(c.n)} />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function PendingBubble({ label }: { label: string }) {
  return (
    <div className="flex justify-start" role="status" aria-live="polite">
      <div className="flex items-center gap-2 rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-4 py-3 text-sm text-slate-500 shadow-sm">
        <span className="flex gap-1" aria-hidden>
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-indigo-400 [animation-delay:-0.3s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-indigo-400 [animation-delay:-0.15s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-indigo-400" />
        </span>
        {label}
      </div>
    </div>
  );
}

export const EXAMPLE_QUESTIONS = [
  "Summarize this document in a few sentences.",
  "What are the key dates or deadlines mentioned?",
  "What are the main obligations or requirements?",
  "Is there anything about refunds, fees or penalties?",
];

export function ChatWelcome({ onPick, disabled }: { onPick: (q: string) => void; disabled: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-indigo-50 text-indigo-600">
        <QuoteIcon className="h-6 w-6" />
      </div>
      <h2 className="text-base font-semibold text-slate-900">Ask your documents</h2>
      <p className="mt-1 max-w-sm text-sm text-slate-500">
        Ask in plain language. Answers come only from your uploaded documents, with sources you can open. If the documents don&apos;t say, you&apos;ll be told.
      </p>
      <div className="mt-5 flex max-w-xl flex-wrap justify-center gap-2">
        {EXAMPLE_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={disabled}
            onClick={() => onPick(q)}
            className="rounded-full border border-indigo-200 bg-white px-3 py-1.5 text-xs text-indigo-700 transition-colors hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {q}
          </button>
        ))}
      </div>
    </div>
  );
}
