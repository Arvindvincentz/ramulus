import { trackMotionVisibility } from "../ui/motion-visibility.ts";

export type CardTone = "ok" | "run" | "att" | "err" | "muted";

export function OrchestrationDot({ tone, running }: { tone: CardTone; running: boolean }) {
  return (
    <span
      ref={running ? trackMotionVisibility : undefined}
      className={`orch-corner-dot is-${tone}${running ? " is-pulse" : ""}`}
    />
  );
}

export function RunningSegment({ count }: { count: number }) {
  return <span ref={trackMotionVisibility} className="orch-progress-seg is-run" style={{ flexGrow: count }} />;
}
