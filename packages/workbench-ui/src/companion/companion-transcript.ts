// One presentation order for reading, searching, quoting and reading aloud.
import { isCompanionProgressUpdate } from "@ramulus/companion";
import { type CompanionPublicMessage, type CompanionStreamPhase, companionPreviewText } from "@ramulus/core";

/** Only an explicitly published milestone from this turn can replace a busy label.
 * Raw tool titles, traces and private reasoning are never used as progress text. */
export function companionProgressLabel(
  phase: CompanionStreamPhase | null,
  messages: readonly CompanionPublicMessage[] | undefined,
): string {
  if (!phase || phase.phase === "queued" || phase.phase === "waiting") return "";
  // A queued follow-up can already be at the tail while this turn is still working.
  const latest = messages?.findLast((m) => m.turnId === phase.turnId && m.companionId === phase.companionId);
  return latest && isCompanionProgressUpdate(latest) ? companionPreviewText(latest.text) : "";
}

/** Routine progress is transient. Keep explicit requests, files and
 * urgent notices actionable even if a publisher attached them to a progress update. */
export function filterVisibleStreamMessages(
  messages: readonly CompanionPublicMessage[],
): readonly CompanionPublicMessage[] {
  const visible = messages.filter((msg) => !isCompanionProgressUpdate(msg));
  if (visible.some((msg, i) => msg.seq < (visible[i - 1]?.seq ?? 0))) return visible.sort((a, b) => a.seq - b.seq);
  return visible.length === messages.length ? messages : visible;
}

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
