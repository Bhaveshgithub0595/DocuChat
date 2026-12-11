"use client";

import { useDocuments } from "@/lib/documents";
import { PageHeader } from "@/components/layout/PageHeader";
import { ChatWindow } from "@/components/chat/ChatWindow";

export default function ChatPage() {
  const { documents } = useDocuments();
  return (
    <>
      <PageHeader title="Search" description="Find the passages of your documents that match a question, with their source and page." />
      <ChatWindow documents={documents} />
    </>
  );
}
