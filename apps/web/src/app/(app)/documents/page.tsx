"use client";

import { useDocuments } from "@/lib/documents";
import { PageHeader } from "@/components/layout/PageHeader";
import { UploadDropzone } from "@/components/documents/UploadDropzone";
import { DocumentList } from "@/components/documents/DocumentList";
import { EmptyState } from "@/components/ui/EmptyState";
import { DocumentIcon } from "@/components/ui/icons";

export default function DocumentsPage() {
  const { documents, loading } = useDocuments();

  return (
    <>
      <PageHeader title="Documents" description="Upload documents and ask questions about them." />
      <UploadDropzone />

      <h2 className="mb-3 mt-10 text-sm font-semibold uppercase tracking-wide text-slate-500">Your documents</h2>
      {loading ? null : documents.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
          <EmptyState
            icon={<DocumentIcon className="h-6 w-6" />}
            title="No documents yet"
            description="Documents you upload will appear here with their version, status and actions."
          />
        </div>
      ) : (
        <DocumentList documents={documents} />
      )}
    </>
  );
}
