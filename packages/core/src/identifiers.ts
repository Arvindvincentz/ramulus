// Unified Ramulus identifier, Native Session ID, `ramulus://` URI, block directive,
// protocol envelope, and single-source markup degradation rules.
// Pure rules only — no Host, SQLite, transport, or UI dependencies.
// Spec: docs/en/architecture/identifiers-and-references.md

import type { CompanionMessageRef } from "./companion.ts";
import { inferGenuiTitleFromHtml, parseGenuiDirectiveLine, parseGenuiFenceHeader } from "./genui.ts";
import type { ContextRef } from "./orchestration.ts";

/** Built-in Ramulus executor IDs recognized across Host, CLI, Client SDK, and Workbench UI. */
export const KNOWN_EXECUTOR_IDS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "pi",
  "ramulus",
  "opencode",
  "gemini",
  "copilot",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
  "cline",
  "grok",
  "grok-build",
  "qoder",
  "goose",
  "omp",
  "deepseek-harness",
  "devin",
  "agy",
  "amp",
  "auggie",
  "qwen-code",
]);

/** Canonical entity kinds addressed by Ramulus IDs, URIs, and inline chips. */
export type RamulusEntityKind =
  | "agent"
  | "session"
  | "workspace"
  | "project"
  | "coordination"
  | "assignment"
  | "report"
  | "question"
  | "worktree_op"
  | "companion"
  | "matter"
  | "spec"
  | "plan"
  | "run"
  | "computer"
  | "browser"
  | "artifact"
  | "library"
  | "terminal"
  | "genui"
  | "file"
  | "diff"
  | "host";

// ── Multi-Host Scope & Display Shortening ──────────────────────────────────────

export interface ScopedIdentifierParts {
  /** Leading `<sourceKey>~` prefix or `""` when unscoped. */
  scope: string;
  /** Source key before `~`, or `null` when unscoped. */
  sourceKey: string | null;
  /** Unscoped, URI-decoded raw identifier. */
  rawId: string;
}

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Splits a multi-Host `<sourceKey>~<encodedId>` identifier cleanly without throwing. */
export function splitHostScope(id: string): ScopedIdentifierParts {
  const tilde = id.indexOf("~");
  if (tilde <= 0) {
    return { scope: "", sourceKey: null, rawId: id };
  }
  const sourceKey = id.slice(0, tilde);
  const raw = id.slice(tilde + 1);
  return {
    scope: `${sourceKey}~`,
    sourceKey,
    rawId: safeDecodeComponent(raw),
  };
}

/** Extracts the raw Host-local resource ID from a possibly multi-Host-scoped identifier. */
export function unscopeIdentifier(id: string): string {
  return splitHostScope(id).rawId;
}

/** Wraps a raw Host-local resource ID under a multi-Host `<sourceKey>~<encoded>` scope. */
export function scopeIdentifier(sourceKey: string, rawId: string): string {
  return `${sourceKey}~${encodeURIComponent(rawId)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Produces a concise, optically balanced short identifier for badges and secondary labels. */
export function shortenIdentifier(id: string, maxLen = 14): string {
  const raw = unscopeIdentifier(id).trim();
  if (!raw) return "";
  if (UUID_RE.test(raw)) {
    return maxLen <= 10 ? raw.slice(0, 8) : `${raw.slice(0, 8)}…${raw.slice(-4)}`;
  }
  if (raw.length <= maxLen) return raw;
  const keepTail = Math.min(4, Math.max(3, Math.floor((maxLen - 1) / 3)));
  const keepHead = Math.max(4, maxLen - keepTail - 1);
  return `${raw.slice(0, keepHead)}…${raw.slice(-keepTail)}`;
}

// ── Session Identifier Parsing (Ramulus + Native Session IDs) ──────────────────

export type ParsedSessionIdentifier =
  | {
      kind: "ramulus";
      agentId: string;
      hostId?: string | undefined;
      sourceScope?: string | undefined;
    }
  | {
      kind: "native";
      executor: string;
      nativeId: string;
      hostId?: string | undefined;
      sourceScope?: string | undefined;
    };

export interface ParseSessionIdentifierOptions {
  /** Owning Host ID used to disambiguate `native:<hostId>:<executor>:<nativeId>` on the Host side. */
  hostId?: string | undefined;
  /** Additional executor IDs (e.g. from Host catalog) beyond `KNOWN_EXECUTOR_IDS`. */
  knownExecutors?: ReadonlySet<string> | undefined;
  /** When true, accepts a bare `<agentId>` as `{ kind: "ramulus", agentId }` (used by CLI `history show`). */
  allowBareAgentId?: boolean | undefined;
  /** When true, accepts `<anyExecutor>:<nativeId>` even when `<anyExecutor>` is not in `KNOWN_EXECUTOR_IDS`. */
  allowUnknownExecutorPrefix?: boolean | undefined;
}

function isKnownExecutorName(name: string, extra?: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  if (KNOWN_EXECUTOR_IDS.has(lower)) return true;
  if (extra?.has(name) || extra?.has(lower)) return true;
  return false;
}

const VALID_EXECUTOR_SEGMENT_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
const FILE_LINE_SUFFIX_RE = /^\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:[?#].*)?$/;
const NON_SESSION_SCHEMES = new Set([
  "http",
  "https",
  "file",
  "mailto",
  "tel",
  "sms",
  "data",
  "javascript",
  "vbscript",
  "blob",
  "about",
  "ftp",
  "ftps",
  "ssh",
  "git",
  "vscode",
  "vscode-insiders",
  "cursor",
  "windsurf",
  "vscodium",
  "zed",
  "idea",
  "artifact",
  "ramulus-invite",
]);

function parseNativeColonBody(
  body: string,
  opts?: ParseSessionIdentifierOptions,
): { executor: string; nativeId: string; hostId?: string | undefined } | null {
  const parts = body.split(":");
  if (parts.length < 2) return null;
  const first = (parts[0] ?? "").trim();
  const second = (parts[1] ?? "").trim();
  const third = (parts[2] ?? "").trim();

  let hostId: string | undefined;
  let executor: string;
  let nativeId: string;

  if (opts?.hostId && first === opts.hostId && parts.length >= 3) {
    hostId = first;
    if (second.toLowerCase() === "custom" && parts.length >= 4) {
      executor = `custom:${third}`;
      nativeId = parts.slice(3).join(":").trim();
    } else {
      executor = second;
      nativeId = parts.slice(2).join(":").trim();
    }
  } else if (parts.length === 2) {
    executor = first;
    nativeId = second;
  } else if (first.toLowerCase() === "custom" && parts.length >= 3) {
    executor = `custom:${second}`;
    nativeId = parts.slice(2).join(":").trim();
  } else if (second.toLowerCase() === "custom" && parts.length >= 4) {
    hostId = first || undefined;
    executor = `custom:${third}`;
    nativeId = parts.slice(3).join(":").trim();
  } else if (isKnownExecutorName(first, opts?.knownExecutors) && !isKnownExecutorName(second, opts?.knownExecutors)) {
    executor = first;
    nativeId = parts.slice(1).join(":").trim();
  } else {
    hostId = first || undefined;
    executor = second;
    nativeId = parts.slice(2).join(":").trim();
  }

  if (!executor || !nativeId || executor === "custom:") return null;
  return {
    executor,
    nativeId,
    ...(hostId ? { hostId } : {}),
  };
}

/**
 * Parses Ramulus and external Native Session identifiers across all supported syntaxes:
 * - `ramulus://session/ramulus/<agentId>[?host=<hostId>]`
 * - `ramulus://session/native/<executor>/<encodedNativeId>[?host=<hostId>]`
 * - `ramulus:<agentId>` (including multi-Host `ramulus:<source>~<encoded>`)
 * - `native:<hostId>:<executor>:<nativeId>`, `native:<executor>:<nativeId>`, `native:<source>~<encoded>`
 * - `custom:<slug>:<nativeId>`
 * - `<executor>:<nativeId>` (restricted to known executors unless `allowUnknownExecutorPrefix` is set)
 * - `<agentId>` (only when `allowBareAgentId` is true)
 */
export function parseSessionIdentifier(
  raw: string,
  opts?: ParseSessionIdentifierOptions,
): ParsedSessionIdentifier | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n\t\0]/.test(trimmed)) return null;

  if (/^ramulus:\/\//i.test(trimmed)) {
    const uri = parseRamulusUri(trimmed);
    if (uri?.kind === "session") return uri.session;
    if (uri?.kind === "agent") {
      return {
        kind: "ramulus",
        agentId: uri.agentId,
        ...(uri.hostId ? { hostId: uri.hostId } : {}),
      };
    }
    return null;
  }

  if (trimmed.startsWith("ramulus:")) {
    const rest = trimmed.slice("ramulus:".length).trim();
    if (!rest || rest.startsWith("//")) return null;
    const scoped = splitHostScope(rest);
    if (!scoped.rawId) return null;
    return {
      kind: "ramulus",
      agentId: scoped.sourceKey ? rest : scoped.rawId,
      ...(scoped.sourceKey ? { sourceScope: scoped.sourceKey } : {}),
    };
  }

  if (trimmed.startsWith("native:")) {
    const rest = trimmed.slice("native:".length).trim();
    if (!rest) return null;
    const scoped = splitHostScope(rest);
    const parsed = parseNativeColonBody(scoped.rawId, opts);
    if (!parsed) return null;
    return {
      kind: "native",
      executor: parsed.executor,
      nativeId: parsed.nativeId,
      ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
      ...(scoped.sourceKey ? { sourceScope: scoped.sourceKey } : {}),
    };
  }

  if (trimmed.toLowerCase().startsWith("custom:")) {
    const parts = trimmed.split(":");
    if (parts.length < 3) return null;
    const slug = (parts[1] ?? "").trim();
    const nativeId = parts.slice(2).join(":").trim();
    if (!slug || !nativeId || !VALID_EXECUTOR_SEGMENT_RE.test(slug)) return null;
    return { kind: "native", executor: `custom:${slug}`, nativeId };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    if (colonIdx === 0 || trimmed.includes("://")) return null;
    const executor = trimmed.slice(0, colonIdx).trim();
    const nativeId = trimmed.slice(colonIdx + 1).trim();
    if (!executor || !nativeId) return null;
    if (NON_SESSION_SCHEMES.has(executor.toLowerCase())) return null;
    if (/^[a-zA-Z]$/.test(executor) && /^[\\/]/.test(nativeId)) return null;
    if (FILE_LINE_SUFFIX_RE.test(nativeId)) return null;
    if (!VALID_EXECUTOR_SEGMENT_RE.test(executor)) return null;
    if (!opts?.allowUnknownExecutorPrefix && !isKnownExecutorName(executor, opts?.knownExecutors)) {
      return null;
    }
    return { kind: "native", executor, nativeId };
  }

  if (opts?.allowBareAgentId) {
    return { kind: "ramulus", agentId: trimmed };
  }

  return null;
}

/** Formats a parsed session identifier into its canonical History key (`ramulus:...` or `native:...`). */
export function formatSessionKey(session: ParsedSessionIdentifier): string {
  if (session.kind === "ramulus") {
    return `ramulus:${session.agentId}`;
  }
  const core = session.hostId
    ? `${session.hostId}:${session.executor}:${session.nativeId}`
    : `${session.executor}:${session.nativeId}`;
  return session.sourceScope ? `native:${scopeIdentifier(session.sourceScope, core)}` : `native:${core}`;
}

/** Formats the canonical `ramulus://` URI for an external Native Session ID. */
export function formatNativeSessionUri(executor: string, nativeId: string, hostId?: string | null): string {
  const base = `ramulus://session/native/${encodeURIComponent(executor)}/${encodeURIComponent(nativeId)}`;
  return hostId ? `${base}?host=${encodeURIComponent(hostId)}` : base;
}

/** Formats the canonical `ramulus://` URI for a Ramulus session (`agentId`). */
export function formatRamulusSessionUri(agentId: string, hostId?: string | null): string {
  const base = `ramulus://session/ramulus/${encodeURIComponent(agentId)}`;
  return hostId ? `${base}?host=${encodeURIComponent(hostId)}` : base;
}

// ── Prefixed Ramulus Entity ID Classifier ──────────────────────────────────────

const ENTITY_PREFIX_MAP: readonly (readonly [string, RamulusEntityKind])[] = [
  ["asgn-", "assignment"],
  ["asg-", "assignment"],
  ["coord-", "coordination"],
  ["cord-", "coordination"],
  ["wtop-", "worktree_op"],
  ["cmsg-", "companion"],
  ["cturn-", "companion"],
  ["cart-", "artifact"],
  ["trig-", "companion"],
  ["companionfs_", "workspace"],
  ["specfs_", "workspace"],
  ["hostfs_", "workspace"],
  ["gen_", "genui"],
  ["companion-", "companion"],
  ["mat-", "matter"],
  ["rep-", "report"],
  ["spc-", "spec"],
  ["lib-", "library"],
  ["term-", "terminal"],
  ["br-", "browser"],
  ["ks-", "spec"],
  ["xq-", "question"],
  ["cs-", "computer"],
  ["cw-", "companion"],
  ["a-", "agent"],
  ["w-", "workspace"],
  ["p-", "project"],
  ["s-", "plan"],
  ["r-", "run"],
];

/** All canonical prefixed Ramulus entity ID prefixes (longest-first). */
export const ENTITY_ID_PREFIXES: readonly string[] = ENTITY_PREFIX_MAP.map(([prefix]) => prefix);

const ENTITY_SUFFIX_RE = /^[a-z0-9][a-z0-9._-]{0,96}$/i;

export interface ClassifiedPrefixedId {
  kind: RamulusEntityKind;
  rawId: string;
  sourceScope: string | null;
}

/**
 * Classifies a prefixed Ramulus entity ID (e.g. `a-k6jpms0ccypm`, `tablet~w-main`, `asgn-7z8x9c0v1b2n`).
 * Callers rendering prose/code MUST verify bare matches against live HostStore state to avoid false positives.
 */
export function classifyPrefixedEntityId(raw: string): ClassifiedPrefixedId | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 3 || trimmed.length > 160 || /\s/.test(trimmed)) return null;
  const { sourceKey, rawId } = splitHostScope(trimmed);
  for (const [prefix, kind] of ENTITY_PREFIX_MAP) {
    if (!rawId.startsWith(prefix)) continue;
    const suffix = rawId.slice(prefix.length);
    if (!suffix || !ENTITY_SUFFIX_RE.test(suffix)) return null;
    return { kind, rawId, sourceScope: sourceKey };
  }
  return null;
}

// ── Unified `ramulus://` URI Scheme Parser & Formatter ─────────────────────────

export type RamulusUriTarget =
  | { kind: "agent"; agentId: string; hostId?: string | undefined; turn?: number | undefined }
  | { kind: "session"; session: ParsedSessionIdentifier }
  | { kind: "workspace"; workspaceId: string; hostId?: string | undefined }
  | { kind: "project"; projectId: string; hostId?: string | undefined }
  | { kind: "coordination"; coordinationId: string; hostId?: string | undefined }
  | { kind: "assignment"; assignmentId: string; coordinationId?: string | undefined; hostId?: string | undefined }
  | { kind: "report"; reportId: string; assignmentId?: string | undefined; hostId?: string | undefined }
  | { kind: "question"; questionId: string; hostId?: string | undefined }
  | { kind: "worktree_op"; operationId: string; hostId?: string | undefined }
  | { kind: "companion"; companionId: string; hostId?: string | undefined }
  | { kind: "matter"; slugOrId: string; companionId?: string | undefined; hostId?: string | undefined }
  | { kind: "spec"; specId?: string | undefined; relPath?: string | undefined }
  | { kind: "plan"; scheduleId?: string | undefined; hostId?: string | undefined }
  | { kind: "run"; runId: string; scheduleId?: string | undefined; hostId?: string | undefined }
  | { kind: "computer"; sessionId: string; hostId?: string | undefined }
  | { kind: "browser"; sessionId: string; hostId?: string | undefined }
  | { kind: "terminal"; terminalId: string; workspaceId?: string | undefined; hostId?: string | undefined }
  | { kind: "artifact"; target: string; companionId?: string | undefined }
  | {
      kind: "file";
      workspaceId?: string | undefined;
      path: string;
      line?: number | undefined;
      endLine?: number | undefined;
      col?: number | undefined;
      anchor?: string | undefined;
    }
  | { kind: "diff"; workspaceId: string; path?: string | undefined; area?: "staged" | "unstaged" | undefined }
  | { kind: "host"; hostId: string; agentId?: string | undefined; companionId?: string | undefined }
  | { kind: "pair"; code: string }
  | { kind: "invite"; invite: string; raw: string }
  | { kind: "share"; raw: string };

function parsePositiveIntParam(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseFileHashFragment(hash: string): {
  line?: number | undefined;
  endLine?: number | undefined;
  col?: number | undefined;
  anchor?: string | undefined;
} {
  if (!hash || hash === "#") return {};
  const body = hash.slice(1);
  const lm = /^L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(body);
  if (lm?.[1]) {
    const line = parsePositiveIntParam(lm[1]);
    const col = parsePositiveIntParam(lm[2]);
    const endLine = parsePositiveIntParam(lm[3]);
    return {
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }
  const eq = /^line=(\d+)(?:-(\d+))?$/i.exec(body);
  if (eq?.[1]) {
    const line = parsePositiveIntParam(eq[1]);
    const endLine = parsePositiveIntParam(eq[2]);
    return {
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }
  const decoded = safeDecodeComponent(body).trim();
  return decoded ? { anchor: decoded } : {};
}

const MAX_RAMULUS_URI_LENGTH = 16_384;

function hasUriControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

/**
 * Parses `ramulus://...` and `artifact:<name>` references into a typed target.
 */
export function parseRamulusUri(raw: string): RamulusUriTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RAMULUS_URI_LENGTH || /[\r\n\t\0]/.test(trimmed)) return null;

  if (/^artifact:/i.test(trimmed)) {
    const target = safeDecodeComponent(trimmed.slice("artifact:".length).trim());
    return target ? { kind: "artifact", target } : null;
  }

  if (!/^ramulus:\/\//i.test(trimmed) || hasUriControlChars(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const kind = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split("/").filter(Boolean).map(safeDecodeComponent);
  const hashValue = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : "";
  const hostQuery = parsed.searchParams.get("host") || parsed.searchParams.get("hostId") || undefined;

  switch (kind) {
    case "agent": {
      if (!parts[0]) return null;
      const turn = parsePositiveIntParam(parsed.searchParams.get("turn"));
      if (parts.length >= 2 && parts[1]) {
        return {
          kind: "agent",
          hostId: parts[0],
          agentId: parts[1],
          ...(turn !== undefined ? { turn } : {}),
        };
      }
      return {
        kind: "agent",
        agentId: parts[0],
        ...(hostQuery ? { hostId: hostQuery } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
    }

    case "session": {
      const origin = (parts[0] ?? "").toLowerCase();
      if (origin === "ramulus" && parts[1]) {
        const agentId = parts.slice(1).join("/");
        return {
          kind: "session",
          session: {
            kind: "ramulus",
            agentId,
            ...(hostQuery ? { hostId: hostQuery } : {}),
          },
        };
      }
      if (origin === "native" && parts[1] && parts[2]) {
        const executor = parts[1];
        const nativeId = parts.slice(2).join("/");
        return {
          kind: "session",
          session: {
            kind: "native",
            executor,
            nativeId,
            ...(hostQuery ? { hostId: hostQuery } : {}),
          },
        };
      }
      // Shorthand: `ramulus://session/<sessionKey>`
      if (parts[0]) {
        const keyStr = parts.join("/");
        const session = parseSessionIdentifier(keyStr, { allowBareAgentId: true });
        if (session) {
          return {
            kind: "session",
            session: hostQuery && !session.hostId ? { ...session, hostId: hostQuery } : session,
          };
        }
      }
      return null;
    }

    case "workspace":
    case "worktree": {
      if (!parts[0]) return null;
      if (parts.length >= 2 && parts[1] && !parts[0].startsWith("w-") && !parts[0].startsWith("companionfs_")) {
        return { kind: "workspace", hostId: parts[0], workspaceId: parts[1] };
      }
      return { kind: "workspace", workspaceId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "project": {
      if (!parts[0]) return null;
      return { kind: "project", projectId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "coordination":
    case "coord":
    case "graph": {
      if (!parts[0]) return null;
      return { kind: "coordination", coordinationId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "assignment":
    case "asgn": {
      if (!parts[0]) return null;
      const coordinationId = parsed.searchParams.get("coordination") || parsed.searchParams.get("coord") || undefined;
      return {
        kind: "assignment",
        assignmentId: parts[0],
        ...(coordinationId ? { coordinationId } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      };
    }

    case "report": {
      if (!parts[0]) return null;
      const assignmentId = parsed.searchParams.get("assignment") || undefined;
      return {
        kind: "report",
        reportId: parts[0],
        ...(assignmentId ? { assignmentId } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      };
    }

    case "question": {
      if (!parts[0]) return null;
      return { kind: "question", questionId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "worktree-op":
    case "wtop": {
      if (!parts[0]) return null;
      return { kind: "worktree_op", operationId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "companion": {
      if (!parts[0]) return { kind: "companion", companionId: "", ...(hostQuery ? { hostId: hostQuery } : {}) };
      if (parts.length >= 2 && parts[1]) {
        return { kind: "companion", hostId: parts[0], companionId: parts[1] };
      }
      return { kind: "companion", companionId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "matter": {
      if (!parts[0]) return null;
      const companionId = parsed.searchParams.get("companion") || undefined;
      return {
        kind: "matter",
        slugOrId: parts[0],
        ...(companionId ? { companionId } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      };
    }

    case "spec": {
      const legacyChange = parsed.searchParams.get("change") || parsed.searchParams.get("changeId") || undefined;
      const specQuery = parsed.searchParams.get("spec") || parsed.searchParams.get("specId") || legacyChange;
      if (parts.length >= 2) {
        if (parts[0]?.startsWith("spc-")) {
          return {
            kind: "spec",
            specId: parts[0],
            relPath: parts.slice(1).join("/"),
          };
        }
        // Tolerate legacy `ramulus://spec/ks-1/<relPath>?change=spc-1` links.
        return {
          kind: "spec",
          ...(specQuery ? { specId: specQuery } : {}),
          relPath: parts.slice(1).join("/"),
        };
      }
      if (parts[0]) {
        if (parts[0].startsWith("spc-")) {
          return { kind: "spec", specId: parts[0] };
        }
        return {
          kind: "spec",
          ...(specQuery ? { specId: specQuery } : { specId: parts[0] }),
        };
      }
      if (specQuery) {
        return { kind: "spec", specId: specQuery };
      }
      return null;
    }

    case "plan":
    case "plans": {
      return {
        kind: "plan",
        ...(parts[0] ? { scheduleId: parts[0] } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      };
    }

    case "run":
    case "runs": {
      if (!parts[0]) return null;
      const scheduleId = parsed.searchParams.get("plan") || parsed.searchParams.get("schedule") || undefined;
      return {
        kind: "run",
        runId: parts[0],
        ...(scheduleId ? { scheduleId } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      };
    }

    case "computer": {
      if (!parts[0]) return null;
      return { kind: "computer", sessionId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "browser": {
      if (!parts[0]) return null;
      return { kind: "browser", sessionId: parts[0], ...(hostQuery ? { hostId: hostQuery } : {}) };
    }

    case "terminal":
    case "term": {
      if (!parts[0]) return null;
      const wsQuery = parsed.searchParams.get("workspace") || parsed.searchParams.get("ws") || undefined;
      return {
        kind: "terminal",
        terminalId: parts[0],
        ...(wsQuery ? { workspaceId: wsQuery } : {}),
        ...(hostQuery ? { hostId: hostQuery } : {}),
      };
    }

    case "artifact": {
      const target = parts.join("/");
      if (!target) return null;
      const companionId = parsed.searchParams.get("companion") || undefined;
      return { kind: "artifact", target, ...(companionId ? { companionId } : {}) };
    }

    case "file": {
      if (!parts[0]) return null;
      const hashLoc = parseFileHashFragment(parsed.hash);
      const qLine = parsePositiveIntParam(parsed.searchParams.get("line"));
      const qEnd = parsePositiveIntParam(parsed.searchParams.get("endLine"));
      const qCol = parsePositiveIntParam(parsed.searchParams.get("col"));
      const wsQuery = parsed.searchParams.get("workspace") || parsed.searchParams.get("ws") || undefined;
      let workspaceId = wsQuery;
      let filePath: string;
      if (
        !workspaceId &&
        parts.length >= 2 &&
        (parts[0].startsWith("w-") ||
          parts[0].startsWith("companionfs_") ||
          parts[0].startsWith("hostfs_") ||
          parts[0].includes("~"))
      ) {
        workspaceId = parts[0];
        filePath = parts.slice(1).join("/");
      } else {
        filePath = parts.join("/");
      }
      if (!filePath) return null;
      const line = qLine ?? hashLoc.line;
      const endLine = qEnd ?? hashLoc.endLine;
      const col = qCol ?? hashLoc.col;
      return {
        kind: "file",
        ...(workspaceId ? { workspaceId } : {}),
        path: filePath,
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(col !== undefined ? { col } : {}),
        ...(hashLoc.anchor ? { anchor: hashLoc.anchor } : {}),
      };
    }

    case "diff": {
      if (!parts[0]) return null;
      const rawArea = parsed.searchParams.get("area");
      const area = rawArea === "staged" || rawArea === "unstaged" ? rawArea : undefined;
      return {
        kind: "diff",
        workspaceId: parts[0],
        ...(parts.length >= 2 ? { path: parts.slice(1).join("/") } : {}),
        ...(area ? { area } : {}),
      };
    }

    case "host": {
      if (!parts[0]) return null;
      const hostId = parts[0];
      const agentId = parts[1] === "agent" && parts[2] ? parts[2] : undefined;
      const companionId = parts[1] === "companion" && parts[2] ? parts[2] : undefined;
      return {
        kind: "host",
        hostId,
        ...(agentId ? { agentId } : {}),
        ...(companionId ? { companionId } : {}),
      };
    }

    case "pair": {
      const code = safeDecodeComponent(hashValue || parsed.searchParams.get("code") || parts[0] || "").trim();
      return code ? { kind: "pair", code } : null;
    }

    case "invite": {
      const rawInvite = safeDecodeComponent(
        hashValue || parsed.searchParams.get("invite") || parsed.searchParams.get("token") || parts[0] || "",
      ).trim();
      if (!rawInvite) return null;
      const invite = rawInvite.startsWith("ramulus-invite:") ? rawInvite : `ramulus-invite:${rawInvite}`;
      return { kind: "invite", invite, raw: trimmed };
    }

    case "share": {
      return { kind: "share", raw: trimmed };
    }

    default:
      return null;
  }
}

/** Returns true when `href` is a safe Ramulus internal link (`ramulus://...` or `artifact:...`). */
export function isSafeRamulusHref(raw: string): boolean {
  return parseRamulusUri(raw) !== null;
}

/** Formats a typed `RamulusUriTarget` into its canonical `ramulus://` URI string. */
export function formatRamulusUri(target: RamulusUriTarget): string {
  switch (target.kind) {
    case "agent": {
      const base = target.hostId
        ? `ramulus://agent/${encodeURIComponent(target.hostId)}/${encodeURIComponent(target.agentId)}`
        : `ramulus://agent/${encodeURIComponent(target.agentId)}`;
      return target.turn !== undefined ? `${base}?turn=${target.turn}` : base;
    }
    case "session":
      return target.session.kind === "ramulus"
        ? formatRamulusSessionUri(target.session.agentId, target.session.hostId)
        : formatNativeSessionUri(target.session.executor, target.session.nativeId, target.session.hostId);
    case "workspace":
      return `ramulus://workspace/${encodeURIComponent(target.workspaceId)}`;
    case "project":
      return `ramulus://project/${encodeURIComponent(target.projectId)}`;
    case "coordination":
      return `ramulus://coordination/${encodeURIComponent(target.coordinationId)}`;
    case "assignment": {
      const base = `ramulus://assignment/${encodeURIComponent(target.assignmentId)}`;
      return target.coordinationId ? `${base}?coordination=${encodeURIComponent(target.coordinationId)}` : base;
    }
    case "report": {
      const base = `ramulus://report/${encodeURIComponent(target.reportId)}`;
      return target.assignmentId ? `${base}?assignment=${encodeURIComponent(target.assignmentId)}` : base;
    }
    case "question":
      return `ramulus://question/${encodeURIComponent(target.questionId)}`;
    case "worktree_op":
      return `ramulus://worktree-op/${encodeURIComponent(target.operationId)}`;
    case "companion":
      return target.hostId
        ? `ramulus://companion/${encodeURIComponent(target.hostId)}/${encodeURIComponent(target.companionId)}`
        : `ramulus://companion/${encodeURIComponent(target.companionId)}`;
    case "matter": {
      const base = `ramulus://matter/${encodeURIComponent(target.slugOrId)}`;
      return target.companionId ? `${base}?companion=${encodeURIComponent(target.companionId)}` : base;
    }
    case "spec": {
      const pathPart = target.relPath ? target.relPath.split("/").map(encodeURIComponent).join("/") : "";
      if (target.specId) {
        return `ramulus://spec/${encodeURIComponent(target.specId)}${pathPart ? `/${pathPart}` : ""}`;
      }
      return `ramulus://spec/${pathPart}`;
    }
    case "plan":
      return target.scheduleId ? `ramulus://plan/${encodeURIComponent(target.scheduleId)}` : "ramulus://plans";
    case "run": {
      const base = `ramulus://run/${encodeURIComponent(target.runId)}`;
      return target.scheduleId ? `${base}?plan=${encodeURIComponent(target.scheduleId)}` : base;
    }
    case "computer":
      return `ramulus://computer/${encodeURIComponent(target.sessionId)}`;
    case "browser":
      return `ramulus://browser/${encodeURIComponent(target.sessionId)}`;
    case "terminal": {
      const base = `ramulus://terminal/${encodeURIComponent(target.terminalId)}`;
      return target.workspaceId ? `${base}?workspace=${encodeURIComponent(target.workspaceId)}` : base;
    }
    case "artifact":
      return `ramulus://artifact/${target.target.split("/").map(encodeURIComponent).join("/")}`;
    case "file": {
      const pathPart = target.path.split("/").map(encodeURIComponent).join("/");
      const base = target.workspaceId
        ? `ramulus://file/${encodeURIComponent(target.workspaceId)}/${pathPart}`
        : `ramulus://file/${pathPart}`;
      if (target.line !== undefined) {
        const range = target.endLine && target.endLine > target.line ? `-L${target.endLine}` : "";
        return `${base}#L${target.line}${range}`;
      }
      return target.anchor ? `${base}#${encodeURIComponent(target.anchor)}` : base;
    }
    case "diff": {
      const pathPart = target.path ? `/${target.path.split("/").map(encodeURIComponent).join("/")}` : "";
      const base = `ramulus://diff/${encodeURIComponent(target.workspaceId)}${pathPart}`;
      return target.area ? `${base}?area=${target.area}` : base;
    }
    case "host": {
      const base = `ramulus://host/${encodeURIComponent(target.hostId)}`;
      if (target.agentId) return `${base}/agent/${encodeURIComponent(target.agentId)}`;
      if (target.companionId) return `${base}/companion/${encodeURIComponent(target.companionId)}`;
      return base;
    }
    case "pair":
      return `ramulus://pair#${encodeURIComponent(target.code)}`;
    case "invite":
    case "share":
      return target.raw;
  }
}

/** Converts a structured `CompanionMessageRef` into its canonical `ramulus://` URI. */
export function companionMessageRefToRamulusUri(ref: CompanionMessageRef): string {
  switch (ref.kind) {
    case "matter":
      return formatRamulusUri({ kind: "matter", slugOrId: ref.slug });
    case "agent":
      return formatRamulusUri({ kind: "agent", hostId: ref.hostId, agentId: ref.agentId });
    case "file":
      return formatRamulusUri({
        kind: "file",
        ...(ref.workspaceId ? { workspaceId: ref.workspaceId } : {}),
        path: ref.path,
        ...(ref.line !== undefined ? { line: ref.line } : {}),
      });
    case "diff":
      return formatRamulusUri({
        kind: "diff",
        workspaceId: ref.workspaceId,
        ...(ref.path ? { path: ref.path } : {}),
      });
    case "coordination":
      return formatRamulusUri({ kind: "coordination", coordinationId: ref.coordinationId });
    case "spec":
      return formatRamulusUri({
        kind: "spec",
        ...((ref.specId ?? ref.changeId) ? { specId: ref.specId ?? ref.changeId } : {}),
        relPath: ref.relPath,
      });
    case "delegation":
      return formatRamulusUri({ kind: "companion", hostId: ref.targetHostId, companionId: ref.delegationId });
  }
}

/** Converts an Orchestration `ContextRef` into its canonical `ramulus://` URI (or null for plain git commits). */
export function contextRefToRamulusUri(ref: ContextRef): string | null {
  switch (ref.kind) {
    case "file":
      return formatRamulusUri({
        kind: "file",
        workspaceId: ref.workspaceId,
        path: ref.path,
        ...(ref.lines ? { line: ref.lines[0], endLine: ref.lines[1] } : {}),
      });
    case "diff":
      return formatRamulusUri({
        kind: "diff",
        workspaceId: ref.targetWorkspaceId,
        ...(ref.paths?.[0] ? { path: ref.paths[0] } : {}),
      });
    case "report":
      return formatRamulusUri({ kind: "report", reportId: ref.reportId, assignmentId: ref.assignmentId });
    case "agent":
      return formatRamulusUri({
        kind: "agent",
        hostId: ref.agentRef.hostId,
        agentId: ref.agentRef.agentId,
      });
    case "artifact":
      return formatRamulusUri({ kind: "artifact", target: ref.uriOrPath });
    case "spec":
      return formatRamulusUri({
        kind: "spec",
        ...((ref.specId ?? ref.changeId) ? { specId: ref.specId ?? ref.changeId } : {}),
        relPath: ref.relPath,
      });
    case "terminal":
      return formatRamulusUri({
        kind: "terminal",
        terminalId: ref.terminalId,
        ...(ref.workspaceId ? { workspaceId: ref.workspaceId } : {}),
      });
    case "browser":
      return formatRamulusUri({ kind: "browser", sessionId: ref.sessionId });
    case "computer":
      return formatRamulusUri({ kind: "computer", sessionId: ref.sessionId });
    case "commit":
      return null;
  }
}

/**
 * Unwraps a `ramulus://agent/[host/]<id>`, `ramulus://session/ramulus/<id>`, or `ramulus:<id>`
 * input into a plain Agent ID for CLI commands; returns the trimmed input unchanged otherwise.
 */
export function normalizeAgentIdInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^ramulus:\/\//i.test(trimmed)) {
    const uri = parseRamulusUri(trimmed);
    if (uri?.kind === "agent") return uri.agentId;
    if (uri?.kind === "session" && uri.session.kind === "ramulus") return uri.session.agentId;
  }
  if (trimmed.startsWith("ramulus:") && !trimmed.startsWith("ramulus://")) {
    const rest = trimmed.slice("ramulus:".length).trim();
    if (rest) return rest;
  }
  return trimmed;
}

/**
 * Converts a canonical `ramulus://` URI into a typed Orchestration `ContextRef` when applicable.
 * Used by CLI `--ref ramulus://...` so CLI flags and Markdown links share one syntax.
 */
export function contextRefFromRamulusUri(
  raw: string,
  defaults?: { hostId?: string | undefined; dataEpoch?: string | undefined; workspaceId?: string | undefined },
): ContextRef | null {
  const uri = parseRamulusUri(raw);
  if (!uri) return null;
  switch (uri.kind) {
    case "file": {
      const ws = uri.workspaceId ?? defaults?.workspaceId;
      if (!ws) return null;
      const lines: [number, number] | undefined =
        uri.line !== undefined ? [uri.line, uri.endLine ?? uri.line] : undefined;
      return {
        kind: "file",
        workspaceId: ws,
        path: uri.path,
        ...(lines ? { lines } : {}),
      };
    }
    case "diff":
      return {
        kind: "diff",
        baseWorkspaceId: defaults?.workspaceId ?? uri.workspaceId,
        targetWorkspaceId: uri.workspaceId,
        ...(uri.path ? { paths: [uri.path] } : {}),
      };
    case "report":
      if (!uri.assignmentId) return null;
      return { kind: "report", assignmentId: uri.assignmentId, reportId: uri.reportId };
    case "agent": {
      const hostId = uri.hostId ?? defaults?.hostId;
      const dataEpoch = defaults?.dataEpoch;
      const workspaceId = defaults?.workspaceId;
      if (!hostId || !dataEpoch || !workspaceId) return null;
      return {
        kind: "agent",
        agentRef: { hostId, dataEpoch, agentId: uri.agentId, workspaceId },
        summary: "",
      };
    }
    case "artifact": {
      const label = uri.target.split("/").pop()?.trim() || uri.target;
      return { kind: "artifact", label: label.slice(0, 160), uriOrPath: uri.target };
    }
    case "spec":
      if (!uri.specId || !uri.relPath) return null;
      return {
        kind: "spec",
        specId: uri.specId,
        relPath: uri.relPath,
      };
    case "terminal":
      return {
        kind: "terminal",
        terminalId: uri.terminalId,
        ...((uri.workspaceId ?? defaults?.workspaceId)
          ? { workspaceId: uri.workspaceId ?? defaults?.workspaceId }
          : {}),
      };
    case "browser":
      return {
        kind: "browser",
        sessionId: uri.sessionId,
        ...(defaults?.workspaceId ? { workspaceId: defaults.workspaceId } : {}),
      };
    case "computer":
      return {
        kind: "computer",
        sessionId: uri.sessionId,
        ...(defaults?.workspaceId ? { workspaceId: defaults.workspaceId } : {}),
      };
    default:
      return null;
  }
}

// ── Unified Block Directive Grammar (`::name{k="v"}`) ──────────────────────────

export interface RamulusDirective {
  name: string;
  attrs: Record<string, string>;
  raw: string;
}

const GENERIC_DIRECTIVE_LINE_RE = /^[ \t]*::([a-z][a-z0-9_-]{1,31})\{([^{}\r\n]{1,512})\}[ \t]*$/i;
const DIRECTIVE_ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'{}]+))/g;

function unescapeAttr(raw: string): string {
  return raw.replace(/\\(["'\\])/g, "$1");
}

/** Parses any standalone `::name{key="value" ...}` block directive line. */
export function parseRamulusDirectiveLine(line: string): RamulusDirective | null {
  const m = GENERIC_DIRECTIVE_LINE_RE.exec(line);
  if (!m?.[1] || !m[2]) return null;
  const name = m[1].toLowerCase();
  const attrsRaw = m[2];
  const attrs: Record<string, string> = {};
  let cursor = 0;
  for (const attr of attrsRaw.matchAll(DIRECTIVE_ATTR_RE)) {
    const idx = attr.index ?? 0;
    if (attrsRaw.slice(cursor, idx).trim().length > 0) return null;
    cursor = idx + attr[0].length;
    const key = (attr[1] ?? "").toLowerCase();
    const val = unescapeAttr(attr[2] ?? attr[3] ?? attr[4] ?? "");
    attrs[key] = val;
  }
  if (attrsRaw.slice(cursor).trim().length > 0) return null;
  if (Object.keys(attrs).length === 0) return null;
  return { name, attrs, raw: line };
}

/** Returns true when a trailing streaming line looks like an incomplete `::directive{...` prefix. */
export function isIncompleteRamulusDirectiveLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(":")) return false;
  if (trimmed === ":" || trimmed === "::") return true;
  if (/^::[a-z][a-z0-9_-]{0,31}$/i.test(trimmed)) return true;
  if (/^::[a-z][a-z0-9_-]{1,31}\{[^{}\r\n]*$/i.test(trimmed) && !trimmed.trimEnd().endsWith("}")) return true;
  return false;
}

// ── Protocol Envelopes & Runtime Markers (Fence-Safe Scanner) ──────────────────

export type ProtocolEnvelopePolicy = "hide" | "collapse" | "callout";

export interface ProtocolEnvelope {
  tag: string;
  policy: ProtocolEnvelopePolicy;
  attrs: Record<string, string>;
  label: string;
  body: string;
  raw: string;
}

export type ProtocolEnvelopeSegment =
  | { kind: "markdown"; text: string }
  | { kind: "envelope"; envelope: ProtocolEnvelope };

interface EnvelopeRule {
  tag: string;
  policy: ProtocolEnvelopePolicy;
  defaultLabel: string;
}

const ENVELOPE_RULES: readonly EnvelopeRule[] = [
  // Hidden bootstrap / system wrappers
  { tag: "ramulus-library-context", policy: "hide", defaultLabel: "Ramulus Library Context" },
  { tag: "ramulus-env-reminder", policy: "hide", defaultLabel: "Ramulus Environment Reminder" },
  { tag: "environment_context", policy: "hide", defaultLabel: "Environment Context" },
  { tag: "permissions instructions", policy: "hide", defaultLabel: "Permissions Instructions" },
  { tag: "INSTRUCTIONS", policy: "hide", defaultLabel: "Instructions" },
  { tag: "user_instructions", policy: "hide", defaultLabel: "User Instructions" },
  { tag: "collaboration_mode", policy: "hide", defaultLabel: "Collaboration Mode" },
  { tag: "local-command-caveat", policy: "hide", defaultLabel: "Local Command Caveat" },
  { tag: "turn-context", policy: "hide", defaultLabel: "Turn Context" },
  // Collapsible runtime notices
  { tag: "carried_context", policy: "collapse", defaultLabel: "Carried Context" },
  { tag: "interrupted_prior_turns", policy: "collapse", defaultLabel: "Interrupted Prior Turns" },
  { tag: "system-reminder", policy: "collapse", defaultLabel: "System Reminder" },
  { tag: "task-notification", policy: "collapse", defaultLabel: "Task Notification" },
  { tag: "teammate-message", policy: "collapse", defaultLabel: "Teammate Message" },
  { tag: "turn_aborted", policy: "collapse", defaultLabel: "Turn Aborted" },
  { tag: "command-name", policy: "collapse", defaultLabel: "Command" },
  { tag: "command-message", policy: "collapse", defaultLabel: "Command" },
  { tag: "command-args", policy: "collapse", defaultLabel: "Command Arguments" },
  { tag: "local-command-stdout", policy: "collapse", defaultLabel: "Command Output" },
];

const ENVELOPE_RULE_BY_LOWER = new Map<string, EnvelopeRule>(ENVELOPE_RULES.map((r) => [r.tag.toLowerCase(), r]));

const HUMAN_INLINE_LINE_RE =
  /^[ \t]*<!--\s*ramulus:human:start(?::([a-zA-Z0-9_-]+))?\s*-->([\s\S]*?)<!--\s*ramulus:human:end\s*-->[ \t]*$/i;
const HUMAN_START_LINE_RE = /^[ \t]*<!--\s*ramulus:human:start(?::([a-zA-Z0-9_-]+))?\s*-->[ \t]*$/i;
const HUMAN_END_LINE_RE = /^[ \t]*<!--\s*ramulus:human:end\s*-->[ \t]*$/i;

const OPEN_XML_ENVELOPE_RE =
  /^[ \t]*<(ramulus-library-context|ramulus-env-reminder|environment_context|permissions instructions|INSTRUCTIONS|user_instructions|collaboration_mode|local-command-caveat|turn-context|carried_context|interrupted_prior_turns|system-reminder|task-notification|teammate-message|turn_aborted|command-name|command-message|command-args|local-command-stdout)(\s+[^>\r\n]*)?>/i;

function parseXmlTagAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!rawAttrs) return attrs;
  for (const m of rawAttrs.matchAll(DIRECTIVE_ATTR_RE)) {
    const key = (m[1] ?? "").toLowerCase();
    const val = unescapeAttr(m[2] ?? m[3] ?? m[4] ?? "");
    if (key) attrs[key] = val;
  }
  return attrs;
}

function deriveEnvelopeLabel(rule: EnvelopeRule, attrs: Record<string, string>, body: string): string {
  const tagLower = rule.tag.toLowerCase();
  if (tagLower === "carried_context") {
    const src = attrs.source_agent || attrs.source || attrs.title;
    return src ? `Carried Context · ${src}` : rule.defaultLabel;
  }
  if (tagLower === "teammate-message") {
    const from = attrs.teammate_id || attrs.from || attrs.summary;
    return from ? `Teammate · ${from}` : rule.defaultLabel;
  }
  if (tagLower === "task-notification") {
    const summaryMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(body);
    if (summaryMatch?.[1]?.trim()) return summaryMatch[1].trim().slice(0, 120);
    const statusMatch = /<status>([\s\S]*?)<\/status>/i.exec(body);
    if (statusMatch?.[1]?.trim()) return `Task · ${statusMatch[1].trim()}`;
  }
  if (tagLower === "command-name" || tagLower === "command-message") {
    const compact = body.trim().split(/\r?\n/)[0]?.trim();
    if (compact) return compact.startsWith("/") ? compact : `/${compact}`;
  }
  return rule.defaultLabel;
}

/**
 * Checks whether an entire message is an external runtime bootstrap wrapper (e.g. Codex
 * `<environment_context>`, `<INSTRUCTIONS>`, `<permissions instructions>`, `<turn_aborted>`,
 * or `# AGENTS.md instructions`). Shared with `@ramulus/agents` native history scanning.
 */
export function isExternalBootstrapEnvelope(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("# AGENTS.md instructions")) return true;
  const open = OPEN_XML_ENVELOPE_RE.exec(trimmed);
  if (!open?.[1]) return false;
  const tagLower = open[1].toLowerCase();
  const rule = ENVELOPE_RULE_BY_LOWER.get(tagLower);
  if (!rule) return false;
  if (tagLower === "turn_aborted" && trimmed.endsWith("</turn_aborted>")) return true;
  if (rule.policy !== "hide") return false;
  // Unclosed hide-policy envelopes (e.g. truncated bootstrap previews) contain only bootstrap noise.
  if (!trimmed.toLowerCase().includes(`</${tagLower}>`)) return true;
  // When closed, treat the message as pure bootstrap only if no visible text follows the hidden envelope(s).
  return extractProtocolEnvelopes(trimmed).every(
    (seg) =>
      (seg.kind === "envelope" &&
        (seg.envelope.policy === "hide" || seg.envelope.tag.toLowerCase() === "turn_aborted")) ||
      (seg.kind === "markdown" && seg.text.trim().length === 0),
  );
}

/**
 * Fence-safe scanner splitting Ramulus & external Agent protocol envelopes from ordinary Markdown.
 * Tags inside fenced code blocks (`` ``` `` / `~~~`) or inline backticks are never touched.
 */
export function extractProtocolEnvelopes(src: string): ProtocolEnvelopeSegment[] {
  if (!src) return [];
  // Fast exit when no recognized envelope opener appears anywhere in `src`.
  if (!src.includes("<") && !src.includes("ramulus:human:")) {
    return [{ kind: "markdown", text: src }];
  }
  const hasKnownTag =
    src.includes("ramulus:human:start") ||
    /<(?:ramulus-library-context|ramulus-env-reminder|environment_context|permissions instructions|INSTRUCTIONS|user_instructions|collaboration_mode|local-command-caveat|turn-context|carried_context|interrupted_prior_turns|system-reminder|task-notification|teammate-message|turn_aborted|command-name|command-message|command-args|local-command-stdout)\b/i.test(
      src,
    );
  if (!hasKnownTag) {
    return [{ kind: "markdown", text: src }];
  }

  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const segments: ProtocolEnvelopeSegment[] = [];
  let mdBuf: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  const flushMd = () => {
    if (mdBuf.length === 0) return;
    const text = mdBuf.join("\n");
    if (text.length > 0) segments.push({ kind: "markdown", text });
    mdBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.replace(/^[ \t]{0,3}/, "");

    if (openFenceChar) {
      mdBuf.push(line);
      const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const cm = closeRe.exec(trimmed);
      if (cm?.[1] && cm[1].length >= openFenceLen) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      i++;
      continue;
    }

    const fenceOpen = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceOpen?.[1]) {
      const ch = fenceOpen[1][0] as "`" | "~";
      const info = fenceOpen[2] ?? "";
      if (ch === "~" || !info.includes("`")) {
        openFenceChar = ch;
        openFenceLen = fenceOpen[1].length;
        mdBuf.push(line);
        i++;
        continue;
      }
    }

    // Protected human-authored note block: `<!-- ramulus:human:start[:id] --> ... <!-- ramulus:human:end -->`
    const humanInline = HUMAN_INLINE_LINE_RE.exec(line);
    if (humanInline) {
      flushMd();
      const blockId = humanInline[1]?.trim();
      const body = (humanInline[2] ?? "").trim();
      segments.push({
        kind: "envelope",
        envelope: {
          tag: "ramulus:human",
          policy: "callout",
          attrs: blockId ? { id: blockId } : {},
          label: blockId ? `Human Note · ${blockId}` : "Human Note",
          body,
          raw: line,
        },
      });
      i++;
      continue;
    }

    const humanMatch = HUMAN_START_LINE_RE.exec(line);
    if (humanMatch) {
      let endIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (HUMAN_END_LINE_RE.test(lines[j] ?? "")) {
          endIdx = j;
          break;
        }
      }
      if (endIdx > i) {
        flushMd();
        const blockId = humanMatch[1]?.trim();
        const body = lines
          .slice(i + 1, endIdx)
          .join("\n")
          .trim();
        const raw = lines.slice(i, endIdx + 1).join("\n");
        segments.push({
          kind: "envelope",
          envelope: {
            tag: "ramulus:human",
            policy: "callout",
            attrs: blockId ? { id: blockId } : {},
            label: blockId ? `Human Note · ${blockId}` : "Human Note",
            body,
            raw,
          },
        });
        i = endIdx + 1;
        continue;
      }
    }

    // Recognized XML protocol envelope starting on its own line
    const xmlOpen = OPEN_XML_ENVELOPE_RE.exec(line);
    if (xmlOpen?.[1]) {
      const tagName = xmlOpen[1];
      const rule = ENVELOPE_RULE_BY_LOWER.get(tagName.toLowerCase());
      if (rule) {
        const closeToken = `</${tagName}>`;
        const closeLower = closeToken.toLowerCase();
        const afterOpen = line.slice(xmlOpen[0].length);
        const sameLineClose = afterOpen.toLowerCase().indexOf(closeLower);
        if (sameLineClose >= 0) {
          const trailing = afterOpen.slice(sameLineClose + closeToken.length);
          const body = afterOpen.slice(0, sameLineClose).trim();
          const attrs = parseXmlTagAttrs(xmlOpen[2] ?? "");
          flushMd();
          segments.push({
            kind: "envelope",
            envelope: {
              tag: rule.tag,
              policy: rule.policy,
              attrs,
              label: deriveEnvelopeLabel(rule, attrs, body),
              body,
              raw: line.slice(0, xmlOpen[0].length + sameLineClose + closeToken.length),
            },
          });
          if (trailing.trim()) mdBuf.push(trailing.trimStart());
          i++;
          continue;
        }

        // Multi-line search for closing tag
        let closeLineIdx = -1;
        let closeCol = -1;
        for (let j = i + 1; j < lines.length; j++) {
          const idx = (lines[j] ?? "").toLowerCase().indexOf(closeLower);
          if (idx >= 0) {
            closeLineIdx = j;
            closeCol = idx;
            break;
          }
        }
        if (closeLineIdx > i) {
          const innerLines: string[] = [];
          if (afterOpen.trim()) innerLines.push(afterOpen);
          for (let j = i + 1; j < closeLineIdx; j++) {
            innerLines.push(lines[j] ?? "");
          }
          const closingLine = lines[closeLineIdx] ?? "";
          const beforeClose = closingLine.slice(0, closeCol);
          if (beforeClose.trim()) innerLines.push(beforeClose);
          const trailing = closingLine.slice(closeCol + closeToken.length);
          const body = innerLines.join("\n").trim();
          const attrs = parseXmlTagAttrs(xmlOpen[2] ?? "");
          const raw = [...lines.slice(i, closeLineIdx), closingLine.slice(0, closeCol + closeToken.length)].join("\n");
          flushMd();
          segments.push({
            kind: "envelope",
            envelope: {
              tag: rule.tag,
              policy: rule.policy,
              attrs,
              label: deriveEnvelopeLabel(rule, attrs, body),
              body,
              raw,
            },
          });
          if (trailing.trim()) mdBuf.push(trailing.trimStart());
          i = closeLineIdx + 1;
          continue;
        }
      }
    }

    mdBuf.push(line);
    i++;
  }

  flushMd();
  return segments;
}

// ── Single-Source Multi-Exit Markup Degradation ────────────────────────────────

export type RamulusDegradeMode = "plain" | "speech" | "preview" | "rich-markdown";

const CODEX_VIS_PREFIX = "\uE200visualize\uE202";
const CODEX_PUA_BLOCK_RE = /\uE200[^\uE201]*\uE201/g;

function extractCodexVisualizationTitle(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(CODEX_VIS_PREFIX) || !trimmed.endsWith("\uE201")) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(CODEX_VIS_PREFIX.length, -1)) as { title?: unknown } | null;
    return typeof parsed?.title === "string" && parsed.title.trim() ? parsed.title.trim() : null;
  } catch {
    return null;
  }
}

function formatVisualPlaceholder(title: string | null, mode: RamulusDegradeMode, summary?: string | null): string {
  const cleanSummary = summary?.trim() || "";
  switch (mode) {
    case "rich-markdown":
      if (title && cleanSummary) return `> **${title}** — ${cleanSummary}`;
      return title ? `> **${title}** *(Ramulus GenUI)*` : cleanSummary ? `> ${cleanSummary}` : "> *(Ramulus GenUI)*";
    case "plain":
      if (title && cleanSummary) return `[Visual: ${title} — ${cleanSummary}]`;
      return title ? `[Visual: ${title}]` : cleanSummary ? `[Visual: ${cleanSummary}]` : "[Visual]";
    case "speech":
      if (title && cleanSummary) return `${title}：${cleanSummary}`;
      return title ?? cleanSummary;
    case "preview":
      if (title && cleanSummary) return `[${title}] ${cleanSummary}`;
      return title ? `[${title}]` : cleanSummary;
  }
}

function formatRamulusUriFallbackLabel(rawUri: string, mode: RamulusDegradeMode): string {
  if (mode === "speech") return "";
  const parsed = parseRamulusUri(rawUri);
  if (!parsed) return rawUri;
  switch (parsed.kind) {
    case "agent":
      return `Agent ${shortenIdentifier(parsed.agentId)}`;
    case "session":
      return parsed.session.kind === "ramulus"
        ? `Session ${shortenIdentifier(parsed.session.agentId)}`
        : `${parsed.session.executor} ${shortenIdentifier(parsed.session.nativeId)}`;
    case "workspace":
      return `Workspace ${shortenIdentifier(parsed.workspaceId)}`;
    case "project":
      return `Project ${shortenIdentifier(parsed.projectId)}`;
    case "coordination":
      return `Graph ${shortenIdentifier(parsed.coordinationId)}`;
    case "assignment":
      return `Task ${shortenIdentifier(parsed.assignmentId)}`;
    case "report":
      return `Report ${shortenIdentifier(parsed.reportId)}`;
    case "question":
      return `Question ${shortenIdentifier(parsed.questionId)}`;
    case "worktree_op":
      return `Worktree ${shortenIdentifier(parsed.operationId)}`;
    case "companion":
      return parsed.companionId ? `Companion ${parsed.companionId}` : "Companion";
    case "matter":
      return `Matter ${parsed.slugOrId}`;
    case "spec":
      return parsed.relPath || parsed.specId || "Spec";
    case "plan":
      return parsed.scheduleId ? `Plan ${shortenIdentifier(parsed.scheduleId)}` : "Plans";
    case "run":
      return `Run ${shortenIdentifier(parsed.runId)}`;
    case "computer":
      return `Computer ${shortenIdentifier(parsed.sessionId)}`;
    case "browser":
      return `Browser ${shortenIdentifier(parsed.sessionId)}`;
    case "terminal":
      return `Terminal ${shortenIdentifier(parsed.terminalId)}`;
    case "artifact":
      return parsed.target;
    case "file":
      return parsed.line ? `${parsed.path}:${parsed.line}` : parsed.path;
    case "diff":
      return parsed.path ? `Diff ${parsed.path}` : "Diff";
    case "host":
      return `Host ${parsed.hostId}`;
    case "pair":
    case "invite":
    case "share":
      return "Ramulus Link";
  }
}

function degradeInlineReferencesOutsideCode(line: string, mode: RamulusDegradeMode): string {
  let out = line;
  // Strip any stray PUA markers (e.g. Codex private-use tokens) safely.
  if (out.includes("\uE200")) {
    out = out.replace(CODEX_PUA_BLOCK_RE, (full) => {
      const title = extractCodexVisualizationTitle(full);
      return formatVisualPlaceholder(title, mode);
    });
  }
  // Convert `[[target|label]]` wikilinks into clean readable text.
  if (out.includes("[[")) {
    out = out.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_m, target: string, label?: string) =>
      (label ?? target).trim(),
    );
  }
  // Convert `[label](ramulus://...)` and `[label](artifact:...)` into clean text/markdown.
  if (out.includes("](")) {
    out = out.replace(/\[([^\]\n]+)\]\((ramulus:\/\/[^)\s\n]+|artifact:[^)\s\n]+)\)/gi, (_m, label: string) =>
      mode === "rich-markdown" ? `**${label}**` : label,
    );
  }
  // Replace bare `ramulus://...` URLs cleanly.
  if (/ramulus:\/\//i.test(out)) {
    out = out.replace(/\bramulus:\/\/[^\s<>)\]]+/gi, (uri) => formatRamulusUriFallbackLabel(uri, mode));
  }
  return out;
}

/**
 * Single-source fence-safe degradation for Ramulus directives (`::genui`, fenced `genui`,
 * Codex `\uE200visualize\uE202`, generic `::directive{...}`), protocol envelopes (`<ramulus-*>`,
 * `<carried_context>`, `<system-reminder>`, `<!-- ramulus:human:start -->`), `ramulus://` URIs,
 * `artifact:` links, and `[[wikilinks]]`.
 */
export function degradeRamulusMarkup(markdown: string, mode: RamulusDegradeMode): string {
  if (!markdown) return "";

  const segments = extractProtocolEnvelopes(markdown);
  const assembledParts: string[] = [];

  for (const seg of segments) {
    if (seg.kind === "envelope") {
      const { policy, label, body } = seg.envelope;
      if (policy === "hide") continue;
      if (policy === "callout") {
        if (body) assembledParts.push(body);
        continue;
      }
      // `collapse` policy
      if (mode === "rich-markdown") {
        assembledParts.push(`> *${label}*`);
      } else if (mode === "plain") {
        assembledParts.push(`[${label}]`);
      }
      // For `speech` and `preview`, omit runtime protocol noise completely.
      continue;
    }

    const lines = seg.text.replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    let openFenceChar: "`" | "~" | null = null;
    let openFenceLen = 0;
    let activeGenuiTitle: string | null | undefined;
    let activeGenuiSummary: string | null | undefined;
    let activeGenuiLines: string[] | null = null;

    for (const line of lines) {
      const trimmed = line.replace(/^[ \t]{0,3}/, "");
      if (openFenceChar) {
        const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
        const m = closeRe.exec(trimmed);
        if (m?.[1] && m[1].length >= openFenceLen) {
          if (activeGenuiLines !== null) {
            const title = activeGenuiTitle ?? inferGenuiTitleFromHtml(activeGenuiLines.join("\n"));
            const placeholder = formatVisualPlaceholder(title, mode, activeGenuiSummary);
            if (placeholder) out.push(placeholder);
            activeGenuiLines = null;
            activeGenuiTitle = undefined;
            activeGenuiSummary = undefined;
          } else {
            out.push(line);
          }
          openFenceChar = null;
          openFenceLen = 0;
          continue;
        }
        if (activeGenuiLines !== null) {
          activeGenuiLines.push(line);
        } else {
          out.push(line);
        }
        continue;
      }

      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch?.[1]) {
        const ch = openMatch[1][0] as "`" | "~";
        const info = (openMatch[2] ?? "").trim();
        if (ch === "~" || !info.includes("`")) {
          openFenceChar = ch;
          openFenceLen = openMatch[1].length;
          const fenceMeta = parseGenuiFenceHeader(info);
          if (fenceMeta) {
            activeGenuiTitle = fenceMeta.title ?? null;
            activeGenuiSummary = fenceMeta.summary ?? null;
            activeGenuiLines = [];
          } else {
            out.push(line);
          }
          continue;
        }
      }

      // Codex standalone visualization marker
      if (trimmed.startsWith(CODEX_VIS_PREFIX) && trimmed.endsWith("\uE201")) {
        const title = extractCodexVisualizationTitle(trimmed);
        const placeholder = formatVisualPlaceholder(title, mode);
        if (placeholder) out.push(placeholder);
        continue;
      }

      // `::genui{...}` directive
      const genui = parseGenuiDirectiveLine(line);
      if (genui) {
        const placeholder = formatVisualPlaceholder(genui.title ?? null, mode);
        if (placeholder) out.push(placeholder);
        continue;
      }

      // Generic `::directive{...}` line
      const genericDir = parseRamulusDirectiveLine(line);
      if (genericDir) {
        const title = genericDir.attrs.title || genericDir.attrs.label || null;
        if (mode === "plain" && title) out.push(`[${title}]`);
        else if (mode === "rich-markdown" && title) out.push(`> **${title}**`);
        continue;
      }

      out.push(degradeInlineReferencesOutsideCode(line, mode));
    }

    if (activeGenuiLines !== null) {
      const title = activeGenuiTitle ?? inferGenuiTitleFromHtml(activeGenuiLines.join("\n"));
      const placeholder = formatVisualPlaceholder(title, mode, activeGenuiSummary);
      if (placeholder) out.push(placeholder);
    }

    assembledParts.push(out.join("\n"));
  }

  const joined = assembledParts
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (mode === "preview") {
    return joined.replace(/\s+/gu, " ").trim();
  }
  return joined;
}
