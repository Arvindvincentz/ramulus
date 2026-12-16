// Unified projection helpers for Host-authoritative Workspace Runtime Sessions
// (Terminals, Browsers, and Computer sessions) across Sidebar, SessionsPanel, Mobile Hub, Palette, and @ mentions.
import {
  type BrowserSession,
  type ComputerSession,
  formatRamulusUri,
  type RuntimeSessionOwnerKind,
  type TerminalInfo,
  unscopeIdentifier,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";
import type { IconName } from "../../icons.tsx";
import { displayHost } from "../browser/url-host.ts";
import { browserKey, computerKey, termKey } from "../keys.ts";

export type RuntimeSessionTone = "running" | "acting" | "attention" | "error" | "idle";

export interface RuntimeSessionView {
  kind: "terminal" | "browser" | "computer";
  id: string;
  tabKey: string;
  uri: string;
  icon: IconName;
  title: string;
  subtitle: string;
  workspaceId: string | null;
  agentId: string | null;
  ownerKind: RuntimeSessionOwnerKind;
  tone: RuntimeSessionTone;
  stateLabel: string;
  needsAttention: boolean;
  active: boolean;
  createdAt: number;
  updatedAt: number;
  terminal?: TerminalInfo;
  browser?: BrowserSession;
  computer?: ComputerSession;
}

export function formatRuntimeOwnerTag(ownerKind: RuntimeSessionOwnerKind | undefined, t: T): string | null {
  if (!ownerKind || ownerKind === "user") return null;
  if (ownerKind === "agent") return t("sessions.ownerAgent");
  if (ownerKind === "companion") return t("sessions.ownerCompanion");
  return t("sessions.ownerSystem");
}

export function terminalSessionTitle(term: TerminalInfo, fallback: string): string {
  return term.customTitle?.trim() || term.name?.trim() || term.oscTitle?.trim() || term.title?.trim() || fallback;
}

export function browserSessionTitle(session: BrowserSession, fallback: string): string {
  return (
    session.customTitle?.trim() ||
    session.name?.trim() ||
    session.title?.trim() ||
    (session.url ? displayHost(session.url) : "") ||
    fallback
  );
}

export function computerSessionTitle(session: ComputerSession, fallback: string): string {
  return (
    session.customTitle?.trim() ||
    session.name?.trim() ||
    session.target.label?.trim() ||
    session.target.appName?.trim() ||
    fallback
  );
}

export function toTerminalSessionView(term: TerminalInfo, t: T): RuntimeSessionView {
  const exitedError = !term.running && term.exitCode !== null && term.exitCode !== 0;
  const activity = term.running ? term.activity : null;
  const tone: RuntimeSessionTone = !term.running
    ? exitedError
      ? "error"
      : "idle"
    : activity?.state === "needs-input"
      ? "attention"
      : activity?.state === "running"
        ? "acting"
        : "running";
  const stateLabel = !term.running
    ? t("sessions.state.exited", { code: term.exitCode ?? 0 })
    : activity?.state === "needs-input"
      ? activity.summary?.trim() || t("term.agentNeedsInput")
      : activity?.state === "running"
        ? activity.summary?.trim() || t("term.agentWorking")
        : activity?.unread
          ? t("term.agentFinished")
          : t("sessions.state.running");
  return {
    kind: "terminal",
    id: term.id,
    tabKey: termKey(term.id),
    uri: formatRamulusUri({ kind: "terminal", terminalId: unscopeIdentifier(term.id) }),
    icon: "term",
    title: terminalSessionTitle(term, t("tab.terminal")),
    subtitle: activity?.summary?.trim() || term.command?.trim() || term.cwd?.trim() || stateLabel,
    workspaceId: term.workspaceId,
    agentId: term.agentId ?? null,
    ownerKind: term.ownerKind ?? "user",
    tone,
    stateLabel,
    needsAttention: exitedError || activity?.state === "needs-input" || Boolean(activity?.unread),
    active: term.running,
    createdAt: term.createdAt ?? 0,
    updatedAt: term.lastActivityAt ?? term.updatedAt ?? term.createdAt ?? 0,
    terminal: term,
  };
}

export function toBrowserSessionView(session: BrowserSession, t: T): RuntimeSessionView {
  const handoffWaiting =
    session.state === "handoff_waiting" ||
    session.handoff?.status === "waiting" ||
    session.handoff?.status === "human_taking_over";
  let tone: RuntimeSessionTone = "idle";
  let stateLabel = t("sessions.state.idle");
  if (handoffWaiting) {
    tone = "attention";
    stateLabel = t("sessions.state.handoff");
  } else if (session.state === "error") {
    tone = "error";
    stateLabel = t("sessions.state.error");
  } else if (session.state === "agent_acting") {
    tone = "acting";
    stateLabel = t("sessions.state.agentActing");
  } else if (session.state === "hibernated") {
    tone = "idle";
    stateLabel = t("sessions.state.hibernated");
  } else if (session.state === "ready" || session.url) {
    tone = "running";
    stateLabel = t("sessions.state.ready");
  }
  return {
    kind: "browser",
    id: session.id,
    tabKey: browserKey(session.id),
    uri: formatRamulusUri({ kind: "browser", sessionId: unscopeIdentifier(session.id) }),
    icon: "globe",
    title: browserSessionTitle(session, t("tab.browser")),
    subtitle: session.url ? displayHost(session.url) : stateLabel,
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    ownerKind: session.ownerKind ?? "user",
    tone,
    stateLabel,
    needsAttention: handoffWaiting || session.state === "error",
    active: session.state !== "hibernated",
    createdAt: session.createdAt,
    updatedAt: session.lastActivityAt || session.updatedAt || session.createdAt,
    browser: session,
  };
}

export function toComputerSessionView(session: ComputerSession, t: T): RuntimeSessionView {
  let tone: RuntimeSessionTone = "running";
  let stateLabel = t("sessions.state.ready");
  if (session.state === "handoff_waiting") {
    tone = "attention";
    stateLabel = t("sessions.state.handoff");
  } else if (session.state === "stopped") {
    tone = "error";
    stateLabel = t("sessions.state.stopped");
  } else if (session.state === "agent_acting") {
    tone = "acting";
    stateLabel = t("sessions.state.agentActing");
  } else if (session.state === "human_control") {
    tone = "running";
    stateLabel = t("sessions.state.humanControl");
  } else if (session.state === "observing") {
    tone = "running";
    stateLabel = t("sessions.state.running");
  }
  return {
    kind: "computer",
    id: session.id,
    tabKey: computerKey(session.id),
    uri: formatRamulusUri({ kind: "computer", sessionId: unscopeIdentifier(session.id) }),
    icon: "monitor",
    title: computerSessionTitle(session, t("tab.computer")),
    subtitle: session.target.appName || session.target.label || stateLabel,
    workspaceId: session.workspaceId,
    agentId: session.agentId,
    ownerKind: session.ownerKind ?? "user",
    tone,
    stateLabel,
    needsAttention: session.state === "handoff_waiting" || session.state === "stopped",
    active: session.state !== "closed" && session.state !== "stopped",
    createdAt: session.createdAt,
    updatedAt: session.lastActivityAt ?? session.updatedAt ?? session.createdAt,
    computer: session,
  };
}

export interface RuntimeSessionsSource {
  terminals?: readonly TerminalInfo[] | undefined;
  browserSessions?: readonly BrowserSession[] | undefined;
  computerSessions?: readonly ComputerSession[] | undefined;
}

export function collectWorkspaceRuntimeSessions(
  state: RuntimeSessionsSource,
  workspaceId: string,
  t: T,
): RuntimeSessionView[] {
  const out: RuntimeSessionView[] = [];
  for (const term of state.terminals ?? []) {
    if (term.workspaceId === workspaceId) out.push(toTerminalSessionView(term, t));
  }
  for (const b of state.browserSessions ?? []) {
    if (b.workspaceId === workspaceId) out.push(toBrowserSessionView(b, t));
  }
  for (const c of state.computerSessions ?? []) {
    if (c.state !== "closed" && c.workspaceId === workspaceId) out.push(toComputerSessionView(c, t));
  }
  return sortRuntimeSessions(out);
}

export function collectUnboundRuntimeSessions(state: RuntimeSessionsSource, t: T): RuntimeSessionView[] {
  const out: RuntimeSessionView[] = [];
  for (const b of state.browserSessions ?? []) {
    if (!b.workspaceId) out.push(toBrowserSessionView(b, t));
  }
  for (const c of state.computerSessions ?? []) {
    if (c.state !== "closed" && !c.workspaceId) out.push(toComputerSessionView(c, t));
  }
  return sortRuntimeSessions(out);
}

export function collectAgentRuntimeSessions(state: RuntimeSessionsSource, agentId: string, t: T): RuntimeSessionView[] {
  const agentTilde = agentId.indexOf("~");
  const agentPrefix = agentTilde > 0 ? agentId.slice(0, agentTilde + 1) : null;
  const rawId = unscopeIdentifier(agentId);
  const matches = (id: string | null | undefined, resourceId?: string | null) => {
    if (!id) return false;
    if (id === agentId) return true;
    if (unscopeIdentifier(id) !== rawId) return false;
    const idTilde = id.indexOf("~");
    const resTilde = resourceId ? resourceId.indexOf("~") : -1;
    const ownerPrefix =
      idTilde > 0 ? id.slice(0, idTilde + 1) : resTilde > 0 && resourceId ? resourceId.slice(0, resTilde + 1) : null;
    // When both carry host prefixes, they must belong to the same host.
    if (agentPrefix && ownerPrefix) return agentPrefix === ownerPrefix;
    return true;
  };
  const out: RuntimeSessionView[] = [];
  for (const term of state.terminals ?? []) {
    if (matches(term.agentId, term.id)) out.push(toTerminalSessionView(term, t));
  }
  for (const b of state.browserSessions ?? []) {
    if (matches(b.agentId, b.id)) out.push(toBrowserSessionView(b, t));
  }
  for (const c of state.computerSessions ?? []) {
    if (c.state !== "closed" && matches(c.agentId, c.id)) out.push(toComputerSessionView(c, t));
  }
  return sortRuntimeSessions(out);
}

export function collectAllRuntimeSessions(state: RuntimeSessionsSource, t: T): RuntimeSessionView[] {
  const out: RuntimeSessionView[] = [];
  for (const term of state.terminals ?? []) out.push(toTerminalSessionView(term, t));
  for (const b of state.browserSessions ?? []) {
    out.push(toBrowserSessionView(b, t));
  }
  for (const c of state.computerSessions ?? []) {
    if (c.state !== "closed") out.push(toComputerSessionView(c, t));
  }
  return sortRuntimeSessions(out);
}

const OWNER_RANK: Record<RuntimeSessionOwnerKind, number> = {
  user: 0,
  agent: 1,
  companion: 2,
  system: 3,
};

export function runtimeOwnerRank(ownerKind: RuntimeSessionOwnerKind | undefined): number {
  return OWNER_RANK[ownerKind ?? "user"] ?? 3;
}

export function sortRuntimeSessions(items: RuntimeSessionView[]): RuntimeSessionView[] {
  const kindRank = { terminal: 0, browser: 1, computer: 2 } as const;
  return items.sort(
    (a, b) =>
      Number(b.needsAttention) - Number(a.needsAttention) ||
      Number(b.active) - Number(a.active) ||
      runtimeOwnerRank(a.ownerKind) - runtimeOwnerRank(b.ownerKind) ||
      kindRank[a.kind] - kindRank[b.kind] ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
}

export function sessionMatchesQuery(item: RuntimeSessionView, query: string): boolean {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    item.title.toLowerCase().includes(q) ||
    item.subtitle.toLowerCase().includes(q) ||
    item.id.toLowerCase().includes(q) ||
    unscopeIdentifier(item.id).toLowerCase().includes(q) ||
    item.uri.toLowerCase().includes(q) ||
    item.kind.includes(q)
  );
}
