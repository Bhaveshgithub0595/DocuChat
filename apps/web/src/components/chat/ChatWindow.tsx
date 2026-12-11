"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import type { ChatMessage, ConsentState, Conversation, DocumentItem } from "@/lib/types";
import { acceptConsent, getConsent } from "@/lib/retrieval";
import { deleteConversation, listConversations, loadConversation, sendChat } from "@/lib/chat";
import { SendIcon } from "@/components/ui/icons";
import { AnswerBubble, ChatWelcome, PendingBubble, UserBubble } from "./Messages";
import { ConsentNotice } from "./ConsentNotice";
import { ConversationList } from "./ConversationList";

// A question that has been sent but whose answer is not saved yet. Keeping its ids lets "Try again" be idempotent.
interface Pending {
  requestId: string;
  conversationId: string;
  question: string;
  documentId: string | null;
  scope: string | null;
  error?: string;
}

const newId = () => crypto.randomUUID();

export function ChatWindow({ documents, initialDocumentId }: { documents: DocumentItem[]; initialDocumentId?: string }) {
  const [documentId, setDocumentId] = useState(initialDocumentId ?? "");
  const [text, setText] = useState("");
  const [consent, setConsent] = useState<ConsentState | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string>(newId);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showList, setShowList] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const sending = pending !== null && pending.error === undefined;
  const readyDocs = documents.filter((d) => d.status === "ready");
  const selected = readyDocs.find((d) => d.id === documentId);
  const filter = selected ? documentId : "";
  const accepted = !!consent?.accepted;
  const canSend = accepted && !pending && text.trim() !== "" && readyDocs.length > 0;

  const refreshList = useCallback(() => listConversations().then(setConversations).catch(() => {}), []);

  useEffect(() => {
    getConsent()
      .then(setConsent)
      .catch((e) => setConsentError(e instanceof Error ? e.message : "Could not load the data-use notice."));
    refreshList();
  }, [refreshList]);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [messages, pending]);

  async function run(p: Pending) {
    setPending({ ...p, error: undefined });
    try {
      const res = await sendChat({ conversationId: p.conversationId, clientRequestId: p.requestId, message: p.question, documentId: p.documentId });
      setMessages((m) => [...m, ...res.messages]);
      setPending(null);
      refreshList();
    } catch (err) {
      const error = err instanceof Error ? err.message : "Something went wrong.";
      // A missing or outdated consent is handled by showing the notice again, not as a failed question.
      if (err instanceof ApiError && err.code === "consent_required") {
        setPending(null);
        setText(p.question);
        getConsent().then(setConsent).catch(() => {});
        return;
      }
      setPending({ ...p, error });
    }
  }

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (!canSend) return;
    const question = text.trim();
    setText("");
    run({ requestId: newId(), conversationId: activeId, question, documentId: filter || null, scope: selected?.name ?? null });
  }

  function ask(q: string) {
    if (!accepted || pending || readyDocs.length === 0) return;
    run({ requestId: newId(), conversationId: activeId, question: q, documentId: filter || null, scope: selected?.name ?? null });
  }

  function startNew() {
    setActiveId(newId());
    setMessages([]);
    setPending(null);
    setLoadError(null);
    setShowList(false);
  }

  async function open(id: string) {
    setShowList(false);
    if (id === activeId && !pending) return;
    setLoadError(null);
    setPending(null);
    try {
      const res = await loadConversation(id);
      setActiveId(id);
      setMessages(res.messages);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not open the conversation.");
      refreshList();
    }
  }

  async function remove(id: string) {
    await deleteConversation(id);
    if (id === activeId) startNew();
    await refreshList();
  }

  async function accept() {
    if (!consent) return;
    setConsent(await acceptConsent(consent.disclosure.version));
  }

  const showWelcome = accepted && messages.length === 0 && !pending && !loadError;

  return (
    <div className="flex h-[calc(100vh-13rem)] min-h-[30rem] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:h-[calc(100vh-11rem)] lg:flex-row">
      <aside className={`${showList ? "block max-h-60" : "hidden"} shrink-0 border-b border-slate-200 bg-slate-50/60 lg:block lg:max-h-none lg:w-64 lg:border-b-0 lg:border-r`}>
        <ConversationList conversations={conversations} activeId={activeId} busy={sending} onSelect={open} onNew={startNew} onDelete={remove} />
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex flex-col gap-2 border-b border-slate-200 px-4 py-3 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={() => setShowList((v) => !v)}
            aria-expanded={showList}
            className="self-start rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 lg:hidden"
          >
            Chats ({conversations.length})
          </button>
          <label htmlFor="doc-select" className="text-sm font-medium text-slate-600">
            Ask about
          </label>
          <select
            id="doc-select"
            value={filter}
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
          ) : showWelcome ? (
            <ChatWelcome onPick={ask} disabled={readyDocs.length === 0} />
          ) : (
            <div className="space-y-4">
              {loadError && (
                <p role="alert" className="text-sm text-red-700">
                  {loadError}
                </p>
              )}
              {messages.map((m) =>
                m.role === "user" ? <UserBubble key={m.id} text={m.text} scope={m.scope?.documentName} /> : <AnswerBubble key={m.id} message={m} />,
              )}
              {pending && <UserBubble text={pending.question} scope={pending.scope} />}
              {sending && <PendingBubble label="Searching your documents and writing an answer…" />}
              {pending?.error && (
                <div role="alert" className="flex flex-col gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 sm:flex-row sm:items-center">
                  <span className="flex-1">{pending.error}</span>
                  <span className="flex gap-2">
                    <button type="button" onClick={() => run(pending)} className="rounded-lg bg-red-600 px-3 py-1.5 text-white hover:bg-red-700">
                      Try again
                    </button>
                    <button type="button" onClick={() => setPending(null)} className="rounded-lg border border-red-300 px-3 py-1.5 hover:bg-red-100">
                      Dismiss
                    </button>
                  </span>
                </div>
              )}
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
              disabled={!accepted || readyDocs.length === 0}
              placeholder={accepted ? "Ask a question about your documents…" : "Accept the data-use notice to start chatting"}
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
          <p className="mt-2 text-xs text-slate-500">
            Your question and the relevant excerpts are sent to Google Gemini (free tier). Use dummy or public documents only. Check important answers against the cited source.
          </p>
        </form>
      </div>
    </div>
  );
}
