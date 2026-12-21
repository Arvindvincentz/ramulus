import type { CompanionPublicMessage } from "@ramulus/core";

/** Ordinary milestones can update the activity label without completing delivery.
 * All published messages remain in the conversation. */
export function isCompanionProgressUpdate(message: CompanionPublicMessage): boolean {
  return (
    message.role === "companion" &&
    message.intent === "progress" &&
    message.urgency !== "urgent" &&
    message.choices.length === 0 &&
    message.artifacts.length === 0 &&
    !message.refs.some((ref) => ref.kind === "delegation")
  );
}
