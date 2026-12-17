import type { ComputerSession } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { useEffect, useRef } from "react";

/** Device lists are already scoped to a Host. Composer entries also require
 * the current conversation in the current workspace. Never resume a stop. */
export function liveSessionsForEntry(
  sessions: readonly ComputerSession[] | undefined,
  conversation?: { workspaceId: string | null | undefined; agentId: string | null | undefined },
) {
  return (sessions ?? []).filter(
    (s) =>
      s.mode === "live" &&
      s.state !== "closed" &&
      s.state !== "stopped" &&
      (!conversation ||
        Boolean(
          conversation.agentId &&
            conversation.workspaceId &&
            s.workspaceId === conversation.workspaceId &&
            s.agentId === conversation.agentId,
        )),
  );
}

export function liveEntryLabel(count: number): MessageKey {
  return count > 1
    ? "computer.liveEntry.choose"
    : count === 1
      ? "computer.liveEntry.resume"
      : "computer.liveEntry.start";
}

/** The primary action stays disabled until a target is chosen. Give keyboard
 * users a useful starting point without selecting anything on their behalf. */
export function useLivePickerFocus(ready: boolean) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const root = form.current;
    if (!ready || !root || document.documentElement.dataset.kbdMode === "virtual") return;
    const dialog = root.closest(".dlg");
    if (!dialog || dialog.contains(document.activeElement)) return;
    const dialogs = document.querySelectorAll('.dlg[role="dialog"]');
    if (dialogs[dialogs.length - 1] !== dialog) return;
    const option = root.querySelector<HTMLButtonElement>('[role="radio"]:not(:disabled)');
    (option ?? root.querySelector<HTMLButtonElement>(".wiz-f .primary:not(:disabled)"))?.focus({ preventScroll: true });
  }, [ready]);
  return form;
}
