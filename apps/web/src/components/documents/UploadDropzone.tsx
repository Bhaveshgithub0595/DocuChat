"use client";

import { useRef, useState } from "react";
import { UploadIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/Button";
import { ACCEPTED_EXTENSIONS, formatBytes } from "@/lib/upload";
import type { Usage } from "@/lib/types";

export function UploadDropzone({ usage, onFiles }: { usage: Usage | null; onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const full = usage !== null && (usage.documents >= usage.maxDocuments || usage.bytes >= usage.maxBytes);

  return (
    <section
      aria-labelledby="upload-title"
      onDragOver={(e) => {
        e.preventDefault();
        if (!full) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!full) onFiles(Array.from(e.dataTransfer.files));
      }}
      className={`rounded-xl border-2 border-dashed bg-white p-8 text-center transition-colors ${
        dragging ? "border-indigo-500 bg-indigo-50/50" : "border-slate-300"
      }`}
    >
      <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-indigo-50 text-indigo-600">
        <UploadIcon className="h-6 w-6" />
      </div>
      <h2 id="upload-title" className="text-base font-semibold text-slate-900">
        Upload a document
      </h2>
      <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
        Drag and drop, or choose PDF, Word (.docx) or text files
        {usage ? ` up to ${formatBytes(usage.maxFileBytes)}` : ""}. Your documents are private and only visible to you.
      </p>
      <input
        ref={input}
        type="file"
        multiple
        accept={ACCEPTED_EXTENSIONS.join(",")}
        className="hidden"
        data-testid="file-input"
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <div className="mt-4">
        <Button disabled={full} onClick={() => input.current?.click()}>
          <UploadIcon className="h-4 w-4" />
          Choose files
        </Button>
      </div>
      {usage && (
        <p className="mt-3 text-xs text-slate-500">
          {usage.documents} of {usage.maxDocuments} documents · {formatBytes(usage.bytes)} of {formatBytes(usage.maxBytes)} used
          {full && <span className="ml-1 font-medium text-amber-700">· Limit reached. Delete a document to upload more.</span>}
        </p>
      )}
    </section>
  );
}
