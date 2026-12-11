"use client";

import { useEffect, useState } from "react";
import { api, API_URL } from "@/lib/api";
import type { DocumentItem, VersionItem } from "@/lib/types";
import { formatBytes } from "@/lib/upload";
import { buttonClass } from "@/components/ui/Button";
import { FileTypeBadge, StatusBadge } from "@/components/ui/Badges";

const dateFmt = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

function VersionState({ v }: { v: VersionItem }) {
  if (v.isActive) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-800 ring-1 ring-inset ring-indigo-200">
        <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" />
        Active
      </span>
    );
  }
  if (v.status === "ready") {
    return <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600 ring-1 ring-inset ring-slate-200">Previous</span>;
  }
  return <StatusBadge status={v.status} />;
}

/** The retained versions of one document, newest first. Reloads whenever the document's version state changes. */
export function VersionHistory({ doc }: { doc: DocumentItem }) {
  const [versions, setVersions] = useState<VersionItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stamp = `${doc.version}:${doc.versionCount}:${doc.pendingVersion?.version ?? ""}:${doc.pendingVersion?.status ?? ""}`;

  useEffect(() => {
    let cancelled = false;
    api<{ versions: VersionItem[] }>(`/documents/${doc.id}/versions`)
      .then((d) => {
        if (cancelled) return;
        setVersions(d.versions);
        setError(null);
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [doc.id, stamp]);

  if (error) {
    return (
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    );
  }
  if (!versions) return <p className="text-sm text-slate-500">Loading versions…</p>;

  return (
    <div>
      <p className="mb-2 text-xs text-slate-500">
        The latest 5 versions are kept. Questions will always use the active version.
      </p>
      <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white" aria-label={`Versions of ${doc.name}`}>
        {versions.map((v) => (
          <li key={v.version} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">v{v.version}</span>
                <VersionState v={v} />
                <FileTypeBadge type={v.fileType} />
              </div>
              <p className="mt-1 break-words text-sm text-slate-700">{v.fileName}</p>
              <p className="text-xs text-slate-500">
                {formatBytes(v.sizeBytes)}
                {v.pageCount ? ` · ${v.pageCount} pages` : ""} · Uploaded {dateFmt.format(new Date(v.uploadedAt))}
              </p>
              {v.status === "failed" && v.error && (
                <p className="mt-1 text-xs text-red-700" role="note">
                  {v.error} The file was removed.
                </p>
              )}
              {v.warning && (
                <p className="mt-1 text-xs text-amber-700" role="note">
                  Warning: {v.warning}
                </p>
              )}
            </div>
            {v.fileAvailable && (
              <a
                href={`${API_URL}/documents/${doc.id}/file?version=${v.version}`}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonClass("secondary", "sm")}
                aria-label={`View version ${v.version} of ${doc.name}`}
              >
                View
              </a>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
