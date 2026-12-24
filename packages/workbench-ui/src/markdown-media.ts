import type { Token, Tokens } from "marked";
import type { ReactNode } from "react";
import type { MarkdownBlockToken } from "./markdown.tsx";

export interface MarkdownMedia {
  ids: readonly string[];
  resolve: (href: string) => string | undefined;
  render: (ids: readonly string[]) => ReactNode;
}

// Work on the lexer's top-level paragraphs. Examples in code, nested links and
// sentence links keep their original meaning and reference definitions.
export function placeMarkdownMedia(blocks: readonly MarkdownBlockToken[], media: MarkdownMedia) {
  const used = new Set<string>();
  const result: (MarkdownBlockToken | { ids: string[] })[] = [];
  const append = (id: string) => {
    const last = result.at(-1);
    if (last && "ids" in last) last.ids.push(id);
    else result.push({ ids: [id] });
    used.add(id);
  };
  for (const block of blocks) {
    if (block.token.type !== "paragraph") {
      result.push(block);
      continue;
    }
    const tokens = (block.token as Tokens.Paragraph).tokens;
    let start = 0;
    const flush = (end: number) => {
      if (end <= start) return;
      const part = tokens.slice(start, end);
      const raw = part.map((t) => t.raw).join("");
      if (raw.trim()) result.push({ raw, token: { type: "paragraph", raw, text: raw, tokens: part } });
    };
    for (const [i, token] of tokens.entries()) {
      if (token.type !== "image" && token.type !== "link") continue;
      if (token.type === "link" && !onOwnLine(tokens, i)) continue;
      const id = media.resolve(token.href);
      if (!id || (used.has(id) && token.type === "link")) continue;
      flush(tokens[i - 1]?.type === "br" ? i - 1 : i);
      if (!used.has(id)) append(id);
      start = tokens[i + 1]?.type === "br" ? i + 2 : i + 1;
    }
    if (!start) result.push(block);
    else flush(tokens.length);
  }
  for (const id of media.ids) if (!used.has(id)) append(id);
  return result;
}

function onOwnLine(tokens: Token[], index: number) {
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  return (
    (!prev || prev.type === "br" || /\n[ \t]*$/.test(prev.raw)) &&
    (!next || next.type === "br" || /^[ \t]*(?:\n|$)/.test(next.raw))
  );
}
