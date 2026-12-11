import { QuoteIcon } from "@/components/ui/icons";

export type ChatMessage = { id: string; role: "user" | "assistant"; text: string };

export function MessageBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed ${
          isUser ? "rounded-br-sm bg-indigo-600 text-white" : "rounded-bl-sm border border-slate-200 bg-white text-slate-800 shadow-sm"
        }`}
      >
        {message.text}
      </div>
    </div>
  );
}

export function ChatWelcome() {
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-indigo-50 text-indigo-600">
        <QuoteIcon className="h-6 w-6" />
      </div>
      <h2 className="text-base font-semibold text-slate-900">Ask anything about your document</h2>
      <p className="mt-1 max-w-sm text-sm text-slate-500">
        Answers will include the exact page or sheet they came from, with a link to that spot in your document.
        If the answer isn&apos;t in the document, you&apos;ll be told so.
      </p>
    </div>
  );
}
