"use client";

import { Button } from "@/components/ui/Button";
import { StatusBadge } from "@/components/ui/Badges";
import { formatBytes } from "@/lib/upload";

export interface UploadEntry {
  key: string;
  name: string;
  size: number;
  percent: number;
  error: string | null;
  waiting?: boolean;
  retryable?: boolean;
}

export function UploadQueue({
  items,
  onCancel,
  onDismiss,
  onRetry,
}: {
  items: UploadEntry[];
  onCancel: (key: string) => void;
  onDismiss: (key: string) => void;
  onRetry: (key: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-4 space-y-3" aria-label="Uploads in progress">
      {items.map((u) => (
        <li key={u.key} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-slate-900" title={u.name}>
                {u.name}
              </p>
              <p className="text-xs text-slate-500">{formatBytes(u.size)}</p>
            </div>
            {u.error ? <StatusBadge status="failed" /> : <StatusBadge status="uploading" />}
          </div>
          {u.error ? (
            <div className="mt-3 flex items-start justify-between gap-3">
              <p role="alert" className="text-sm text-red-700">
                {u.error}
              </p>
              <div className="flex shrink-0 gap-1">
                {u.retryable && (
                  <Button size="sm" variant="secondary" onClick={() => onRetry(u.key)}>
                    Retry
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => onDismiss(u.key)}>
                  Dismiss
                </Button>
              </div>
            </div>
          ) : (
            <div className="mt-3 flex items-center gap-3">
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={u.percent}
                aria-label={`Uploading ${u.name}`}
                className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100"
              >
                <div className="h-full rounded-full bg-indigo-600 transition-[width]" style={{ width: `${u.percent}%` }} />
              </div>
              <span className="w-24 text-right text-xs tabular-nums text-slate-600">
                {u.waiting ? "Waiting…" : u.percent < 100 ? `${u.percent}%` : "Finishing…"}
              </span>
              <Button size="sm" variant="ghost" onClick={() => onCancel(u.key)}>
                Cancel
              </Button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
