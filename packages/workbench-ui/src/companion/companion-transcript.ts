// One presentation order for reading, searching, quoting and reading aloud.
import { getCompanionSpecies, isCompanionProgressUpdate } from "@ramulus/companion";
import {
  type CompanionPublicMessage,
  type CompanionStreamPhase,
  companionPreviewText,
  DEFAULT_COMPANION_APPEARANCE,
  DEFAULT_COMPANION_PERSONA,
} from "@ramulus/core";
import type { Locale } from "@ramulus/i18n/runtime";

/** Translate only the Host's built-in opening. Never rewrite saved persona text or public messages. */
export function companionOpening(locale: Locale, name: string, greeting?: string | null, tone?: string | null) {
  const customGreeting = greeting?.trim();
  const customTone = tone?.trim();
  if (customGreeting !== DEFAULT_COMPANION_PERSONA.greeting) {
    return { greeting: customGreeting, tone: customTone };
  }
  const preset = getCompanionSpecies(DEFAULT_COMPANION_APPEARANCE.speciesId).defaultPersona[locale];
  return {
    greeting: name === DEFAULT_COMPANION_PERSONA.name ? preset.greeting : undefined,
    tone: customTone === DEFAULT_COMPANION_PERSONA.tone ? preset.tone : customTone,
  };
}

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

/** Only a new publication on the active turn restarts the dots. Queued prompts,
 * background wakes and repeated events for the same message leave them alone. */
export function companionReplyKey(turnId: string, messages: readonly CompanionPublicMessage[]): string {
  const latest = messages.findLast((m) => m.turnId === turnId && m.role === "companion");
  return latest?.messageId ?? turnId;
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
