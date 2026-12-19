// Wire protocol, key management, and mutual HMAC authentication for the Phase 2 Agent Process Relay
// (`agent-holder-daemon`). Kept pure-Node with zero native or heavy barrel dependencies.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentRelayAckFlags } from "./agent-relay-cursor.ts";
import { type ResolvedIpcEndpoint, resolveCanonicalIpcEndpoint } from "./ipc-endpoint.ts";

export * from "./agent-relay-cursor.ts";

export const AGENT_HOLDER_PROTOCOL_VERSION = 1;
export const DEFAULT_AGENT_HOLDER_IDLE_EXIT_MS = 5 * 60_000;
export const AGENT_HOLDER_MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const AGENT_HOLDER_EXIT_ENDPOINT_OCCUPIED = 0;

export type AgentHolderConfiguredMode = "auto" | "off";

export interface AgentHolderStatus {
  readonly mode: "holder" | "in-process";
  readonly configuredMode: AgentHolderConfiguredMode;
  readonly connected: boolean;
  readonly holderPid: number | null;
  readonly protocolVersion: number | null;
  readonly endpointPath: string | null;
  readonly adoptedCount: number;
  readonly activeCount: number;
  readonly fallbackReason: string | null;
}

export interface AgentHolderPaths {
  readonly holderDir: string;
  readonly keyPath: string;
  readonly endpoint: ResolvedIpcEndpoint;
}

export function resolveAgentHolderPaths(
  serviceDir: string,
  options: { platform?: NodeJS.Platform; tmpRoot?: string; userIdentity?: string | null } = {},
): AgentHolderPaths {
  const holderDir = join(resolve(serviceDir), "holder");
  const keyPath = join(holderDir, "agent-holder.key");
  const endpoint = resolveCanonicalIpcEndpoint({
    dir: holderDir,
    fileName: "agent-holder.sock",
    shortPrefix: "ragh",
    pipePrefix: "ramulus-agent",
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.tmpRoot ? { tmpRoot: options.tmpRoot } : {}),
    ...(options.userIdentity !== undefined ? { userIdentity: options.userIdentity } : {}),
  });
  return { holderDir, keyPath, endpoint };
}

const HEX_KEY_RE = /^[0-9a-f]{64}$/;

export function ensureAgentHolderKey(keyPath: string): string {
  const dir = resolve(keyPath, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const freshKey = randomBytes(32).toString("hex");
  try {
    writeFileSync(keyPath, `${freshKey}\n`, { flag: "wx", mode: 0o600 });
    return freshKey;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  }
  try {
    const existing = readFileSync(keyPath, "utf8").trim();
    if (HEX_KEY_RE.test(existing)) return existing;
  } catch {
    // Rewrite atomically if corrupt/unreadable.
  }
  const tmpPath = `${keyPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, `${freshKey}\n`, { mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on Windows.
  }
  renameSync(tmpPath, keyPath);
  return freshKey;
}

export function readAgentHolderKey(keyPath: string): string | null {
  try {
    const raw = readFileSync(keyPath, "utf8").trim();
    return HEX_KEY_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function computeAgentHolderClientProof(
  keyHex: string,
  params: {
    protocolVersion: number;
    serverNonce: string;
    clientNonce: string;
    hostId: string;
    dataEpoch: string;
    instanceId: string;
  },
): string {
  const payload = `agent-client:${params.protocolVersion}:${params.serverNonce}:${params.clientNonce}:${params.hostId}:${params.dataEpoch}:${params.instanceId}`;
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
}

export function computeAgentHolderServerProof(
  keyHex: string,
  params: {
    protocolVersion: number;
    clientNonce: string;
    serverNonce: string;
  },
): string {
  const payload = `agent-server:${params.protocolVersion}:${params.clientNonce}:${params.serverNonce}`;
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
}

export function verifyAgentHolderProof(actual: string, expected: string): boolean {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  if (actual.length !== expected.length || actual.length === 0) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseAgentHolderMode(raw: string | undefined): AgentHolderConfiguredMode {
  const norm = raw?.trim().toLowerCase();
  if (norm === "0" || norm === "off" || norm === "false" || norm === "disabled" || norm === "in-process") {
    return "off";
  }
  return "auto";
}

// ── Wire Message Types ───────────────────────────────────────────────────────────────────────────

export interface HeldAgentLine {
  readonly seq: number;
  readonly stream: "stdout" | "stderr";
  readonly line: string;
  readonly ts: number;
}

export interface HeldAgentProcessSnapshot {
  readonly id: string;
  readonly agentId: string;
  readonly executor: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly pid: number | null;
  readonly running: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly startedAt: number;
  readonly exitedAt: number | null;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly ackedSeq: number;
  readonly keepFromSeq: number | null;
  readonly bufferedLines: number;
  readonly bufferedBytes: number;
}

export interface AgentHolderSpawnParams {
  readonly id: string;
  readonly agentId: string;
  readonly executor: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly initialStdin?: string;
  readonly closeStdinAfterInitial?: boolean;
}

export interface AgentHolderAckParams {
  readonly id: string;
  readonly seq: number;
  readonly keepFrom?: number | null;
  readonly flags?: AgentRelayAckFlags;
}

export interface AgentHolderReplayResult {
  readonly snapshot: HeldAgentProcessSnapshot;
  readonly lines: readonly HeldAgentLine[];
  readonly truncated: boolean;
}

export interface AgentHolderPingResult {
  readonly holderPid: number;
  readonly startedAt: number;
  readonly protocolVersion: number;
  readonly activeCount: number;
  readonly totalCount: number;
}

export type AgentHolderServerMessage =
  | { readonly type: "idle" }
  | {
      readonly type: "challenge";
      readonly protocolVersion: number;
      readonly nonce: string;
      readonly holderPid: number;
      readonly startedAt: number;
    }
  | {
      readonly type: "auth_ok";
      readonly protocolVersion: number;
      readonly holderPid: number;
      readonly startedAt: number;
      readonly serverProof: string;
      readonly timelineReset: boolean;
    }
  | {
      readonly type: "auth_error";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly type: "res";
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "res";
      readonly id: string;
      readonly ok: false;
      readonly code: string;
      readonly error: string;
    }
  | {
      readonly type: "event";
      readonly event: "line";
      readonly id: string;
      readonly seq: number;
      readonly stream: "stdout" | "stderr";
      readonly line: string;
      readonly ts: number;
    }
  | {
      readonly type: "event";
      readonly event: "askAck";
      readonly id: string;
      readonly throughSeq: number;
      readonly bufferedBytes: number;
    }
  | {
      readonly type: "event";
      readonly event: "exit";
      readonly id: string;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly exitedAt: number;
      readonly lastSeq: number;
    }
  | {
      readonly type: "event";
      readonly event: "removed";
      readonly id: string;
    };

export type AgentHolderClientMessage =
  | {
      readonly type: "auth";
      readonly protocolVersion: number;
      readonly clientNonce: string;
      readonly hostId: string;
      readonly dataEpoch: string;
      readonly instanceId: string;
      readonly clientProof: string;
    }
  | {
      readonly type: "req";
      readonly id: string;
      readonly method: string;
      readonly params?: unknown;
    };
