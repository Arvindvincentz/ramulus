import type { CompanionMatter, CompanionPoseState, CompanionSummary } from "@ramulus/core";
import { Icon } from "../icons.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import type { workerDisplayStatus } from "./display-status.ts";

type WorkStatus = CompanionMatter["status"] | ReturnType<typeof workerDisplayStatus>;

// Keep the owner's appearance, but let this task drive the expression independently
// of the foreground conversation and any other work happening at the same time.
const poses = {
  active: "idle",
  blocked: "waiting",
  resolved: "idle",
  queued: "waiting",
  running: "running",
  idle: "idle",
  failed: "failed",
  unreported: "waiting",
  stopped: "sleeping",
  archived: "sleeping",
} satisfies Record<WorkStatus, CompanionPoseState>;

export function CompanionWorkAvatar({
  companion,
  status,
  size = 30,
}: {
  companion: Pick<CompanionSummary, "companionId" | "appearance">;
  status: WorkStatus;
  size?: number;
}) {
  return (
    <span className="companion-work-avatar" data-status={status} aria-hidden="true">
      <CompanionAvatar
        companionId={companion.companionId}
        appearance={companion.appearance}
        state={poses[status]}
        size={size}
      />
      {status === "idle" || status === "resolved" ? (
        <span className="companion-work-done">
          <Icon name="check" />
        </span>
      ) : null}
    </span>
  );
}
