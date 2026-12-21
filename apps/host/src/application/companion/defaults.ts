// Host-level Companion defaults, 3-tier executor/model/effort inheritance, and quiet-hours evaluation.
import {
  type CompanionInstanceConfig,
  type CompanionTurnRole,
  companionExecutorSettings,
  createDefaultHostCompanionDefaults,
  defaultCompanionExecutor,
  type ExecutorId,
  effectivePermissionMode,
  type HostCompanionDefaults,
  type HostCompanionDefaultsPatch,
  type PermissionMode,
} from "@ramulus/core";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";

export interface ResolvedCompanionExecution {
  executor: ExecutorId;
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
  fast: boolean;
  permissionMode: PermissionMode;
}

export class CompanionDefaultsService {
  private readonly repo: Pick<CommandStore, "companionDefaults" | "saveCompanionDefaults" | "write">;
  private readonly hostId: string;
  private readonly now: () => number;

  constructor(options: {
    repo: Pick<CommandStore, "companionDefaults" | "saveCompanionDefaults" | "write">;
    hostId: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.now = options.now ?? Date.now;
  }

  get(): HostCompanionDefaults {
    return this.repo.companionDefaults() ?? createDefaultHostCompanionDefaults(this.hostId, 0);
  }

  ensureInitialized(permissionMode: PermissionMode = "full"): HostCompanionDefaults {
    const existing = this.repo.companionDefaults();
    if (existing) return existing;
    const defaults = { ...createDefaultHostCompanionDefaults(this.hostId, this.now()), permissionMode };
    this.repo.saveCompanionDefaults(defaults);
    return defaults;
  }

  update(patch: HostCompanionDefaultsPatch): HostCompanionDefaults {
    const current = this.get();
    const next: HostCompanionDefaults = {
      ...current,
      ...(patch.mainExecutor !== undefined ? { mainExecutor: patch.mainExecutor } : {}),
      ...(patch.mainModel !== undefined ? { mainModel: patch.mainModel } : {}),
      ...(patch.mainEffort !== undefined ? { mainEffort: patch.mainEffort } : {}),
      ...(patch.mainServiceTier !== undefined ? { mainServiceTier: patch.mainServiceTier } : {}),
      ...(patch.workerExecutor !== undefined ? { workerExecutor: patch.workerExecutor } : {}),
      ...(patch.workerModel !== undefined ? { workerModel: patch.workerModel } : {}),
      ...(patch.workerEffort !== undefined ? { workerEffort: patch.workerEffort } : {}),
      ...(patch.workerServiceTier !== undefined ? { workerServiceTier: patch.workerServiceTier } : {}),
      ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
      ...(patch.defaultWorkspacePolicy !== undefined ? { defaultWorkspacePolicy: patch.defaultWorkspacePolicy } : {}),
      quietHours: patch.quietHours
        ? {
            enabled: patch.quietHours.enabled ?? current.quietHours.enabled,
            start: patch.quietHours.start ?? current.quietHours.start,
            end: patch.quietHours.end ?? current.quietHours.end,
            timeZone: patch.quietHours.timeZone ?? current.quietHours.timeZone,
          }
        : current.quietHours,
      ...(patch.defaultPace !== undefined ? { defaultPace: patch.defaultPace } : {}),
      ...(patch.maxConcurrentWorkersPerCompanion !== undefined
        ? { maxConcurrentWorkersPerCompanion: patch.maxConcurrentWorkersPerCompanion }
        : {}),
      ...(patch.maxHostCompanionSlots !== undefined ? { maxHostCompanionSlots: patch.maxHostCompanionSlots } : {}),
      ...(patch.reservedForegroundSlots !== undefined
        ? { reservedForegroundSlots: patch.reservedForegroundSlots }
        : {}),
      ...(patch.idleCloseMs !== undefined ? { idleCloseMs: patch.idleCloseMs } : {}),
      ...(patch.allowCrossHostDelegation !== undefined
        ? { allowCrossHostDelegation: patch.allowCrossHostDelegation }
        : {}),
      ...(patch.allowRelayWebhooks !== undefined ? { allowRelayWebhooks: patch.allowRelayWebhooks } : {}),
      ...(patch.autoMemoryExtract !== undefined ? { autoMemoryExtract: patch.autoMemoryExtract } : {}),
      ...(patch.autoMemoryEveryNTurns !== undefined ? { autoMemoryEveryNTurns: patch.autoMemoryEveryNTurns } : {}),
      voice: patch.voice
        ? {
            sttEnabled: patch.voice.sttEnabled ?? current.voice.sttEnabled,
            ttsEnabled: patch.voice.ttsEnabled ?? current.voice.ttsEnabled,
            autoReadReplies: patch.voice.autoReadReplies ?? current.voice.autoReadReplies,
            defaultVoiceId:
              patch.voice.defaultVoiceId !== undefined ? patch.voice.defaultVoiceId : current.voice.defaultVoiceId,
          }
        : current.voice,
      ...(patch.libraryBindings !== undefined ? { libraryBindings: [...patch.libraryBindings] } : {}),
      updatedAt: this.now(),
    };

    if (next.reservedForegroundSlots > next.maxHostCompanionSlots) {
      throw new CommandError("invalid", "reservedForegroundSlots cannot exceed maxHostCompanionSlots");
    }

    this.repo.write(() => {
      this.repo.saveCompanionDefaults(next);
    });
    return next;
  }
}

/**
 * Resolves 3-tier execution config:
 * `HostCompanionDefaults (main/worker)` -> `CompanionInstanceConfig.mainExec` -> `CompanionInstanceConfig.workerExec` (+ optional explicit override).
 */
export function resolveCompanionExecution(input: {
  defaults: HostCompanionDefaults;
  companion: CompanionInstanceConfig;
  role: CompanionTurnRole;
  executors: Pick<Executors, "list" | "info">;
  override?: {
    executor?: ExecutorId | null;
    model?: string | null;
    effort?: string | null;
    serviceTier?: string | null;
  };
}): ResolvedCompanionExecution {
  const { defaults, companion, role, executors, override } = input;

  const resolved = companionExecutorSettings(defaults, companion, role);

  // Explicit per-call override (e.g., companion.worker.start)
  if (override) {
    const execChanged =
      override.executor !== undefined && override.executor !== null && override.executor !== resolved.executor;
    if (override.executor !== undefined && override.executor !== null) {
      resolved.executor = override.executor;
      if (execChanged) {
        resolved.model = override.model ?? null;
        resolved.effort = override.effort ?? null;
        resolved.serviceTier = override.serviceTier ?? null;
      }
    }
    if (override.model !== undefined && override.model !== null) resolved.model = override.model;
    if (override.effort !== undefined && override.effort !== null) resolved.effort = override.effort;
    if (override.serviceTier !== undefined && override.serviceTier !== null)
      resolved.serviceTier = override.serviceTier;
  }

  // Ignore stale disconnected built-in executor settings and fall back to the first external executor.
  const effectiveExecutor =
    resolved.executor && (resolved.executor !== "ramulus" || executors.info("ramulus")) ? resolved.executor : null;
  const finalExecutor = effectiveExecutor ?? defaultCompanionExecutor(executors.list())?.id ?? "codex";
  const fellBack = finalExecutor !== resolved.executor;
  const requestedPermissionMode = companion.permissionMode ?? defaults.permissionMode;
  const executorInfo = executors.info(finalExecutor);
  const permissionMode = executorInfo
    ? effectivePermissionMode(executorInfo.capabilities, requestedPermissionMode)
    : requestedPermissionMode;

  return {
    executor: finalExecutor,
    model: fellBack ? null : resolved.model,
    effort: fellBack ? null : resolved.effort,
    serviceTier: fellBack ? null : resolved.serviceTier,
    fast: fellBack ? false : resolved.fast,
    permissionMode,
  };
}

function parseHhMm(value: string): number {
  const [hStr, mStr] = value.split(":");
  const h = Number.parseInt(hStr ?? "0", 10);
  const m = Number.parseInt(mStr ?? "0", 10);
  return (
    Math.max(0, Math.min(23, Number.isFinite(h) ? h : 0)) * 60 + Math.max(0, Math.min(59, Number.isFinite(m) ? m : 0))
  );
}

function minutesOfDayInZone(nowMs: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(new Date(nowMs));
    const hourRaw = Number.parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
    const minuteRaw = Number.parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
    const hour = hourRaw === 24 ? 0 : hourRaw;
    return hour * 60 + minuteRaw;
  } catch {
    const d = new Date(nowMs);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

export function companionQuietMode(
  defaults: HostCompanionDefaults,
  companion: CompanionInstanceConfig,
  nowMs = Date.now(),
): "manual" | "scheduled" | null {
  if (companion.quiet || companion.quietHoursOverride === "on") return "manual";
  if (companion.quietHoursOverride === "off" || !defaults.quietHours.enabled) return null;
  const start = parseHhMm(defaults.quietHours.start);
  const end = parseHhMm(defaults.quietHours.end);
  if (start === end) return null;
  const current = minutesOfDayInZone(nowMs, defaults.quietHours.timeZone);
  const scheduled = start < end ? current >= start && current < end : current >= start || current < end;
  return scheduled ? "scheduled" : null;
}
