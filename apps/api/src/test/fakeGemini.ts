import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the Gemini HTTP API for automated tests only. It lives at the network boundary: the real @google/genai SDK and
 * the real application code run unchanged against it. Vectors are deterministic functions of the input text.
 */
export interface FakeRequest {
  path: string;
  /** Value of the x-goog-api-key header. */
  key: string | undefined;
  body: any;
  /** The text of every embedded item in the request, in order (prefix included). */
  texts: string[];
}
export interface FakeReply {
  status?: number;
  body?: unknown;
  /** Waits this long before answering (to test timeouts). */
  delayMs?: number;
  /** Send raw text instead of JSON. */
  raw?: string;
  /** Destroy the connection instead of answering (network failure). */
  drop?: boolean;
}
type Handler = (req: FakeRequest) => FakeReply | undefined;

export const DIMS = 1536;

/** Deterministic vector for a text. Different texts give different vectors. */
export function vectorFor(text: string, dims = DIMS): number[] {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  const out: number[] = [];
  let s = h || 1;
  for (let i = 0; i < dims; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out.push(s / 4294967296 - 0.5);
  }
  return out;
}

/** What the app sends for a stored chunk / a question (see documentEmbeddingText in ai/embed.ts). */
export const docText = (content: string) => `title: none | text: ${content}`;
export const queryText = (q: string) => `task: question answering | query: ${q}`;
/** The vector the fake returns for a stored chunk's content. */
export const vectorForChunk = (content: string) => vectorFor(docText(content));

export const okBody = (texts: string[], dims = DIMS) => ({ embeddings: texts.map((t) => ({ values: vectorFor(t, dims) })) });

export const errorBody = (code: number, status: string) => ({ error: { code, status, message: "SECRET-PROVIDER-DETAIL" } });

function textsOf(body: any): string[] {
  const reqs: any[] = Array.isArray(body?.requests) ? body.requests : [body];
  const out: string[] = [];
  for (const r of reqs) {
    const contents: any[] = r?.content ? [r.content] : Array.isArray(r?.contents) ? r.contents : [];
    for (const c of contents) out.push(((c?.parts ?? []) as any[]).map((p) => p?.text ?? "").join(""));
  }
  return out;
}

const isGenerate = (r: FakeRequest) => /:generateContent$/.test(r.path.split("?")[0]);

/** A generateContent reply whose model output is this JSON object (the structured answer the app asks for). */
export const answerBody = (obj: unknown) => ({
  candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(obj) }] }, finishReason: "STOP" }],
});
/** A generateContent reply with arbitrary raw model text. */
export const textBody = (text: string, finishReason = "STOP") => ({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason }] });

class FakeGemini {
  server?: http.Server;
  url = "";
  requests: FakeRequest[] = [];
  private queue: Handler[] = [];
  private genQueue: Handler[] = [];
  /** Like next(), but only consumed by generateContent (chat) requests, so embedding and chat replies cannot be mixed up. */
  nextGenerate(h: Handler, times = 1) {
    for (let i = 0; i < times; i++) this.genQueue.push(h);
  }
  /** Chat (generateContent) requests received so far. */
  generateRequests() {
    return this.requests.filter(isGenerate);
  }
  /** Embedding requests received so far. */
  embedRequests() {
    return this.requests.filter((r) => !isGenerate(r));
  }
  /** Replies to the next request(s) with this handler; falls through to the default when it returns undefined. */
  next(h: Handler, times = 1) {
    for (let i = 0; i < times; i++) this.queue.push(h);
  }
  reset() {
    this.requests = [];
    this.queue = [];
    this.genQueue = [];
  }
  /** Every embedded text received so far, in order. */
  inputs() {
    return this.requests.flatMap((r) => r.texts);
  }

  async start() {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        let body: any = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          /* leave empty */
        }
        const key = req.headers["x-goog-api-key"];
        const fr: FakeRequest = { path: req.url ?? "", key: Array.isArray(key) ? key[0] : key, body, texts: textsOf(body) };
        this.requests.push(fr);
        const handler = (isGenerate(fr) ? this.genQueue : this.queue).shift();
        let reply: FakeReply | undefined = handler?.(fr);
        if (!reply) {
          reply = /:(batchEmbedContents|embedContent)$/.test(fr.path.split("?")[0])
            ? { status: 200, body: okBody(fr.texts) }
            : { status: 404, body: errorBody(404, "NOT_FOUND") };
        }
        if (reply.drop) return req.socket.destroy();
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply!.delayMs));
        if (res.destroyed) return;
        res.statusCode = reply.status ?? 200;
        res.setHeader("content-type", "application/json");
        res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    const s = this.server;
    this.server = undefined;
    if (s) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
  }
}

export const fakeGemini = new FakeGemini();
