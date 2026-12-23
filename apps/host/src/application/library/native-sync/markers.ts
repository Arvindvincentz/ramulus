// Marker-block merge & extraction for shared Agent instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, etc.).
// Preserves user prose outside markers and respects existing CRLF/LF line endings.
import { createHash } from "node:crypto";
import { configText, formatConfigText } from "./config-text.ts";

const RAMULUS_MARKER_BEGIN = "<!-- ramulus:begin · managed by Ramulus Library -->";
const RAMULUS_MARKER_END = "<!-- ramulus:end -->";

export function sha256Hex(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export interface MarkerExtract {
  hasBlock: boolean;
  blockBody: string | null;
  outsideText: string;
  eol: "\r\n" | "\n";
}

export function extractMarkerBlock(content: string): MarkerExtract {
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.replaceAll("\r\n", "\n");
  const startIdx = normalized.indexOf(RAMULUS_MARKER_BEGIN);
  if (startIdx < 0) {
    return { hasBlock: false, blockBody: null, outsideText: normalized, eol };
  }
  const endIdx = normalized.indexOf(RAMULUS_MARKER_END, startIdx + RAMULUS_MARKER_BEGIN.length);
  if (endIdx < 0) {
    return { hasBlock: false, blockBody: null, outsideText: normalized, eol };
  }
  const innerStart = startIdx + RAMULUS_MARKER_BEGIN.length;
  const blockBody = normalized.slice(innerStart, endIdx).replace(/^\n+/, "").replace(/\n+$/, "");
  const before = normalized.slice(0, startIdx).replace(/\n+$/, "");
  const after = normalized.slice(endIdx + RAMULUS_MARKER_END.length).replace(/^\n+/, "");
  const outsideText = [before, after].filter(Boolean).join("\n\n");
  return { hasBlock: true, blockBody, outsideText, eol };
}

export function mergeMarkerBlock(
  existingContent: string | null,
  body: string | null,
  options: { newFileHeader?: string } = {},
): { nextContent: string | null; blockHash: string | null } {
  const trimmedBody = configText(body ?? "").trim();
  if (existingContent === null) {
    if (!trimmedBody) return { nextContent: null, blockHash: null };
    const header = options.newFileHeader ?? "";
    const block = `${RAMULUS_MARKER_BEGIN}\n${trimmedBody}\n${RAMULUS_MARKER_END}\n`;
    return { nextContent: `${header}${block}`, blockHash: sha256Hex(trimmedBody) };
  }

  const parsed = extractMarkerBlock(existingContent);
  if (!trimmedBody) {
    if (!parsed.hasBlock) return { nextContent: existingContent, blockHash: null };
    const cleanOutside = parsed.outsideText.trim();
    if (!cleanOutside) return { nextContent: null, blockHash: null };
    return { nextContent: formatConfigText(existingContent, `${cleanOutside}\n`), blockHash: null };
  }

  const block = `${RAMULUS_MARKER_BEGIN}\n${trimmedBody}\n${RAMULUS_MARKER_END}`;
  const outside = parsed.outsideText.trim();
  const merged = outside ? `${outside}\n\n${block}\n` : `${block}\n`;
  return {
    nextContent: formatConfigText(existingContent, merged),
    blockHash: sha256Hex(trimmedBody),
  };
}

/** Replace a single complete block in place. Do not normalize or relocate the user's surrounding text. */
export function mergeInstructionBlock(
  existing: string | null,
  body: string | null,
  options: { newFileHeader?: string } = {},
): { nextContent: string | null; blockHash: string | null } {
  const text = existing ?? "";
  const start = text.indexOf(RAMULUS_MARKER_BEGIN);
  const end = text.indexOf(RAMULUS_MARKER_END);
  if (start !== -1 || end !== -1) {
    if (
      start < 0 ||
      end < start ||
      start !== text.lastIndexOf(RAMULUS_MARKER_BEGIN) ||
      end !== text.lastIndexOf(RAMULUS_MARKER_END)
    ) {
      throw new Error("The file contains ambiguous Ramulus instruction markers.");
    }
  }
  const value = body?.replaceAll("\r\n", "\n").trim() ?? "";
  if (value.includes(RAMULUS_MARKER_BEGIN) || value.includes(RAMULUS_MARKER_END)) {
    throw new Error("Instructions cannot contain nested Ramulus markers.");
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (!value) {
    if (start < 0) return { nextContent: existing, blockHash: null };
    const remainder = text.slice(0, start) + text.slice(end + RAMULUS_MARKER_END.length).replace(/^\r?\n/, "");
    return { nextContent: remainder || null, blockHash: null };
  }
  const block = [RAMULUS_MARKER_BEGIN, value.replaceAll("\n", eol), RAMULUS_MARKER_END].join(eol);
  const prefix = existing ?? options.newFileHeader ?? "";
  const nextContent =
    start >= 0
      ? text.slice(0, start) + block + text.slice(end + RAMULUS_MARKER_END.length)
      : prefix + (prefix && !prefix.endsWith("\n") ? eol : "") + block + eol;
  return { nextContent, blockHash: sha256Hex(value) };
}
