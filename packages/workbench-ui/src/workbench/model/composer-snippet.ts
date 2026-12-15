// Pure zero-dependency snippet & code-fence helpers shared by Composer, SnippetPopover, and selection handoff
// (kept separate from ProseMirror-coupled `composer-markdown.ts` so initial boot never pulls `@tiptap/pm/*`).
import type { DraftMaterial } from "../../state/draft-store.ts";

export interface LongPasteClassification {
  shouldCollapse: boolean;
  kind: "code" | "log" | "markdown" | "text";
  lang: string | null;
  lineCount: number;
  charCount: number;
}

function maxBacktickRun(text: string): number {
  let max = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return max;
}

export function safeCodeFence(content: string, lang?: string | null): string {
  const fence = "`".repeat(Math.max(3, maxBacktickRun(content) + 1));
  const cleanLang = (lang ?? "").trim().replace(/[`\s]/g, "");
  return `${fence}${cleanLang}\n${content}\n${fence}`;
}

function appendAnnotationNote(body: string, note?: string | null): string {
  const trimmed = note?.trim() ?? "";
  if (!trimmed) return body;
  return body ? `${body}\n\nNote: ${trimmed}` : `Note: ${trimmed}`;
}

function formatBlockquote(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * Formats a snippet DraftMaterial cleanly for prompt submission:
 * - Never injects localized UI labels into the LLM prompt.
 * - Uses dynamically sized backtick fences when sending code so embedded ``` never breaks fencing.
 * - Preserves workspace `sourcePath:lineStart-lineEnd` headers for code excerpts.
 * - Preserves structured quote provenance & optional user annotation notes cleanly.
 */
export function formatSnippetForPrompt(mat: Extract<DraftMaterial, { kind: "snippet" }>): string {
  const content = mat.content;
  if (mat.sourcePath) {
    const lineLoc =
      mat.lineStart != null
        ? `:${mat.lineStart}${mat.lineEnd != null && mat.lineEnd !== mat.lineStart ? `-${mat.lineEnd}` : ""}`
        : "";
    const branchPrefix = mat.sourceBranch ? `[${mat.sourceBranch}] ` : "";
    const pathToken = `\`${mat.sourcePath}${lineLoc}\``;
    const locSuffix = !lineLoc && mat.locationLabel ? ` (${mat.locationLabel})` : "";
    const header = `${branchPrefix}${pathToken}${locSuffix}`;
    if (mat.referenceOnly || !content.trim()) {
      return appendAnnotationNote(header, mat.note);
    }
    const ext = mat.sourcePath.includes(".") ? (mat.sourcePath.split(".").pop() ?? "") : "";
    return appendAnnotationNote(`${header}\n${safeCodeFence(content, mat.lang ?? ext)}`, mat.note);
  }
  if (mat.sourceKind === "conversation" || mat.sourceKind === "history" || mat.sourceKind === "companion") {
    const surfaceTag =
      mat.sourceKind === "companion" ? "Companion" : mat.sourceKind === "history" ? "History" : "Conversation";
    const turnTag = mat.sourceTurnIndex != null && mat.sourceTurnIndex > 0 ? ` #T${mat.sourceTurnIndex}` : "";
    const roleTag = mat.sourceRole ? ` (${mat.sourceRole})` : "";
    const header = `[Quote · ${surfaceTag}${turnTag}${roleTag}]`;
    const quotedBody = mat.pasteMode === "code" ? safeCodeFence(content, mat.lang) : formatBlockquote(content);
    return appendAnnotationNote(`${header}\n${quotedBody}`, mat.note);
  }
  if (mat.pasteMode === "code") {
    return appendAnnotationNote(safeCodeFence(content, mat.lang), mat.note);
  }
  // Plain text / Markdown pasted snippet: append raw content verbatim without fake UI titles or code fences.
  return appendAnnotationNote(content, mat.note);
}
