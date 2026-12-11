import crypto from "node:crypto";
import mammoth from "mammoth";
import { config } from "../config.js";
import { storage } from "../storage.js";
import { inspectDocxZip, isUtf8Text, type FileType } from "./sniff.js";
import { chunkBlocks, type Block, type ChunkInput } from "./chunk.js";

/** The file can never be processed (corrupt, encrypted, too big...). Retrying won't help. */
export class PermanentError extends Error {}

export interface Extracted {
  pageCount: number | null;
  warning: string | null;
  chunks: ChunkInput[];
}

export async function processStoredFile(job: {
  storage_key: string;
  file_type: FileType;
  size_bytes: string | number;
  sha256: string;
}): Promise<Extracted> {
  let buf: Buffer;
  try {
    buf = await storage.read(job.storage_key);
  } catch (e: any) {
    if (e.code === "ENOENT") throw new PermanentError("The stored file is missing.");
    throw e; // other I/O errors may be temporary
  }
  if (buf.length !== Number(job.size_bytes) || crypto.createHash("sha256").update(buf).digest("hex") !== job.sha256) {
    throw new PermanentError("The stored file failed its integrity check.");
  }
  if (job.file_type === "pdf") return extractPdf(buf);
  if (job.file_type === "docx") return extractDocx(job.storage_key, buf);
  return extractTxt(buf);
}

const joinWarnings = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" ") || null;

function median(a: number[]) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

/** Rebuilds lines from positioned PDF text and groups them into paragraphs by vertical spacing. Tables are read as plain text. */
function pdfPageBlocks(items: any[], page: number): Block[] {
  const its = items
    .filter((it) => typeof it.str === "string" && it.str !== "" && Array.isArray(it.transform))
    .map((it) => ({ str: it.str as string, x: it.transform[4] as number, y: it.transform[5] as number, w: (it.width as number) || 0, h: (it.height as number) || Math.abs(it.transform[3]) || 10 }));
  if (!its.length) return [];
  its.sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: { y: number; h: number; items: typeof its }[] = [];
  for (const it of its) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= Math.max(2, last.h * 0.5)) {
      last.items.push(it);
      last.h = Math.max(last.h, it.h);
    } else lines.push({ y: it.y, h: it.h, items: [it] });
  }
  const texts = lines.map((l) => {
    l.items.sort((a, b) => a.x - b.x);
    let s = "";
    let prevEnd: number | null = null;
    for (const it of l.items) {
      if (prevEnd !== null && !s.endsWith(" ") && !it.str.startsWith(" ") && it.x - prevEnd > l.h * 0.15) s += " ";
      s += it.str;
      prevEnd = it.x + it.w;
    }
    return s.trim();
  });

  const gaps = lines.slice(1).map((l, i) => lines[i].y - l.y);
  const threshold = Math.max(median(gaps) * 1.6, median(lines.map((l) => l.h)) * 1.8);
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: "text", text: para.join("\n"), page });
    para = [];
  };
  texts.forEach((t, i) => {
    if (i > 0 && gaps[i - 1] > threshold) flush();
    if (t) para.push(t);
  });
  flush();
  return blocks;
}

async function extractPdf(buf: Buffer): Promise<Extracted> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0 });
  try {
    let doc;
    try {
      doc = await task.promise;
    } catch (e: any) {
      if (e?.name === "PasswordException") throw new PermanentError("This PDF is password-protected or encrypted.");
      throw new PermanentError("This PDF is corrupted or not a valid PDF file.");
    }
    if (doc.numPages > config.maxPdfPages) {
      throw new PermanentError(`This PDF has ${doc.numPages} pages. The limit is ${config.maxPdfPages}.`);
    }
    let pagesWithText = 0;
    const blocks: Block[] = [];
    try {
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        const chars = content.items.reduce(
          (sum: number, it: any) => sum + (typeof it.str === "string" ? it.str.replace(/\s/g, "").length : 0),
          0,
        );
        if (chars >= 10) pagesWithText++;
        blocks.push(...pdfPageBlocks(content.items as any[], n));
        page.cleanup();
      }
    } catch {
      throw new PermanentError("This PDF could not be read. It may be corrupted.");
    }
    const { chunks, warnings } = chunkBlocks(blocks);
    return { pageCount: doc.numPages, warning: joinWarnings([scannedWarning(pagesWithText, doc.numPages), ...warnings]), chunks };
  } finally {
    await task.destroy().catch(() => {});
  }
}

// A valid PDF with little or no selectable text is not corrupt: it is completed with a warning.
function scannedWarning(pagesWithText: number, pages: number): string | null {
  if (pagesWithText === 0) {
    return "No selectable text was found. This looks like a scanned or image-only document, and OCR is not supported yet.";
  }
  if (pagesWithText < pages * 0.5) {
    return `${pages - pagesWithText} of ${pages} pages have no selectable text (possibly scanned images). OCR is not supported yet.`;
  }
  return null;
}

function decodeEntities(s: string) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Reads the simple HTML that mammoth produces: headings give the section path, tables become table blocks. */
export function htmlToBlocks(html: string): Block[] {
  const blocks: Block[] = [];
  const headings: string[] = [];
  let section: string | null = null;
  let buf = "";
  let tableDepth = 0;
  let rows: string[][] = [];
  let row: string[] | null = null;
  let cell: string | null = null;
  let headingLevel = 0;

  const flushPara = () => {
    const text = buf.replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
    if (text) blocks.push({ kind: "text", text, section });
    buf = "";
  };
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[4] !== undefined) {
      const t = decodeEntities(m[4]);
      if (tableDepth > 0) {
        if (cell !== null) cell += t;
      } else buf += t;
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) {
      if (tableDepth > 0) continue;
      if (!closing) {
        flushPara();
        headingLevel = Number(heading[1]);
      } else {
        const text = buf.replace(/\s+/g, " ").trim();
        buf = "";
        if (text) {
          headings.length = headingLevel - 1;
          headings[headingLevel - 1] = text;
          section = headings.filter(Boolean).join(" > ");
          blocks.push({ kind: "text", text, section });
        }
        headingLevel = 0;
      }
    } else if (tag === "table") {
      if (!closing) {
        if (tableDepth === 0) {
          flushPara();
          rows = [];
        } else if (cell !== null) cell += " ";
        tableDepth++;
      } else if (tableDepth > 0) {
        tableDepth--;
        if (tableDepth === 0) {
          if (rows.length) blocks.push({ kind: "table", rows, section });
          rows = [];
          row = null;
          cell = null;
        }
      }
    } else if (tableDepth === 1 && tag === "tr") {
      if (!closing) row = [];
      else if (row) {
        rows.push(row);
        row = null;
      }
    } else if (tableDepth === 1 && (tag === "td" || tag === "th")) {
      if (!closing) cell = "";
      else if (cell !== null) {
        (row ??= []).push(cell.replace(/\s+/g, " ").trim());
        cell = null;
      }
    } else if (tag === "p" || tag === "li") {
      if (tableDepth > 0) {
        if (cell !== null) cell += " ";
      } else if (!closing) {
        flushPara();
        if (tag === "li") buf = "- ";
      } else flushPara();
    } else if (tag === "br") {
      if (tableDepth > 0) {
        if (cell !== null) cell += " ";
      } else buf += "\n";
    }
  }
  flushPara();
  return blocks;
}

async function extractDocx(key: string, buf: Buffer): Promise<Extracted> {
  const problem = await inspectDocxZip(storage.pathFor(key));
  if (problem) throw new PermanentError(`This Word document can't be processed (${problem}).`);
  let html: string;
  let images = 0;
  try {
    html = (
      await mammoth.convertToHtml(
        { buffer: buf },
        {
          convertImage: mammoth.images.imgElement(async () => {
            images++;
            return { src: "" }; // pictures and charts are not read; they are never embedded as data
          }),
        },
      )
    ).value;
  } catch {
    throw new PermanentError("This Word document is corrupted or not a valid .docx file.");
  }
  const { chunks, warnings } = chunkBlocks(htmlToBlocks(html));
  return {
    pageCount: null,
    warning: joinWarnings([
      chunks.length ? null : "No readable text was found in this document.",
      images ? "Pictures, charts and graphs in this document are not read; only its text and tables are searchable." : null,
      ...warnings,
    ]),
    chunks,
  };
}

function extractTxt(buf: Buffer): Extracted {
  if (!isUtf8Text(buf)) throw new PermanentError("This file is not valid UTF-8 text.");
  const lines = buf.toString("utf8").replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const blocks: Block[] = [];
  let start = -1;
  let run: string[] = [];
  const flush = (end: number) => {
    if (run.length) blocks.push({ kind: "text", text: run.join("\n"), lineStart: start, lineEnd: end });
    run = [];
  };
  lines.forEach((l, i) => {
    if (l.trim() === "") flush(i);
    else {
      if (!run.length) start = i + 1;
      run.push(l);
    }
  });
  flush(lines.length);
  const { chunks, warnings } = chunkBlocks(blocks);
  return { pageCount: null, warning: joinWarnings([chunks.length ? null : "The file contains no text.", ...warnings]), chunks };
}
