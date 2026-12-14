import type { HostState } from "@ramulus/client";
import {
  type Agent,
  type CompanionSummary,
  type HistorySessionSummary,
  type NativeRef,
  type ParsedSessionIdentifier,
  splitHostScope,
  unscopeIdentifier,
} from "@ramulus/core";

export function nativeSessionKey(ref: NativeRef) {
  return JSON.stringify([ref.executor, ref.nativeId]);
}

/** The active runtime also appears in the resume list after the first turn. */
export function agentNativeSessions(agent: Agent) {
  const sub = agent.nativeRef ? null : agent.nativeSubagent;
  const current = agent.nativeRef ?? (sub?.nativeId ? { executor: agent.executor, nativeId: sub.nativeId } : null);
  const sessions = agent.nativeSessions ?? [];
  if (sessions.length <= 1) {
    const only = sessions[0];
    const active = only && only.executor === current?.executor && only.nativeId === current.nativeId;
    return { current, prior: active ? [] : sessions, role: sub?.role || undefined };
  }
  const seen = new Set<string>();
  if (current) seen.add(nativeSessionKey(current));
  const prior = sessions.filter((session) => {
    const id = nativeSessionKey(session);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { current, prior, role: sub?.role || undefined };
}

type Owner =
  | { kind: "agent"; agent: Agent; isPrior: boolean; isSubagent: boolean }
  | { kind: "companion"; companion: CompanionSummary }
  | { kind: "history"; session: HistorySessionSummary };

type Binding = Owner & { executor: string; source: string | null; hostId: string | undefined };
export type NativeSessionIndex = ReadonlyMap<string, readonly Binding[]>;
type NativeTarget = Extract<ParsedSessionIdentifier, { kind: "native" }>;

/** Keep every candidate for an opaque ID. An unqualified link must not pick an arbitrary Host. */
export function indexNativeSessions(
  state: Partial<HostState> | null | undefined,
  history?: readonly HistorySessionSummary[] | null,
): NativeSessionIndex {
  const index = new Map<string, Binding[]>();
  const hosts = new Map(state?.workspaces?.map((w) => [w.id, w.hostId]));
  function add(ref: NativeRef, ownerId: string, hostId: string | undefined, owner: Owner) {
    const source = splitHostScope(ref.executor).sourceKey ?? splitHostScope(ownerId).sourceKey;
    const binding = { ...owner, executor: ref.executor, source, hostId };
    const list = index.get(ref.nativeId);
    if (list) list.push(binding);
    else index.set(ref.nativeId, [binding]);
  }
  for (const agent of state?.agents ?? []) {
    if (!agent.nativeRef && !agent.nativeSubagent?.nativeId && !agent.nativeSessions?.length) continue;
    const hostId = hosts.get(agent.workspaceId) ?? (!splitHostScope(agent.id).sourceKey ? state?.host?.id : undefined);
    const register = (ref: NativeRef, isPrior: boolean, isSubagent: boolean) =>
      add(ref, agent.id, hostId, { kind: "agent", agent, isPrior, isSubagent });
    if (agent.nativeRef) register(agent.nativeRef, false, false);
    if (agent.nativeSubagent?.nativeId) {
      register({ executor: agent.executor, nativeId: agent.nativeSubagent.nativeId }, false, true);
    }
    for (const ref of agentNativeSessions(agent).prior) register(ref, true, false);
  }
  for (const companion of state?.allCompanions ?? state?.companions ?? []) {
    const cfg =
      state?.companionConfigs?.[companion.companionId] ??
      state?.companionConfigs?.[unscopeIdentifier(companion.companionId)];
    if (cfg?.nativeRef) add(cfg.nativeRef, companion.companionId, companion.hostId, { kind: "companion", companion });
  }
  for (const session of history ?? []) {
    if (session.nativeRef)
      add(session.nativeRef, session.agentId ?? session.workspaceId ?? "", session.hostId, {
        kind: "history",
        session,
      });
  }
  return index;
}

function priority(binding: Binding) {
  if (binding.kind === "history") return 4;
  if (binding.kind === "companion") return 3;
  return binding.isPrior ? 2 : binding.isSubagent ? 1 : 0;
}

function matchesOwner(target: NativeTarget, executor: string, hostId: string | undefined, source: string | null) {
  if (target.hostId && target.hostId !== hostId) return false;
  if (target.sourceScope && target.sourceScope !== source) return false;
  const requested = splitHostScope(target.executor);
  if (requested.sourceKey && requested.sourceKey !== source) return false;
  return requested.rawId.toLowerCase() === unscopeIdentifier(executor).toLowerCase();
}

export function agentMatchesNativeSession(agent: Agent, hostId: string, target: NativeTarget) {
  const matches = (executor: string) =>
    matchesOwner(target, executor, hostId, splitHostScope(executor).sourceKey ?? splitHostScope(agent.id).sourceKey);
  return (
    (agent.nativeRef?.nativeId === target.nativeId && matches(agent.nativeRef.executor)) ||
    (agent.nativeSubagent?.nativeId === target.nativeId && matches(agent.executor)) ||
    (agent.nativeSessions ?? []).some((s) => s.nativeId === target.nativeId && matches(s.executor))
  );
}

export function lookupNativeSession(index: NativeSessionIndex, target: NativeTarget | string) {
  const bare = typeof target === "string";
  const entries = index.get(bare ? target : target.nativeId);
  if (!entries) return;
  let best: Binding | undefined;
  for (const entry of entries) {
    if (bare && entry.kind === "history") continue;
    if (!bare && !matchesOwner(target, entry.executor, entry.hostId, entry.source)) continue;
    if (
      best &&
      (best.hostId !== entry.hostId ||
        best.source !== entry.source ||
        unscopeIdentifier(best.executor) !== unscopeIdentifier(entry.executor))
    )
      return;
    if (!best || priority(entry) < priority(best)) best = entry;
  }
  return best;
}
