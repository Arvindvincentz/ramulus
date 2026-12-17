// Carries forward contiguous immediately-preceding interrupted or pre-dispatch failed user turns
// (including their attachments) when the native Agent session never received or rolled back those turns.
import type { AttachmentRef, ExecutorId, Item, ItemOf, Turn, TurnInput } from "@ramulus/core";

const MAX_CARRIED_PRIOR_TURNS = 4;
const MAX_CARRIED_PRIOR_CHARS = 8_000;
const MAX_TOTAL_TURN_ATTACHMENTS = 16;

const POISON_FAILURE_CODES = new Set(["invalid_request", "content_filtered", "context_overflow", "unsupported"]);

export interface CarriedPriorTurnEntry {
  turn: Turn;
  reason: "before_delivery" | "before_response";
  text: string;
  attachments: AttachmentRef[];
}

export interface PriorInterruptedCarryPlan {
  entries: CarriedPriorTurnEntry[];
  /** Deduplicated historical attachments to resolve and attach alongside the current turn's attachments. */
  attachmentsToCarry: AttachmentRef[];
}

/** The protected frame belongs to a single Live run. The cancellation code
 * also covers rejected sends saved before user messages carried this flag. */
export function hasComputerLiveInput(items: readonly Item[]): boolean {
  return items.some(
    (item) =>
      (item.kind === "user_message" && item.computerLiveInput) ||
      (item.kind === "error" && item.code === "live_input_cancelled"),
  );
}

function hasNativeTurnActivity(items: readonly Item[]): boolean {
  for (const item of items) {
    switch (item.kind) {
      case "agent_message":
      case "reasoning":
      case "tool_call":
      case "subagent":
      case "permission_request":
      case "question":
      case "plan":
        return true;
      default:
        break;
    }
  }
  return false;
}

function hasSessionResetNote(items: readonly Item[]): boolean {
  return items.some((item) => item.kind === "note" && item.text.startsWith("Native session reset"));
}

function hasInjectedCarriedContext(items: readonly Item[]): boolean {
  return items.some((item) => item.kind === "carried_context" && item.deliveryStatus === "injected");
}

function hasPoisonFailure(items: readonly Item[]): boolean {
  return items.some((item) => item.kind === "error" && POISON_FAILURE_CODES.has(item.code));
}

function quoteFileMention(ref: string): string {
  return /\s/.test(ref) ? `@"${ref}"` : `@${ref}`;
}

function formatUserMessageText(msg: ItemOf<"user_message">): string {
  const missingFileRefs: string[] = [];
  for (const mention of msg.mentions) {
    if (mention.kind !== "file" || !mention.ref) continue;
    const token = quoteFileMention(mention.ref);
    if (!msg.text.includes(mention.ref) && !msg.text.includes(token)) {
      missingFileRefs.push(token);
    }
  }
  const trimmed = msg.text.trim();
  if (missingFileRefs.length === 0) return trimmed;
  return trimmed ? `${missingFileRefs.join(" ")}\n${trimmed}` : missingFileRefs.join(" ");
}

/** Read only the immediate predecessor on ordinary sends. Empty failed turns
 * may span several pages, so the selection limit applies to messages, not rows. */
function* precedingTurns(before: number, read: (before: number, limit: number) => readonly Turn[]) {
  let limit = 1;
  while (before > 1) {
    const page = read(before, limit);
    for (const turn of page) {
      if (turn.index <= 0 || turn.index >= before) return;
      before = turn.index;
      yield turn;
    }
    if (page.length < limit) return;
    limit = 8;
  }
}

/**
 * Inspects contiguous turns immediately preceding `currentTurn` and selects any turns whose
 * user input / attachments were never delivered to the native session (or were interrupted before
 * any native output with attachments / before an attachment-only follow-up).
 */
export function selectPriorInterruptedTurns(params: {
  /** Most recent first, strictly before the supplied index. */
  turnsBefore: (before: number, limit: number) => readonly Turn[];
  itemsForTurn: (turnId: string) => readonly Item[];
  currentTurn: Turn;
  currentInput: TurnInput;
  executor: ExecutorId;
  carriedBoundaryTurnId?: string | null | undefined;
}): PriorInterruptedCarryPlan {
  const { turnsBefore, itemsForTurn, currentTurn, currentInput, executor, carriedBoundaryTurnId } = params;
  if (currentTurn.id === carriedBoundaryTurnId) return { entries: [], attachmentsToCarry: [] };
  const normalizedCurrentText = currentInput.text.trim();
  const currentAttIds = new Set((currentInput.attachments ?? []).map((a) => a.id));
  const currentAttShas = new Set((currentInput.attachments ?? []).map((a) => a.sha256));

  const reversed: CarriedPriorTurnEntry[] = [];
  for (const prev of precedingTurns(currentTurn.index, turnsBefore)) {
    if (prev.id === carriedBoundaryTurnId) break;
    if (prev.status === "completed" || prev.status === "unknown" || prev.status === "running") break;
    if (prev.executor && prev.executor !== executor) break;

    const prevItems = itemsForTurn(prev.id);
    if (hasSessionResetNote(prevItems) || hasComputerLiveInput(prevItems)) break;

    const noNativeOutput = !hasNativeTurnActivity(prevItems);
    const wasExplicitlyUndelivered =
      prev.nativeDispatched === false ||
      (prev.nativeDispatched === undefined &&
        prev.status === "interrupted" &&
        noNativeOutput &&
        Boolean(prev.message?.includes("before dispatch") || prev.message?.includes("before this turn started")));

    const userMessages = prevItems
      .filter((item): item is ItemOf<"user_message"> => item.kind === "user_message")
      .sort((a, b) => a.order - b.order);
    const prevAttachments = userMessages.flatMap((m) => m.attachments ?? []);

    if (prev.status === "interrupted") {
      if (!wasExplicitlyUndelivered) {
        if (!noNativeOutput) break;
        // Dispatched turn cancelled before any native response: carry forward when it carried
        // attachments (multimodal inputs commonly dropped on early cancel) or when the new turn
        // is attachment-only (no text of its own).
        if (prevAttachments.length === 0 && normalizedCurrentText.length > 0) break;
      }
    } else if (prev.status === "failed") {
      if (!wasExplicitlyUndelivered || !noNativeOutput || hasPoisonFailure(prevItems)) break;
    } else {
      break;
    }

    const entryText = userMessages.map(formatUserMessageText).filter(Boolean).join("\n\n");
    if (entryText || prevAttachments.length > 0) {
      reversed.push({
        turn: prev,
        reason: wasExplicitlyUndelivered ? "before_delivery" : "before_response",
        text: entryText,
        attachments: prevAttachments,
      });
    }

    if (reversed.length >= MAX_CARRIED_PRIOR_TURNS || hasInjectedCarriedContext(prevItems)) break;
  }

  if (reversed.length === 0) return { entries: [], attachmentsToCarry: [] };

  const chronological = reversed.reverse();
  const entries: CarriedPriorTurnEntry[] = [];
  const attachmentsToCarry: AttachmentRef[] = [];
  const seenIds = new Set(currentAttIds);
  const seenShas = new Set(currentAttShas);
  const maxCarriedAttachments = Math.max(0, MAX_TOTAL_TURN_ATTACHMENTS - (currentInput.attachments?.length ?? 0));

  for (const entry of chronological) {
    // Omit exact duplicates (e.g., auto_resume Tier A replay or verbatim manual retry).
    const allAttsAlreadyPresent = entry.attachments.every(
      (a) => currentAttIds.has(a.id) || currentAttShas.has(a.sha256),
    );
    if (entry.text === normalizedCurrentText && allAttsAlreadyPresent) {
      continue;
    }
    entries.push(entry);
    for (const att of entry.attachments) {
      if (attachmentsToCarry.length >= maxCarriedAttachments) break;
      if (seenIds.has(att.id) || seenShas.has(att.sha256)) continue;
      seenIds.add(att.id);
      seenShas.add(att.sha256);
      attachmentsToCarry.push(att);
    }
  }

  return { entries, attachmentsToCarry };
}

/**
 * Formats carried interrupted prior turns into a clearly delimited context header prepended to the
 * wire prompt, marking the latest user message as authoritative.
 */
export function formatInterruptedPriorTurnsEnvelope(
  entries: readonly CarriedPriorTurnEntry[],
  includedAttachmentIds: ReadonlySet<string>,
  latestUserText: string,
): string {
  if (entries.length === 0) return latestUserText;

  const sections: string[] = [];
  let remainingChars = MAX_CARRIED_PRIOR_CHARS;

  for (const entry of entries) {
    const label =
      entry.reason === "before_delivery"
        ? `[Turn ${entry.turn.index} — interrupted before delivery]`
        : `[Turn ${entry.turn.index} — interrupted before any response]`;
    const lines: string[] = [label];
    if (entry.text && remainingChars > 0) {
      const body =
        entry.text.length > remainingChars ? `${entry.text.slice(0, remainingChars).trimEnd()}…` : entry.text;
      remainingChars = Math.max(0, remainingChars - body.length);
      lines.push(body);
    }
    if (entry.attachments.length > 0) {
      const included = entry.attachments.filter((a) => includedAttachmentIds.has(a.id));
      const referenced = entry.attachments.filter((a) => !includedAttachmentIds.has(a.id));
      if (included.length > 0) {
        lines.push(
          `[Attachments from Turn ${entry.turn.index} included with this turn: ${included.map((a) => `${a.name} (id: ${a.id})`).join(", ")}]`,
        );
      }
      if (referenced.length > 0) {
        lines.push(
          `[Attachments from Turn ${entry.turn.index} referenced earlier: ${referenced.map((a) => `${a.name} (id: ${a.id})`).join(", ")}]`,
        );
      }
    }
    sections.push(lines.join("\n"));
  }

  const envelope = [
    "<interrupted_prior_turns>",
    "Note: The following earlier user message(s) in this conversation were interrupted before completing and remain visible in the chat thread above. Their text and attached files/images are included here as context. Treat the latest user message below as authoritative: if it clarifies, builds on, or refers to the interrupted message(s) or attachments, use them together; if it supersedes or cancels them, follow the latest message.",
    "",
    sections.join("\n\n"),
    "</interrupted_prior_turns>",
  ].join("\n");

  const trimmedLatest = latestUserText.trim();
  if (!trimmedLatest) {
    return `${envelope}\n\n(The user sent the attached file(s)/image(s) with no additional text.)`;
  }
  return `${envelope}\n\n${latestUserText}`;
}
