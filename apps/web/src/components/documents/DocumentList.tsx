"use client";

import { useState } from "react";
import type { DocumentItem } from "@/lib/types";
import { Button, ButtonLink } from "@/components/ui/Button";
import { FileTypeBadge, StatusBadge } from "@/components/ui/Badges";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ChatIcon, TrashIcon } from "@/components/ui/icons";

const dateFmt = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" });

export function DocumentList({
  documents,
  onDelete,
}: {
  documents: DocumentItem[];
  onDelete?: (doc: DocumentItem) => void;
}) {
  const [pending, setPending] = useState<DocumentItem | null>(null);

  const actions = (doc: DocumentItem) => (
    <div className="flex items-center gap-2">
      <ButtonLink
        href={`/chat?doc=${doc.id}`}
        size="sm"
        variant="secondary"
        aria-disabled={doc.status !== "ready"}
        className={doc.status !== "ready" ? "pointer-events-none opacity-50" : ""}
      >
        <ChatIcon className="h-4 w-4" />
        Chat
      </ButtonLink>
      <Button size="sm" variant="ghost" disabled={!onDelete} onClick={() => setPending(doc)} aria-label={`Delete ${doc.name}`}>
        <TrashIcon className="h-4 w-4 text-red-600" />
        <span className="text-red-600">Delete</span>
      </Button>
    </div>
  );

  return (
    <>
      {/* Desktop table */}
      <div className="hidden overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm md:block">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-5 py-3">Name</th>
              <th className="px-5 py-3">Type</th>
              <th className="px-5 py-3">Version</th>
              <th className="px-5 py-3">Uploaded</th>
              <th className="px-5 py-3">Status</th>
              <th className="px-5 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {documents.map((doc) => (
              <tr key={doc.id} className="hover:bg-slate-50/60">
                <td className="max-w-[16rem] truncate px-5 py-4 font-medium text-slate-900" title={doc.name}>
                  {doc.name}
                </td>
                <td className="px-5 py-4">
                  <FileTypeBadge type={doc.fileType} />
                </td>
                <td className="px-5 py-4 text-slate-600">v{doc.version}</td>
                <td className="px-5 py-4 text-slate-600">{dateFmt.format(new Date(doc.uploadedAt))}</td>
                <td className="px-5 py-4">
                  <StatusBadge status={doc.status} />
                </td>
                <td className="px-5 py-4">
                  <div className="flex justify-end">{actions(doc)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile cards */}
      <ul className="space-y-3 md:hidden">
        {documents.map((doc) => (
          <li key={doc.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <p className="min-w-0 break-words font-medium text-slate-900">{doc.name}</p>
              <FileTypeBadge type={doc.fileType} />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-slate-500">
              <span>v{doc.version}</span>
              <span>{dateFmt.format(new Date(doc.uploadedAt))}</span>
              <StatusBadge status={doc.status} />
            </div>
            <div className="mt-3">{actions(doc)}</div>
          </li>
        ))}
      </ul>

      <ConfirmDialog
        open={pending !== null}
        title="Delete this document?"
        message={`"${pending?.name}" and everything the app learned from it will be permanently deleted. This cannot be undone.`}
        confirmLabel="Delete permanently"
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending) onDelete?.(pending);
          setPending(null);
        }}
      />
    </>
  );
}
