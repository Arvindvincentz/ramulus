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
  let hasProgress = false;
  let outOfOrder = false;
  let previousSeq = Number.NEGATIVE_INFINITY;
  for (const msg of messages) {
    if (isCompanionProgressUpdate(msg)) {
      hasProgress = true;
      continue;
    }
    if (msg.seq < previousSeq) outOfOrder = true;
    previousSeq = msg.seq;
  }
  if (!hasProgress && !outOfOrder) return messages;

  const visible = messages.filter((msg) => !isCompanionProgressUpdate(msg));
  if (outOfOrder) return visible.sort((a, b) => a.seq - b.seq);
  return visible;
}

export interface VisibleStreamMessagesCache {
  source: readonly CompanionPublicMessage[];
  visible: readonly CompanionPublicMessage[];
  sorted: boolean;
}

/**
 * Updates the presentation projection for the common streaming cases without
 * rescanning the complete transcript. Older-page prepends, middle edits and
 * sequence regressions use the full projection to preserve ordering semantics.
 */
export function updateVisibleStreamMessages(
  cache: VisibleStreamMessagesCache | null,
  messages: readonly CompanionPublicMessage[],
): VisibleStreamMessagesCache {
  if (cache?.source === messages) return cache;

  const previous = cache?.source;
  const previousVisible = cache?.visible;
  if (previous && previousVisible && !cache.sorted && previous.length > 0) {
    const previousTail = previous[previous.length - 1];
    const nextTail = messages[messages.length - 1];

    // A streamed message is replaced in place. Since it is the source tail,
    // it is also the last visible row when it is visible.
    if (
      messages.length === previous.length &&
      previous.length > 1 &&
      previous[previous.length - 2] === messages[messages.length - 2] &&
      previousTail &&
      nextTail &&
      previousTail.messageId === nextTail.messageId
    ) {
      const previousIsVisible = !isCompanionProgressUpdate(previousTail);
      const nextIsVisible = !isCompanionProgressUpdate(nextTail);
      if (previousIsVisible || nextIsVisible) {
        if (previousVisible === previous && previousIsVisible && nextIsVisible) {
          const previousVisibleBeforeTail = previousVisible[previousVisible.length - 2];
          if (previousVisibleBeforeTail && previousVisibleBeforeTail.seq > nextTail.seq) {
            return buildVisibleStreamMessages(messages);
          }
          return { source: messages, visible: messages, sorted: false };
        }
        const nextVisible = [...previousVisible];
        if (previousIsVisible && nextIsVisible) {
          const lastIndex = nextVisible.length - 1;
          if (lastIndex < 0 || nextVisible[lastIndex] !== previousTail) {
            return buildVisibleStreamMessages(messages);
          }
          const previousVisibleBeforeTail = nextVisible[lastIndex - 1];
          if (lastIndex > 0 && previousVisibleBeforeTail && previousVisibleBeforeTail.seq > nextTail.seq) {
            return buildVisibleStreamMessages(messages);
          }
          nextVisible[lastIndex] = nextTail;
        } else if (nextIsVisible) {
          const previousVisibleTail = nextVisible[nextVisible.length - 1];
          if (previousVisibleTail && previousVisibleTail.seq > nextTail.seq) {
            return buildVisibleStreamMessages(messages);
          }
          nextVisible.push(nextTail);
        } else {
          const lastIndex = nextVisible.length - 1;
          if (lastIndex < 0 || nextVisible[lastIndex] !== previousTail) {
            return buildVisibleStreamMessages(messages);
          }
          nextVisible.pop();
        }
        return {
          source: messages,
          visible: previousVisible === previous && previousIsVisible && nextIsVisible ? messages : nextVisible,
          sorted: false,
        };
      }
      return { source: messages, visible: previousVisible === previous ? messages : previousVisible, sorted: false };
    }

    // A newly published message is appended to the tail. Progress rows do not
    // enter the visible transcript.
    const previousVisibleTail = previousVisible.at(-1);
    if (
      messages.length === previous.length + 1 &&
      previousTail === messages[previous.length - 1] &&
      nextTail &&
      (!previousVisibleTail || previousVisibleTail.seq <= nextTail.seq)
    ) {
      if (isCompanionProgressUpdate(nextTail)) {
        return { source: messages, visible: previousVisible, sorted: false };
      }
      return {
        source: messages,
        visible: previousVisible === previous ? messages : [...previousVisible, nextTail],
        sorted: false,
      };
    }
  }

  return buildVisibleStreamMessages(messages);
}

function buildVisibleStreamMessages(messages: readonly CompanionPublicMessage[]): VisibleStreamMessagesCache {
  const visible = filterVisibleStreamMessages(messages);
  return {
    source: messages,
    visible,
    sorted: visible.length > 1 && visible.some((msg, index) => msg.seq < (visible[index - 1]?.seq ?? msg.seq)),
  };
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
