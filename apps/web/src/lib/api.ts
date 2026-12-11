export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

// The API rejects state-changing document requests without this header (CSRF protection).
export const CSRF_HEADERS = { "X-Requested-With": "docuchat" } as const;

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const mutating = init.method !== undefined && init.method !== "GET";
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(mutating ? CSRF_HEADERS : {}), ...init.headers },
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}
