// One Companion status resolver for every surface (Ramulbot `botStatus` model):
// a single tone drives the avatar expression, the sidebar row's dot + word, the header capsule badge
// and the right sidebar header, so they never disagree. Status always pairs a word with a glyph.
import type {
  CompanionPublicMessage,
  CompanionStreamPhase,
  CompanionSummary,
  CompanionTurn,
  CompanionWorkerSession,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import type { HostDotState } from "../host/use-connection-state.ts";
import type { CompanionPoseState } from "./species.tsx";

/** A Worker can release its slot without delivering a final report. */
export function workerDisplayStatus(worker: Pick<CompanionWorkerSession, "status" | "reportSummary">) {
  return worker.status === "idle" && worker.reportSummary === null ? "unreported" : worker.status;
}

/** Ready and brief reconnects stay quiet. Announced states pair a dot with a word. */
type CompanionStatusTone = "ready" | "working" | "attention" | "error" | "muted" | "offline";

export interface CompanionDisplayStatus {
  tone: CompanionStatusTone;
  labelKey: MessageKey;
  labelValues?: Record<string, string | number>;
  /** Whether rows and the header announce the status (quiet when calm and ready). */
  announce: boolean;
  /** Live states animate their dot (ripple) and header label (shimmer). */
  live: boolean;
  /** Avatar expression for this tone. */
  pose: CompanionPoseState;
}

export interface CompanionStatusInput {
  /** Connection of the Host that owns this Companion. */
  connection?: HostDotState;
  silentReconnectGrace?: boolean;
  /** An active stream phase (thinking, tool call, replying…) for this Companion. */
  phase?: CompanionStreamPhase | null;
  /** Pending native permission approvals for this Companion. */
  pendingPermissions?: number;
  /** Quiet mode: a ready Companion dozes instead of idling. */
  quiet?: boolean;
  /** User is actively composing a message to this Companion (attentive listening lean). */
  listening?: boolean;
  /** Brief poised celebratory settle right after a turn finishes cleanly. */
  celebrating?: boolean;
}

/** A new queue entry must not steal Stop from a running conversation.
 * Background workers and scheduled turns have their own controls in Work. */
export function foregroundCompanionTurn(
  turns: readonly CompanionTurn[],
  messages?: readonly CompanionPublicMessage[],
): CompanionTurn | null {
  let oldestQueued: CompanionTurn | null = null;
  for (const turn of turns) {
    if (turn.sourceKind !== "chat" && turn.sourceKind !== "cli") continue;
    if (turn.status === "running") {
      // A single turn can publish several answers. Only a request for input
      // hands the conversation back before the Host settles the turn.
      const last = messages?.findLast((m) => m.turnId === turn.turnId && m.companionId === turn.companionId);
      if (last?.role === "companion" && (last.intent === "question" || last.choices.some((c) => !c.chosen))) continue;
      return turn;
    }
    if (turn.status === "queued" && (!oldestQueued || turn.queuedAt < oldestQueued.queuedAt)) oldestQueued = turn;
  }
  return oldestQueued;
}

export function resolveForegroundPhase(
  turn: CompanionTurn | null,
  phase: CompanionStreamPhase | null,
): CompanionStreamPhase | null {
  if (!turn) return null;
  if (
    phase?.turnId === turn.turnId &&
    phase.companionId === turn.companionId &&
    !(phase.phase === "queued" && turn.status === "running")
  )
    return phase;
  return {
    type: "companion.phase",
    companionId: turn.companionId,
    turnId: turn.turnId,
    phase: turn.status === "queued" ? "queued" : turn.activeTool ? "working" : "thinking",
    startedAt: turn.startedAt ?? turn.queuedAt,
    ...(turn.activeTool ? { toolTitle: turn.activeTool } : {}),
    ...(turn.plan?.length ? { plan: turn.plan } : {}),
    ...(turn.lastEventAt ? { lastEventAt: turn.lastEventAt } : {}),
  };
}

export function companionWorkPose(phase: CompanionStreamPhase | null): "thinking" | "running" {
  return phase?.phase === "thinking" || phase?.phase === "reading_memory" ? "thinking" : "running";
}

function status(
  tone: CompanionStatusTone,
  labelKey: MessageKey,
  pose: CompanionPoseState,
  extra: Partial<Pick<CompanionDisplayStatus, "labelValues" | "live">> = {},
): CompanionDisplayStatus {
  return { tone, labelKey, pose, announce: tone !== "ready", live: extra.live ?? false, ...extra };
}

export function resolveCompanionDisplayStatus(
  companion: CompanionSummary | null | undefined,
  input: CompanionStatusInput = {},
): CompanionDisplayStatus {
  const {
    connection = "live",
    phase = null,
    pendingPermissions = 0,
    quiet = false,
    listening = false,
    celebrating = false,
  } = input;
  if (connection === "connecting" || connection === "reconnecting") {
    const pending = status("muted", "companion.host.reconnecting", "idle");
    return connection === "connecting" || input.silentReconnectGrace ? { ...pending, announce: false } : pending;
  }
  if (connection !== "live") return status("offline", "companion.displayStatus.offline", "sleeping");
  if (!companion) return status("ready", "companion.displayStatus.ready", "idle");
  switch (companion.status) {
    case "workspace_unavailable":
      return status("error", "companion.status.workspace_unavailable", "failed");
    case "paused":
      return status("attention", "companion.status.paused", "sleeping");
    case "archived":
      return status("muted", "companion.status.archived", "sleeping");
    case "creating":
      return status("muted", "companion.status.creating", "idle", { live: true });
    default:
      break;
  }
  if ((!phase && companion.blockingCount > 0) || pendingPermissions > 0 || phase?.phase === "waiting") {
    return status("attention", "companion.displayStatus.needsYou", "waiting", { live: true });
  }
  if (phase?.phase === "queued" && !companion.activeWorkerCount && !companion.activeDelegationCount) {
    return status("muted", "companion.phase.queued", "idle");
  }
  const activeWork = companion.activeWorkerCount + companion.activeDelegationCount + (phase ? 1 : 0);
  const workingPose = companionWorkPose(phase);
  if (activeWork > 1) {
    return status("working", "companion.displayStatus.workingCount", workingPose, {
      labelValues: { n: activeWork },
      live: true,
    });
  }
  if (activeWork === 1 || companion.nativeSessionState === "starting") {
    return status("working", "companion.displayStatus.working", workingPose, { live: true });
  }
  if (celebrating && !quiet) {
    return status("ready", "companion.displayStatus.ready", "celebrate");
  }
  if (listening && !quiet) {
    return status("ready", "companion.displayStatus.ready", "listening");
  }
  return status("ready", "companion.displayStatus.ready", quiet ? "sleeping" : "idle");
}

export function turnActionKey(status: CompanionTurn["status"] | undefined) {
  return status === "running" || status === "queued" ? "companion.turn.progress" : "companion.turn.detail";
}

export function turnStatusKey(status: CompanionTurn["status"]): MessageKey {
  switch (status) {
    case "queued":
      return "companion.turn.status.queued";
    case "running":
      return "companion.turn.status.running";
    case "completed":
      return "companion.turn.status.completed";
    case "failed":
      return "companion.turn.status.failed";
    case "cancelled":
      return "companion.turn.status.cancelled";
    case "unknown":
      return "companion.nativeState.unknown";
  }
}

export function formatShortDuration(durationMs: number | null | undefined): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const roundedSeconds = Math.round(durationMs / 1000);
  if (roundedSeconds < 60) return `${roundedSeconds}s`;
  const mins = Math.floor(roundedSeconds / 60);
  const secs = roundedSeconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}
