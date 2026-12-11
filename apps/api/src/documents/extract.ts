import crypto from "node:crypto";
import mammoth from "mammoth";
import { config } from "../config.js";
import { storage } from "../storage.js";
import { inspectDocxZip, isUtf8Text, type FileType } from "./sniff.js";

/** The file can never be processed (corrupt, encrypted, too big...). Retrying won't help. */
export class PermanentError extends Error {}

export interface Extracted {
  pageCount: number | null;
  warning: string | null;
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
    try {
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        const chars = content.items.reduce(
          (sum: number, it: any) => sum + (typeof it.str === "string" ? it.str.replace(/\s/g, "").length : 0),
          0,
        );
        if (chars >= 10) pagesWithText++;
        page.cleanup();
      }
    } catch {
      throw new PermanentError("This PDF could not be read. It may be corrupted.");
    }
    return { pageCount: doc.numPages, warning: scannedWarning(pagesWithText, doc.numPages) };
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

async function extractDocx(key: string, buf: Buffer): Promise<Extracted> {
  const problem = await inspectDocxZip(storage.pathFor(key));
  if (problem) throw new PermanentError(`This Word document can't be processed (${problem}).`);
  let text: string;
  try {
    text = (await mammoth.extractRawText({ buffer: buf })).value;
  } catch {
    throw new PermanentError("This Word document is corrupted or not a valid .docx file.");
  }
  return { pageCount: null, warning: text.trim() ? null : "No readable text was found in this document." };
}

function extractTxt(buf: Buffer): Extracted {
  if (!isUtf8Text(buf)) throw new PermanentError("This file is not valid UTF-8 text.");
  return { pageCount: null, warning: buf.toString("utf8").trim() ? null : "The file contains no text." };
}
