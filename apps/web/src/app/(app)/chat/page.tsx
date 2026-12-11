"use client";

import { useDocuments } from "@/lib/documents";
import { PageHeader } from "@/components/layout/PageHeader";
import { ChatWindow } from "@/components/chat/ChatWindow";

export default function ChatPage() {
  const { documents } = useDocuments();
  return (
    <>
      <PageHeader title="Chat" description="Ask questions in plain language and get answers with page references." />
      <ChatWindow documents={documents} />
    </>
  );
}
