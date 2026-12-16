import type { CompanionStreamPhase } from "@ramulus/core";
import { useLayoutEffect } from "react";
import { useT } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { refreshCompanionAttention } from "./companion-attention.ts";
import { useCompanionSlice } from "./companion-ref.ts";
import { companionProgressLabel } from "./companion-transcript.ts";
import { type CompanionDisplayStatus, formatShortDuration } from "./display-status.ts";
import { companionTurnKey } from "./keys.ts";

/** Name and activity share a single line. The full public update and plan
 * remain available in the menu even when the capsule uses a short phase. */
export function CompanionActivityLabel({
  name,
  status,
  phase,
}: {
  name: string;
  status: CompanionDisplayStatus;
  phase: CompanionStreamPhase | null;
}) {
  const t = useT();
  const current = status.tone === "working" || (status.pose === "waiting" && phase?.phase === "waiting") ? phase : null;
  const latest = useCompanionSlice(current?.companionId, (s) =>
    current ? s.companionConversations?.[current.companionId]?.messages.at(-1) : undefined,
  );
  const milestone = companionProgressLabel(current, latest);
  // Sub-frame tool calls should not churn either the capsule width or the polite live region.
  const tool = current?.phase === "reading_memory" || current?.phase === "working";
  const showTool = useDelayedPending(tool);
  const displayPhase = tool && !showTool ? "thinking" : current?.phase;
  const fallback = displayPhase
    ? t(displayPhase === "preparing" ? "composer.preparing" : `companion.phase.${displayPhase}`).replace(/…$/, "")
    : status.announce
      ? t(status.labelKey, status.labelValues)
      : "";
  const activity = compactActivity(milestone, fallback);
  const id = current?.companionId;
  useLayoutEffect(() => {
    if (id && activity) refreshCompanionAttention(id);
  }, [id, activity]);
  const busy = status.tone === "working" && current?.phase !== "queued";
  return (
    <span
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="companion-activity-label"
      data-tone={status.tone}
      data-phase={displayPhase}
      title={milestone || undefined}
    >
      <span key={activity || name} className="companion-activity-word ell">
        {activity ? <ActivityLabel active={busy}>{activity}</ActivityLabel> : name}
      </span>
    </span>
  );
}

/** Prefer a complete phrase to a clipped sentence. Count wide characters as
 * two columns without measuring layout on every event. CSS bounds actual ink. */
export function compactActivity(update: string, fallback: string): string {
  if (!update) return fallback;
  let columns = 0;
  for (const char of update) {
    columns += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u.test(
      char,
    )
      ? 2
      : 1;
    if (columns > 14) return fallback;
  }
  return update;
}

export function turnActivityItems(api: ShellApi, phase: CompanionStreamPhase): MenuItem[] {
  const { turnId, companionId, plan } = phase;
  const latest = api.host.getState().companionConversations?.[companionId]?.messages.at(-1);
  const update = companionProgressLabel(phase, latest);
  const elapsed = formatShortDuration(Math.max(0, Date.now() - phase.startedAt));
  const items: MenuItem[] = [
    {
      label: api.t("companion.turn.detail"),
      icon: "list",
      sub: [update || api.t(`companion.phase.${phase.phase}`), phase.toolTitle, elapsed].filter(Boolean).join(" · "),
      run: () => api.openTab(companionTurnKey(companionId, turnId), { dest: "companion" }),
    },
  ];
  if (plan?.length) {
    items.push({
      label: api.t("companion.phase.planProgress"),
      icon: "goal",
      submenu: plan.map((step) => ({
        label: step.label,
        icon: step.status === "completed" ? "check" : step.status === "in_progress" ? "play" : "clock",
        disabled: true,
      })),
    });
  }
  return items;
}
