"use client";

import { useState } from "react";
import type { Conversation } from "@/lib/types";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { TrashIcon } from "@/components/ui/icons";

export function ConversationList({
  conversations,
  activeId,
  busy,
  onSelect,
  onNew,
  onDelete,
}: {
  conversations: Conversation[];
  activeId: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => Promise<void>;
}) {
  const [target, setTarget] = useState<Conversation | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (!target) return;
    const id = target.id;
    setTarget(null);
    setError(null);
    try {
      await onDelete(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not delete the conversation.");
    }
  }

  return (
    <nav aria-label="Conversations" className="flex h-full flex-col">
      <div className="p-3">
        <button
          type="button"
          onClick={onNew}
          disabled={busy}
          className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          + New chat
        </button>
      </div>
      {error && (
        <p role="alert" className="px-3 pb-2 text-xs text-red-700">
          {error}
        </p>
      )}
      <ul className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
        {conversations.length === 0 && <li className="px-2 py-3 text-xs text-slate-400">No conversations yet.</li>}
        {conversations.map((c) => (
          <li key={c.id} className="group relative">
            <button
              type="button"
              onClick={() => onSelect(c.id)}
              disabled={busy}
              aria-current={c.id === activeId ? "true" : undefined}
              className={`w-full truncate rounded-lg py-2 pl-3 pr-9 text-left text-sm transition-colors disabled:cursor-not-allowed ${
                c.id === activeId ? "bg-indigo-50 font-medium text-indigo-800" : "text-slate-700 hover:bg-slate-100"
              }`}
            >
              {c.title}
            </button>
            <button
              type="button"
              onClick={() => setTarget(c)}
              disabled={busy}
              aria-label={`Delete conversation ${c.title}`}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
            >
              <TrashIcon className="h-4 w-4" />
            </button>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={target !== null}
        title="Delete this conversation?"
        message={`“${target?.title ?? ""}” and all its messages will be permanently deleted. Your documents are not affected.`}
        confirmLabel="Delete"
        onConfirm={confirm}
        onCancel={() => setTarget(null)}
      />
    </nav>
  );
}
