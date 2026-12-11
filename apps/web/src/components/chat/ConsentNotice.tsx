"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import type { ConsentDisclosure } from "@/lib/types";

// Shown before the first AI interaction. The wording comes from the API, so the text the user accepts is the text the server versions.
export function ConsentNotice({ disclosure, onAccept }: { disclosure: ConsentDisclosure; onAccept: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      await onAccept();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save your choice.");
      setBusy(false);
    }
  }

  return (
    <div role="region" aria-labelledby="consent-title" className="m-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-slate-800">
      <h2 id="consent-title" className="text-base font-semibold text-slate-900">
        {disclosure.title}
      </h2>
      <ul className="mt-2 list-disc space-y-1.5 pl-5">
        {disclosure.points.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-3 text-red-700">
          {error}
        </p>
      )}
      <Button onClick={accept} disabled={busy} className="mt-4">
        {busy ? "Saving…" : "I understand and accept"}
      </Button>
    </div>
  );
}
