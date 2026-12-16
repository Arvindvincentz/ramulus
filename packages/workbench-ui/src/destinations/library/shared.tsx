import { newCommandId } from "@ramulus/client";
import {
  type CommandOf,
  DEFAULT_LIBRARY_SETTINGS,
  type ExecutorId,
  type LibraryEntry,
  type LibraryExecutor,
  type LibraryKind,
  type LibrarySettings,
  type LibrarySyncKind,
  libraryNativeHookEvent,
  type NativeInventorySource,
  type NativeSyncStatus,
  PRIMARY_LIBRARY_EXECUTORS,
  resolveLibraryTarget,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName, syncCustomExecutorIcons } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { usePanelVisible } from "../../ui/KeepAlivePanels.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useSlidingThumb } from "../../ui/use-sliding-thumb.ts";
import { extractGitHubOwner, type LibraryItemIconProps } from "./LibraryItemIcon.tsx";

export const SECTIONS = [
  {
    id: "skills",
    icon: "sparkles",
    titleKey: "library.section.skills",
    shortTitleKey: "library.section.short.skills",
    leadKey: "library.lead.skills",
    kind: "skill",
    group: "assets",
  },
  {
    id: "mcp",
    icon: "server",
    titleKey: "library.section.mcp",
    shortTitleKey: "library.section.short.mcp",
    leadKey: "library.lead.mcp",
    kind: "mcp",
    group: "assets",
  },
  {
    id: "instructions",
    icon: "type",
    titleKey: "library.section.instructions",
    shortTitleKey: "library.section.short.instructions",
    leadKey: "library.lead.instructions",
    kind: "instruction",
    group: "assets",
  },
  {
    id: "hooks",
    icon: "bolt",
    titleKey: "library.section.hooks",
    shortTitleKey: "library.section.short.hooks",
    leadKey: "library.lead.hooks",
    kind: "hook",
    group: "assets",
  },
  {
    id: "plugins",
    icon: "puzzle",
    titleKey: "library.section.plugins",
    shortTitleKey: "library.section.short.plugins",
    leadKey: "library.lead.plugins",
    kind: null,
    group: "assets",
  },
  {
    id: "suites",
    icon: "suites",
    titleKey: "library.section.suites",
    shortTitleKey: "library.section.short.suites",
    leadKey: "library.lead.suites",
    kind: "suite",
    group: "orchestration",
  },
  {
    id: "profiles",
    icon: "agent",
    titleKey: "library.section.profiles",
    shortTitleKey: "library.section.short.profiles",
    leadKey: "library.lead.profiles",
    kind: "profile",
    group: "orchestration",
  },
  {
    id: "market",
    icon: "globe",
    titleKey: "library.section.market",
    shortTitleKey: "library.section.short.market",
    leadKey: "library.lead.market",
    kind: null,
    group: "ecosystem",
  },
  {
    id: "connectors",
    icon: "link",
    titleKey: "library.section.connectors",
    shortTitleKey: "library.section.short.connectors",
    leadKey: "library.lead.connectors",
    kind: null,
    group: "ecosystem",
  },
] as const satisfies ReadonlyArray<{
  id: string;
  icon: IconName;
  titleKey: MessageKey;
  shortTitleKey: MessageKey;
  leadKey: MessageKey;
  kind: LibraryKind | null;
  group: "assets" | "orchestration" | "ecosystem";
}>;

export const LIBRARY_GROUPS = [
  { id: "assets", label: "library.group.capabilities" },
  { id: "orchestration", label: "library.group.orchestration" },
  { id: "ecosystem", label: "library.group.ecosystem" },
] as const;

export type NativeStatusSummary = {
  enabled: boolean;
  applied: number;
  conflicts: number;
  libraryDir?: string;
  skillsDir?: string;
  sharedSkillsDir?: string;
  full?: NativeSyncStatus | null;
};

export const ALL_EXTERNAL_EXECUTORS: readonly ExecutorId[] = [
  "codex",
  "claude",
  "opencode",
  "gemini",
  "pi",
  "copilot",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
  "cline",
  "grok",
  "qoder",
  "goose",
  "omp",
  "deepseek-harness",
  "kilo",
  "factory-droid",
  "minimax-code",
  "devin",
  "agy",
];

export const ALL_LIBRARY_EXECUTORS: readonly ExecutorId[] = [...ALL_EXTERNAL_EXECUTORS];

export const EXECUTOR_NAMES: Record<string, string> = {
  ramulus: "Ramulus",
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  pi: "Pi",
  copilot: "GitHub Copilot",
  kiro: "Kiro",
  kimi: "Kimi Code",
  codebuddy: "CodeBuddy",
  hermes: "Hermes Agent",
  cline: "Cline",
  grok: "Grok Build",
  qoder: "Qoder",
  goose: "Goose",
  omp: "Oh My Pi",
  "deepseek-harness": "DeepSeek Harness",
  kilo: "Kilo",
  "factory-droid": "Factory Droid",
  "minimax-code": "MiniMax Code",
  devin: "Devin",
  agy: "Antigravity",
};

export type LibraryMutationCommand = CommandOf<
  | "library.add"
  | "library.update"
  | "library.remove"
  | "library.removeBatch"
  | "library.setDisabled"
  | "library.setOffHere"
  | "library.target"
  | "library.targetBatch"
  | "library.settings.update"
>;

export function useRawLibrarySectionId(): string {
  return useUi((state) => state.filter["library:sec"] ?? "skills");
}

export function useLibrarySection() {
  const selected = useRawLibrarySectionId();
  const normalized = selected === "files" ? "instructions" : selected === "routing" ? "suites" : selected;
  return SECTIONS.find((section) => section.id === normalized) ?? SECTIONS[0];
}

export function useLibrarySettings(): LibrarySettings {
  return useHostTree((state) => state.librarySettings ?? DEFAULT_LIBRARY_SETTINGS);
}

/**
 * Two-tier scope state:
 * - `"global"` => workspaceId = null (Global default)
 * - workspace ID => Workspace-specific override
 */
export function useLibraryScope() {
  const api = useShell();
  const workspaces = useHostTree((state) => state.workspaces);
  const projects = useHostTree((state) => state.projects);
  const activeWs = useUi((state) => state.ws);
  const rawScope = useUi((state) => state.filter["library:scope"]);
  const legacyWs = useUi((state) => state.filter["library:workspace"]);
  const available = useMemo(() => workspaces.filter((w) => !w.archived), [workspaces]);

  const scopeValue = rawScope ?? (legacyWs ? legacyWs : "global");
  const isGlobal = scopeValue === "global";
  const workspace = useMemo(
    () =>
      isGlobal
        ? (available.find((w) => w.id === activeWs) ?? available[0] ?? null)
        : (available.find((w) => w.id === scopeValue) ?? available[0] ?? null),
    [available, activeWs, isGlobal, scopeValue],
  );
  const scopeWorkspaceId: string | null = isGlobal ? null : (workspace?.id ?? null);

  const setScope = (next: string) => {
    api.ui.getState().set((state) => ({
      filter: {
        ...state.filter,
        "library:scope": next,
        ...(next !== "global" ? { "library:workspace": next } : {}),
      },
    }));
  };

  return {
    scopeValue: isGlobal ? "global" : (workspace?.id ?? "global"),
    isGlobal,
    scopeWorkspaceId,
    workspace,
    available,
    projects,
    setScope,
  };
}

export function useLibraryViewMode(): ["item" | "agent", (mode: "item" | "agent") => void] {
  const api = useShell();
  const mode = useUi((state) => (state.filter["library:view"] === "agent" ? "agent" : "item"));
  const setMode = (next: "item" | "agent") => {
    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:view": next } }));
  };
  return [mode, setMode];
}

const DEFAULT_CHIP_ORDER: readonly ExecutorId[] = [
  "claude",
  "codex",
  "opencode",
  "gemini",
  "pi",
  "grok",
  "agy",
  "copilot",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
  "cline",
  "goose",
  "omp",
  "qoder",
  "deepseek-harness",
  "kilo",
  "factory-droid",
  "minimax-code",
  "devin",
];

const DEFAULT_MAX_CHIPS = 5;

function rawLibraryExecutorId(id: string): ExecutorId {
  const sep = id.indexOf("~");
  if (sep < 0) return id as ExecutorId;
  try {
    return decodeURIComponent(id.slice(sep + 1)) as ExecutorId;
  } catch {
    return id.slice(sep + 1) as ExecutorId;
  }
}

export function useTargetExecutors(showAll: boolean, nativeStatus?: NativeSyncStatus | null) {
  const executors = useHostTree((state) => state.executors);
  useEffect(() => {
    syncCustomExecutorIcons(executors);
  }, [executors]);
  return useMemo(() => {
    const knownSet = new Set<string>(ALL_LIBRARY_EXECUTORS);
    const customIds: ExecutorId[] = [];
    const seenCustom = new Set<string>();
    for (const ex of executors) {
      if (ex.kind !== "external") continue;
      const rawId = rawLibraryExecutorId(ex.id);
      if (!knownSet.has(rawId) && !seenCustom.has(rawId)) {
        seenCustom.add(rawId);
        customIds.push(rawId);
      }
    }
    if (showAll) return [...ALL_LIBRARY_EXECUTORS, ...customIds];
    const installedSet = new Set<ExecutorId>();
    if (nativeStatus?.executors.length) {
      for (const ex of nativeStatus.executors) {
        if (ex.installed || ex.enabled) installedSet.add(ex.executor);
      }
    }
    for (const ex of executors) {
      const rawId = rawLibraryExecutorId(ex.id);
      const isCustom = !knownSet.has(rawId) || ex.manifest?.category === "custom" || ex.manifest?.tier === "custom";
      if (
        ex.kind === "external" &&
        (ex.readiness.status === "ready" || (isCustom && ex.readiness.status !== "not-installed"))
      ) {
        installedSet.add(rawId);
      }
    }
    const out: ExecutorId[] = [];
    for (const candidate of [...DEFAULT_CHIP_ORDER, ...customIds]) {
      if (out.length >= DEFAULT_MAX_CHIPS) break;
      if (installedSet.has(candidate) && !out.includes(candidate)) {
        out.push(candidate);
      }
    }
    if (out.length === 0) {
      for (const fallback of PRIMARY_LIBRARY_EXECUTORS) {
        if (out.length >= DEFAULT_MAX_CHIPS) break;
        if (!out.includes(fallback)) out.push(fallback);
      }
    }
    return out;
  }, [executors, nativeStatus, showAll]);
}

export function estimateTokens(text: string): number {
  const bytes = new TextEncoder().encode(text).byteLength;
  return Math.max(1, Math.ceil(bytes / 4));
}

export function useLibraryMutation(workspaceId?: string | null) {
  const host = useHostStore();
  const live = useHostTree(
    (state) =>
      (workspaceId ? (host.connectionForWorkspace?.(workspaceId) ?? state.connection) : state.connection) === "live",
  );
  const inFlight = useRef(false);
  const inFlightKeys = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [pendingKeys, setPendingKeys] = useState<Set<string>>(() => new Set());
  const [problem, setProblem] = useState<{ message: string; unresolved: LibraryMutationCommand | null } | null>(null);

  const perform = async (command: LibraryMutationCommand) => {
    if (inFlight.current || !live || (problem?.unresolved && problem.unresolved !== command)) return false;
    inFlight.current = true;
    setBusy(true);
    const result = await runCommand(host, command.type, command, command.commandId);
    inFlight.current = false;
    setBusy(false);
    setProblem(result.error ? { message: result.error, unresolved: result.transportUnknown ? command : null } : null);
    return result.receipt?.status === "accepted";
  };

  const performItem = async (itemKey: string, command: LibraryMutationCommand) => {
    if (inFlightKeys.current.has(itemKey) || !live || problem?.unresolved) return false;
    inFlightKeys.current.add(itemKey);
    setPendingKeys((prev) => new Set(prev).add(itemKey));
    try {
      const result = await runCommand(host, command.type, command, command.commandId);
      setProblem(result.error ? { message: result.error, unresolved: result.transportUnknown ? command : null } : null);
      return result.receipt?.status === "accepted";
    } finally {
      inFlightKeys.current.delete(itemKey);
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(itemKey);
        return next;
      });
    }
  };

  return { busy, pendingKeys, live, problem, perform, performItem, locked: busy || !live || !!problem?.unresolved };
}

export function LibraryError({
  mutation,
  done,
}: {
  mutation: ReturnType<typeof useLibraryMutation>;
  done?: () => void;
}) {
  const t = useT();
  const problem = mutation.problem;
  if (!problem) return null;
  return (
    <div className="notice err" role="alert">
      <div>{problem.message}</div>
      {problem.unresolved ? (
        <button
          type="button"
          className="btn sm"
          disabled={!mutation.live || mutation.busy}
          onClick={async () => {
            if (problem.unresolved && (await mutation.perform(problem.unresolved))) done?.();
          }}
        >
          {t("library.checkResult")}
        </button>
      ) : null}
    </div>
  );
}

/** Confirms enabling a Hook in Global or Workspace scope before sending library.target / library.targetBatch. */
export async function confirmHookEnable(
  overlays: ReturnType<typeof useOverlays>,
  t: ReturnType<typeof useT>,
  entry: LibraryEntry,
  executor: ExecutorId,
  workspaceName: string | null,
): Promise<boolean> {
  if (entry.resource.kind !== "hook") return true;
  const nativeEvent = libraryNativeHookEvent(executor, entry.resource.event);
  if (!nativeEvent) return false;
  return overlays.confirm({
    title: t("library.hook.confirmTitle"),
    body: (
      <>
        <p>
          {workspaceName
            ? t("library.hook.confirmBody", {
                agent: EXECUTOR_NAMES[executor] ?? executor,
                workspace: workspaceName,
              })
            : t("library.hook.confirmGlobalBody", { agent: EXECUTOR_NAMES[executor] ?? executor })}
        </p>
        <p>
          {nativeEvent} · {t("library.hook.seconds", { seconds: entry.resource.timeout })}
        </p>
        {entry.resource.matcher ? (
          <p>
            {t("library.hook.matcher")} · {entry.resource.matcher}
          </p>
        ) : null}
        <pre className="library-hook-command">{entry.resource.command}</pre>
      </>
    ),
    ok: t("library.hook.enable"),
  });
}

/** Extracts `LibraryItemIconProps` from a discovered native or project-native item. */
export function nativeItemIconProps(item: {
  kind: LibrarySyncKind;
  name: string;
  summary?: string | null | undefined;
}): LibraryItemIconProps {
  const summary = item.summary?.trim() ?? "";
  if (item.kind === "mcp") {
    if (/^https?:\/\//i.test(summary)) {
      return { kind: "mcp", name: item.name, url: summary };
    }
    const parts = summary ? summary.split(/\s+/).filter(Boolean) : [];
    const [command, ...args] = parts;
    return {
      kind: "mcp",
      name: item.name,
      ...(command ? { command } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(summary ? { description: summary } : {}),
    };
  }
  if (item.kind === "skill") {
    const repo = extractGitHubOwner(summary) ? summary : undefined;
    return {
      kind: "skill",
      name: item.name,
      ...(summary ? { description: summary } : {}),
      ...(repo ? { repo } : {}),
    };
  }
  if (item.kind === "hook") {
    return {
      kind: "hook",
      name: item.name,
      ...(summary ? { description: summary, command: summary } : {}),
    };
  }
  return {
    kind: item.kind,
    name: item.name,
    ...(summary ? { description: summary } : {}),
  };
}

export interface LibrarySegmentedOption<V extends string> {
  value: V;
  label: string;
  disabled?: boolean | undefined;
}

/**
 * Sliding-thumb segmented control for Library surfaces (`tablist` or `radiogroup`)
 * with GPU-composited `useSlidingThumb` indicator and Left/Right/Home/End keyboard navigation.
 */
export function LibrarySegmentedTabs<V extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  role = "tablist",
  disabled,
  className,
}: {
  value: V;
  options: readonly LibrarySegmentedOption<V>[];
  onChange: (next: V) => void;
  ariaLabel: string;
  role?: "tablist" | "radiogroup" | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  const panelVisible = usePanelVisible();
  const measureDeps = options.map((o) => `${o.value}:${o.label}`).join("|");
  const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLDivElement>(value, {
    active: panelVisible,
    measureDeps,
  });

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const enabled = options.filter((o) => !disabled && !o.disabled);
    if (enabled.length < 2) return;
    const curIdx = enabled.findIndex((o) => o.value === value);
    if (curIdx < 0) return;
    event.preventDefault();
    let nextIdx = curIdx;
    if (event.key === "ArrowRight") nextIdx = (curIdx + 1) % enabled.length;
    else if (event.key === "ArrowLeft") nextIdx = (curIdx - 1 + enabled.length) % enabled.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = enabled.length - 1;
    const target = enabled[nextIdx];
    if (!target) return;
    onChange(target.value);
    const items = trackRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"], [role="radio"]');
    const nextBtn = items ? [...items].find((b) => b.dataset.segValue === target.value) : null;
    nextBtn?.focus();
  };

  const trackCls = `seg lib-seg${className ? ` ${className}` : ""}`;

  if (role === "radiogroup") {
    return (
      <div ref={trackRef} className={trackCls} role="radiogroup" aria-label={ariaLabel} onKeyDown={handleKeyDown}>
        <span ref={thumbRef} className="rm-seg-thumb" aria-hidden="true" />
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            // biome-ignore lint/a11y/useSemanticElements: segmented sliding-thumb radio group with roving arrow-key navigation
            <button
              key={opt.value}
              ref={setItemRef(opt.value)}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              data-seg-value={opt.value}
              disabled={disabled || opt.disabled}
              className={`lib-seg-btn${active ? " is-active on" : ""}`}
              onClick={() => onChange(opt.value)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div ref={trackRef} className={trackCls} role="tablist" aria-label={ariaLabel} onKeyDown={handleKeyDown}>
      <span ref={thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={setItemRef(opt.value)}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-seg-value={opt.value}
            disabled={disabled || opt.disabled}
            className={`lib-seg-btn${active ? " is-active on" : ""}`}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Compact agent logo cluster for aggregated rows (shows up to 4 logos + `+N` overflow). */
export function AgentSourceCluster({
  sources,
  maxVisible = 4,
}: {
  sources: readonly NativeInventorySource[];
  maxVisible?: number;
}) {
  const t = useT();
  if (sources.length === 0) return null;
  const labelOf = (src: NativeInventorySource) =>
    src === "shared-agents" ? t("library.nativeSync.sharedAgents") : (EXECUTOR_NAMES[src] ?? src);
  const visible = sources.slice(0, maxVisible);
  const extra = sources.length - visible.length;
  const fullTooltip = sources.map(labelOf).join(" · ");

  return (
    <span className="lib-source-cluster" role="img" title={fullTooltip} aria-label={fullTooltip}>
      {visible.map((src) => (
        <span key={src} className="lib-source-dot" title={labelOf(src)}>
          {src === "shared-agents" ? <Icon name="globe" cls="xs" /> : <ExecLogo executor={src} />}
        </span>
      ))}
      {extra > 0 ? <span className="lib-source-more num">+{extra}</span> : null}
    </span>
  );
}

export function TargetChipMatrix({
  entry,
  scopeWorkspaceId,
  workspaceName,
  targetExecutors,
  mutation,
  onToggleTarget,
  nativeStatus,
  sharedSkillsDir,
  compact,
}: {
  entry: LibraryEntry;
  scopeWorkspaceId: string | null;
  workspaceName: string | null;
  targetExecutors: readonly ExecutorId[];
  mutation: ReturnType<typeof useLibraryMutation>;
  onToggleTarget: (entry: LibraryEntry, executor: LibraryExecutor, nextEnabled: boolean, inherit?: boolean) => void;
  onBatchRow?: ((enabled: boolean) => void) | undefined;
  nativeStatus?: NativeSyncStatus | null | undefined;
  sharedSkillsDir?: boolean | undefined;
  compact?: boolean;
}) {
  const t = useT();
  const hostExecutors = useHostTree((state) => state.executors);
  const dynamicNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const ex of hostExecutors) {
      map.set(rawLibraryExecutorId(ex.id), ex.name);
    }
    return map;
  }, [hostExecutors]);
  const statusMap = useMemo(() => new Map((nativeStatus?.executors ?? []).map((e) => [e.executor, e])), [nativeStatus]);
  const entryInactive = Boolean(entry.disabled || entry.offHere);

  // Filter out "gone" agents unless this entry still holds an active target for them
  const visibleExecutors = useMemo(
    () =>
      targetExecutors.filter((ex) => {
        const info = statusMap.get(ex);
        if (info?.gone) {
          return resolveLibraryTarget(entry, scopeWorkspaceId, ex).enabled;
        }
        return true;
      }),
    [entry, scopeWorkspaceId, statusMap, targetExecutors],
  );

  return (
    <fieldset
      className={`library-targets${compact ? " is-compact" : ""}`}
      aria-label={t("library.targets", { name: entry.resource.name })}
    >
      {visibleExecutors.map((executor) => {
        const resolved = resolveLibraryTarget(entry, scopeWorkspaceId, executor);
        const label = EXECUTOR_NAMES[executor] ?? dynamicNames.get(executor) ?? executor;
        const info = statusMap.get(executor);
        const isGone = Boolean(info?.gone);
        const isSharedSkill = Boolean(sharedSkillsDir && entry.resource.kind === "skill" && info?.readsSharedSkills);
        const reason =
          entry.resource.kind === "hook" && !libraryNativeHookEvent(executor, entry.resource.event)
            ? t("library.hook.unsupported")
            : null;
        const chipKey = `${entry.id}:${executor}`;
        const chipPending = mutation.pendingKeys.has(chipKey);

        // Distinguish Global vs Inherited vs Workspace Override
        let stateKind: "off" | "on" | "inherited" | "override-off" | "override-on" = "off";
        const statusWord = resolved.enabled ? t("library.target.enabled") : t("library.target.disabled");
        let stateHint = `${label} · ${statusWord}`;
        if (scopeWorkspaceId === null) {
          stateKind = resolved.enabled ? "on" : "off";
        } else if (resolved.source === "global" && resolved.enabled) {
          stateKind = "inherited";
          stateHint = `${label} · ${t("library.scope.inheritedOn")}`;
        } else if (resolved.source === "workspace-disabled") {
          stateKind = "override-off";
          stateHint = `${label} · ${t("library.scope.overrideOff")}${workspaceName ? ` (${workspaceName})` : ""}`;
        } else if (resolved.source === "workspace" && resolved.enabled) {
          stateKind = "override-on";
          stateHint = `${label} · ${t("library.scope.overrideOn")}${workspaceName ? ` (${workspaceName})` : ""}`;
        }
        if (isGone) stateHint = `${stateHint} · ${t("library.wysiwyg.goneAgent")}`;
        if (isSharedSkill) stateHint = `${stateHint} · ${t("library.wysiwyg.sharedHandled")}`;

        const chipAriaLabel = reason
          ? `${stateHint} · ${reason}`
          : entryInactive
            ? `${stateHint} · ${t("library.target.pausedHint")}`
            : stateHint;
        const chipTitle = entryInactive ? t("library.target.pausedHint") : reason ? `${label} · ${reason}` : stateHint;

        const handleClick = () => {
          if (scopeWorkspaceId === null) {
            onToggleTarget(entry, executor, !resolved.enabled);
          } else if (stateKind === "override-off") {
            // Re-enable by clearing workspace disable override (inherit global)
            onToggleTarget(entry, executor, true, true);
          } else if (stateKind === "inherited") {
            // Override off in this workspace
            onToggleTarget(entry, executor, false);
          } else if (stateKind === "override-on") {
            // Clear workspace-only enable
            onToggleTarget(entry, executor, false);
          } else {
            onToggleTarget(entry, executor, true);
          }
        };

        return (
          <button
            key={executor}
            type="button"
            className={`library-chip state-${stateKind} ${resolved.enabled ? "is-active-target" : "is-inactive-target"}${isGone ? " is-gone" : ""}${isSharedSkill ? " is-shared" : ""}${entryInactive ? " is-entry-paused" : ""}`}
            aria-pressed={resolved.enabled}
            aria-label={chipAriaLabel}
            aria-busy={chipPending || undefined}
            title={chipTitle}
            aria-description={reason ?? undefined}
            disabled={!mutation.live || !!mutation.problem?.unresolved || chipPending || !!reason || entryInactive}
            onClick={handleClick}
          >
            {chipPending ? <span className="spin" /> : <ExecLogo executor={executor} />}
            {stateKind === "inherited" ? <span className="lib-chip-dot is-global" aria-hidden="true" /> : null}
            {isSharedSkill && resolved.enabled ? <span className="lib-chip-dot is-shared" aria-hidden="true" /> : null}
            {stateKind === "override-off" ? <span className="lib-chip-slash" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </fieldset>
  );
}

export function LibraryTopChrome({
  query,
  onQueryChange,
  onClearSearch,
  searchAll,
  onToggleSearchAll,
  showAllAgents,
  onToggleAllAgents,
  showViewSwitch = true,
  showScope = true,
  showScopeGlobal = true,
  nativeStatus,
  unmanagedCount,
  onOpenBringIn,
  onOpenNativeSync,
  onOpenBackups,
  onOpenEffectivePreview,
  onExportBundle,
  onImportBundle,
  selectMode,
  onToggleSelectMode,
  extraMenuItems,
  extraRight,
}: {
  query?: string;
  onQueryChange?: (q: string) => void;
  onClearSearch?: (() => void) | undefined;
  searchAll?: boolean;
  onToggleSearchAll?: () => void;
  showAllAgents?: boolean;
  onToggleAllAgents?: (() => void) | undefined;
  showViewSwitch?: boolean;
  showScope?: boolean;
  showScopeGlobal?: boolean;
  nativeStatus?: NativeStatusSummary | null;
  unmanagedCount?: number | undefined;
  onOpenBringIn?: (() => void) | undefined;
  onOpenNativeSync?: (() => void) | undefined;
  onOpenBackups?: (() => void) | undefined;
  onOpenEffectivePreview?: (() => void) | undefined;
  onExportBundle?: (() => void) | undefined;
  onImportBundle?: (() => void) | undefined;
  selectMode?: boolean | undefined;
  onToggleSelectMode?: (() => void) | undefined;
  extraMenuItems?: MenuItem[] | undefined;
  extraRight?: React.ReactNode;
}) {
  const t = useT();
  const api = useShell();
  const overlays = useOverlays();
  const scope = useLibraryScope();
  const isMobile = useFormTier() === "mobile";
  const searchInput = useRef<HTMLInputElement>(null);
  const clearQuery = () => {
    if (onClearSearch) onClearSearch();
    else {
      onQueryChange?.("");
      if (searchAll) onToggleSearchAll?.();
    }
    searchInput.current?.focus({ preventScroll: true });
  };
  const [viewMode, setViewMode] = useLibraryViewMode();
  const hostExecutors = useHostTree((state) => state.executors);
  const totalExecutorCount = useMemo(() => {
    const known = new Set<string>(ALL_LIBRARY_EXECUTORS);
    let customCount = 0;
    const seen = new Set<string>();
    for (const ex of hostExecutors) {
      if (ex.kind !== "external") continue;
      const rawId = rawLibraryExecutorId(ex.id);
      if (!known.has(rawId) && !seen.has(rawId)) {
        seen.add(rawId);
        customCount += 1;
      }
    }
    return ALL_LIBRARY_EXECUTORS.length + customCount;
  }, [hostExecutors]);
  const hiddenCount = Math.max(0, totalExecutorCount - DEFAULT_MAX_CHIPS);

  const openOverflowMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      ...(extraMenuItems ?? []),
      ...(extraMenuItems?.length ? [{ sep: true as const }] : []),
      ...(onToggleSelectMode
        ? [
            {
              label: selectMode ? t("library.wysiwyg.selectDone") : t("library.wysiwyg.select"),
              icon: "checks" as const,
              checked: Boolean(selectMode),
              run: onToggleSelectMode,
            },
          ]
        : []),
      ...(onToggleAllAgents && hiddenCount > 0
        ? [
            {
              label: showAllAgents ? t("library.fewerAgents") : t("library.moreAgents", { count: hiddenCount }),
              icon: "sliders" as const,
              checked: Boolean(showAllAgents),
              run: onToggleAllAgents,
            },
          ]
        : []),
      ...(onOpenEffectivePreview && scope.workspace
        ? [
            {
              label: t("library.instr.effectiveTitle"),
              icon: "read" as const,
              run: onOpenEffectivePreview,
            },
          ]
        : []),
      ...(onOpenBackups || nativeStatus?.libraryDir ? [{ sep: true as const }] : []),
      ...(onOpenBackups ? [{ label: t("library.wysiwyg.backups"), icon: "history" as const, run: onOpenBackups }] : []),
      ...(nativeStatus?.libraryDir
        ? [
            {
              label: t("library.wysiwyg.folder"),
              icon: "copyFullPath" as const,
              run: () => {
                if (!nativeStatus.libraryDir) return;
                void copyClientText(nativeStatus.libraryDir, api.platform).then((ok) => {
                  if (ok) api.overlays.toast(t("library.wysiwyg.folderCopied"), { kind: "ok" });
                });
              },
            },
          ]
        : []),
      ...(onExportBundle || onImportBundle ? [{ sep: true as const }] : []),
      ...(onExportBundle
        ? [{ label: t("library.bundle.export"), icon: "download" as const, run: onExportBundle }]
        : []),
      ...(onImportBundle
        ? [{ label: t("library.bundle.import"), icon: "importData" as const, run: onImportBundle }]
        : []),
    ];
    // Clean leading/trailing/double separators
    const cleaned = items.filter((item, idx, arr) => {
      if (!("sep" in item && item.sep)) return true;
      if (idx === 0 || idx === arr.length - 1) return false;
      const prev = arr[idx - 1];
      return !(prev && "sep" in prev && prev.sep);
    });
    if (cleaned.length > 0) overlays.menu(anchor, cleaned, { align: "end" });
  };

  const hasOverflowMenu = Boolean(
    extraMenuItems?.length ||
      onToggleSelectMode ||
      (onToggleAllAgents && hiddenCount > 0) ||
      (onOpenEffectivePreview && scope.workspace) ||
      onExportBundle ||
      onImportBundle ||
      nativeStatus?.libraryDir ||
      onOpenBackups,
  );

  const isMinimalRight =
    !showViewSwitch &&
    !onOpenNativeSync &&
    !(unmanagedCount && unmanagedCount > 0 && onOpenBringIn) &&
    !extraRight &&
    !(selectMode && onToggleSelectMode);

  return (
    <div className={`lib-chrome-bar${isMinimalRight ? " is-minimal-right" : ""}`}>
      <div className="lib-chrome-left">
        {onQueryChange ? (
          <div className={`lib-search-pill${searchAll ? " is-global" : ""}`}>
            <Icon name="search" cls="xs" />
            <input
              type="search"
              className="lib-search-input"
              ref={searchInput}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                clearQuery();
              }}
              aria-label={searchAll ? t("library.searchAll") : t("library.filter")}
              placeholder={searchAll ? t("library.searchAllPlaceholder") : t("library.filter")}
              value={query ?? ""}
              onChange={(event) => onQueryChange(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="lib-search-clear"
                aria-label={t("right.clearFilter")}
                onClick={clearQuery}
              >
                <Icon name="x" cls="xs" />
              </button>
            ) : null}
            {onToggleSearchAll && (query || searchAll) ? (
              <button
                type="button"
                className={`lib-search-scope${searchAll ? " is-active" : ""}`}
                aria-pressed={Boolean(searchAll)}
                title={t("library.searchAll")}
                onClick={onToggleSearchAll}
              >
                <span>{t("library.searchAll")}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {!isMobile && showScope
          ? (() => {
              const showingGlobal = showScopeGlobal && scope.isGlobal;
              const activeWs = scope.workspace;
              const activeProjectName = activeWs
                ? (scope.projects.find((p) => p.id === activeWs.projectId)?.name ?? "")
                : "";
              const triggerLabel = showingGlobal
                ? t("library.scope.global")
                : activeWs
                  ? activeProjectName
                    ? `${activeProjectName} / ${activeWs.name}`
                    : activeWs.name
                  : t("lib.selectWorkspace");
              const triggerIcon: IconName = showingGlobal
                ? "globe"
                : activeWs?.role === "home"
                  ? "home"
                  : activeWs?.role === "companion"
                    ? "mark"
                    : "work";
              return (
                <button
                  type="button"
                  className="lib-scope-trigger"
                  aria-haspopup="menu"
                  aria-label={t("library.scope.label")}
                  title={triggerLabel}
                  onClick={(event) => {
                    const items: MenuItem[] = [];
                    if (showScopeGlobal) {
                      items.push({
                        label: t("library.scope.global"),
                        icon: "globe",
                        checked: scope.isGlobal,
                        run: () => scope.setScope("global"),
                      });
                      if (scope.available.length > 0) items.push({ sep: true });
                    }
                    for (const w of scope.available) {
                      const projectName = scope.projects.find((p) => p.id === w.projectId)?.name ?? "";
                      items.push({
                        label: w.name,
                        ...(projectName ? { sub: projectName } : {}),
                        icon: (w.role === "home" ? "home" : w.role === "companion" ? "mark" : "work") as IconName,
                        checked: !showingGlobal && w.id === activeWs?.id,
                        run: () => scope.setScope(w.id),
                      });
                    }
                    if (items.length > 0) overlays.menu(event.currentTarget, items);
                  }}
                >
                  <Icon name={triggerIcon} cls="xs" />
                  <span className="lib-scope-label ell">{triggerLabel}</span>
                  <Icon name="down" cls="xs" />
                </button>
              );
            })()
          : null}
      </div>

      <div className="lib-chrome-right">
        {selectMode && onToggleSelectMode ? (
          <button type="button" className="btn xs primary" onClick={onToggleSelectMode}>
            <Icon name="check" cls="xs" />
            <span>{t("library.wysiwyg.selectDone")}</span>
          </button>
        ) : null}
        {extraRight}
        {showViewSwitch ? (
          <LibrarySegmentedTabs
            value={viewMode}
            onChange={setViewMode}
            ariaLabel={t("library.viewModeAria")}
            options={[
              { value: "item", label: t("library.view.byItem") },
              { value: "agent", label: t("library.view.byAgent") },
            ]}
          />
        ) : null}

        {unmanagedCount && unmanagedCount > 0 && onOpenBringIn ? (
          <button
            type="button"
            className="lib-bring-in-pill"
            aria-label={t("library.found.pillCount", { count: unmanagedCount })}
            title={t("library.found.pillTip", { count: unmanagedCount })}
            onClick={onOpenBringIn}
          >
            <Icon name="importData" cls="xs" />
            <span className="lib-bring-in-label">{t("library.found.pillCount", { count: unmanagedCount })}</span>
            <span className="lib-bring-in-count num" aria-hidden="true">
              {unmanagedCount}
            </span>
          </button>
        ) : null}

        {onOpenNativeSync ? (
          <button
            type="button"
            className={`lib-sync-pill${nativeStatus?.conflicts ? " is-warn" : nativeStatus?.enabled ? " is-on" : ""}`}
            onClick={onOpenNativeSync}
          >
            <span className="lib-sync-dot" aria-hidden="true" />
            <span>
              {nativeStatus?.conflicts
                ? t("library.nativeSync.pillConflicts", { count: nativeStatus.conflicts })
                : nativeStatus?.enabled
                  ? t("library.syncShort")
                  : t("library.wysiwyg.paused")}
            </span>
          </button>
        ) : null}

        {hasOverflowMenu ? (
          <button
            type="button"
            className="ibtn sm lib-more-btn"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            onClick={(e) => openOverflowMenu(e.currentTarget)}
          >
            <Icon name="more" cls="xs" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function buildToggleTargetCommand(
  entry: LibraryEntry,
  scopeWorkspaceId: string | null,
  executor: LibraryExecutor,
  enabled: boolean,
  inherit?: boolean,
): LibraryMutationCommand {
  return {
    type: "library.target",
    commandId: newCommandId(),
    entryId: entry.id,
    target: { workspaceId: scopeWorkspaceId, executor },
    enabled,
    ...(inherit ? { inherit: true } : {}),
    ...(entry.resource.kind === "hook" && enabled ? { revision: entry.revision } : {}),
  };
}

function PathPromptForm({
  label,
  placeholder,
  defaultValue,
  okLabel,
  cancelLabel,
  pickLabel,
  onPickFolder,
  onResolve,
}: {
  label: string;
  placeholder?: string | undefined;
  defaultValue?: string | undefined;
  okLabel: string;
  cancelLabel: string;
  pickLabel?: string | undefined;
  onPickFolder?: (() => Promise<string | null>) | undefined;
  onResolve: (value: string | null) => void;
}) {
  const t = useT();
  const [value, setValue] = useState(defaultValue ?? "");
  return (
    <form
      className="library-editor"
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = value.trim();
        if (trimmed) onResolve(trimmed);
      }}
    >
      <div className="library-editor-body">
        <label className="field">
          <span className="lbl">{label}</span>
          <div className="lib-path-prompt-row">
            <input
              className="input mono lib-path-prompt-input"
              required
              placeholder={placeholder}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            {onPickFolder ? (
              <button
                type="button"
                className="btn sm"
                onClick={async () => {
                  const picked = await onPickFolder();
                  if (picked) setValue(picked);
                }}
              >
                <Icon name="folder" cls="xs" />
                <span>{pickLabel ?? t("library.browseEllipsis")}</span>
              </button>
            ) : null}
          </div>
        </label>
      </div>
      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={() => onResolve(null)}>
          {cancelLabel}
        </button>
        <button type="submit" className="btn primary" disabled={!value.trim()}>
          {okLabel}
        </button>
      </div>
    </form>
  );
}

/** Electron-safe directory path prompt dialog replacing native `window.prompt()`. */
export function promptPathDialog(
  overlays: ReturnType<typeof useOverlays>,
  options: {
    title: string;
    label: string;
    placeholder?: string | undefined;
    defaultValue?: string | undefined;
    okLabel: string;
    cancelLabel: string;
    pickLabel?: string | undefined;
    onPickFolder?: (() => Promise<string | null>) | undefined;
  },
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null, close: () => void) => {
      if (settled) return;
      settled = true;
      close();
      resolve(value);
    };
    overlays.dialog(
      (close) => (
        <PathPromptForm
          label={options.label}
          placeholder={options.placeholder}
          defaultValue={options.defaultValue}
          okLabel={options.okLabel}
          cancelLabel={options.cancelLabel}
          pickLabel={options.pickLabel}
          onPickFolder={options.onPickFolder}
          onResolve={(val) => finish(val, close)}
        />
      ),
      {
        title: options.title,
        cls: "confirm library-editor-dialog",
      },
    );
  });
}
