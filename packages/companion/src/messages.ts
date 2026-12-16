import type { CompanionPublicMessage } from "@ramulus/core";

/** Plain public progress belongs to the live activity label. A request for
 * input, a handoff, a file or an urgent notice still needs a durable chat row. */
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
