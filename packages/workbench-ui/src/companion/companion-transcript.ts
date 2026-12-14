// Pure helper for in-conversation Companion message search.
import type { CompanionPublicMessage } from "@ramulus/core";

function messageSearchHaystack(msg: CompanionPublicMessage): string {
  const parts: string[] = [msg.text];
  if (msg.sourceLabel) parts.push(msg.sourceLabel);
  for (const art of msg.artifacts) {
    parts.push(art.name, art.mime);
  }
  for (const ref of msg.refs) {
    if ("title" in ref && typeof ref.title === "string") parts.push(ref.title);
    if ("path" in ref && typeof ref.path === "string") parts.push(ref.path);
    if ("slug" in ref && typeof ref.slug === "string") parts.push(ref.slug);
    if ("pagePath" in ref && typeof ref.pagePath === "string") parts.push(ref.pagePath);
    if ("relPath" in ref && typeof ref.relPath === "string") parts.push(ref.relPath);
  }
  return parts.join("\n").toLowerCase();
}

export function findCompanionMessageMatches(messages: readonly CompanionPublicMessage[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: string[] = [];
  for (const msg of messages) {
    if (messageSearchHaystack(msg).includes(needle)) {
      matches.push(msg.messageId);
    }
  }
  return matches;
}
