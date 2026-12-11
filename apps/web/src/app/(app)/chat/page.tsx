"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useDocuments } from "@/lib/documents";
import { PageHeader } from "@/components/layout/PageHeader";
import { ChatWindow } from "@/components/chat/ChatWindow";

function ChatContent() {
  const { documents } = useDocuments();
  const doc = useSearchParams().get("doc") ?? undefined;
  return <ChatWindow documents={documents} initialDocumentId={doc} />;
}

export default function ChatPage() {
  return (
    <>
      <PageHeader title="Chat" description="Ask questions about your documents and get answers with sources you can open." />
      <Suspense fallback={null}>
        <ChatContent />
      </Suspense>
    </>
  );
}
