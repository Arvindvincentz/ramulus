// Quote-reply encoding/decoding for Companion Mode IM stream & composer.
// Encodes as a readable Markdown blockquote header so the Companion's native LLM understands the quoted context directly.
import { degradeRamulusMarkup } from "@ramulus/core";
import { stripMarkdownLine } from "../markdown-extensions.ts";

export interface CompanionReplyQuote {
  messageId: string;
  author: string;
  excerpt: string;
}

const QUOTE_HEADER_RE = /^>\s*\[reply:([^|\]]+)\|([^\]]*)\]\s*(.+)(?:\r?\n\r?\n|\r?\n|$)/;

/** Clips and flattens quoted text into a single concise plain-text line without leaking raw Markdown syntax. */
export function buildQuoteExcerpt(raw: string, maxLen = 140): string {
  const degraded = degradeRamulusMarkup(raw, "preview");
  const flat = stripMarkdownLine(
    degraded
      .replace(/```[\s\S]*?```/g, " [code] ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
}

/** Formats a reply quote prefix + body into a clean Markdown message for sending. */
export function formatQuotedMessage(quote: CompanionReplyQuote, body: string): string {
  const safeId = quote.messageId.replace(/[|\]]/g, "");
  const safeAuthor = quote.author.replace(/[|\]]/g, "").trim() || "Message";
  const safeExcerpt = buildQuoteExcerpt(quote.excerpt, 160);
  const trimmedBody = body.trim();
  if (!safeExcerpt) return trimmedBody;
  return `> [reply:${safeId}|${safeAuthor}] ${safeExcerpt}\n\n${trimmedBody}`;
}

/** Extracts an embedded quote-reply header (if present) and the remaining body. */
export function parseQuotedMessage(text: string): { quote: CompanionReplyQuote | null; body: string } {
  const match = QUOTE_HEADER_RE.exec(text);
  if (!match) return { quote: null, body: text };
  const messageId = (match[1] ?? "").trim();
  const author = (match[2] ?? "").trim();
  const excerpt = (match[3] ?? "").trim();
  if (!messageId || !excerpt) return { quote: null, body: text };
  const body = text.slice(match[0].length);
  return {
    quote: { messageId, author, excerpt },
    body,
  };
}
