import fsp from "node:fs/promises";

export type FileType = "pdf" | "docx" | "txt";

export const FILE_TYPES: Record<FileType, { ext: string; mime: string; label: string }> = {
  pdf: { ext: ".pdf", mime: "application/pdf", label: "PDF" },
  docx: { ext: ".docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", label: "Word (.docx)" },
  txt: { ext: ".txt", mime: "text/plain", label: "text" },
};

export const ZIP_LIMITS = { maxEntries: 5000, maxUncompressed: 200 * 1024 * 1024, maxRatio: 200 };

export function typeFromName(name: string): FileType | null {
  const lower = name.toLowerCase();
  for (const [type, info] of Object.entries(FILE_TYPES)) if (lower.endsWith(info.ext)) return type as FileType;
  return null;
}

/** Reads only the zip's central directory (never extracts) and applies zip-bomb limits. Returns a problem text or null. */
export async function inspectDocxZip(filePath: string): Promise<string | null> {
  const fh = await fsp.open(filePath, "r");
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return "not a valid zip archive";
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return "unsupported zip format";
    if (count > ZIP_LIMITS.maxEntries) return "too many entries";
    if (cdSize > 8 * 1024 * 1024 || cdOffset + cdSize > size) return "corrupt zip directory";

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    let pos = 0;
    let seen = 0;
    let compressed = 0;
    let uncompressed = 0;
    const names = new Set<string>();
    while (pos + 46 <= cdSize && cd.readUInt32LE(pos) === 0x02014b50) {
      compressed += cd.readUInt32LE(pos + 20);
      uncompressed += cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      names.add(cd.toString("utf8", pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;
      seen++;
    }
    if (seen !== count) return "corrupt zip directory";
    if (uncompressed > ZIP_LIMITS.maxUncompressed) return "contents are too large when unpacked";
    if (compressed > 0 && uncompressed / compressed > ZIP_LIMITS.maxRatio) return "suspicious compression ratio";
    if (!names.has("[Content_Types].xml") || !names.has("word/document.xml")) return "not a Word document";
    return null;
  } finally {
    await fh.close();
  }
}

/** Cheap content check done at upload time. Deep parsing happens in the worker. */
export async function checkContent(filePath: string, type: FileType): Promise<boolean> {
  const fh = await fsp.open(filePath, "r");
  try {
    const head = Buffer.alloc(65536);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const buf = head.subarray(0, bytesRead);
    if (type === "pdf") return buf.subarray(0, 1024).includes("%PDF-");
    if (type === "docx") {
      if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) return false;
      return (await inspectDocxZip(filePath)) === null;
    }
    return isUtf8Text(buf, bytesRead === head.length);
  } finally {
    await fh.close();
  }
}

/** Valid UTF-8 without NUL bytes. `truncated` tolerates a multibyte character cut at the end of a partial read. */
export function isUtf8Text(buf: Buffer, truncated = false): boolean {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(truncated ? buf.subarray(0, Math.max(0, buf.length - 3)) : buf);
    return true;
  } catch {
    return false;
  }
}
