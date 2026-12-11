import type { RetrievedPassage, SearchResponse } from "@/lib/types";

export function pageLabel(p: Pick<RetrievedPassage, "pageStart" | "pageEnd">): string | null {
  if (p.pageStart === null) return null; // never invent a page for files that have none
  return p.pageEnd !== null && p.pageEnd !== p.pageStart ? `Pages ${p.pageStart}–${p.pageEnd}` : `Page ${p.pageStart}`;
}

function Passage({ p }: { p: RetrievedPassage }) {
  const page = pageLabel(p);
  return (
    <li className="rounded-lg border border-slate-200 bg-white p-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
        <span className="font-medium text-slate-800">{p.documentName}</span>
        <span>v{p.version}</span>
        {page && <span>{page}</span>}
        {p.sectionPath && <span>{p.sectionPath}</span>}
        <span className="rounded bg-slate-100 px-1.5 py-0.5">
          {p.matchedBy.map((m) => (m === "keyword" ? "keyword match" : "similar meaning")).join(" + ")}
        </span>
      </div>
      <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-slate-800">{p.text}</p>
    </li>
  );
}

export function PassageList({ response }: { response: SearchResponse }) {
  if (response.status === "no_searchable_content") {
    return <p className="text-sm text-slate-600">There is nothing to search yet. Upload a document and wait until it is ready.</p>;
  }
  if (response.status === "no_matches") {
    return <p className="text-sm text-slate-600">No passages in your documents matched this question closely enough.</p>;
  }
  return (
    <div>
      <p className="mb-2 text-xs text-slate-500">
        Relevant passages from your documents, best match first. These are the source texts only; no answer is generated yet.
      </p>
      <ul className="space-y-2">
        {response.results.map((p) => (
          <Passage key={p.chunkId} p={p} />
        ))}
      </ul>
    </div>
  );
}
