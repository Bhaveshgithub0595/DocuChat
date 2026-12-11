"use client";

import { useState } from "react";
import type { DocumentItem } from "@/lib/types";
import { API_URL } from "@/lib/api";
import { formatBytes } from "@/lib/upload";
import { Button, ButtonLink, buttonClass } from "@/components/ui/Button";
import { FileTypeBadge, StatusBadge } from "@/components/ui/Badges";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ChatIcon, DocumentIcon, TrashIcon } from "@/components/ui/icons";

const dateFmt = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" });

function Notes({ doc }: { doc: DocumentItem }) {
  if (doc.status === "failed" && doc.error) {
    return (
      <p className="mt-1 text-xs text-red-700" role="note">
        {doc.error}
      </p>
    );
  }
  if (doc.warning) {
    return (
      <p className="mt-1 text-xs text-amber-700" role="note">
        Warning: {doc.warning}
      </p>
    );
  }
  return null;
}

export function DocumentList({
  documents,
  onDelete,
}: {
  documents: DocumentItem[];
  onDelete: (doc: DocumentItem) => Promise<void>;
}) {
  const [pending, setPending] = useState<DocumentItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirmDelete = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      await onDelete(pending);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not delete the document.");
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const actions = (doc: DocumentItem) => (
    <div className="flex flex-wrap items-center gap-2 lg:flex-nowrap">
      <a
        href={`${API_URL}/documents/${doc.id}/file`}
        target="_blank"
        rel="noopener noreferrer"
        className={buttonClass("secondary", "sm")}
        aria-label={`View ${doc.name}`}
      >
        <DocumentIcon className="h-4 w-4" />
        View
      </a>
      {/* Chat is built in a later milestone, so it stays disabled. */}
      <ButtonLink
        href={`/chat?doc=${doc.id}`}
        size="sm"
        variant="secondary"
        aria-disabled="true"
        tabIndex={-1}
        className="pointer-events-none opacity-50"
      >
        <ChatIcon className="h-4 w-4" />
        Chat
      </ButtonLink>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPending(doc)} aria-label={`Delete ${doc.name}`}>
        <TrashIcon className="h-4 w-4 text-red-600" />
        <span className="text-red-600">Delete</span>
      </Button>
    </div>
  );

  return (
    <>
      {error && (
        <p role="alert" className="mb-3 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-inset ring-red-200">
          {error}
        </p>
      )}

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
              <tr key={doc.id} className="align-top hover:bg-slate-50/60">
                <td className="max-w-[18rem] px-5 py-4">
                  <p className="truncate font-medium text-slate-900" title={doc.name}>
                    {doc.name}
                  </p>
                  <p className="text-xs text-slate-500">
                    {formatBytes(doc.sizeBytes)}
                    {doc.pageCount ? ` · ${doc.pageCount} pages` : ""}
                  </p>
                  <Notes doc={doc} />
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
              <span>{formatBytes(doc.sizeBytes)}</span>
              <span>{dateFmt.format(new Date(doc.uploadedAt))}</span>
              <StatusBadge status={doc.status} />
            </div>
            <Notes doc={doc} />
            <div className="mt-3">{actions(doc)}</div>
          </li>
        ))}
      </ul>

      <ConfirmDialog
        open={pending !== null}
        title="Delete this document?"
        message={`"${pending?.name}" will be removed immediately and its file and data permanently deleted. This cannot be undone.`}
        confirmLabel="Delete permanently"
        onCancel={() => setPending(null)}
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
}
