// Lightweight rich-text clipboard & spoken-text conversion helpers kept separate from the
// full HTML/PDF/GenUI export module (`export-chat.ts`) so `main.js` never eagerly bundles `genui-kit.ts`.
import { degradeRamulusMarkup, extractProtocolEnvelopes } from "@ramulus/core";
import { parseMarkdown, sanitizeMarkdownHtml } from "../markdown.tsx";
import { copyClientText } from "../platform-io.ts";

/** Converts Markdown into clean, sanitized semantic HTML suitable for rich clipboard paste and export. */
export function markdownToRichHtml(markdown: string): string {
  if (!markdown) return "";
  const normalized = degradeRamulusMarkup(markdown, "rich-markdown");
  const rawHtml = parseMarkdown(normalized);
  const clean = sanitizeMarkdownHtml(`<div class="rm-export-wrap">${rawHtml}</div>`).trim();
  const prefix = '<div class="rm-export-wrap">';
  return clean.startsWith(prefix) && clean.endsWith("</div>") ? clean.slice(prefix.length, -6).trim() : clean;
}

/** Converts Markdown into clean readable plain text (preserving structure without raw markdown noise). */
export function markdownToPlainText(markdown: string): string {
  if (!markdown) return "";
  let plain = degradeRamulusMarkup(markdown, "plain")
    .replace(/\r\n?/g, "\n")
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code: string) => `\n${code.trimEnd()}\n`)
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*([-*_]){3,}[ \t]*$/gm, "")
    .replace(/^[ \t]*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
    .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1$2");
  let prev: string;
  do {
    prev = plain;
    plain = plain.replace(/<\/?[a-z][^<>]*>/gi, "");
  } while (plain !== prev);
  return plain.replace(/\n{3,}/g, "\n\n").trim();
}

/** Strips Markdown syntax into natural spoken prose (preserving sentence pauses, dropping code blocks & raw URLs). */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return "";
  const cleaned = degradeRamulusMarkup(markdown, "speech")
    .replace(/\r\n?/g, "\n")
    .replace(/```[^\n]*\n[\s\S]*?```/g, "\n")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\b(?:https?|file):\/\/[^\s<>)\]]+/gi, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*([-*_]){3,}[ \t]*$/gm, "\n")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+\.[ \t]+/gm, "")
    .replace(/^[ \t]*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, "\n")
    .replace(/\|/g, ", ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
    .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1$2")
    .replace(/<\/?[a-z][^>]*>/gi, " ");

  const lines = cleaned
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);

  const joined = lines
    .map((line, i) => {
      if (i === lines.length - 1) return line;
      if (/[。！？.!?;；:：,，]$/.test(line)) return line;
      const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(line);
      return hasCjk ? `${line}。` : `${line}.`;
    })
    .join(" ");

  return joined.replace(/\s+/g, " ").trim();
}

const CODEX_PUA_RE = /\uE200[^\uE201]*\uE201/g;

function sanitizeMarkdownForPlainCopy(markdown: string): string {
  if (!markdown) return "";
  let out = markdown;
  if (out.includes("<") || out.includes("ramulus:human:")) {
    const segs = extractProtocolEnvelopes(out);
    if (segs.some((s) => s.kind === "envelope" && s.envelope.policy === "hide")) {
      out = segs
        .filter((s) => !(s.kind === "envelope" && s.envelope.policy === "hide"))
        .map((s) => (s.kind === "markdown" ? s.text : s.envelope.raw))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }
  }
  if (out.includes("\uE200")) {
    out = out.replace(CODEX_PUA_RE, (full) => degradeRamulusMarkup(full, "rich-markdown"));
  }
  return out;
}

/**
 * Copies Markdown to the system clipboard as both `text/html` (for rich editors like Word/Notion/Feishu)
 * and `text/plain` containing clean raw Markdown (for code editors, terminals, and Markdown tools),
 * falling back safely to plain-text Markdown copy when rich clipboard APIs are unavailable.
 */
export async function copyRichMarkdown(markdown: string): Promise<"rich" | "text" | false> {
  const cleanMarkdown = sanitizeMarkdownForPlainCopy(markdown);
  const html = markdownToRichHtml(cleanMarkdown);
  const taggedHtml = `<div data-rm-rich-copy="1">${html}</div>`;

  if (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined"
  ) {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([taggedHtml], { type: "text/html" }),
        "text/plain": new Blob([cleanMarkdown], { type: "text/plain" }),
      });
      await navigator.clipboard.write([item]);
      return "rich";
    } catch {
      // Fall back safely to plain-text Markdown clipboard copy.
    }
  }

  const ok = await copyClientText(cleanMarkdown);
  return ok ? "text" : false;
}
