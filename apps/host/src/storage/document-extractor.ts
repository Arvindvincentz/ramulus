// Deterministic Host document extraction service with SQLite caching by (sha256, extractor_version).
// Supports PDF, DOCX, XLSX, PPTX, CSV/TSV, HTML, plain text/code, ZIP (metadata-only with zip-bomb guards),
// and audio metadata (with an optional offline STT hook ready for Wave 5).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import mammoth from "mammoth";
import Papa from "papaparse";
import readXlsxFile from "read-excel-file/node";
import type { Db } from "./db.ts";

export const EXTRACTOR_VERSION = 1;
const MAX_EXTRACTED_TEXT_CHARS = 200_000;
export const MAX_ZIP_LIST_ENTRIES = 500;

const MAX_ZIP_TOTAL_ENTRIES = 50_000;
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_ZIP_RATIO_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_ZIP_COMPRESSION_RATIO = 200;
const MAX_PPTX_XML_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_PPTX_TOTAL_XML_BYTES = 40 * 1024 * 1024;

export class DocumentExtractionError extends Error {
  readonly code: "invalid_archive" | "zip_bomb" | "unsupported_format" | "extraction_failed";
  constructor(code: "invalid_archive" | "zip_bomb" | "unsupported_format" | "extraction_failed", message: string) {
    super(message);
    this.name = "DocumentExtractionError";
    this.code = code;
  }
}

export interface DocumentExtractionResult {
  sha256: string;
  extractorVersion: number;
  text: string;
  summary: string | null;
  pageCount: number | null;
  sheetNames: string[] | null;
  truncated: boolean;
}

interface AudioTranscriptionHookInput {
  filePath?: string | null;
  bytes: Buffer;
  name: string;
  mime: string;
}

export interface DocumentExtractorOptions {
  now?: () => number;
  maxChars?: number;
  transcribeAudio?: (input: AudioTranscriptionHookInput) => Promise<string | null>;
}

interface ExtractionRow {
  sha256: string;
  extractor_version: number;
  text: string;
  summary: string | null;
  page_count: number | null;
  sheet_names_json: string | null;
  truncated: number;
  created_at: number;
}

interface ExtractedPayload {
  text: string;
  summary: string | null;
  pageCount: number | null;
  sheetNames: string[] | null;
  truncated: boolean;
}

type DetectedFormat =
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "csv"
  | "tsv"
  | "html"
  | "text"
  | "zip"
  | "audio"
  | "unsupported";

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "xml",
  "yaml",
  "yml",
  "css",
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "cts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "sh",
  "bash",
  "zsh",
  "sql",
  "toml",
  "ini",
  "conf",
  "log",
  "c",
  "cpp",
  "h",
  "hpp",
  "rb",
  "php",
  "swift",
  "kt",
  "scala",
  "r",
]);

const TEXT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "application/typescript",
  "application/sql",
  "application/x-sh",
  "application/x-python-code",
]);

const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav", "ogg", "webm"]);

function normalizeMime(mime: string): string {
  return mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function normalizedExt(nameOrPath?: string | null): string {
  if (!nameOrPath) return "";
  const raw = extname(nameOrPath).replace(/^\./, "").toLowerCase();
  return /^[a-z0-9]+$/.test(raw) ? raw : "";
}

function detectDocumentFormat(mimeRaw: string, name?: string | null, filePath?: string | null): DetectedFormat {
  const mime = normalizeMime(mimeRaw);
  const ext = normalizedExt(name) || normalizedExt(filePath);

  if (mime.startsWith("image/")) return "unsupported";

  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || ext === "docx") {
    return "docx";
  }
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || ext === "xlsx") {
    return "xlsx";
  }
  if (mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation" || ext === "pptx") {
    return "pptx";
  }
  if (mime === "text/tab-separated-values" || ext === "tsv") return "tsv";
  if (mime === "text/csv" || mime === "application/csv" || ext === "csv") return "csv";
  if (mime === "application/zip" || mime === "application/x-zip-compressed" || ext === "zip") return "zip";
  if (mime.startsWith("audio/") || (AUDIO_EXTENSIONS.has(ext) && mime !== "video/mp4")) return "audio";
  if (mime === "text/html" || ext === "html" || ext === "htm") return "html";
  if (mime.startsWith("text/") || TEXT_MIMES.has(mime) || TEXT_EXTENSIONS.has(ext)) return "text";
  return "unsupported";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function capText(raw: string, maxChars: number, alreadyTruncated = false): { text: string; truncated: boolean } {
  if (raw.length <= maxChars) return { text: raw, truncated: alreadyTruncated };
  return { text: raw.slice(0, maxChars), truncated: true };
}

function unescapeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (_match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return " ";
      default: {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
        }
        return "";
      }
    }
  });
}

function stripHtmlComments(input: string): string {
  let out = input;
  let searchFrom = 0;
  while (true) {
    const idx = out.indexOf("<!--", searchFrom);
    if (idx === -1) break;
    const end = out.indexOf("-->", idx + 4);
    if (end === -1) break;
    out = out.slice(0, idx) + out.slice(end + 3);
    searchFrom = Math.max(0, idx - 3);
  }
  return out;
}

function stripRepeated(input: string, pattern: RegExp, replacement = ""): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(pattern, replacement);
  } while (out !== prev);
  return out;
}

function stripHtml(html: string): string {
  const noComments = stripHtmlComments(html.replace(/^\uFEFF/, ""));
  const noBlocks = stripRepeated(noComments, /<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1[^>]*>/gi);
  const withBreaks = noBlocks
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|header|footer|aside|main|nav|h[1-6]|li|tr|blockquote|pre|dt|dd)>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, "\t");
  const withoutBlocks = stripRepeated(withBreaks, /<[^<>]+>/g);
  return unescapeXmlEntities(withoutBlocks)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatTableCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = value instanceof Date ? value.toISOString() : String(value);
  return raw.replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").trim();
}

function formatRowsAsMarkdownTable(
  rows: readonly (readonly unknown[])[],
  colCount: number,
  maxChars: number,
): { table: string; truncated: boolean } {
  if (rows.length === 0 || colCount === 0) return { table: "", truncated: false };
  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;

  const pushLine = (line: string): boolean => {
    const nextLen = charCount + line.length + 1;
    if (nextLen > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    charCount = nextLen;
    return true;
  };

  const renderRow = (row: readonly unknown[]): string => {
    const cells: string[] = [];
    for (let c = 0; c < colCount; c++) {
      cells.push(formatTableCell(row[c]));
    }
    return `| ${cells.join(" | ")} |`;
  };

  if (!pushLine(renderRow(rows[0] ?? []))) {
    return { table: lines.join("\n"), truncated: true };
  }
  const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  if (!pushLine(sep)) {
    return { table: lines.join("\n"), truncated: true };
  }
  for (let r = 1; r < rows.length; r++) {
    if (!pushLine(renderRow(rows[r] ?? []))) break;
  }
  return { table: lines.join("\n"), truncated };
}

function extractPptxParagraphs(xml: string): string {
  const paragraphs: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
  for (let pMatch = pRe.exec(xml); pMatch !== null; pMatch = pRe.exec(xml)) {
    const body = pMatch[1] ?? "";
    const runs: string[] = [];
    tRe.lastIndex = 0;
    for (let tMatch = tRe.exec(body); tMatch !== null; tMatch = tRe.exec(body)) {
      runs.push(unescapeXmlEntities(tMatch[1] ?? ""));
    }
    const line = runs.join("").trim();
    if (line) paragraphs.push(line);
  }
  if (paragraphs.length > 0) return paragraphs.join("\n");

  // Fallback for slides that omit <a:p> wrappers
  const fallbackRuns: string[] = [];
  tRe.lastIndex = 0;
  for (let tMatch = tRe.exec(xml); tMatch !== null; tMatch = tRe.exec(xml)) {
    const piece = unescapeXmlEntities(tMatch[1] ?? "").trim();
    if (piece) fallbackRuns.push(piece);
  }
  return fallbackRuns.join("\n");
}

function parseSheetNames(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

let pdfjsPromise: Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | null = null;
function loadPdfJs() {
  pdfjsPromise ??= (async () => {
    // Load the worker module alongside pdf.mjs and register it on globalThis.pdfjsWorker so
    // pdfjs-dist's Node fake-worker path never attempts a relative `import("./pdf.worker.mjs")`,
    // which fails when Host is bundled into a single `Resources/host/main.mjs`.
    const [pdfjs, pdfWorker] = await Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"),
      import("pdfjs-dist/legacy/build/pdf.worker.min.mjs"),
    ]);
    const g = globalThis as typeof globalThis & { pdfjsWorker?: { WorkerMessageHandler?: unknown } };
    if (!g.pdfjsWorker?.WorkerMessageHandler) {
      g.pdfjsWorker = { ...g.pdfjsWorker, WorkerMessageHandler: pdfWorker.WorkerMessageHandler };
    }
    return pdfjs;
  })();
  return pdfjsPromise;
}

async function extractPdf(bytes: Buffer, maxChars: number): Promise<ExtractedPayload> {
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  });

  let doc: Awaited<typeof loadingTask.promise> | null = null;
  try {
    doc = await loadingTask.promise;
    const pageCount = doc.numPages;
    const sections: string[] = [];
    let totalChars = 0;
    let totalRawTextChars = 0;
    let truncated = false;

    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      const parts: string[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue;
        const str = item.str;
        if (str) parts.push(str);
        if ("hasEOL" in item && item.hasEOL) {
          parts.push("\n");
        } else if (str && !str.endsWith(" ")) {
          parts.push(" ");
        }
      }
      const pageText = parts
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      totalRawTextChars += pageText.length;

      const block = `--- Page ${pageNum} ---\n${pageText}`;
      if (totalChars + block.length > maxChars) {
        const remaining = Math.max(0, maxChars - totalChars);
        if (remaining > 0) sections.push(block.slice(0, remaining));
        truncated = true;
        break;
      }
      sections.push(block);
      totalChars += block.length + 2;
    }

    if (totalRawTextChars === 0) {
      const note = `[Scanned or image-only PDF: no selectable text was extracted across ${pageCount} ${pageCount === 1 ? "page" : "pages"}. OCR or visual page inspection is required.]`;
      return {
        text: note,
        summary: `PDF (${pageCount} ${pageCount === 1 ? "page" : "pages"}, scanned/image-only — no extractable text)`,
        pageCount,
        sheetNames: null,
        truncated: false,
      };
    }

    const joined = sections.join("\n\n");
    const capped = capText(joined, maxChars, truncated);
    return {
      text: capped.text,
      summary: `PDF (${pageCount} ${pageCount === 1 ? "page" : "pages"}, ${capped.text.length} chars${capped.truncated ? ", truncated" : ""})`,
      pageCount,
      sheetNames: null,
      truncated: capped.truncated,
    };
  } finally {
    if (doc) {
      await doc.cleanup().catch(() => {});
    }
    await loadingTask.destroy().catch(() => {});
  }
}

async function extractDocx(bytes: Buffer, maxChars: number): Promise<ExtractedPayload> {
  const result = await mammoth.extractRawText({ buffer: bytes });
  const normalized = result.value
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const capped = capText(normalized, maxChars);
  const paragraphs = normalized ? normalized.split(/\n{2,}/).length : 0;
  return {
    text: capped.text,
    summary: `DOCX (${paragraphs} ${paragraphs === 1 ? "paragraph" : "paragraphs"}, ${normalized.length} chars${capped.truncated ? ", truncated" : ""})`,
    pageCount: null,
    sheetNames: null,
    truncated: capped.truncated,
  };
}

async function extractXlsx(bytes: Buffer, maxChars: number): Promise<ExtractedPayload> {
  const sheets = await readXlsxFile(bytes);
  const sheetNames = sheets.map((s) => s.sheet);
  const sections: string[] = [];
  let remaining = maxChars;
  let truncated = false;

  for (let i = 0; i < sheets.length; i++) {
    const entry = sheets[i];
    if (!entry) continue;
    const { sheet, data } = entry;
    const rowCount = data.length;
    const colCount = data.reduce((max, row) => Math.max(max, row.length), 0);
    const header = `## Sheet: ${sheet} (${rowCount} rows × ${colCount} cols)`;
    if (remaining <= header.length + 2) {
      truncated = true;
      break;
    }
    remaining -= header.length + 2;
    const { table, truncated: sheetTruncated } = formatRowsAsMarkdownTable(data, colCount, remaining);
    if (sheetTruncated) truncated = true;
    remaining = Math.max(0, remaining - table.length - 2);
    sections.push(table ? `${header}\n${table}` : `${header}\n(empty sheet)`);
    if (remaining <= 0) {
      if (i < sheets.length - 1) truncated = true;
      break;
    }
  }

  const joined = sections.join("\n\n");
  const capped = capText(joined, maxChars, truncated);
  const previewNames = sheetNames.slice(0, 5).join(", ");
  const moreNames = sheetNames.length > 5 ? ", ..." : "";
  return {
    text: capped.text,
    summary: `XLSX (${sheetNames.length} ${sheetNames.length === 1 ? "sheet" : "sheets"}${previewNames ? `: ${previewNames}${moreNames}` : ""}${capped.truncated ? ", truncated" : ""})`,
    pageCount: null,
    sheetNames,
    truncated: capped.truncated,
  };
}

function extractPptx(bytes: Buffer, maxChars: number): ExtractedPayload {
  const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let totalXmlBytes = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(u8, {
      filter(info) {
        const isSlide = /^ppt\/slides\/slide\d+\.xml$/.test(info.name);
        const isNote = /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(info.name);
        if (!isSlide && !isNote) return false;
        if (
          info.originalSize < 0 ||
          info.originalSize > MAX_PPTX_XML_ENTRY_BYTES ||
          (info.originalSize > 1024 * 1024 &&
            info.size > 0 &&
            info.originalSize / info.size > MAX_ZIP_COMPRESSION_RATIO)
        ) {
          throw new DocumentExtractionError("zip_bomb", `PPTX XML entry exceeds safe size limit: ${info.name}`);
        }
        totalXmlBytes += info.originalSize;
        if (totalXmlBytes > MAX_PPTX_TOTAL_XML_BYTES) {
          throw new DocumentExtractionError("zip_bomb", "PPTX total XML payload exceeds safe limit");
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof DocumentExtractionError) throw err;
    throw new DocumentExtractionError(
      "invalid_archive",
      `Failed to read PPTX archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const slideNums: number[] = [];
  for (const key of Object.keys(files)) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(key);
    if (m?.[1]) slideNums.push(Number.parseInt(m[1], 10));
  }
  slideNums.sort((a, b) => a - b);

  const sections: string[] = [];
  for (const num of slideNums) {
    const slideBuf = files[`ppt/slides/slide${num}.xml`];
    const slideText = slideBuf ? extractPptxParagraphs(strFromU8(slideBuf)) : "";
    const noteBuf = files[`ppt/notesSlides/notesSlide${num}.xml`];
    const noteText = noteBuf ? extractPptxParagraphs(strFromU8(noteBuf)) : "";
    const parts = [`--- Slide ${num} ---`];
    if (slideText) parts.push(slideText);
    if (noteText) parts.push(`Notes:\n${noteText}`);
    sections.push(parts.join("\n"));
  }

  const joined = sections.join("\n\n");
  const capped = capText(joined, maxChars);
  return {
    text: capped.text,
    summary: `PPTX (${slideNums.length} ${slideNums.length === 1 ? "slide" : "slides"}${capped.truncated ? ", truncated" : ""})`,
    pageCount: slideNums.length,
    sheetNames: null,
    truncated: capped.truncated,
  };
}

function extractCsv(bytes: Buffer, isTsv: boolean, maxChars: number): ExtractedPayload {
  const raw = bytes.toString("utf8").replace(/^\uFEFF/, "");
  const parsed = Papa.parse<string[]>(raw, {
    ...(isTsv ? { delimiter: "\t" } : {}),
    skipEmptyLines: "greedy",
  });
  const rows = parsed.data.filter((row) => Array.isArray(row) && row.length > 0);
  const headers = (rows[0] ?? []).map((cell) => String(cell ?? "").trim());
  const dataRowCount = Math.max(0, rows.length - 1);
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const label = isTsv ? "TSV" : "CSV";
  const metaHeader = `${label} (${dataRowCount} rows × ${colCount} cols)`;
  const budget = Math.max(0, maxChars - metaHeader.length - 2);
  const { table, truncated } = formatRowsAsMarkdownTable(rows, colCount, budget);
  const text = table ? `${metaHeader}\n${table}` : `${metaHeader}\n(empty)`;
  const capped = capText(text, maxChars, truncated);
  const headerPreview = headers.filter(Boolean).slice(0, 6).join(", ");
  const headerSuffix = headerPreview ? `; headers: ${headerPreview}${headers.length > 6 ? ", ..." : ""}` : "";
  return {
    text: capped.text,
    summary: `${label} (${dataRowCount} rows × ${colCount} cols${headerSuffix}${capped.truncated ? ", truncated" : ""})`,
    pageCount: null,
    sheetNames: null,
    truncated: capped.truncated,
  };
}

function extractZip(bytes: Buffer, maxChars: number): ExtractedPayload {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new DocumentExtractionError("invalid_archive", "Invalid ZIP archive header");
  }
  const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const listed: Array<{ name: string; originalSize: number }> = [];
  let totalEntries = 0;
  let totalUncompressed = 0;

  try {
    unzipSync(u8, {
      filter(info) {
        totalEntries += 1;
        if (totalEntries > MAX_ZIP_TOTAL_ENTRIES) {
          throw new DocumentExtractionError(
            "zip_bomb",
            `ZIP archive exceeds safe entry limit (${MAX_ZIP_TOTAL_ENTRIES})`,
          );
        }
        if (!Number.isFinite(info.originalSize) || info.originalSize < 0) {
          throw new DocumentExtractionError("invalid_archive", `Malformed ZIP entry size: ${info.name}`);
        }
        if (info.originalSize > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
          throw new DocumentExtractionError("zip_bomb", `ZIP entry exceeds safe uncompressed size limit: ${info.name}`);
        }
        if (
          info.originalSize > MAX_ZIP_RATIO_THRESHOLD_BYTES &&
          info.size > 0 &&
          info.originalSize / info.size > MAX_ZIP_COMPRESSION_RATIO
        ) {
          throw new DocumentExtractionError("zip_bomb", `ZIP entry compression ratio exceeds safe limit: ${info.name}`);
        }
        totalUncompressed += info.originalSize;
        if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
          throw new DocumentExtractionError("zip_bomb", "ZIP archive total uncompressed size exceeds safe limit");
        }
        if (listed.length < MAX_ZIP_LIST_ENTRIES) {
          listed.push({ name: info.name, originalSize: info.originalSize });
        }
        // Never decompress archive payloads; metadata inspection only.
        return false;
      },
    });
  } catch (err) {
    if (err instanceof DocumentExtractionError) throw err;
    throw new DocumentExtractionError(
      "invalid_archive",
      `Failed to inspect ZIP archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const listTruncated = totalEntries > MAX_ZIP_LIST_ENTRIES;
  const header = `ZIP archive (${totalEntries} ${totalEntries === 1 ? "entry" : "entries"}, ${formatBytes(totalUncompressed)} uncompressed${listTruncated ? `, showing first ${MAX_ZIP_LIST_ENTRIES}` : ""})`;
  const lines = [header, ...listed.map((entry) => `- ${entry.name} (${formatBytes(entry.originalSize)})`)];
  const capped = capText(lines.join("\n"), maxChars, listTruncated);
  return {
    text: capped.text,
    summary: header,
    pageCount: null,
    sheetNames: null,
    truncated: capped.truncated,
  };
}

function extractTextLike(bytes: Buffer, format: "html" | "text", ext: string, maxChars: number): ExtractedPayload {
  const raw = bytes.toString("utf8").replace(/^\uFEFF/, "");
  const processed = format === "html" ? stripHtml(raw) : raw.replace(/\r\n?/g, "\n");
  const capped = capText(processed, maxChars);
  const lineCount = processed ? processed.split("\n").length : 0;
  const label = format === "html" ? "HTML" : ext ? ext.toUpperCase() : "Text";
  return {
    text: capped.text,
    summary: `${label} (${lineCount} ${lineCount === 1 ? "line" : "lines"}, ${processed.length} chars${capped.truncated ? ", truncated" : ""})`,
    pageCount: null,
    sheetNames: null,
    truncated: capped.truncated,
  };
}

async function extractAudio(
  bytes: Buffer,
  name: string,
  mime: string,
  ext: string,
  filePath: string | null | undefined,
  maxChars: number,
  transcribeAudio?: DocumentExtractorOptions["transcribeAudio"],
): Promise<ExtractedPayload> {
  const formatLabel = (ext || mime.split("/")[1] || "audio").toUpperCase();
  const sizeLabel = formatBytes(bytes.length);
  if (transcribeAudio) {
    const transcript = await transcribeAudio({ filePath: filePath ?? null, bytes, name, mime });
    if (transcript && transcript.trim().length > 0) {
      const capped = capText(transcript.trim(), maxChars);
      return {
        text: capped.text,
        summary: `Audio (${formatLabel}, ${sizeLabel}, transcribed via local offline STT)`,
        pageCount: null,
        sheetNames: null,
        truncated: capped.truncated,
      };
    }
  }
  const summary = `Audio (${formatLabel}, ${sizeLabel}) — local offline STT hook available`;
  const text = `[Audio file: ${name} (${mime || formatLabel}, ${sizeLabel}). Local offline speech-to-text hook is available but no offline STT model is configured yet.]`;
  return {
    text,
    summary,
    pageCount: null,
    sheetNames: null,
    truncated: false,
  };
}

export class DocumentExtractor {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly maxChars: number;
  private readonly transcribeAudio: DocumentExtractorOptions["transcribeAudio"];

  constructor(db: Db, options: DocumentExtractorOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.maxChars = options.maxChars ?? MAX_EXTRACTED_TEXT_CHARS;
    this.transcribeAudio = options.transcribeAudio;
  }

  getCached(sha256: string, version = EXTRACTOR_VERSION): DocumentExtractionResult | null {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
    const row = this.db
      .stmt<[string, number], ExtractionRow>(
        "SELECT * FROM attachment_extractions WHERE sha256 = ? AND extractor_version = ?",
      )
      .get(sha256, version);
    if (!row) return null;
    return {
      sha256: row.sha256,
      extractorVersion: row.extractor_version,
      text: row.text,
      summary: row.summary,
      pageCount: row.page_count,
      sheetNames: parseSheetNames(row.sheet_names_json),
      truncated: row.truncated !== 0,
    };
  }

  private saveCache(result: DocumentExtractionResult): void {
    this.db
      .stmt<[string, number, string, string | null, number | null, string | null, number, number]>(
        `INSERT OR REPLACE INTO attachment_extractions
         (sha256, extractor_version, text, summary, page_count, sheet_names_json, truncated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        result.sha256,
        result.extractorVersion,
        result.text,
        result.summary,
        result.pageCount,
        result.sheetNames ? JSON.stringify(result.sheetNames) : null,
        result.truncated ? 1 : 0,
        this.now(),
      );
  }

  async extractBuffer(params: {
    bytes: Buffer;
    name: string;
    mime: string;
    sha256?: string | null;
    filePath?: string | null;
  }): Promise<DocumentExtractionResult | null> {
    const format = detectDocumentFormat(params.mime, params.name, params.filePath);
    if (format === "unsupported") return null;

    const sha256 = params.sha256 ?? createHash("sha256").update(params.bytes).digest("hex");
    const cached = this.getCached(sha256, EXTRACTOR_VERSION);
    if (cached) return cached;

    const ext = normalizedExt(params.name) || normalizedExt(params.filePath);
    let payload: ExtractedPayload;
    switch (format) {
      case "pdf":
        payload = await extractPdf(params.bytes, this.maxChars);
        break;
      case "docx":
        payload = await extractDocx(params.bytes, this.maxChars);
        break;
      case "xlsx":
        payload = await extractXlsx(params.bytes, this.maxChars);
        break;
      case "pptx":
        payload = extractPptx(params.bytes, this.maxChars);
        break;
      case "csv":
        payload = extractCsv(params.bytes, false, this.maxChars);
        break;
      case "tsv":
        payload = extractCsv(params.bytes, true, this.maxChars);
        break;
      case "zip":
        payload = extractZip(params.bytes, this.maxChars);
        break;
      case "audio":
        payload = await extractAudio(
          params.bytes,
          params.name,
          normalizeMime(params.mime),
          ext,
          params.filePath,
          this.maxChars,
          this.transcribeAudio,
        );
        break;
      case "html":
      case "text":
        payload = extractTextLike(params.bytes, format, ext, this.maxChars);
        break;
      default:
        return null;
    }

    const result: DocumentExtractionResult = {
      sha256,
      extractorVersion: EXTRACTOR_VERSION,
      text: payload.text,
      summary: payload.summary,
      pageCount: payload.pageCount,
      sheetNames: payload.sheetNames,
      truncated: payload.truncated,
    };
    this.saveCache(result);
    return result;
  }

  async extractFile(params: {
    filePath: string;
    name: string;
    mime: string;
    sha256?: string | null;
  }): Promise<DocumentExtractionResult | null> {
    const format = detectDocumentFormat(params.mime, params.name, params.filePath);
    if (format === "unsupported") return null;

    if (params.sha256) {
      const cached = this.getCached(params.sha256, EXTRACTOR_VERSION);
      if (cached) return cached;
    }

    const bytes = await readFile(params.filePath);
    return this.extractBuffer({
      bytes,
      name: params.name,
      mime: params.mime,
      sha256: params.sha256 ?? null,
      filePath: params.filePath,
    });
  }
}
