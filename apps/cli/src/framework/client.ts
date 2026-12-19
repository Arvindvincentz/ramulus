// Unified CLI Host client factory with strict Pinned Agent Mode and Multi-Host fan-out.
// Every CLI command talks exclusively through @ramulus/client (zero raw fetch calls).
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { HostRequestError } from "@ramulus/client/errors";
import type { HostClient } from "@ramulus/client/host-client";
import type {
  CompanionStreamPhase,
  CompanionTraceStreamEvent,
  GitCloneProgressEvent,
  HistoryIndexStreamEvent,
  HostEvent,
  McpOAuthStreamEvent,
  RemoteHostBinding,
  SlashCommandsStreamEvent,
  Snapshot,
  SoftwareStreamEvent,
  StreamDelta,
  StreamDeltaBatch,
  WorkspaceChangesStreamEvent,
  WorktreeDiscoveryStreamEvent,
} from "@ramulus/core";
import {
  ramulusCliName,
  ramulusHostPort,
  resolveRamulusDistribution,
  resolveRamulusPaths,
} from "@ramulus/host-service/paths";
import { bindingAlias, findHost, readCliDefaultHost } from "../host-bindings.ts";
import { flagBool, flagStr, type ParsedArgs } from "./args.ts";
import { CliError, EXIT_AUTH, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_USAGE } from "./envelope.ts";
import { trackHostClient } from "./host-identity.ts";
import { createUnixSocketFetch } from "./unix-fetch.ts";

export interface TargetConnection {
  label: string;
  local: boolean;
  agentMode: boolean;
  client: HostClient;
  close(): void;
}

export function requireHostMethod<Key extends keyof HostClient>(
  client: HostClient,
  name: Key,
): NonNullable<HostClient[Key]> {
  const method = client[name];
  if (typeof method !== "function") {
    throw new CliError({ exitCode: EXIT_ERROR, code: "unsupported", message: `The Host does not expose ${name}` });
  }
  return method.bind(client) as NonNullable<HostClient[Key]>;
}

export function ramulusHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolveRamulusPaths(env).home;
}

function readListenOverrideUrl(home: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(home, "host-service", "listen.json"), "utf8")) as {
      baseUrl?: unknown;
    } | null;
    if (!raw || typeof raw.baseUrl !== "string") return null;
    const candidate = raw.baseUrl.trim().replace(/\/+$/, "");
    const parsed = new URL(candidate);
    if (
      parsed.origin !== candidate ||
      parsed.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export function localBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const envUrl = env.RAMULUS_HOST_URL?.trim();
  const envPort = env.RAMULUS_HOST_PORT?.trim();
  const fallback =
    !envUrl && !envPort
      ? (readListenOverrideUrl(ramulusHome(env)) ??
        `http://127.0.0.1:${ramulusHostPort(resolveRamulusDistribution(env))}`)
      : `http://127.0.0.1:${envPort || ramulusHostPort(resolveRamulusDistribution(env))}`;
  const url = (envUrl || fallback).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_host_url",
      message: `RAMULUS_HOST_URL "${url}" is not a valid URL.`,
    });
  }
  if (
    parsed.origin !== url ||
    !["http:", "https:"].includes(parsed.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
  ) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "non_loopback_host_url",
      message: `RAMULUS_HOST_URL must be a loopback origin. Connect remote Hosts via \`${ramulusCliName(resolveRamulusDistribution(env))} host add\`.`,
    });
  }
  return url;
}

export function isAgentMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RAMULUS_AGENT_TOKEN?.trim());
}

function readLocalOperatorToken(env: NodeJS.ProcessEnv): string {
  const file = join(ramulusHome(env), "host", "token");
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw new CliError({
      exitCode: EXIT_AUTH,
      code: "host_token_missing",
      message: `Cannot read Host operator token (${file}). Start the Host first: pnpm host`,
    });
  }
}

export async function openLocalClient(env: NodeJS.ProcessEnv = process.env): Promise<TargetConnection> {
  const { createHostClient } = await import("@ramulus/client/host-client");
  const baseUrl = localBaseUrl(env);
  const agentToken = env.RAMULUS_AGENT_TOKEN?.trim();
  if (agentToken) {
    const rawSocket = env.RAMULUS_HOST_SOCKET?.trim();
    if (rawSocket && !isAbsolute(rawSocket)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_host_socket",
        message: `RAMULUS_HOST_SOCKET "${rawSocket}" must be an absolute socket path.`,
      });
    }
    const socketFetch = rawSocket && process.platform !== "win32" ? createUnixSocketFetch(rawSocket) : undefined;
    return {
      label: "agent-pinned",
      local: true,
      agentMode: true,
      client: trackHostClient(
        createHostClient({
          baseUrl,
          agentToken,
          ...(socketFetch ? { fetch: socketFetch } : {}),
        }),
      ),
      close: () => {},
    };
  }
  const token = readLocalOperatorToken(env);
  return {
    label: "local",
    local: true,
    agentMode: false,
    client: trackHostClient(
      createHostClient({
        baseUrl,
        token,
      }),
    ),
    close: () => {},
  };
}

/**
 * Resolves the target Host client(s) for a CLI command.
 * Enforces Pinned Agent Mode: when `RAMULUS_AGENT_TOKEN` is set, `--host <other>`,
 * `--hosts`, and `--all-hosts` are strictly rejected (exit 3) and operator token is NEVER read.
 */
export async function resolveTargets(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TargetConnection[]> {
  const requestedHost = flagStr(parsed, "host");
  const requestedHostsCsv = flagStr(parsed, "hosts");
  const allHosts = flagBool(parsed, "all-hosts");

  if (isAgentMode(env)) {
    if ((requestedHost && requestedHost !== "local") || requestedHostsCsv || allHosts) {
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: "agent_mode_pinned",
        message: "Pinned Agent Mode (RAMULUS_AGENT_TOKEN) forbids switching Host targets (--host/--hosts/--all-hosts).",
        hint: "Use cross-Host delegation via your local Host (`ramulus agent delegate --target-host <peerHostId>`) if granted.",
      });
    }
    return [await openLocalClient(env)];
  }

  const local = await openLocalClient(env);
  const host = requestedHost ?? readCliDefaultHost(ramulusHome(env)) ?? "local";
  if (host === "local" && !requestedHostsCsv && !allHosts) return [local];
  const registry = local.client.hostConnections;
  if (!registry) throw new Error("Local Host connections are unavailable");
  const bindings = await registry.read();
  const { createRemoteHostConnection, defaultRouteFetch } = await import("@ramulus/client/remote-host");
  const open = (binding: RemoteHostBinding): TargetConnection => {
    const connection = createRemoteHostConnection(binding, defaultRouteFetch);
    connection.start();
    return {
      label: bindingAlias(binding),
      local: false,
      agentMode: false,
      client: trackHostClient(connection.client),
      close: () => connection.stop(),
    };
  };
  if (allHosts) {
    return [local, ...bindings.hosts.filter((row) => row.enabled).map(({ binding }) => open(binding))];
  }
  const names = requestedHostsCsv
    ?.split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names?.length === 0) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_hosts",
      message: "--hosts requires a comma-separated list",
    });
  }
  const targets = (names ?? [host]).map((name) => {
    if (name === "local") return null;
    const row = findHost(bindings, name);
    if (!row) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "host_not_found",
        message: "Paired Host not found. Run ramulus host list.",
      });
    }
    if (!row.enabled) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "host_paused",
        message: "This Host connection is paused. Reconnect it in Host settings.",
      });
    }
    return row.binding;
  });
  return targets.map((binding) => (binding ? open(binding) : local));
}

export async function resolveSingleTarget(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TargetConnection> {
  if (flagBool(parsed, "all-hosts") || flagStr(parsed, "hosts")) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "multi_host_not_supported",
      message: "This command targets a single Host. Use `--host <name>` instead of `--all-hosts`/`--hosts`.",
    });
  }
  const [target] = await resolveTargets(parsed, env);
  if (!target) throw new Error("No Host target resolved");
  return target;
}

export type WaitableHostEvent =
  | HostEvent
  | CompanionStreamPhase
  | CompanionTraceStreamEvent
  | StreamDelta
  | StreamDeltaBatch
  | SoftwareStreamEvent
  | SlashCommandsStreamEvent
  | WorkspaceChangesStreamEvent
  | WorktreeDiscoveryStreamEvent
  | HistoryIndexStreamEvent
  | McpOAuthStreamEvent
  | GitCloneProgressEvent;

function isFatalWaitError(err: unknown): boolean {
  return (
    err instanceof HostRequestError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429
  );
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Deterministic, reconnect-resilient SSE event waiter (replaces polling loops for `agent wait`,
 * `assignment wait`, and handoff waits). On clean EOF or transient stream errors, backs off with
 * bounded delay, fetches a fresh `snapshot()` to recover any missed events, and resumes observing
 * until the wall-clock deadline expires.
 */
export async function waitUntilHostEvent<T>(
  client: HostClient,
  options: {
    since: number;
    timeoutMs: number;
    check: (ev: WaitableHostEvent) => T | null | undefined;
    checkSnapshot?: (snap: Snapshot) => T | null | undefined;
    reconnectBaseMs?: number;
    reconnectMaxMs?: number;
  },
): Promise<{ timedOut: false; result: T } | { timedOut: true }> {
  const timeoutMs = Math.max(0, options.timeoutMs);
  if (timeoutMs === 0) return { timedOut: true };
  const deadline = Date.now() + timeoutMs;
  const baseBackoffMs = Math.max(10, options.reconnectBaseMs ?? 150);
  const maxBackoffMs = Math.max(baseBackoffMs, options.reconnectMaxMs ?? 2_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let cursor = options.since;
  let attempt = 0;

  try {
    while (!controller.signal.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { timedOut: true };

      if (attempt > 0) {
        const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attempt - 1, 5), remaining);
        const awake = await sleepAbortable(delay, controller.signal);
        if (!awake || controller.signal.aborted) return { timedOut: true };

        try {
          const snap = await client.snapshot(controller.signal);
          if (options.checkSnapshot) {
            const snapMatch = options.checkSnapshot(snap);
            if (snapMatch !== null && snapMatch !== undefined) {
              controller.abort();
              return { timedOut: false, result: snapMatch };
            }
            if (snap.seq > cursor || snap.seq < cursor) cursor = snap.seq;
          } else if (snap.seq < cursor) {
            cursor = snap.seq;
          }
        } catch (err) {
          if (controller.signal.aborted) return { timedOut: true };
          if (isFatalWaitError(err)) throw err;
          attempt++;
          continue;
        }
      }

      let sawEvent = false;
      try {
        // CLI state waits consume durable updates and never need token-by-token text deltas.
        for await (const ev of client.observe(cursor, controller.signal, undefined, { focus: [] })) {
          if (ev.type === "browser.cursor") continue;
          sawEvent = true;
          if ("seq" in ev && typeof ev.seq === "number" && ev.seq > cursor) {
            cursor = ev.seq;
          }
          const matched = options.check(ev);
          if (matched !== null && matched !== undefined) {
            controller.abort();
            return { timedOut: false, result: matched };
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return { timedOut: true };
        if (isFatalWaitError(err)) throw err;
      }

      if (controller.signal.aborted) return { timedOut: true };
      attempt = sawEvent ? 1 : attempt + 1;
    }
    return { timedOut: true };
  } finally {
    clearTimeout(timer);
  }
}
