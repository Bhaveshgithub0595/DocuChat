import type { DocumentStatus, FileType } from "@/lib/types";

const styles: Record<DocumentStatus, { label: string; cls: string; dot: string }> = {
  uploading: { label: "Uploading", cls: "bg-indigo-50 text-indigo-800 ring-indigo-200", dot: "bg-indigo-500 animate-pulse" },
  processing: { label: "Processing", cls: "bg-amber-50 text-amber-800 ring-amber-200", dot: "bg-amber-500 animate-pulse" },
  ready: { label: "Completed", cls: "bg-emerald-50 text-emerald-800 ring-emerald-200", dot: "bg-emerald-500" },
  failed: { label: "Failed", cls: "bg-red-50 text-red-800 ring-red-200", dot: "bg-red-500" },
};

export function StatusBadge({ status }: { status: DocumentStatus }) {
  const s = styles[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${s.cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

const fileStyles: Record<FileType, string> = {
  pdf: "bg-red-50 text-red-700",
  docx: "bg-blue-50 text-blue-700",
  txt: "bg-slate-100 text-slate-700",
};

export function FileTypeBadge({ type }: { type: FileType }) {
  return (
    <span className={`rounded-md px-2 py-1 text-xs font-semibold uppercase tracking-wide ${fileStyles[type]}`}>
      {type}
    </span>
  );
}
