/**
 * Turns extracted blocks (text with locations, tables) into chunks ready to store.
 *
 * Size rules (see HARD_MAX_BYTES): the embedding model accepts at most 8,191 tokens per input. A token always covers at
 * least one UTF-8 byte, so a chunk of at most 8,000 bytes can never exceed 8,000 tokens, whatever the language or content.
 * That limit applies to the FINAL chunk content, including overlap, table labels and repeated table headers.
 * Nothing is ever truncated: text that does not fit is split across more chunks.
 */

export const TARGET_CHARS = 3200; // about 800 tokens of normal prose
export const HARD_MAX_BYTES = 8000;
export const OVERLAP_CHARS = 300;

const MAX_ATOM_CHARS = 1500;
const MAX_ATOM_BYTES = 3000;
const MAX_OVERLAP_BYTES = 1200;
const TABLE_LABEL_RESERVE_BYTES = 200;
const MAX_REPEATED_HEADER_BYTES = 1500;

export type Block =
  | { kind: "text"; text: string; page?: number; section?: string | null; lineStart?: number; lineEnd?: number }
  | { kind: "table"; rows: string[][]; page?: number; section?: string | null };

export interface ChunkInput {
  index: number;
  type: "text" | "table";
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
  sectionPath: string | null;
  /** Leading characters of `content` that repeat the previous chunk (text overlap). Not stored. */
  overlapChars: number;
  /** Set by the embedding step (1536 numbers); absent for chunks that have not been embedded. */
  embedding?: number[];
}

export interface ChunkResult {
  chunks: ChunkInput[];
  warnings: string[];
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Postgres rejects NUL characters and lone surrogates; replace them with U+FFFD instead of failing or dropping text. */
export function sanitize(s: string): string {
  return s.replace(/\u0000/g, "\uFFFD").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;

/**
 * Splits `text` into pieces that each fit `maxChars` and `maxBytes`, preferring sentence ends, then whitespace,
 * and cutting between code points only when there is no other choice. Concatenating the pieces gives back `text`.
 */
export function splitToFit(text: string, maxChars: number, maxBytes: number): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + maxChars);
    while (end - pos > 1 && bytes(text.slice(pos, end)) > maxBytes) end = pos + Math.max(1, Math.floor((end - pos) * 0.85));
    if (end < text.length && isHigh(text.charCodeAt(end - 1)) && end - pos > 1) end--;
    if (end < text.length) {
      const floor = pos + Math.floor((end - pos) * 0.6);
      let brk = -1;
      for (let i = end; i > floor; i--) {
        const c = text[i - 1];
        if (/\s/.test(c)) {
          if (/[.!?。！？]/.test(text[i - 2] ?? "")) {
            brk = i;
            break;
          }
          if (brk === -1) brk = i;
        }
      }
      if (brk > pos) end = brk;
    }
    out.push(text.slice(pos, end));
    pos = end;
  }
  return out;
}

interface Atom {
  text: string;
  sep: string; // what precedes it when joined to the previous atom
  page?: number;
  lineStart?: number;
  lineEnd?: number;
}

function toAtoms(block: Extract<Block, { kind: "text" }>): Atom[] {
  const atoms: Atom[] = [];
  const paragraphs = block.text.split(/\n[ \t]*\n+/);
  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;
    const pieces = splitToFit(p, MAX_ATOM_CHARS, MAX_ATOM_BYTES);
    pieces.forEach((piece, i) => {
      const t = piece.trim();
      if (!t) return;
      atoms.push({ text: t, sep: i === 0 ? "\n\n" : " ", page: block.page, lineStart: block.lineStart, lineEnd: block.lineEnd });
    });
  }
  return atoms;
}

/** Last whole-word tail of `text` of at most OVERLAP_CHARS / MAX_OVERLAP_BYTES, so the next chunk keeps some context. */
function overlapTail(text: string): string {
  if (text.length <= OVERLAP_CHARS && bytes(text) <= MAX_OVERLAP_BYTES) return text.trim();
  let start = Math.max(0, text.length - OVERLAP_CHARS);
  while (start < text.length && bytes(text.slice(start)) > MAX_OVERLAP_BYTES) start++;
  if (start > 0 && start < text.length && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  const ws = text.slice(start).search(/\s/);
  if (ws >= 0 && ws < text.length - start - 1) start += ws;
  return text.slice(start).trim();
}

function locator(atoms: Atom[], section: string | null): { pageStart: number | null; pageEnd: number | null; sectionPath: string | null } {
  const pages = atoms.map((a) => a.page).filter((p): p is number => p !== undefined);
  const starts = atoms.map((a) => a.lineStart).filter((n): n is number => n !== undefined);
  const ends = atoms.map((a) => a.lineEnd).filter((n): n is number => n !== undefined);
  let sectionPath = section;
  if (starts.length) {
    const a = Math.min(...starts);
    const b = Math.max(...ends);
    sectionPath = a === b ? `Line ${a}` : `Lines ${a}-${b}`;
  }
  return {
    pageStart: pages.length ? Math.min(...pages) : null,
    pageEnd: pages.length ? Math.max(...pages) : null,
    sectionPath,
  };
}

function chunkTextSegment(blocks: Extract<Block, { kind: "text" }>[], section: string | null, emit: (c: Omit<ChunkInput, "index">) => void) {
  const atoms = blocks.flatMap(toAtoms);
  let i = 0;
  let overlap = "";
  while (i < atoms.length) {
    const used: Atom[] = [];
    let body = "";
    const head = overlap ? overlap + "\n" : "";
    while (i < atoms.length) {
      const a = atoms[i];
      const next = body === "" ? a.text : body + a.sep + a.text;
      const content = head + next;
      if (used.length > 0 && (content.length > TARGET_CHARS || bytes(content) > HARD_MAX_BYTES)) break;
      body = next;
      used.push(a);
      i++;
    }
    const content = head + body;
    if (bytes(content) > HARD_MAX_BYTES) throw new Error("chunk exceeded the hard byte limit"); // cannot happen; never truncate silently
    emit({ type: "text", content, overlapChars: head.length, ...locator(used, section) });
    overlap = i < atoms.length ? overlapTail(body) : "";
  }
}

function cellText(s: string) {
  return s.replace(/\s*\n\s*/g, " ").trim();
}

function chunkTable(rowsIn: string[][], tableNo: number, section: string | null, page: number | undefined, emit: (c: Omit<ChunkInput, "index">) => void, warnings: Set<string>) {
  const rows = rowsIn.map((r) => r.map(cellText)).filter((r) => r.some((c) => c !== ""));
  if (!rows.length) return;
  const line = (r: string[]) => r.join(" | ");

  let header: string | null = line(rows[0]);
  let data = rows.slice(1);
  if (bytes(header) > MAX_REPEATED_HEADER_BYTES || header.length > MAX_REPEATED_HEADER_BYTES) {
    // Too long to repeat in every piece: it becomes an ordinary row so nothing is lost, and the columns are named by position.
    warnings.add("A table header row was too long to repeat, so it appears only once.");
    header = null;
    data = rows;
  } else if (data.length === 0) {
    data = [rows[0]];
    header = null;
  }
  const headerCols = header ? rows[0] : [];

  const budgetBytes = HARD_MAX_BYTES - TABLE_LABEL_RESERVE_BYTES - (header ? bytes(header) + 1 : 0);
  const budgetChars = TARGET_CHARS - TABLE_LABEL_RESERVE_BYTES - (header ? header.length + 1 : 0);
  const fits = (s: string) => s.length <= budgetChars && bytes(s) <= budgetBytes;
  const frag = { chars: Math.floor(budgetChars / 2), bytes: Math.floor(budgetBytes / 2) };

  interface Unit {
    text: string;
    row: number;
  }
  const units: Unit[] = [];
  data.forEach((r, idx) => {
    const rowNo = idx + 1;
    const l = line(r);
    if (fits(l)) {
      units.push({ text: l, row: rowNo });
      return;
    }
    // A row (or one huge cell) too big for any single piece: each cell becomes its own unit, and a long cell is split.
    warnings.add("Some very long table cells were split across several pieces.");
    r.forEach((cell, c) => {
      const name = headerCols[c] && headerCols[c].length <= 80 ? headerCols[c] : `column ${c + 1}`;
      splitToFit(cell, frag.chars - 120, frag.bytes - 120).forEach((part, k) => {
        if (part.trim() === "") return;
        units.push({ text: `${name}${k > 0 ? " (continued)" : ""}: ${part.trim()}`, row: rowNo });
      });
    });
  });

  const groups: Unit[][] = [];
  let cur: Unit[] = [];
  let curText = "";
  for (const u of units) {
    const next = curText === "" ? u.text : curText + "\n" + u.text;
    if (cur.length > 0 && !fits(next)) {
      groups.push(cur);
      cur = [];
      curText = "";
    }
    cur.push(u);
    curText = curText === "" ? u.text : curText + "\n" + u.text;
  }
  if (cur.length) groups.push(cur);

  groups.forEach((g, k) => {
    const first = g[0].row;
    const last = g[g.length - 1].row;
    const rowsLabel = first === last ? `row ${first}` : `rows ${first}-${last}`;
    const label =
      groups.length === 1 ? `[Table ${tableNo}]` : `[Table ${tableNo}, part ${k + 1} of ${groups.length}: ${rowsLabel} of ${data.length}]`;
    const content = [label, ...(header ? [header] : []), ...g.map((u) => u.text)].join("\n");
    if (bytes(content) > HARD_MAX_BYTES) throw new Error("table chunk exceeded the hard byte limit"); // cannot happen
    emit({ type: "table", content, overlapChars: 0, pageStart: page ?? null, pageEnd: page ?? null, sectionPath: section });
  });
}

export function chunkBlocks(blocks: Block[]): ChunkResult {
  const chunks: ChunkInput[] = [];
  const warnings = new Set<string>();
  const emit = (c: Omit<ChunkInput, "index">) => chunks.push({ ...c, index: chunks.length });

  let segment: Extract<Block, { kind: "text" }>[] = [];
  let segSection: string | null = null;
  let segPage: number | undefined;
  let tableNo = 0;
  const flush = () => {
    if (segment.length) chunkTextSegment(segment, segSection, emit);
    segment = [];
  };

  for (const raw of blocks) {
    const section = raw.section ?? null;
    if (raw.kind === "text") {
      const b = { ...raw, text: sanitize(raw.text) };
      if (b.text.trim() === "") continue;
      // A text chunk never spans two pages or two sections, so every citation points to one place.
      if (segment.length && (section !== segSection || b.page !== segPage)) flush();
      segSection = section;
      segPage = b.page;
      segment.push(b);
    } else {
      flush();
      tableNo++;
      chunkTable(raw.rows.map((r) => r.map(sanitize)), tableNo, section, raw.page, emit, warnings);
    }
  }
  flush();
  return { chunks, warnings: [...warnings] };
}
