import {
  type AgentProfile,
  type ExecutorInfo,
  type LibraryEntry,
  type LibraryResource,
  libraryNativeHookEvent,
  libraryProfileExecutor,
  type NativeSyncExecutorStatus,
  type NativeSyncStatus,
  resolveLibraryTarget,
  sortByExecutorOrder,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";

export interface LibraryAgent {
  id: string;
  name: string;
  logo: string;
  launch?: ExecutorInfo | undefined;
  native?: NativeSyncExecutorStatus | undefined;
  profile?: boolean;
  installed: boolean;
}
export function rawLibraryId(id: string) {
  const sep = id.indexOf("~");
  if (sep < 0) return id;
  try {
    return decodeURIComponent(id.slice(sep + 1));
  } catch {
    return id.slice(sep + 1);
  }
}

/** Only the Host can advertise destinations. Missing targets stay removable on existing rows. */
export function libraryAgents(
  executors: readonly ExecutorInfo[],
  status?: NativeSyncStatus | null,
  profiles?: readonly AgentProfile[],
) {
  const targets = new Map<string, LibraryAgent>();
  const nativeById = new Map(status?.executors.map((n) => [n.executor, n]));
  const add = (id: string, launch: ExecutorInfo) => {
    if (targets.has(id) || id === "ramulus") return;
    const native = nativeById.get(id);
    const readiness = launch.readiness.status;
    // A stale home directory does not prove the launcher is still installed.
    const installed =
      readiness !== "not-installed" && readiness !== "unsupported" && (readiness !== "probing" || !!native?.installed);
    targets.set(id, { id, name: launch.name || id, logo: id, launch, native, installed });
  };
  for (const exec of executors) if (exec.kind === "external") add(rawLibraryId(exec.id), exec);

  if (status?.supportsAssignment)
    for (const profile of profiles ?? []) {
      const parent = targets.get(profile.executor);
      if (!parent?.launch) continue;
      const id = libraryProfileExecutor(parent.id, profile.id);
      targets.set(id, {
        id,
        name: `${parent.name} · ${profile.name}`,
        logo: parent.id,
        launch: parent.launch,
        profile: true,
        installed: parent.installed,
      });
    }
  return new Map(
    sortByExecutorOrder([...targets.values()])
      .sort((a, b) => Number(b.installed) - Number(a.installed))
      .map((x) => [x.id, x]),
  );
}

export type TargetResource =
  | LibraryResource
  | { kind: "skill" | "instruction" | "profile" }
  | { kind: "mcp"; server: { transport: "http" | "stdio" | "sse" } };
export function targetEligibility(
  agent: LibraryAgent | undefined,
  resource?: TargetResource,
  workspaceId: string | null = null,
  status?: NativeSyncStatus | null,
) {
  if (!agent?.installed || agent.native?.gone) return "set.agents.notInstalled";
  const { native, launch } = agent;
  if (!resource) return;
  if (resource.kind === "suite") return "library.delivery.unsupported";
  const nativeKinds = workspaceId ? (native?.projectKinds ?? native?.supportedKinds) : native?.supportedKinds;
  const nativeSupported = Boolean(nativeKinds?.includes(resource.kind));
  const canWrite =
    native?.enabled &&
    nativeSupported &&
    (native.enabledKinds?.includes(resource.kind) ?? true) &&
    (!workspaceId || status?.projectSync);
  if (resource.kind === "hook" && !libraryNativeHookEvent(agent.logo, resource.event))
    return "library.hook.unsupported";
  if (
    resource.kind === "profile" &&
    (("nativeSubagentEligible" in resource && resource.nativeSubagentEligible === false) ||
      (!canWrite && !launch?.capabilities.nativeSubagents))
  )
    return "library.delivery.unsupported";
  if (resource.kind === "mcp") {
    const transport = resource.server.transport;
    const direct = transport === "stdio" || launch?.capabilities.mcpCapabilities?.[transport] !== false;
    const nativeOk = canWrite && (native?.mcpTransports?.includes(transport) ?? true);
    if (!nativeOk && !direct) return "library.delivery.transport";
  }
  if (launch?.readiness.status === "unsupported" && !canWrite) return "library.delivery.unsupported";
}

/** A shared file can be visible even when this Agent has no explicit target.
 * Keep that separate from the switch. A receipt never proves a running
 * session loaded the file. Only use the old Host fallback for global files. */
export function readsSharedSkill(
  entry: LibraryEntry,
  agent: LibraryAgent | undefined,
  sharedSkillsDir: boolean | undefined,
  workspaceId: string | null = null,
): boolean {
  if (entry.resource.kind !== "skill" || !agent?.installed || !agent.native || agent.native.gone) return false;
  const localId = rawLibraryId(entry.id);
  const localWorkspace = workspaceId ? rawLibraryId(workspaceId) : null;
  const native = agent.native;
  return (
    native.appliedItems?.some((item) => {
      if (item.kind !== "skill" || item.entryId !== localId || item.syncedAt < entry.createdAt) return false;
      if (item.workspaceId !== null) return item.workspaceId === localWorkspace && item.shared === true;
      return native.readsSharedSkills && (item.shared ?? Boolean(sharedSkillsDir));
    }) ?? false
  );
}

export function inheritsParentTarget(
  entry: LibraryEntry,
  agent: LibraryAgent | undefined,
  workspaceId: string | null = null,
): boolean {
  return !!agent?.profile && resolveLibraryTarget(entry, workspaceId, agent.logo).enabled;
}

export function targetDetails(
  t: T,
  agent: LibraryAgent | undefined,
  resource?: TargetResource,
  workspaceId: string | null = null,
  status?: NativeSyncStatus | null,
  entry?: LibraryEntry,
  activeSetId?: string,
) {
  const issue = targetEligibility(agent, resource, workspaceId, status);
  const native = agent?.native;
  const resolved = entry && agent ? resolveLibraryTarget(entry, workspaceId, agent.id) : undefined;
  const enabled = Boolean(resolved?.enabled);
  const hints: string[] = [];
  if (agent?.launch?.readiness.status === "needs-login") hints.push(t("set.agents.needsLogin"));
  if (agent?.launch?.readiness.status === "error") hints.push(t("set.agents.error"));
  if (agent?.launch?.readiness.status === "partial") hints.push(t("library.delivery.partial"));
  if (agent?.profile && !(entry && inheritsParentTarget(entry, agent, workspaceId)))
    hints.push(t("library.delivery.profile"));

  if (resource?.kind === "hook" && native?.hooksDisabled) hints.push(native.hooksDisabled);
  const localId = entry ? rawLibraryId(entry.id) : null;
  const slot = resolved?.source === "global" || !workspaceId ? null : rawLibraryId(workspaceId);
  const instructionSet = entry?.resource.kind === "instruction" ? (entry.resource.setId ?? "default") : undefined;
  const currentSet = !instructionSet || activeSetId === undefined || instructionSet === activeSetId;
  const projectPath = slot ? status?.projects?.find((p) => p.workspaceId === slot)?.path : undefined;
  const primaryPath = (path: string) =>
    !projectPath || path.replaceAll("\\", "/").startsWith(`${projectPath.replaceAll("\\", "/").replace(/\/$/, "")}/`);
  const instructionFile =
    agent && enabled && currentSet && instructionSet
      ? status?.instructionFiles?.find(
          (f) => f.executor === agent.id && f.workspaceId === slot && f.setId === instructionSet && primaryPath(f.path),
        )
      : undefined;
  const problem =
    entry &&
    native &&
    agent &&
    status?.problems.find((p) => {
      if (!currentSet || p.nativeAsset || p.kind !== entry.resource.kind) return false;
      const shared = p.executor === "shared-agents" && p.kind === "skill" && native.readsSharedSkills && !p.workspaceId;
      if (shared) return p.entryId === localId || (!p.entryId && p.name === entry.resource.name);
      if ((p.workspaceId ?? null) !== slot) return false;
      if (p.executor !== agent.id && !p.affectedExecutors?.includes(agent.id)) return false;
      if (p.entryId) return p.entryId === localId;
      if (instructionSet && p.instructionIssue) return enabled && primaryPath(p.path);
      if (instructionSet && !slot && native.paths.instruction === p.path) return enabled;
      return p.name === entry.resource.name;
    });
  const receipt =
    entry && currentSet
      ? native?.appliedItems?.find(
          (item) =>
            item.syncedAt >= entry.createdAt &&
            item.kind === entry.resource.kind &&
            item.workspaceId === slot &&
            (item.entryId === localId || (!item.entryId && item.entryKey === (instructionSet ?? entry.resource.name))),
        )
      : undefined;
  const written = !!receipt;
  const issueKey = problem?.instructionIssue;
  const issueText = issueKey
    ? t(
        (
          {
            shared_path: "library.protect.shared",
            modified: "library.protect.modified",
            unreadable: "library.protect.unreadable",
            backup_failed: "library.protect.backupFailed",
            write_failed: "library.protect.writeFailed",
          } as const
        )[issueKey],
      )
    : problem?.message;
  if (enabled && currentSet && !issue && !problem) {
    if (written) hints.push(t("library.delivery.written"));
    if (agent?.launch && agent.launch.readiness.status === "ready") hints.push(t("library.delivery.session"));
    else if (!written) hints.push(t("library.delivery.pending"));
  }
  return {
    label: agent?.name ?? "",
    logo: agent?.logo,
    reason: issue ? t(issue) : undefined,
    hint: hints.join(" · "),
    problem: issueText,
    path:
      problem?.path ??
      (enabled ? (receipt?.path ?? instructionFile?.path) : undefined) ??
      (enabled && written && native && entry && !slot ? native.paths[entry.resource.kind] : undefined),
  };
}
