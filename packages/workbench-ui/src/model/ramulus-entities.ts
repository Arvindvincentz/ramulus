// Store-backed live index & zero-false-positive resolver for Ramulus entity IDs,
// Native Session IDs, `ramulus://` URIs, `artifact:` links, and inline mentions.
// Shares a WeakMap-memoized index per HostState via `useOptionalHostTree` so streaming
// text deltas never rebuild the index or trigger extra renders.
import type { HostState } from "@ramulus/client";
import {
  type Agent,
  type AgentReport,
  type Assignment,
  type BrowserSession,
  type ComputerSession,
  type CrossAgentQuestion,
  classifyPrefixedEntityId,
  ENTITY_ID_PREFIXES,
  formatNativeSessionUri,
  formatRamulusSessionUri,
  formatRamulusUri,
  type HistorySessionSummary,
  KNOWN_EXECUTOR_IDS,
  type KnowledgeSource,
  type PetMatter,
  type PetSummary,
  type Project,
  parseRamulusUri,
  parseSessionIdentifier,
  type RamulusEntityKind,
  type RamulusUriTarget,
  type Schedule,
  type SpecChange,
  shortenIdentifier,
  type TerminalInfo,
  unscopeIdentifier,
  type WorkRun,
  type Workspace,
  type WorktreeOperation,
} from "@ramulus/core";
import { useCallback, useContext, useMemo, useRef, useSyncExternalStore } from "react";
import { agentLogo } from "../assets.ts";
import { useHistoryUi } from "../destinations/history/store.ts";
import { HostContext } from "../host.tsx";
import { useTabHidden } from "../shell/context.ts";
import type { InlineTokenIconKind } from "../workbench/inline-token-icons.tsx";

export type EntityStatusTone = "run" | "ok" | "att" | "err" | "muted";

export interface ManagedNativeSessionBinding {
  ownerKind: "agent" | "pet";
  executor: string;
  nativeId: string;
  agent?: Agent | undefined;
  pet?: PetSummary | undefined;
  /** True when the native ID belongs to a historical `agent.nativeSessions` entry after executor switch. */
  isPrior: boolean;
  /** True when the native ID belongs to a projected native subagent (`agent.nativeSubagent`). */
  isSubagent: boolean;
}

export interface CoordinationIndexEntry {
  coordinationId: string;
  title: string;
  count: number;
  running: number;
}

export interface RamulusEntityIndex {
  /** Compact structural fingerprint for invalidating LRU Markdown HTML caches when titles/states change. */
  tag: string;
  knownExecutors: ReadonlySet<string>;
  executorNames: ReadonlyMap<string, string>;
  agents: ReadonlyMap<string, Agent>;
  workspaces: ReadonlyMap<string, Workspace>;
  projects: ReadonlyMap<string, Project>;
  assignments: ReadonlyMap<string, Assignment>;
  coordinations: ReadonlyMap<string, CoordinationIndexEntry>;
  reports: ReadonlyMap<string, AgentReport>;
  crossQuestions: ReadonlyMap<string, CrossAgentQuestion>;
  worktreeOps: ReadonlyMap<string, WorktreeOperation>;
  specChanges: ReadonlyMap<string, SpecChange>;
  knowledgeSources: ReadonlyMap<string, KnowledgeSource>;
  schedules: ReadonlyMap<string, Schedule>;
  runs: ReadonlyMap<string, WorkRun>;
  pets: ReadonlyMap<string, PetSummary>;
  petMatters: ReadonlyMap<string, PetMatter>;
  computerSessions: ReadonlyMap<string, ComputerSession>;
  terminals: ReadonlyMap<string, TerminalInfo>;
  browserSessions: ReadonlyMap<string, BrowserSession>;
  /** `${executor.toLowerCase()}:${nativeId}` -> managed Agent or Pet binding. */
  nativeByKey: ReadonlyMap<string, ManagedNativeSessionBinding>;
  /** Bare `nativeId` -> managed Agent or Pet binding (verified exact match only). */
  nativeByBareId: ReadonlyMap<string, ManagedNativeSessionBinding>;
  /** Optional cached History sessions (e.g. unimported native sessions) keyed by `key` and `${exec}:${nativeId}`. */
  historyByNativeKey: ReadonlyMap<string, HistorySessionSummary>;
}

export interface ResolvedRamulusEntity {
  kind: RamulusEntityKind;
  icon: InlineTokenIconKind;
  label: string;
  badge?: string | undefined;
  tooltip: string;
  uri: string;
  rawId: string;
  statusTone?: EntityStatusTone | undefined;
  executor?: string | undefined;
  found: boolean;
  target: RamulusUriTarget;
  isPriorNativeSession?: boolean | undefined;
  isNativeOnly?: boolean | undefined;
}

const EMPTY_SET: ReadonlySet<string> = KNOWN_EXECUTOR_IDS;
const EMPTY_MAP = new Map<string, never>();

export const EMPTY_ENTITY_INDEX: RamulusEntityIndex = {
  tag: "e0",
  knownExecutors: EMPTY_SET,
  executorNames: EMPTY_MAP,
  agents: EMPTY_MAP,
  workspaces: EMPTY_MAP,
  projects: EMPTY_MAP,
  assignments: EMPTY_MAP,
  coordinations: EMPTY_MAP,
  reports: EMPTY_MAP,
  crossQuestions: EMPTY_MAP,
  worktreeOps: EMPTY_MAP,
  specChanges: EMPTY_MAP,
  knowledgeSources: EMPTY_MAP,
  schedules: EMPTY_MAP,
  runs: EMPTY_MAP,
  pets: EMPTY_MAP,
  petMatters: EMPTY_MAP,
  computerSessions: EMPTY_MAP,
  terminals: EMPTY_MAP,
  browserSessions: EMPTY_MAP,
  nativeByKey: EMPTY_MAP,
  nativeByBareId: EMPTY_MAP,
  historyByNativeKey: EMPTY_MAP,
};

function setWithUnscoped<T>(map: Map<string, T>, id: string | null | undefined, value: T): void {
  if (!id) return;
  if (!map.has(id)) map.set(id, value);
  const raw = unscopeIdentifier(id);
  if (raw && raw !== id && !map.has(raw)) map.set(raw, value);
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function agentTone(agent: Pick<Agent, "state" | "attention" | "archived">): EntityStatusTone {
  if (agent.archived) return "muted";
  if (agent.attention === "failure" || agent.state === "failed") return "err";
  if (agent.attention === "approval" || agent.attention === "question" || agent.state === "waiting") return "att";
  if (agent.state === "running" || agent.state === "pending") return "run";
  if (agent.state === "done" || agent.state === "idle") return "ok";
  return "muted";
}

function assignmentTone(status: Assignment["status"]): EntityStatusTone {
  if (status === "completed") return "ok";
  if (status === "running" || status === "queued") return "run";
  if (status === "failed") return "err";
  if (status === "blocked" || status === "pending_gate" || status === "partial" || status === "unknown") return "att";
  return "muted";
}

function reportTone(status: AgentReport["status"]): EntityStatusTone {
  if (status === "done") return "ok";
  if (status === "failed") return "err";
  return "att";
}

function computerTone(status: ComputerSession["state"]): EntityStatusTone {
  if (status === "agent_acting" || status === "observing") return "run";
  if (status === "handoff_waiting" || status === "human_control") return "att";
  if (status === "stopped") return "err";
  return "muted";
}

export function entityKindToIcon(kind: RamulusEntityKind): InlineTokenIconKind {
  switch (kind) {
    case "agent":
      return "agent";
    case "session":
      return "session";
    case "workspace":
      return "worktree";
    case "project":
      return "project";
    case "coordination":
      return "coordination";
    case "assignment":
      return "assignment";
    case "report":
      return "report";
    case "question":
      return "question";
    case "worktree_op":
      return "worktree";
    case "pet":
      return "pet";
    case "matter":
      return "matter";
    case "spec":
      return "spec";
    case "plan":
    case "run":
      return "plan";
    case "computer":
      return "computer";
    case "artifact":
      return "artifact";
    case "file":
      return "file";
    case "diff":
      return "diff";
    case "host":
      return "host";
    case "library":
      return "skill";
    case "terminal":
      return "terminal";
    case "browser":
      return "browser";
    case "genui":
      return "design";
  }
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const KNOWN_EXEC_PATTERN = [...KNOWN_EXECUTOR_IDS]
  .sort((a, b) => b.length - a.length)
  .map(escapeRegexLiteral)
  .join("|");
const DASH_ENTITY_PREFIXES = ENTITY_ID_PREFIXES.filter((p) => p.endsWith("-"))
  .map((p) => escapeRegexLiteral(p.slice(0, -1)))
  .join("|");
const UNDERSCORE_ENTITY_PREFIXES = ENTITY_ID_PREFIXES.filter((p) => p.endsWith("_"))
  .map((p) => escapeRegexLiteral(p.slice(0, -1)))
  .join("|");

/** Shared prose regex matching Ramulus URIs, explicit session keys, prefixed entity IDs, and native session IDs. */
export const PROSE_RAMULUS_TOKEN_RE = new RegExp(
  [
    "ramulus:\\/\\/[^\\s<>\\)\\]\"'`,;。，；：]+",
    "(?:native|ramulus):[A-Za-z0-9._~:%\\/-]+",
    `(?:custom:[A-Za-z0-9._-]+|(?:${KNOWN_EXEC_PATTERN})):[A-Za-z0-9._:\\/-]+`,
    "@?[A-Za-z0-9_-]+~[A-Za-z0-9._%-]+",
    `@?(?:${DASH_ENTITY_PREFIXES})-[A-Za-z0-9._-]+`,
    `@?(?:${UNDERSCORE_ENTITY_PREFIXES})_[A-Za-z0-9._-]+`,
    "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
    "(?:thread|thr|ses|pi-rpc)[_-][A-Za-z0-9._-]{3,80}",
  ].join("|"),
  "gi",
);

const ARTIFACT_URI_RE = /artifact:[^\s<>)\]"'`,;。，；：]+/gi;
const INLINE_BACKTICK_TOKEN_RE = /`([^`\r\n\t\s]{3,320})`/g;
const INLINE_HTML_CODE_TOKEN_RE = /<code>([^<\r\n\t\s]{3,320})<\/code>/gi;
const EMPTY_CANDIDATES: readonly string[] = Object.freeze([]);
const TRAILING_PUNCT_RE = /[.,;:!?)\]'"。，；：）]+$/;

function decodeSimpleEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Extracts all candidate Ramulus URIs, entity IDs, session keys, and inline code tokens from raw Markdown/HTML.
 * Returns a stable empty array when the text contains zero entity/URI candidates so callers can skip store subscriptions.
 */
export function extractRamulusEntityCandidates(raw: string | null | undefined): readonly string[] {
  if (!raw || raw.length < 3) return EMPTY_CANDIDATES;
  if (
    !raw.includes("-") &&
    !raw.includes(":") &&
    !raw.includes("_") &&
    !raw.includes("~") &&
    !raw.includes("`") &&
    !raw.includes("<code") &&
    !raw.includes("<CODE")
  ) {
    return EMPTY_CANDIDATES;
  }

  const seen = new Set<string>();
  const add = (value: string) => {
    const cleaned = decodeSimpleEntities(value).trim().replace(TRAILING_PUNCT_RE, "");
    if (cleaned.length >= 3 && cleaned.length <= 320 && !/[\r\n\t\s]/.test(cleaned)) {
      seen.add(cleaned);
    }
  };

  PROSE_RAMULUS_TOKEN_RE.lastIndex = 0;
  for (let m = PROSE_RAMULUS_TOKEN_RE.exec(raw); m !== null; m = PROSE_RAMULUS_TOKEN_RE.exec(raw)) {
    add(m[0]);
  }
  if (raw.includes("artifact:") || raw.includes("ARTIFACT:")) {
    ARTIFACT_URI_RE.lastIndex = 0;
    for (let m = ARTIFACT_URI_RE.exec(raw); m !== null; m = ARTIFACT_URI_RE.exec(raw)) {
      add(m[0]);
    }
  }
  if (raw.includes("`")) {
    INLINE_BACKTICK_TOKEN_RE.lastIndex = 0;
    for (let m = INLINE_BACKTICK_TOKEN_RE.exec(raw); m !== null; m = INLINE_BACKTICK_TOKEN_RE.exec(raw)) {
      if (m[1]) add(m[1]);
    }
  }
  if (raw.includes("<code") || raw.includes("<CODE")) {
    INLINE_HTML_CODE_TOKEN_RE.lastIndex = 0;
    for (let m = INLINE_HTML_CODE_TOKEN_RE.exec(raw); m !== null; m = INLINE_HTML_CODE_TOKEN_RE.exec(raw)) {
      if (m[1]) add(m[1]);
    }
  }

  return seen.size === 0 ? EMPTY_CANDIDATES : [...seen];
}

/**
 * Computes a compact signature covering ONLY the entities actually resolved for `candidates`.
 * Unrelated agents, terminals, browsers, or runs changing state leave this signature unchanged.
 */
export function computeScopedEntitySignature(candidates: readonly string[], index: RamulusEntityIndex): string {
  if (candidates.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i] as string;
    const uriTarget = parseRamulusUri(raw);
    const resolved = uriTarget ? resolveRamulusUriTarget(uriTarget, index) : resolveInlineRamulusIdentifier(raw, index);
    if (!resolved) continue;
    parts.push(
      `${raw}\x1f${resolved.kind}\x1f${resolved.label}\x1f${resolved.badge ?? ""}\x1f${resolved.tooltip}\x1f${resolved.uri}\x1f${resolved.statusTone ?? ""}\x1f${resolved.executor ?? ""}\x1f${resolved.found ? 1 : 0}${resolved.isPriorNativeSession ? 1 : 0}${resolved.isNativeOnly ? 1 : 0}`,
    );
  }
  if (parts.length === 0) return "";
  return `s${fnv1a(parts.join("\x1e"))}:${parts.length}`;
}

function computeEntityIndexTag(
  state: Partial<HostState> | null | undefined,
  extraHistorySessions?: readonly HistorySessionSummary[] | null,
): string {
  const sigParts: string[] = [];
  for (const ex of state?.executors ?? []) {
    sigParts.push(`ex:${ex.id}:${ex.name}`);
  }
  let agentCount = 0;
  let nativeKeyCount = 0;
  for (const agent of state?.agents ?? []) {
    agentCount++;
    sigParts.push(
      `a:${agent.id}:${agent.title}:${agent.workspaceId}:${agent.executor}:${agent.state}:${agent.attention ?? ""}:${agent.archived ? 1 : 0}:${agent.coordinationId ?? ""}:${agent.parentId ?? ""}:${agent.nativeRef?.executor ?? ""}:${agent.nativeRef?.nativeId ?? ""}:${agent.nativeSubagent?.nativeId ?? ""}:${agent.nativeSessions?.length ?? 0}`,
    );
    if (agent.nativeRef?.nativeId) nativeKeyCount++;
    if (agent.nativeSubagent?.nativeId) nativeKeyCount++;
    if (agent.nativeSessions?.length) nativeKeyCount += agent.nativeSessions.length;
  }
  let wsCount = 0;
  for (const ws of state?.workspaces ?? []) {
    wsCount++;
    sigParts.push(`w:${ws.id}:${ws.name}:${ws.branch ?? ""}:${ws.path}`);
  }
  for (const p of state?.projects ?? []) {
    sigParts.push(`p:${p.id}:${p.name}`);
  }
  for (const asgn of state?.assignments ?? []) {
    sigParts.push(`asgn:${asgn.id}:${asgn.title}:${asgn.status}:${asgn.profile ?? ""}:${asgn.executor}`);
  }
  for (const rep of state?.reports ?? []) {
    sigParts.push(`rep:${rep.id}:${rep.status}:${rep.summary.slice(0, 64)}`);
  }
  for (const xq of state?.crossQuestions ?? []) {
    sigParts.push(`xq:${xq.id}:${xq.status}:${xq.question.slice(0, 64)}`);
  }
  for (const op of state?.worktreeOps ?? []) {
    sigParts.push(`wto:${op.id}:${op.kind}:${op.branch ?? ""}:${op.status}`);
  }
  for (const sc of state?.specChanges ?? []) {
    sigParts.push(`sc:${sc.id}:${sc.slug ?? ""}:${sc.title}`);
  }
  for (const ks of state?.knowledgeSources ?? []) {
    sigParts.push(`ks:${ks.id}:${ks.label}`);
  }
  for (const s of state?.schedules ?? []) {
    sigParts.push(`s:${s.id}:${s.title}:${s.enabled ? 1 : 0}`);
  }
  for (const r of state?.runs ?? []) {
    sigParts.push(`r:${r.id}:${r.scheduleId}:${r.status}`);
  }
  for (const pet of state?.allPets ?? state?.pets ?? []) {
    const cfg = state?.petConfigs?.[pet.petId] ?? state?.petConfigs?.[unscopeIdentifier(pet.petId)];
    sigParts.push(`pet:${pet.petId}:${pet.name}:${pet.slug ?? ""}:${cfg?.nativeRef?.nativeId ?? ""}`);
  }
  for (const list of Object.values(state?.petMatters ?? {})) {
    for (const m of list ?? []) {
      sigParts.push(`mat:${m.matterId}:${m.slug ?? ""}:${m.title}:${m.status}`);
    }
  }
  for (const cs of state?.computerSessions ?? []) {
    sigParts.push(`cs:${cs.id}:${cs.state}:${cs.customTitle ?? cs.target.label ?? cs.target.appName ?? ""}`);
  }
  for (const tm of state?.terminals ?? []) {
    sigParts.push(
      `tm:${tm.id}:${tm.running ? 1 : 0}:${tm.exitCode ?? ""}:${tm.customTitle ?? tm.oscTitle ?? tm.title}`,
    );
  }
  for (const br of state?.browserSessions ?? []) {
    sigParts.push(`br:${br.id}:${br.state}:${br.customTitle ?? br.title}:${br.url ?? ""}`);
  }
  let histCount = 0;
  for (const hs of extraHistorySessions ?? []) {
    if (hs.nativeRef?.nativeId) {
      histCount++;
      sigParts.push(`hn:${hs.nativeRef.executor.toLowerCase()}:${hs.nativeRef.nativeId}:${hs.title}`);
    }
  }
  return `e${fnv1a(sigParts.join("|"))}:${agentCount}:${wsCount}:${nativeKeyCount}:${histCount}`;
}

/** Builds an immutable `RamulusEntityIndex` from a `HostState` snapshot and optional cached History sessions. */
export function buildRamulusEntityIndex(
  state: Partial<HostState> | null | undefined,
  extraHistorySessions?: readonly HistorySessionSummary[] | null,
  precomputedTag?: string,
): RamulusEntityIndex {
  if (!state && (!extraHistorySessions || extraHistorySessions.length === 0)) {
    return EMPTY_ENTITY_INDEX;
  }

  const knownExecutors = new Set<string>(KNOWN_EXECUTOR_IDS);
  const executorNames = new Map<string, string>();
  for (const ex of state?.executors ?? []) {
    const unscoped = unscopeIdentifier(ex.id);
    knownExecutors.add(ex.id);
    knownExecutors.add(ex.id.toLowerCase());
    knownExecutors.add(unscoped);
    knownExecutors.add(unscoped.toLowerCase());
    executorNames.set(ex.id, ex.name);
    executorNames.set(ex.id.toLowerCase(), ex.name);
    if (!executorNames.has(unscoped)) executorNames.set(unscoped, ex.name);
    if (!executorNames.has(unscoped.toLowerCase())) executorNames.set(unscoped.toLowerCase(), ex.name);
  }

  const agents = new Map<string, Agent>();
  const nativeByKey = new Map<string, ManagedNativeSessionBinding>();
  const nativeByBareId = new Map<string, ManagedNativeSessionBinding>();
  const coordMap = new Map<string, CoordinationIndexEntry>();

  const registerNative = (binding: ManagedNativeSessionBinding) => {
    const unscopedExec = unscopeIdentifier(binding.executor);
    const key = `${unscopedExec.toLowerCase()}:${binding.nativeId}`;
    const existingKey = nativeByKey.get(key);
    // Prefer active non-prior binding over historical prior session binding.
    if (!existingKey || (existingKey.isPrior && !binding.isPrior)) {
      nativeByKey.set(key, binding);
    }
    const existingBare = nativeByBareId.get(binding.nativeId);
    if (!existingBare || (existingBare.isPrior && !binding.isPrior)) {
      nativeByBareId.set(binding.nativeId, binding);
    }
  };

  for (const agent of state?.agents ?? []) {
    setWithUnscoped(agents, agent.id, agent);
    if (agent.nativeRef?.nativeId) {
      registerNative({
        ownerKind: "agent",
        executor: agent.nativeRef.executor,
        nativeId: agent.nativeRef.nativeId,
        agent,
        isPrior: false,
        isSubagent: false,
      });
    }
    if (agent.nativeSubagent?.nativeId) {
      registerNative({
        ownerKind: "agent",
        executor: agent.executor,
        nativeId: agent.nativeSubagent.nativeId,
        agent,
        isPrior: false,
        isSubagent: true,
      });
    }
    for (const prior of agent.nativeSessions ?? []) {
      if (!prior.nativeId) continue;
      const isActive = agent.nativeRef?.executor === prior.executor && agent.nativeRef?.nativeId === prior.nativeId;
      registerNative({
        ownerKind: "agent",
        executor: prior.executor,
        nativeId: prior.nativeId,
        agent,
        isPrior: !isActive,
        isSubagent: false,
      });
    }
    if (agent.coordinationId) {
      const cid = unscopeIdentifier(agent.coordinationId);
      const cur = coordMap.get(cid);
      const runningDelta = agent.state === "running" && !agent.archived ? 1 : 0;
      if (!cur) {
        coordMap.set(cid, {
          coordinationId: agent.coordinationId,
          title: agent.title,
          count: 1,
          running: runningDelta,
        });
      } else {
        cur.count += 1;
        cur.running += runningDelta;
        if (!agent.parentId) cur.title = agent.title;
      }
    }
  }

  const workspaces = new Map<string, Workspace>();
  for (const ws of state?.workspaces ?? []) {
    setWithUnscoped(workspaces, ws.id, ws);
  }

  const projects = new Map<string, Project>();
  for (const p of state?.projects ?? []) {
    setWithUnscoped(projects, p.id, p);
  }

  const assignments = new Map<string, Assignment>();
  for (const asgn of state?.assignments ?? []) {
    setWithUnscoped(assignments, asgn.id, asgn);
    if (asgn.coordinationId) {
      const cid = unscopeIdentifier(asgn.coordinationId);
      const cur = coordMap.get(cid);
      if (!cur) {
        coordMap.set(cid, {
          coordinationId: asgn.coordinationId,
          title: asgn.title,
          count: 1,
          running: asgn.status === "running" ? 1 : 0,
        });
      }
    }
  }

  const coordinations = new Map<string, CoordinationIndexEntry>();
  for (const entry of coordMap.values()) {
    setWithUnscoped(coordinations, entry.coordinationId, entry);
  }

  const reports = new Map<string, AgentReport>();
  for (const rep of state?.reports ?? []) {
    setWithUnscoped(reports, rep.id, rep);
  }

  const crossQuestions = new Map<string, CrossAgentQuestion>();
  for (const xq of state?.crossQuestions ?? []) {
    setWithUnscoped(crossQuestions, xq.id, xq);
  }

  const worktreeOps = new Map<string, WorktreeOperation>();
  for (const op of state?.worktreeOps ?? []) {
    setWithUnscoped(worktreeOps, op.id, op);
  }

  const specChanges = new Map<string, SpecChange>();
  for (const sc of state?.specChanges ?? []) {
    setWithUnscoped(specChanges, sc.id, sc);
    if (sc.slug) specChanges.set(sc.slug, sc);
  }

  const knowledgeSources = new Map<string, KnowledgeSource>();
  for (const ks of state?.knowledgeSources ?? []) {
    setWithUnscoped(knowledgeSources, ks.id, ks);
  }

  const schedules = new Map<string, Schedule>();
  for (const s of state?.schedules ?? []) {
    setWithUnscoped(schedules, s.id, s);
  }

  const runs = new Map<string, WorkRun>();
  for (const r of state?.runs ?? []) {
    setWithUnscoped(runs, r.id, r);
  }

  const pets = new Map<string, PetSummary>();
  const allPets = state?.allPets ?? state?.pets ?? [];
  for (const pet of allPets) {
    setWithUnscoped(pets, pet.petId, pet);
    if (pet.slug && !pets.has(pet.slug)) pets.set(pet.slug, pet);
    const cfg = state?.petConfigs?.[pet.petId] ?? state?.petConfigs?.[unscopeIdentifier(pet.petId)];
    if (cfg?.nativeRef?.nativeId) {
      registerNative({
        ownerKind: "pet",
        executor: cfg.nativeRef.executor,
        nativeId: cfg.nativeRef.nativeId,
        pet,
        isPrior: false,
        isSubagent: false,
      });
    }
  }

  const petMatters = new Map<string, PetMatter>();
  for (const list of Object.values(state?.petMatters ?? {})) {
    for (const m of list ?? []) {
      setWithUnscoped(petMatters, m.matterId, m);
      if (m.slug && !petMatters.has(m.slug)) petMatters.set(m.slug, m);
    }
  }

  const computerSessions = new Map<string, ComputerSession>();
  for (const cs of state?.computerSessions ?? []) {
    setWithUnscoped(computerSessions, cs.id, cs);
  }

  const terminals = new Map<string, TerminalInfo>();
  for (const tm of state?.terminals ?? []) {
    setWithUnscoped(terminals, tm.id, tm);
  }

  const browserSessions = new Map<string, BrowserSession>();
  for (const br of state?.browserSessions ?? []) {
    setWithUnscoped(browserSessions, br.id, br);
  }

  const historyByNativeKey = new Map<string, HistorySessionSummary>();
  for (const hs of extraHistorySessions ?? []) {
    if (hs.nativeRef?.nativeId) {
      const k = `${hs.nativeRef.executor.toLowerCase()}:${hs.nativeRef.nativeId}`;
      if (!historyByNativeKey.has(k)) historyByNativeKey.set(k, hs);
    }
  }

  const tag = precomputedTag ?? computeEntityIndexTag(state, extraHistorySessions);

  return {
    tag,
    knownExecutors,
    executorNames,
    agents,
    workspaces,
    projects,
    assignments,
    coordinations,
    reports,
    crossQuestions,
    worktreeOps,
    specChanges,
    knowledgeSources,
    schedules,
    runs,
    pets,
    petMatters,
    computerSessions,
    terminals,
    browserSessions,
    nativeByKey,
    nativeByBareId,
    historyByNativeKey,
  };
}

// Two-level WeakMap cache + slice/tag stability cache so non-entity HostState updates
// (changesByWorkspace, notifications, agent usage/updatedAt/unread, hostSources, etc.)
// return the EXACT same `RamulusEntityIndex` reference with zero Map allocations and zero re-renders.
const stateIndexCache = new WeakMap<HostState, WeakMap<Record<string, HistorySessionSummary>, RamulusEntityIndex>>();
const EMPTY_KNOWN_SESSIONS: Record<string, HistorySessionSummary> = {};

interface LastIndexSnapshot {
  executors: HostState["executors"];
  agents: HostState["agents"];
  workspaces: HostState["workspaces"];
  projects: HostState["projects"];
  assignments: HostState["assignments"];
  reports: HostState["reports"];
  crossQuestions: HostState["crossQuestions"];
  worktreeOps: HostState["worktreeOps"];
  specChanges: HostState["specChanges"];
  knowledgeSources: HostState["knowledgeSources"];
  schedules: HostState["schedules"];
  runs: HostState["runs"];
  allPets: HostState["allPets"];
  pets: HostState["pets"];
  petConfigs: HostState["petConfigs"];
  petMatters: HostState["petMatters"];
  computerSessions: HostState["computerSessions"];
  terminals: HostState["terminals"];
  browserSessions: HostState["browserSessions"];
  knownSessions: Record<string, HistorySessionSummary>;
  index: RamulusEntityIndex;
}

let lastIndexSnapshot: LastIndexSnapshot | null = null;

function entitySlicesMatch(
  prev: LastIndexSnapshot,
  state: HostState,
  knownSessions: Record<string, HistorySessionSummary>,
): boolean {
  return (
    prev.knownSessions === knownSessions &&
    prev.executors === state.executors &&
    prev.agents === state.agents &&
    prev.workspaces === state.workspaces &&
    prev.projects === state.projects &&
    prev.assignments === state.assignments &&
    prev.reports === state.reports &&
    prev.crossQuestions === state.crossQuestions &&
    prev.worktreeOps === state.worktreeOps &&
    prev.specChanges === state.specChanges &&
    prev.knowledgeSources === state.knowledgeSources &&
    prev.schedules === state.schedules &&
    prev.runs === state.runs &&
    prev.allPets === state.allPets &&
    prev.pets === state.pets &&
    prev.petConfigs === state.petConfigs &&
    prev.petMatters === state.petMatters &&
    prev.computerSessions === state.computerSessions &&
    prev.terminals === state.terminals &&
    prev.browserSessions === state.browserSessions
  );
}

function rememberLastSnapshot(
  state: HostState,
  knownSessions: Record<string, HistorySessionSummary>,
  index: RamulusEntityIndex,
): void {
  lastIndexSnapshot = {
    executors: state.executors,
    agents: state.agents,
    workspaces: state.workspaces,
    projects: state.projects,
    assignments: state.assignments,
    reports: state.reports,
    crossQuestions: state.crossQuestions,
    worktreeOps: state.worktreeOps,
    specChanges: state.specChanges,
    knowledgeSources: state.knowledgeSources,
    schedules: state.schedules,
    runs: state.runs,
    allPets: state.allPets,
    pets: state.pets,
    petConfigs: state.petConfigs,
    petMatters: state.petMatters,
    computerSessions: state.computerSessions,
    terminals: state.terminals,
    browserSessions: state.browserSessions,
    knownSessions,
    index,
  };
}

let lastNullHostKnown: Record<string, HistorySessionSummary> | null = null;
let lastNullHostIndex: RamulusEntityIndex = EMPTY_ENTITY_INDEX;

function getCachedIndexForHostState(
  state: HostState | null,
  knownSessions: Record<string, HistorySessionSummary>,
): RamulusEntityIndex {
  if (!state) {
    if (knownSessions === EMPTY_KNOWN_SESSIONS || Object.keys(knownSessions).length === 0) {
      return EMPTY_ENTITY_INDEX;
    }
    if (lastNullHostKnown === knownSessions) return lastNullHostIndex;
    const extra = Object.values(knownSessions);
    const nextTag = computeEntityIndexTag(null, extra);
    if (lastNullHostIndex.tag === nextTag) {
      lastNullHostKnown = knownSessions;
      return lastNullHostIndex;
    }
    const built = buildRamulusEntityIndex(null, extra, nextTag);
    lastNullHostKnown = knownSessions;
    lastNullHostIndex = built;
    return built;
  }

  let byHist = stateIndexCache.get(state);
  if (byHist) {
    const hit = byHist.get(knownSessions);
    if (hit) return hit;
  } else {
    byHist = new WeakMap();
    stateIndexCache.set(state, byHist);
  }

  // O(1) fast path: non-entity HostState fields changed (changesByWorkspace, notifications, hostSources, etc.)
  if (lastIndexSnapshot && entitySlicesMatch(lastIndexSnapshot, state, knownSessions)) {
    byHist.set(knownSessions, lastIndexSnapshot.index);
    return lastIndexSnapshot.index;
  }

  const extra = Object.values(knownSessions);
  const extraArg = extra.length > 0 ? extra : undefined;
  // O(N) lightweight fingerprint check BEFORE allocating 20 Maps: volatile fields like agent.usage / updatedAt / unread
  // keep the exact same tag and reuse the previous RamulusEntityIndex object reference.
  const nextTag = computeEntityIndexTag(state, extraArg);
  if (lastIndexSnapshot && lastIndexSnapshot.index.tag === nextTag) {
    const reused = lastIndexSnapshot.index;
    byHist.set(knownSessions, reused);
    rememberLastSnapshot(state, knownSessions, reused);
    return reused;
  }

  const built = buildRamulusEntityIndex(state, extraArg, nextTag);
  byHist.set(knownSessions, built);
  rememberLastSnapshot(state, knownSessions, built);
  return built;
}

const noopUnsub = () => {};

/**
 * Granularly subscribes to the structural `HostStore` tree and History's cached session summaries,
 * returning a referentially stable `RamulusEntityIndex` that ignores unrelated runtime updates
 * (`changesByWorkspace`, `turn.usage.updated`, `notifications`, etc.) and pauses while hidden.
 */
export function useOptionalRamulusEntityIndex(): RamulusEntityIndex {
  const store = useContext(HostContext);
  const hidden = useTabHidden();
  const frozenRef = useRef<RamulusEntityIndex | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (hidden) return noopUnsub;
      const unsubs: Array<() => void> = [];
      if (
        store &&
        typeof store.getState === "function" &&
        typeof (store.subscribeTree ?? store.subscribe) === "function"
      ) {
        unsubs.push((store.subscribeTree ?? store.subscribe)(listener));
      }
      let prevKnown = useHistoryUi.getState().knownSessions;
      unsubs.push(
        useHistoryUi.subscribe((s) => {
          if (s.knownSessions !== prevKnown) {
            prevKnown = s.knownSessions;
            listener();
          }
        }),
      );
      return () => {
        for (const u of unsubs) u();
      };
    },
    [hidden, store],
  );

  const getSnapshot = useCallback(() => {
    if (hidden && frozenRef.current !== null) return frozenRef.current;
    const hostState = store && typeof store.getState === "function" ? store.getState() : null;
    const knownSessions = useHistoryUi.getState().knownSessions;
    const next = getCachedIndexForHostState(hostState, knownSessions);
    frozenRef.current = next;
    return next;
  }, [hidden, store]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Scoped entity-index hook for Markdown / Document renderers.
 * - Subscribes to ZERO stores when `explicitEntityIndex` is supplied or the text has zero entity/URI candidates.
 * - Pauses subscriptions when inside a hidden keep-alive tab.
 * - When subscribed, re-renders ONLY if one of the entities actually referenced in `textOrCandidates` changed.
 */
export function useScopedRamulusEntityIndex(
  textOrCandidates: string | readonly string[] | null | undefined,
  explicitEntityIndex?: RamulusEntityIndex | null,
): RamulusEntityIndex {
  const store = useContext(HostContext);
  const hidden = useTabHidden();
  const incrementalScanRef = useRef<{
    source: string;
    candidates: readonly string[];
    seen: Set<string>;
  } | null>(null);
  const candidates = useMemo(() => {
    if (explicitEntityIndex !== undefined) {
      incrementalScanRef.current = null;
      return EMPTY_CANDIDATES;
    }
    if (typeof textOrCandidates !== "string") {
      incrementalScanRef.current = null;
      return textOrCandidates ?? EMPTY_CANDIDATES;
    }
    const prev = incrementalScanRef.current;
    // Incremental O(1)-per-frame candidate scan during streaming appends: only scan the new tail
    // plus a 360-char overlap (> 320-char max candidate length) and keep the array reference stable
    // when no new entity candidates appear.
    if (prev && textOrCandidates.length >= prev.source.length && textOrCandidates.startsWith(prev.source)) {
      if (textOrCandidates.length === prev.source.length) return prev.candidates;
      const overlapStart = Math.max(0, prev.source.length - 360);
      const tailCandidates = extractRamulusEntityCandidates(textOrCandidates.slice(overlapStart));
      let added = false;
      for (let i = 0; i < tailCandidates.length; i++) {
        const c = tailCandidates[i] as string;
        if (!prev.seen.has(c)) {
          prev.seen.add(c);
          added = true;
        }
      }
      prev.source = textOrCandidates;
      if (added) {
        prev.candidates = [...prev.seen];
      }
      return prev.candidates;
    }
    const fresh = extractRamulusEntityCandidates(textOrCandidates);
    incrementalScanRef.current = {
      source: textOrCandidates,
      candidates: fresh,
      seen: new Set(fresh),
    };
    return fresh;
  }, [explicitEntityIndex, textOrCandidates]);
  const active = explicitEntityIndex === undefined && candidates.length > 0;
  const cacheRef = useRef<{
    store: typeof store;
    candidates: readonly string[];
    fullIndex: RamulusEntityIndex | null;
    scopedSig: string;
    result: RamulusEntityIndex;
  } | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!active || hidden) return noopUnsub;
      const unsubs: Array<() => void> = [];
      if (
        store &&
        typeof store.getState === "function" &&
        typeof (store.subscribeTree ?? store.subscribe) === "function"
      ) {
        unsubs.push((store.subscribeTree ?? store.subscribe)(listener));
      }
      let prevKnown = useHistoryUi.getState().knownSessions;
      unsubs.push(
        useHistoryUi.subscribe((s) => {
          if (s.knownSessions !== prevKnown) {
            prevKnown = s.knownSessions;
            listener();
          }
        }),
      );
      return () => {
        for (const u of unsubs) u();
      };
    },
    [active, hidden, store],
  );

  const getSnapshot = useCallback(() => {
    if (explicitEntityIndex !== undefined) {
      return explicitEntityIndex ?? EMPTY_ENTITY_INDEX;
    }
    if (candidates.length === 0) {
      return EMPTY_ENTITY_INDEX;
    }
    const prev = cacheRef.current;
    if (hidden && prev && prev.store === store && prev.candidates === candidates) {
      return prev.result;
    }
    const hostState = store && typeof store.getState === "function" ? store.getState() : null;
    const knownSessions = useHistoryUi.getState().knownSessions;
    const fullIndex = getCachedIndexForHostState(hostState, knownSessions);
    if (prev && prev.store === store && prev.candidates === candidates && prev.fullIndex === fullIndex) {
      return prev.result;
    }
    const scopedSig = computeScopedEntitySignature(candidates, fullIndex);
    if (!scopedSig) {
      cacheRef.current = { store, candidates, fullIndex, scopedSig: "", result: EMPTY_ENTITY_INDEX };
      return EMPTY_ENTITY_INDEX;
    }
    if (prev && prev.store === store && prev.candidates === candidates && prev.scopedSig === scopedSig) {
      prev.fullIndex = fullIndex;
      return prev.result;
    }
    const result: RamulusEntityIndex = { ...fullIndex, tag: scopedSig };
    cacheRef.current = { store, candidates, fullIndex, scopedSig, result };
    return result;
  }, [candidates, explicitEntityIndex, hidden, store]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const DEFAULT_EXECUTOR_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
  antigravity: "Antigravity",
  pi: "Pi",
  builtin: "Ramulus",
};

function executorDisplayName(index: RamulusEntityIndex, executor: string): string {
  const unscoped = unscopeIdentifier(executor);
  const lower = unscoped.toLowerCase();
  const mapped =
    index.executorNames.get(executor) ??
    index.executorNames.get(executor.toLowerCase()) ??
    index.executorNames.get(unscoped) ??
    index.executorNames.get(lower) ??
    DEFAULT_EXECUTOR_DISPLAY_NAMES[lower];
  if (mapped) return mapped;
  if (unscoped.startsWith("custom:")) return unscoped.slice("custom:".length);
  return unscoped;
}

function pickLabel(explicitLabel: string | undefined, resolvedTitle: string | undefined, fallbackId: string): string {
  const cleanExplicit = explicitLabel?.trim();
  if (
    cleanExplicit &&
    cleanExplicit !== fallbackId &&
    cleanExplicit !== unscopeIdentifier(fallbackId) &&
    !/^ramulus:\/\//i.test(cleanExplicit) &&
    !/^(?:native|ramulus):/i.test(cleanExplicit)
  ) {
    return cleanExplicit;
  }
  if (resolvedTitle?.trim()) return resolvedTitle.trim();
  return shortenIdentifier(fallbackId);
}

/** Resolves any typed `RamulusUriTarget` into rich display metadata using the live `HostStore` index. */
export function resolveRamulusUriTarget(
  target: RamulusUriTarget,
  index: RamulusEntityIndex,
  explicitLabel?: string,
): ResolvedRamulusEntity {
  const canonicalUri = formatRamulusUri(target);

  switch (target.kind) {
    case "agent": {
      const agent =
        (target.hostId ? index.agents.get(`${target.hostId}~${encodeURIComponent(target.agentId)}`) : undefined) ??
        index.agents.get(target.agentId) ??
        index.agents.get(unscopeIdentifier(target.agentId));
      const ws = agent ? index.workspaces.get(agent.workspaceId) : undefined;
      const exec = agent ? executorDisplayName(index, agent.executor) : undefined;
      const label = pickLabel(explicitLabel, agent?.title, target.agentId);
      const rawId = unscopeIdentifier(agent?.id ?? target.agentId);
      const tooltipParts = [
        agent?.title ?? label,
        exec,
        ws?.branch ? `${ws.name} (${ws.branch})` : ws?.name,
        rawId,
      ].filter(Boolean);
      return {
        kind: "agent",
        icon: "agent",
        label,
        ...(exec ? { badge: exec } : {}),
        tooltip: tooltipParts.join(" · "),
        uri: agent ? formatRamulusUri({ kind: "agent", agentId: agent.id }) : canonicalUri,
        rawId,
        ...(agent ? { statusTone: agentTone(agent), executor: agent.executor } : {}),
        found: Boolean(agent),
        target: agent ? { kind: "agent", agentId: agent.id, ...(target.turn ? { turn: target.turn } : {}) } : target,
      };
    }

    case "session": {
      const sess = target.session;
      if (sess.kind === "ramulus") {
        const resolvedAgent = resolveRamulusUriTarget(
          { kind: "agent", agentId: sess.agentId, ...(sess.hostId ? { hostId: sess.hostId } : {}) },
          index,
          explicitLabel,
        );
        return {
          ...resolvedAgent,
          kind: resolvedAgent.found ? "agent" : "session",
          icon: resolvedAgent.found ? "agent" : "session",
          uri: resolvedAgent.found ? resolvedAgent.uri : formatRamulusSessionUri(sess.agentId, sess.hostId),
        };
      }

      // Native Session ID: Managed Agent/Pet -> Cached History Native Session -> Calm Fallback
      const key = `${sess.executor.toLowerCase()}:${sess.nativeId}`;
      const managed = index.nativeByKey.get(key) ?? index.nativeByBareId.get(sess.nativeId);
      const execName = executorDisplayName(index, sess.executor);

      if (managed?.ownerKind === "agent" && managed.agent) {
        const agent = managed.agent;
        const label = pickLabel(explicitLabel, agent.title, sess.nativeId);
        const badge = managed.isPrior ? `${execName} · prior` : execName;
        const tooltip = [
          agent.title,
          managed.isPrior
            ? `${execName} prior native session (${sess.nativeId})`
            : managed.isSubagent
              ? `${execName} native subagent (${sess.nativeId})`
              : `${execName} native session (${sess.nativeId})`,
          unscopeIdentifier(agent.id),
        ].join(" · ");
        return {
          kind: "agent",
          icon: "agent",
          label,
          badge,
          tooltip,
          uri: formatRamulusUri({ kind: "agent", agentId: agent.id }),
          rawId: sess.nativeId,
          statusTone: agentTone(agent),
          executor: sess.executor,
          found: true,
          target: { kind: "agent", agentId: agent.id },
          isPriorNativeSession: managed.isPrior,
        };
      }

      if (managed?.ownerKind === "pet" && managed.pet) {
        const pet = managed.pet;
        const label = pickLabel(explicitLabel, pet.name, sess.nativeId);
        return {
          kind: "pet",
          icon: "pet",
          label,
          badge: execName,
          tooltip: `${pet.name} · ${execName} native session (${sess.nativeId})`,
          uri: formatRamulusUri({ kind: "pet", hostId: pet.hostId, petId: pet.petId }),
          rawId: sess.nativeId,
          executor: sess.executor,
          found: true,
          target: { kind: "pet", hostId: pet.hostId, petId: pet.petId },
        };
      }

      const hist = index.historyByNativeKey.get(key);
      const uri = formatNativeSessionUri(sess.executor, sess.nativeId, sess.hostId);
      const label = pickLabel(explicitLabel, hist?.title, sess.nativeId);
      return {
        kind: "session",
        icon: "session",
        label,
        badge: execName,
        tooltip: [hist?.title, `${execName} native session`, sess.nativeId, sess.hostId].filter(Boolean).join(" · "),
        uri,
        rawId: sess.nativeId,
        executor: sess.executor,
        found: Boolean(hist),
        target: { kind: "session", session: sess },
        isNativeOnly: true,
      };
    }

    case "workspace": {
      const ws =
        index.workspaces.get(target.workspaceId) ?? index.workspaces.get(unscopeIdentifier(target.workspaceId));
      const wsLabel = ws ? (ws.branch ? `${ws.name} (${ws.branch})` : ws.name) : undefined;
      const label = pickLabel(explicitLabel, wsLabel, target.workspaceId);
      const rawId = unscopeIdentifier(ws?.id ?? target.workspaceId);
      return {
        kind: "workspace",
        icon: "worktree",
        label,
        ...(ws?.branch && !label.includes(ws.branch) ? { badge: ws.branch } : {}),
        tooltip: [wsLabel ?? label, ws?.path, rawId].filter(Boolean).join(" · "),
        uri: ws ? formatRamulusUri({ kind: "workspace", workspaceId: ws.id }) : canonicalUri,
        rawId,
        found: Boolean(ws),
        target: ws ? { kind: "workspace", workspaceId: ws.id } : target,
      };
    }

    case "project": {
      const proj = index.projects.get(target.projectId) ?? index.projects.get(unscopeIdentifier(target.projectId));
      const label = pickLabel(explicitLabel, proj?.name, target.projectId);
      const rawId = unscopeIdentifier(proj?.id ?? target.projectId);
      return {
        kind: "project",
        icon: "project",
        label,
        tooltip: [proj?.name ?? label, rawId].filter(Boolean).join(" · "),
        uri: proj ? formatRamulusUri({ kind: "project", projectId: proj.id }) : canonicalUri,
        rawId,
        found: Boolean(proj),
        target: proj ? { kind: "project", projectId: proj.id } : target,
      };
    }

    case "coordination": {
      const coord =
        index.coordinations.get(target.coordinationId) ??
        index.coordinations.get(unscopeIdentifier(target.coordinationId));
      const label = pickLabel(explicitLabel, coord?.title, target.coordinationId);
      const rawId = unscopeIdentifier(coord?.coordinationId ?? target.coordinationId);
      return {
        kind: "coordination",
        icon: "coordination",
        label,
        ...(coord ? { badge: `${coord.count}`, statusTone: coord.running > 0 ? "run" : "ok" } : {}),
        tooltip: [coord?.title ?? label, `Coordination ${rawId}`].join(" · "),
        uri: coord ? formatRamulusUri({ kind: "coordination", coordinationId: coord.coordinationId }) : canonicalUri,
        rawId,
        found: Boolean(coord),
        target: coord ? { kind: "coordination", coordinationId: coord.coordinationId } : target,
      };
    }

    case "assignment": {
      const asgn =
        index.assignments.get(target.assignmentId) ?? index.assignments.get(unscopeIdentifier(target.assignmentId));
      const label = pickLabel(explicitLabel, asgn?.title, target.assignmentId);
      const rawId = unscopeIdentifier(asgn?.id ?? target.assignmentId);
      return {
        kind: "assignment",
        icon: "assignment",
        label,
        ...(asgn?.profile ? { badge: asgn.profile } : {}),
        tooltip: [asgn?.title ?? label, asgn?.status, rawId].filter(Boolean).join(" · "),
        uri: asgn
          ? formatRamulusUri({ kind: "assignment", assignmentId: asgn.id, coordinationId: asgn.coordinationId })
          : canonicalUri,
        rawId,
        ...(asgn ? { statusTone: assignmentTone(asgn.status), executor: asgn.executor } : {}),
        found: Boolean(asgn),
        target: asgn ? { kind: "assignment", assignmentId: asgn.id, coordinationId: asgn.coordinationId } : target,
      };
    }

    case "report": {
      const rep = index.reports.get(target.reportId) ?? index.reports.get(unscopeIdentifier(target.reportId));
      const summaryLine = rep?.summary.split(/\r?\n/)[0]?.trim().slice(0, 48);
      const label = pickLabel(explicitLabel, summaryLine, target.reportId);
      const rawId = unscopeIdentifier(rep?.id ?? target.reportId);
      return {
        kind: "report",
        icon: "report",
        label,
        ...(rep ? { badge: rep.status, statusTone: reportTone(rep.status) } : {}),
        tooltip: [summaryLine ?? label, rep?.status, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(rep),
        target: rep
          ? { kind: "report", reportId: rep.id, ...(rep.assignmentId ? { assignmentId: rep.assignmentId } : {}) }
          : target,
      };
    }

    case "question": {
      const xq =
        index.crossQuestions.get(target.questionId) ?? index.crossQuestions.get(unscopeIdentifier(target.questionId));
      const qLine = xq?.question.split(/\r?\n/)[0]?.trim().slice(0, 48);
      const label = pickLabel(explicitLabel, qLine, target.questionId);
      const rawId = unscopeIdentifier(xq?.id ?? target.questionId);
      return {
        kind: "question",
        icon: "question",
        label,
        ...(xq ? { statusTone: xq.status === "open" ? "att" : xq.status === "answered" ? "ok" : "muted" } : {}),
        tooltip: [qLine ?? label, xq?.status, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(xq),
        target,
      };
    }

    case "worktree_op": {
      const op =
        index.worktreeOps.get(target.operationId) ?? index.worktreeOps.get(unscopeIdentifier(target.operationId));
      const title = op ? `${op.kind}${op.branch ? ` · ${op.branch}` : ""}` : undefined;
      const label = pickLabel(explicitLabel, title, target.operationId);
      const rawId = unscopeIdentifier(op?.id ?? target.operationId);
      return {
        kind: "worktree_op",
        icon: "worktree",
        label,
        ...(op ? { statusTone: op.status === "completed" ? "ok" : op.status === "failed" ? "err" : "att" } : {}),
        tooltip: [title ?? label, op?.status, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(op),
        target,
      };
    }

    case "pet": {
      const pet = index.pets.get(target.petId) ?? index.pets.get(unscopeIdentifier(target.petId));
      const label = pickLabel(explicitLabel, pet?.name, target.petId || "Pet");
      const rawId = unscopeIdentifier(pet?.petId ?? target.petId);
      return {
        kind: "pet",
        icon: "pet",
        label,
        tooltip: [pet?.name ?? label, rawId].filter(Boolean).join(" · "),
        uri: pet ? formatRamulusUri({ kind: "pet", hostId: pet.hostId, petId: pet.petId }) : canonicalUri,
        rawId,
        found: Boolean(pet),
        target: pet ? { kind: "pet", hostId: pet.hostId, petId: pet.petId } : target,
      };
    }

    case "matter": {
      const mat = index.petMatters.get(target.slugOrId) ?? index.petMatters.get(unscopeIdentifier(target.slugOrId));
      const label = pickLabel(explicitLabel, mat?.title, target.slugOrId);
      const rawId = mat?.slug ?? target.slugOrId;
      return {
        kind: "matter",
        icon: "matter",
        label,
        ...(mat
          ? {
              statusTone:
                mat.status === "active"
                  ? "run"
                  : mat.status === "resolved"
                    ? "ok"
                    : mat.status === "blocked"
                      ? "att"
                      : "muted",
            }
          : {}),
        tooltip: [mat?.title ?? label, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(mat),
        target,
      };
    }

    case "spec": {
      const sc = target.changeId
        ? (index.specChanges.get(target.changeId) ?? index.specChanges.get(unscopeIdentifier(target.changeId)))
        : undefined;
      const ks = target.sourceId
        ? (index.knowledgeSources.get(target.sourceId) ??
          index.knowledgeSources.get(unscopeIdentifier(target.sourceId)))
        : undefined;
      const fallback = target.relPath || sc?.title || ks?.label || target.changeId || target.sourceId || "Spec";
      const label = pickLabel(explicitLabel, sc?.title ?? target.relPath ?? ks?.label, fallback);
      const rawId = target.relPath ?? target.changeId ?? target.sourceId ?? "spec";
      return {
        kind: "spec",
        icon: "spec",
        label,
        tooltip: [sc?.title, target.relPath, ks?.label, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(sc || ks || target.relPath),
        target,
      };
    }

    case "plan": {
      const sched = target.scheduleId
        ? (index.schedules.get(target.scheduleId) ?? index.schedules.get(unscopeIdentifier(target.scheduleId)))
        : undefined;
      const label = pickLabel(explicitLabel, sched?.title, target.scheduleId ?? "Plans");
      const rawId = unscopeIdentifier(sched?.id ?? target.scheduleId ?? "plans");
      return {
        kind: "plan",
        icon: "plan",
        label,
        ...(sched ? { statusTone: sched.enabled ? "ok" : "muted" } : {}),
        tooltip: [sched?.title ?? label, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(sched),
        target,
      };
    }

    case "run": {
      const run = index.runs.get(target.runId) ?? index.runs.get(unscopeIdentifier(target.runId));
      const sched = run?.scheduleId
        ? (index.schedules.get(run.scheduleId) ?? index.schedules.get(unscopeIdentifier(run.scheduleId)))
        : undefined;
      const label = pickLabel(
        explicitLabel,
        sched ? `${sched.title} · ${shortenIdentifier(run?.id ?? target.runId, 10)}` : undefined,
        shortenIdentifier(target.runId, 12),
      );
      const rawId = unscopeIdentifier(run?.id ?? target.runId);
      const statusTone: EntityStatusTone | undefined = run
        ? run.status === "running"
          ? "run"
          : run.status === "completed"
            ? "ok"
            : run.status === "failed"
              ? "err"
              : "muted"
        : undefined;
      return {
        kind: "run",
        icon: "plan",
        label,
        ...(run ? { badge: run.status } : {}),
        ...(statusTone ? { statusTone } : {}),
        tooltip: [sched?.title, run?.status, `Run ${rawId}`].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(run),
        target,
      };
    }

    case "computer": {
      const cs =
        index.computerSessions.get(target.sessionId) ?? index.computerSessions.get(unscopeIdentifier(target.sessionId));
      const csLabel = cs?.customTitle || cs?.target.label || cs?.target.appName || undefined;
      const label = pickLabel(explicitLabel, csLabel, target.sessionId);
      const rawId = unscopeIdentifier(cs?.id ?? target.sessionId);
      return {
        kind: "computer",
        icon: "computer",
        label,
        ...(cs ? { statusTone: computerTone(cs.state) } : {}),
        tooltip: [csLabel ?? label, cs?.state, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(cs),
        target,
      };
    }

    case "terminal": {
      const tm = index.terminals.get(target.terminalId) ?? index.terminals.get(unscopeIdentifier(target.terminalId));
      const tmLabel = tm?.customTitle || tm?.oscTitle || tm?.title || undefined;
      const label = pickLabel(explicitLabel, tmLabel, target.terminalId);
      const rawId = unscopeIdentifier(tm?.id ?? target.terminalId);
      const statusTone: EntityStatusTone | undefined = tm
        ? tm.running
          ? "run"
          : tm.exitCode && tm.exitCode !== 0
            ? "err"
            : "muted"
        : undefined;
      return {
        kind: "terminal",
        icon: "terminal",
        label,
        ...(statusTone ? { statusTone } : {}),
        tooltip: [tmLabel ?? label, tm ? (tm.running ? "running" : `exit=${tm.exitCode}`) : null, rawId]
          .filter(Boolean)
          .join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(tm),
        target,
      };
    }

    case "browser": {
      const br =
        index.browserSessions.get(target.sessionId) ?? index.browserSessions.get(unscopeIdentifier(target.sessionId));
      const brLabel = br?.customTitle || br?.title || br?.url || undefined;
      const label = pickLabel(explicitLabel, brLabel, target.sessionId);
      const rawId = unscopeIdentifier(br?.id ?? target.sessionId);
      const statusTone: EntityStatusTone | undefined = br
        ? br.state === "handoff_waiting"
          ? "att"
          : br.state === "agent_acting"
            ? "run"
            : br.state === "error"
              ? "err"
              : br.state === "hibernated" || br.state === "idle"
                ? "muted"
                : "ok"
        : undefined;
      return {
        kind: "browser",
        icon: "browser",
        label,
        ...(statusTone ? { statusTone } : {}),
        tooltip: [brLabel ?? label, br?.url, br?.state, rawId].filter(Boolean).join(" · "),
        uri: canonicalUri,
        rawId,
        found: Boolean(br),
        target,
      };
    }

    case "artifact": {
      const name = target.target.split("/").pop() || target.target;
      const label = pickLabel(explicitLabel, name, target.target);
      return {
        kind: "artifact",
        icon: "artifact",
        label,
        tooltip: `Artifact · ${target.target}`,
        uri: canonicalUri,
        rawId: target.target,
        found: true,
        target,
      };
    }

    case "file": {
      const name = target.path.split("/").pop() || target.path;
      const loc = target.line ? `${name}:${target.line}${target.endLine ? `-${target.endLine}` : ""}` : name;
      const label = pickLabel(explicitLabel, loc, target.path);
      return {
        kind: "file",
        icon: "file",
        label,
        tooltip: target.line ? `${target.path}:${target.line}` : target.path,
        uri: canonicalUri,
        rawId: target.path,
        found: true,
        target,
      };
    }

    case "diff": {
      const name = target.path ? target.path.split("/").pop() || target.path : "Changes";
      const label = pickLabel(explicitLabel, name, target.path ?? target.workspaceId);
      return {
        kind: "diff",
        icon: "diff",
        label,
        tooltip: target.path ? `Diff · ${target.path}` : `Diff · ${target.workspaceId}`,
        uri: canonicalUri,
        rawId: target.path ?? target.workspaceId,
        found: true,
        target,
      };
    }

    case "host": {
      return {
        kind: "host",
        icon: "host",
        label: pickLabel(explicitLabel, target.hostId, target.hostId),
        tooltip: `Host · ${target.hostId}`,
        uri: canonicalUri,
        rawId: target.hostId,
        found: true,
        target,
      };
    }

    case "pair":
    case "invite":
    case "share": {
      return {
        kind: "host",
        icon: "host",
        label: explicitLabel?.trim() || "Ramulus Link",
        tooltip: canonicalUri,
        uri: canonicalUri,
        rawId: canonicalUri,
        found: true,
        target,
      };
    }
  }
}

function classifiedToTarget(kind: RamulusEntityKind, fullId: string): RamulusUriTarget | null {
  switch (kind) {
    case "agent":
      return { kind: "agent", agentId: fullId };
    case "workspace":
      return { kind: "workspace", workspaceId: fullId };
    case "project":
      return { kind: "project", projectId: fullId };
    case "coordination":
      return { kind: "coordination", coordinationId: fullId };
    case "assignment":
      return { kind: "assignment", assignmentId: fullId };
    case "report":
      return { kind: "report", reportId: fullId };
    case "question":
      return { kind: "question", questionId: fullId };
    case "worktree_op":
      return { kind: "worktree_op", operationId: fullId };
    case "pet":
      return { kind: "pet", petId: fullId };
    case "matter":
      return { kind: "matter", slugOrId: fullId };
    case "spec":
      return fullId.startsWith("ks-") ? { kind: "spec", sourceId: fullId } : { kind: "spec", changeId: fullId };
    case "plan":
      return { kind: "plan", scheduleId: fullId };
    case "run":
      return { kind: "run", runId: fullId };
    case "computer":
      return { kind: "computer", sessionId: fullId };
    case "terminal":
      return { kind: "terminal", terminalId: fullId };
    case "browser":
      return { kind: "browser", sessionId: fullId };
    default:
      return null;
  }
}

/**
 * Resolves an inline code token or bare identifier (such as `` `a-k6jpms0ccypm` ``, `` `native:claude:sess-42` ``,
 * `` `ramulus://agent/a-1` ``, `` `@a-1` ``, or a HostStore-verified bare native session UUID).
 * Guarantees zero false positives on ordinary text and unrelated UUIDs.
 */
export function resolveInlineRamulusIdentifier(
  rawText: string,
  index: RamulusEntityIndex,
): ResolvedRamulusEntity | null {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length < 3 || trimmed.length > 320 || /[\r\n\t\s]/.test(trimmed)) return null;

  // 1. Explicit `ramulus://...`, `artifact:...`
  const uriTarget = parseRamulusUri(trimmed);
  if (uriTarget) {
    return resolveRamulusUriTarget(uriTarget, index);
  }

  // 2. Explicit session keys (`ramulus:<id>`, `native:...`, `<knownExec>:<id>`, `custom:<slug>:<id>`)
  const parsedSession = parseSessionIdentifier(trimmed, {
    knownExecutors: index.knownExecutors,
    allowBareAgentId: false,
    allowUnknownExecutorPrefix: false,
  });
  if (parsedSession) {
    return resolveRamulusUriTarget({ kind: "session", session: parsedSession }, index);
  }

  // 3. Optional leading `@` mention or bare prefixed Ramulus entity ID — MUST match live HostStore!
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  const classified = classifyPrefixedEntityId(withoutAt);
  if (classified) {
    const target = classifiedToTarget(classified.kind, withoutAt);
    if (target) {
      const resolved = resolveRamulusUriTarget(target, index);
      if (resolved.found) return resolved;
    }
  }

  // 4. Bare Native Session ID (e.g. UUID / `thread_*` / `ses_*`) — STRICTLY exact match against live HostStore!
  const managedNative = index.nativeByBareId.get(withoutAt);
  if (managedNative) {
    return resolveRamulusUriTarget(
      {
        kind: "session",
        session: {
          kind: "native",
          executor: managedNative.executor,
          nativeId: managedNative.nativeId,
        },
      },
      index,
    );
  }

  return null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/**
 * Serializes a `ResolvedRamulusEntity` into an accessible, streaming-safe `.inline-material` capsule `<a>` tag
 * matching Ramulus's generous-radius visual language.
 */
export function buildEntityChipHtml(
  resolved: ResolvedRamulusEntity,
  iconSvgHtml: string,
  opts?: { rawHref?: string | undefined },
): string {
  const href = opts?.rawHref ?? resolved.uri;
  const statusDot = resolved.statusTone
    ? `<span class="im-status-dot" data-tone="${escapeHtml(resolved.statusTone)}" aria-hidden="true"></span>`
    : "";
  const badgeHtml = resolved.badge ? `<span class="im-badge">${escapeHtml(resolved.badge)}</span>` : "";
  const kindCls = resolved.kind === "workspace" || resolved.kind === "worktree_op" ? "worktree" : resolved.kind;
  const execLogo =
    resolved.executor && (resolved.kind === "agent" || resolved.kind === "session")
      ? agentLogo(resolved.executor)
      : null;
  const renderedIcon = execLogo
    ? `<img class="im-exec-img${execLogo.mono ? " is-mono" : ""}" src="${escapeHtml(execLogo.src)}" alt="" draggable="false" />`
    : iconSvgHtml;
  const classes = [
    "inline-material",
    "is-entity",
    `is-${escapeHtml(kindCls)}`,
    "has-ico",
    execLogo ? "has-exec-logo" : "",
    resolved.found ? "is-live" : "is-unresolved",
    resolved.isNativeOnly ? "is-native-session" : "",
    resolved.isPriorNativeSession ? "is-prior-session" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `<a href="#" class="${classes}" data-ramulus-href="${escapeHtml(href)}" data-ramulus-kind="${escapeHtml(resolved.kind)}" data-ramulus-id="${escapeHtml(resolved.rawId)}" title="${escapeHtml(resolved.tooltip)}"><span class="im-ico" aria-hidden="true">${renderedIcon}${statusDot}</span><span class="im-lbl">${escapeHtml(resolved.label)}</span>${badgeHtml}</a>`;
}
