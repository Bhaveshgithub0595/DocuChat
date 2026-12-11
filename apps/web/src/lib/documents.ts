import type { DocumentItem } from "./types";

// The document API doesn't exist yet; this is the single place to connect it in the next step.
export function useDocuments(): { documents: DocumentItem[]; loading: boolean } {
  return { documents: [], loading: false };
}
