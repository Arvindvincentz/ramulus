// Wire protocol, key management, and mutual HMAC authentication for the independent PTY Execution Holder.
// Kept pure-Node with zero native dependencies so `@ramulus/host-service` stays self-contained across
// Desktop, standalone Host, npm, Portable Linux, and Windows builds.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TerminalInfo } from "@ramulus/core";
import { type ResolvedIpcEndpoint, resolveCanonicalIpcEndpoint } from "./ipc-endpoint.ts";
import type { TerminalModes } from "./pty-vt-state.ts";

export const PTY_HOLDER_PROTOCOL_VERSION = 1;
export const DEFAULT_PTY_HOLDER_IDLE_EXIT_MS = 5 * 60_000;
export const PTY_HOLDER_MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** Special clean exit code returned when a racing holder spawn sees an already-live endpoint. */
export const PTY_HOLDER_EXIT_ENDPOINT_OCCUPIED = 0;

export type PtyHolderConfiguredMode = "auto" | "off";

export interface PtyHolderStatus {
  readonly mode: "holder" | "in-process";
  readonly configuredMode: PtyHolderConfiguredMode;
  readonly connected: boolean;
  readonly holderPid: number | null;
  readonly protocolVersion: number | null;
  readonly endpointPath: string | null;
  readonly adoptedCount: number;
  readonly fallbackReason: string | null;
}

export interface PtyHolderPaths {
  readonly holderDir: string;
  readonly keyPath: string;
  readonly endpoint: ResolvedIpcEndpoint;
}

export function resolvePtyHolderPaths(
  serviceDir: string,
  options: { platform?: NodeJS.Platform; tmpRoot?: string; userIdentity?: string | null } = {},
): PtyHolderPaths {
  const holderDir = join(resolve(serviceDir), "holder");
  const keyPath = join(holderDir, "pty-holder.key");
  const endpoint = resolveCanonicalIpcEndpoint({
    dir: holderDir,
    fileName: "pty-holder.sock",
    shortPrefix: "rpty",
    pipePrefix: "ramulus-pty",
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.tmpRoot ? { tmpRoot: options.tmpRoot } : {}),
    ...(options.userIdentity !== undefined ? { userIdentity: options.userIdentity } : {}),
  });
  return { holderDir, keyPath, endpoint };
}

const HEX_KEY_RE = /^[0-9a-f]{64}$/;

/**
 * Loads or atomically initializes the 32-byte per-home HMAC secret (`0o600`).
 * Uses exclusive `wx` creation so concurrent starters never overwrite each other's key.
 */
export function ensurePtyHolderKey(keyPath: string): string {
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
    // Fall through to atomic rewrite if unreadable/corrupt.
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

export function readPtyHolderKey(keyPath: string): string | null {
  try {
    const raw = readFileSync(keyPath, "utf8").trim();
    return HEX_KEY_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function computePtyHolderClientProof(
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
  const payload = `client:${params.protocolVersion}:${params.serverNonce}:${params.clientNonce}:${params.hostId}:${params.dataEpoch}:${params.instanceId}`;
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
}

export function computePtyHolderServerProof(
  keyHex: string,
  params: {
    protocolVersion: number;
    clientNonce: string;
    serverNonce: string;
  },
): string {
  const payload = `server:${params.protocolVersion}:${params.clientNonce}:${params.serverNonce}`;
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
}

export function verifyHexProof(actual: string, expected: string): boolean {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  if (actual.length !== expected.length || actual.length === 0) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── Wire Message Types ───────────────────────────────────────────────────────────────────────────

export interface HolderTerminalSnapshot {
  readonly info: TerminalInfo;
  readonly pid: number | null;
  readonly startOffset: number;
  readonly cursor: number;
  readonly modes?: TerminalModes;
}

export interface HolderAdoptedTerminal {
  readonly snapshot: HolderTerminalSnapshot;
  readonly replay: string;
  /** True when inline replay was deferred to keep `adoptAll` strictly within the IPC frame budget. */
  readonly replayDeferred?: boolean;
  /** Per-terminal loopback hook secret preserved strictly over authenticated Holder IPC (never exposed in TerminalInfo). */
  readonly activityToken?: string;
}

export interface HolderSpawnParams {
  readonly info: TerminalInfo;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly shell: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly command?: string | null;
  readonly activityToken?: string;
}

export interface HolderRestartParams {
  readonly id: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly shell: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly command?: string | null;
  readonly activityToken?: string;
}

export interface HolderPingResult {
  readonly holderPid: number;
  readonly startedAt: number;
  readonly protocolVersion: number;
  readonly activeCount: number;
  readonly totalCount: number;
}

export type PtyHolderServerMessage =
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
      readonly event: "data";
      readonly id: string;
      readonly data: string;
      readonly cursor: number;
      readonly lastActivityAt: number;
    }
  | {
      readonly type: "event";
      readonly event: "meta";
      readonly id: string;
      readonly oscTitle?: string | null;
      readonly cwd?: string;
      readonly updatedAt: number;
    }
  | {
      readonly type: "event";
      readonly event: "exit";
      readonly id: string;
      readonly exitCode: number | null;
      readonly exitedAt: number;
      readonly cursor: number;
    }
  | {
      readonly type: "event";
      readonly event: "removed";
      readonly id: string;
    };

export type PtyHolderClientMessage =
  | {
      readonly type: "auth";
      readonly protocolVersion: number;
      readonly clientNonce: string;
      readonly hostId: string;
      readonly dataEpoch: string;
      readonly instanceId: string;
      readonly proof: string;
    }
  | {
      readonly type: "req";
      readonly id: string;
      readonly method:
        | "ping"
        | "list"
        | "adoptAll"
        | "readReplay"
        | "spawn"
        | "write"
        | "resize"
        | "signal"
        | "pause"
        | "resume"
        | "updateMeta"
        | "restart"
        | "close"
        | "pruneExited"
        | "shutdown";
      readonly params?: unknown;
    };

export function parsePtyHolderMode(raw: string | undefined): PtyHolderConfiguredMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "off" || normalized === "0" || normalized === "false" || normalized === "disabled") {
    return "off";
  }
  return "auto";
}
