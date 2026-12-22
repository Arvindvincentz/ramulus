// Entry point: `node apps/host/src/main.ts [--port 4317] [--listen 127.0.0.1]`.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createAgentAdapters, setAgentSessionLauncher } from "@ramulus/agents";
import { HOST_MAINTENANCE_PATH } from "@ramulus/core";
import { DESKTOP_HOST_PROTOCOL } from "@ramulus/host-service";
import { parseAgentHolderMode } from "@ramulus/host-service/agent-relay";
import { installHangWatchdog } from "@ramulus/host-service/hang-watchdog";
import {
  claimRamulusProfile,
  ramulusCliName,
  ramulusProductName,
  resolveRamulusDistribution,
} from "@ramulus/host-service/paths";
import { parsePtyHolderMode } from "@ramulus/host-service/pty-holder";
import {
  acquireServiceLease,
  connectMaintenance,
  HOST_SHUTDOWN_DEADLINE_MS,
  idleLimit,
  isSessionEndpoint,
  launchInSession,
  localObservationPath,
  localObservationResponse,
  MANAGED_HOST_LIVENESS_VERSION,
  managedHostLivenessReply,
  managedInstanceId,
  previousDesktopWebAssets,
  readMacSession,
  recordManagedClosure,
  type SessionLaunchChild,
  type SessionLaunchSpec,
  withinLimit,
} from "@ramulus/host-service/runtime";
import { resolveUserShellEnv, sanitizeTempDirEnv } from "@ramulus/host-service/shell-env";
import { type AgentSocketServer, resolveAgentSocketPath, startAgentSocketServer } from "./agent-socket.ts";
import { agentSoftwareRoot } from "./agents/software.ts";
import { createHostComputerDaemonManager } from "./computer/daemon-manager.ts";
import { loadConfig } from "./config.ts";
import { watchHostNetwork } from "./connections/network-watch.ts";
import { configuredDirectRoutes, startConfiguredRelay } from "./connections/relay-runtime.ts";
import { listLanIps } from "./connections/remote-access.ts";
import type { DevChildMessage, DevParentMessage } from "./dev/protocol.ts";
import { createComputerExtension } from "./extensions/computer.ts";
import {
  createStaticPolicyProvider,
  exportManagedIdentity,
  loadManagedBootstrapFile,
} from "./extensions/managed-bootstrap.ts";
import { createHost, HOST_VERSION } from "./host.ts";
import { RuntimeManager } from "./runtime/manager.ts";
import { formatHostError, HostHealthRegistry, installProcessGuards } from "./runtime/resilience.ts";
import { attachServerUpgrade, createApp } from "./server.ts";
import { compactHostDatabase } from "./storage/compaction.ts";
import { preflightHostUpgrade } from "./storage/db.ts";
import { ensureHostCliShim } from "./util/cli-shim.ts";
import { isLoopbackRemoteAddress } from "./workspace/service-proxy.ts";

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--compact-db")) {
  const dryRun = rawArgs.includes("--dry-run");
  const pruneBackups = rawArgs.includes("--prune-backups");
  const skipLease = rawArgs.includes("--skip-lease");
  const json = rawArgs.includes("--json");
  let dataDirOverride: string | undefined;
  let dbPathOverride: string | undefined;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === "--data-dir") {
      const val = rawArgs[++i];
      if (!val || val.startsWith("--")) {
        console.error("Missing value for --data-dir");
        process.exit(1);
      }
      dataDirOverride = resolve(val);
    } else if (arg === "--db") {
      const val = rawArgs[++i];
      if (!val || val.startsWith("--")) {
        console.error("Missing value for --db");
        process.exit(1);
      }
      dbPathOverride = resolve(val);
    }
  }
  try {
    const cfg = loadConfig(process.env, []);
    const targetDataDir = dataDirOverride ?? (dbPathOverride ? dirname(dbPathOverride) : cfg.dataDir);
    const targetDbPath = dbPathOverride ?? join(targetDataDir, "host.db");
    const result = await compactHostDatabase(targetDbPath, {
      dataDir: targetDataDir,
      dryRun,
      pruneBackups,
      skipLease,
      env: process.env,
    });
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MiB`;
      console.log(
        `${dryRun ? "[dry-run] " : ""}host.db: ${mb(result.bytesBefore)} -> ${mb(result.bytesAfter)} (saved ${mb(result.bytesSaved)}) · rows compacted ${result.rowsCompacted}/${result.rowsScanned} · auto_vacuum ${result.autoVacuumBefore}->${result.autoVacuumAfter} · freelist ${result.freelistBefore}->${result.freelistAfter}${result.backupsPruned ? ` · backups pruned ${result.backupsPruned} (${mb(result.backupsBytesFreed)})` : ""} · ${result.durationMs}ms`,
      );
    }
    process.exit(0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) {
      console.log(JSON.stringify({ ok: false, error: message }));
    } else {
      console.error(message);
    }
    process.exit(1);
  }
}

const bootStart = performance.now();
const health = new HostHealthRegistry();
const config = loadConfig(process.env, rawArgs);
const distribution = config.distribution ?? resolveRamulusDistribution(process.env);
const productName = ramulusProductName(distribution);
const cliName = ramulusCliName(distribution);
let hangWatchdog: ReturnType<typeof installHangWatchdog> = null;
if (rawArgs.includes("--export-managed-identity")) {
  let signBootstrapSandboxId: string | undefined;
  const idx = rawArgs.indexOf("--sign-bootstrap");
  if (idx !== -1) {
    const val = rawArgs[idx + 1];
    if (!val || val.startsWith("--")) {
      console.error("Missing value for --sign-bootstrap");
      process.exit(1);
    }
    signBootstrapSandboxId = val;
  }
  try {
    const exported = await exportManagedIdentity(config.dataDir, signBootstrapSandboxId);
    console.log(JSON.stringify(exported));
    process.exit(0);
  } catch (error) {
    console.error(formatHostError(error));
    process.exit(1);
  }
}
if (rawArgs.includes("--preflight-host-db")) {
  try {
    console.log(
      JSON.stringify({
        ...preflightHostUpgrade(join(config.dataDir, "host.db"), process.env),
        releaseVersion: HOST_VERSION,
        maintenanceProtocol: 1,
        desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
      }),
    );
  } catch (error) {
    console.error(formatHostError(error));
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
const managed = managedInstanceId();
const loginSession = readMacSession();
const devIpc = !managed && process.env.RAMULUS_HOST_DEV === "1" && typeof process.send === "function";
const selfHotSwap = !devIpc && process.env.RAMULUS_HOST_HOT_SWAP === "1";
const instanceId = managed ?? randomUUID();
let app: ReturnType<typeof createApp> | undefined;
let relayApp: ReturnType<typeof createApp> | undefined;
let agentApp: ReturnType<typeof createApp> | undefined;
let agentSocket: AgentSocketServer | null = null;
function configureHttpServerTimeouts(srv: unknown): void {
  if (srv && typeof srv === "object" && "keepAliveTimeout" in srv) {
    const httpSrv = srv as { keepAliveTimeout: number; headersTimeout: number };
    httpSrv.keepAliveTimeout = 65_000;
    httpSrv.headersTimeout = 66_000;
  }
}

// Count in-flight mutations across every HTTP ingress, including Relay and Agent sockets.
let pendingWrites = 0;
let holdUntil = 0;
async function dispatch(request: Request, handler: () => Response | Promise<Response>) {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return handler();
  if (Date.now() < holdUntil)
    return new Response("Host is restarting", { status: 503, headers: { "Retry-After": "1" } });
  // Supervisor RPCs don't mutate application data. Counting the review itself would invent a busy job.
  if (new URL(request.url).pathname === HOST_MAINTENANCE_PATH) return handler();
  pendingWrites++;
  try {
    return await handler();
  } finally {
    pendingWrites--;
  }
}
const server = serve({
  fetch(request, context) {
    if (!app) return new Response("Host is starting", { status: 503 });
    const url = new URL(request.url);
    const remote = context.incoming.socket.remoteAddress ?? "127.0.0.1";
    if (request.method === "GET" && url.pathname === localObservationPath) {
      if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
        return new Response(null, { status: 404 });
      }
      let activity: ReturnType<typeof host.observeLocalActivity>;
      try {
        activity = host.observeLocalActivity();
      } catch {
        return new Response(null, { status: 503 });
      }
      return localObservationResponse(url.searchParams.get("nonce"), host.token, {
        hostId: host.hostId,
        instanceId,
        version: HOST_VERSION,
        activeAgents: activity.activeAgents,
        pendingAgents: activity.pendingAgents,
        busyJobs: activity.busyJobs + pendingWrites,
        activeTerminals: activity.activeTerminals,
        activeBrowsers: activity.activeBrowsers,
        activeComputers: activity.activeComputers,
        nextScheduleAt: activity.nextScheduleAt,
        activeAgentSummaries: activity.activeAgentSummaries,
      });
    }
    const current = app;
    const rawHostHeader = request.headers.get("host") ?? url.host;
    if (isLoopbackRemoteAddress(remote) && host.serviceProxy.matchHost(rawHostHeader)) {
      return host.serviceProxy
        .handleFetch(request, remote)
        .then((proxied) => proxied ?? dispatch(request, () => current.fetch(request, context)));
    }
    return dispatch(request, () => current.fetch(request, context));
  },
  hostname: config.host,
  port: config.port,
});
// Acquire the listening socket before creating the database or recovering interrupted turns.
await once(server, "listening");
server.on("error", (err) => {
  health.record({ subsystem: "transport", code: "http_server_error", severity: "error", detail: formatHostError(err) });
});
configureHttpServerTimeouts(server);
claimRamulusProfile(config.home, distribution);
const release = acquireServiceLease(join(config.dataDir, "instance.lease"), "Host data directory");
process.once("exit", release);
const resolvedBaseEnv =
  process.env.RAMULUS_SKIP_SHELL_ENV === "1" ? sanitizeTempDirEnv(process.env) : await resolveUserShellEnv(process.env);
for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
  if (process.env[key] !== undefined && resolvedBaseEnv[key] === undefined) {
    delete process.env[key];
  } else if (resolvedBaseEnv[key] !== undefined && process.env[key] !== resolvedBaseEnv[key]) {
    process.env[key] = resolvedBaseEnv[key];
  }
}
const baseEnv = resolvedBaseEnv;
const managedBootstrapPath = baseEnv.RAMULUS_MANAGED_BOOTSTRAP_FILE?.trim();
const managedBootstrap = managedBootstrapPath ? loadManagedBootstrapFile(managedBootstrapPath) : null;
if (managedBootstrap) {
  if (managedBootstrap.relayUrl && !baseEnv.RAMULUS_RELAY_URL) {
    baseEnv.RAMULUS_RELAY_URL = managedBootstrap.relayUrl;
  }
  if (managedBootstrap.relayRegistrationToken && !baseEnv.RAMULUS_RELAY_REGISTRATION_TOKEN) {
    baseEnv.RAMULUS_RELAY_REGISTRATION_TOKEN = managedBootstrap.relayRegistrationToken;
  }
  if (managedBootstrap.relayAccessToken && !baseEnv.RAMULUS_RELAY_ACCESS_TOKEN) {
    baseEnv.RAMULUS_RELAY_ACCESS_TOKEN = managedBootstrap.relayAccessToken;
  }
  if (managedBootstrap.gatewayUrl && !baseEnv.RAMULUS_AI_GATEWAY_URL) {
    baseEnv.RAMULUS_AI_GATEWAY_URL = managedBootstrap.gatewayUrl;
  }
  if (managedBootstrap.gatewayToken && !baseEnv.RAMULUS_AI_GATEWAY_TOKEN) {
    baseEnv.RAMULUS_AI_GATEWAY_TOKEN = managedBootstrap.gatewayToken;
  }
}
const managedPolicyProvider = createStaticPolicyProvider(managedBootstrap?.policy);
const runtimeManager = new RuntimeManager({ runtimesDir: config.runtimesDir, env: baseEnv });
const env = runtimeManager.resolveEnv(baseEnv);
let activeMacSessionLauncher: ((spec: SessionLaunchSpec) => SessionLaunchChild) | undefined;
const computerDaemon = createHostComputerDaemonManager({
  home: config.home,
  env,
  platform: process.platform,
});
const computerEnv: NodeJS.ProcessEnv = {
  ...env,
  RAMULUS_COMPUTER_SOCKET: computerDaemon.socketPath,
  RAMULUS_COMPUTER_MEDIA_SOCKET: computerDaemon.mediaSocketPath,
  ...(computerDaemon.binaryPath ? { RAMULUS_COMPUTER_BIN: computerDaemon.binaryPath } : {}),
};
let cliShimDir: string | undefined;
try {
  cliShimDir = ensureHostCliShim(config.dataDir, { env, distribution });
} catch (error) {
  health.record({
    subsystem: "startup",
    code: "cli_shim_failed",
    severity: "warn",
    detail: formatHostError(error),
  });
}
let settleUpgrade: (() => void) | undefined;
const host = createHost(config, {
  onUpgradeValidated(settle) {
    settleUpgrade = settle;
  },
  loginSessionId: (await loginSession)?.id,
  instanceId,
  health,
  env: baseEnv,
  runtimeManager,
  ...(managed && env.RAMULUS_MANAGED_HOST_ID ? { expectedHostId: env.RAMULUS_MANAGED_HOST_ID } : {}),
  onDbMigrationProgress(event) {
    if (event.phase === "backup") {
      console.log(`[host:db] Backing up host.db before migrating v${event.fromVersion} -> v${event.toVersion}`);
    } else if (event.phase === "step") {
      console.log(
        `[host:db] Applying SQLite migration v${event.currentVersion}/${event.toVersion}${event.stepName ? ` (${event.stepName})` : ""}`,
      );
    } else if (event.phase === "done") {
      console.log(
        `[host:db] SQLite schema migrated v${event.fromVersion} -> v${event.toVersion}${event.backupPath ? ` (backup: ${event.backupPath})` : ""}`,
      );
    }
    if (managed && process.connected) {
      process.send?.(
        {
          type: "migrating",
          instanceId: managed,
          phase: event.phase,
          fromVersion: event.fromVersion,
          toVersion: event.toVersion,
          currentVersion: event.currentVersion,
          ...(event.stepName ? { stepName: event.stepName } : {}),
        },
        () => {},
      );
    }
  },
  routes: configuredDirectRoutes(env),
  adapters: createAgentAdapters({
    env,
    gatewayProfileRoot: join(config.dataDir, "agent-gateways"),
    managedRoot: agentSoftwareRoot(config.dataDir),
    ...(cliShimDir ? { cliShimDir } : {}),
  }),
  agentSoftware: { env, autoCheckOnStart: true },
  computerSocketPath: computerDaemon.socketPath,
  computerMediaSocketPath: computerDaemon.mediaSocketPath,
  ensureComputerDaemon: (signal) => computerDaemon.ensureRunning(signal),
  computerExtensions: ({ ipcClient }) => [
    createComputerExtension({
      env: computerEnv,
      ipcClient,
      getSessionLauncher: () => activeMacSessionLauncher,
    }),
  ],
  ...(managedPolicyProvider ? { policyProvider: managedPolicyProvider } : {}),
  ptyHolder: {
    mode: parsePtyHolderMode(env.RAMULUS_PTY_HOLDER),
    serviceDir: join(config.home, "host-service"),
  },
  agentHolder: {
    mode: parseAgentHolderMode(env.RAMULUS_AGENT_HOLDER),
    serviceDir: join(config.home, "host-service"),
  },
});
await Promise.all([host.waitForPtyHolderReady(), host.waitForAgentHolderReady()]);
hangWatchdog = installHangWatchdog({
  role: "host",
  reportDir: join(config.dataDir, "diagnostics", "hang-reports"),
  onStallRecovered(ev) {
    console.warn(
      `[host] Main event loop stalled for ${ev.stallMs}ms${ev.lastBlockingCall ? ` during ${ev.lastBlockingCall}` : ""}`,
    );
  },
  onHangRecorded(ev) {
    console.error(`[host] Hang watchdog wrote report (${ev.elapsedMs}ms): ${ev.reportPath}`);
  },
});
if (managedBootstrap) {
  try {
    host.cloudAccount.bootstrapManagedHost(managedBootstrap.binding);
    void host.cloudAccount.sendHeartbeat().catch(() => {});
  } catch (error) {
    console.error("[host] Failed to apply RAMULUS_MANAGED_BOOTSTRAP_FILE:", formatHostError(error));
  }
}
void computerDaemon
  .ensureRunning()
  .then((ok) => {
    if (ok) void host.computerIpc.connect().catch(() => {});
  })
  .catch(() => {});
const boundAddress = server.address();
if (boundAddress && typeof boundAddress !== "string") {
  host.setBoundPort(boundAddress.port);
}
const detachUpgrade = attachServerUpgrade(server as Parameters<typeof attachServerUpgrade>[0], host);
function reserveActivity(limit: typeof idleLimit, expiresAt: number) {
  const remaining = expiresAt - Date.now();
  if (
    closing ||
    remaining <= 0 ||
    remaining > 3000 ||
    pendingWrites ||
    !withinLimit(limit, host.observeLocalActivity())
  )
    return false;
  holdUntil = expiresAt;
  return true;
}
const maintenance = connectMaintenance(managed, HOST_VERSION, reserveActivity);
app = createApp(host, { maintenance, ...(managed ? { previousAsset: previousDesktopWebAssets(config.home) } : {}) });
const resolvedAgentSocketPath = resolveAgentSocketPath(config.dataDir);
if (resolvedAgentSocketPath) {
  agentApp = createApp(host, { agentSocket: true });
  try {
    agentSocket = await startAgentSocketServer(resolvedAgentSocketPath, (request, context) => {
      const current = agentApp;
      return current
        ? dispatch(request, () => current.fetch(request, context))
        : new Response("Host is starting", { status: 503 });
    });
    host.setAgentSocketPath(agentSocket.socketPath);
  } catch (error) {
    agentApp = undefined;
    console.error("[host] Agent Unix socket startup failed (falling back to loopback HTTP):", error);
  }
}

const address = server.address();
let listeningUrl: string | null = null;
if (address && typeof address !== "string") {
  const hostname = address.family === "IPv6" ? `[${address.address}]` : address.address;
  listeningUrl = `http://${hostname}:${address.port}`;
  console.log(`${productName} Host ${config.hostName} listening on ${listeningUrl}`);
}
console.log(`Data: ${config.dataDir}${config.webDist ? ` · Web/H5: ${config.webDist}` : " · Web/H5 not built"}`);
if (config.host !== "127.0.0.1" && config.host !== "localhost" && config.host !== "::1") {
  console.log(`Reachable from other devices: pair a browser with \`${cliName} host pair\`.`);
}

let stopSelfHotWatcher: (() => void) | null = null;
let closing = false;
const isPrimaryLoopback =
  config.host === "127.0.0.1" || config.host === "localhost" || config.host === "::1" || config.host === "[::1]";
const boundPort = boundAddress && typeof boundAddress !== "string" ? boundAddress.port : config.port;

// Dynamic secondary LAN listeners: allow toggling "Allow LAN connections" without restarting
// or dropping loopback Desktop SSE connections.
interface LanListenerEntry {
  server: ReturnType<typeof serve>;
  detachUpgrade: () => void;
}
const lanListeners = new Map<string, LanListenerEntry>();
let lanSyncChain: Promise<void> = Promise.resolve();
let lanRetry: ReturnType<typeof setTimeout> | undefined;

async function closeLanServer(entry: LanListenerEntry): Promise<void> {
  entry.detachUpgrade();
  if ("closeAllConnections" in entry.server) entry.server.closeAllConnections();
  await new Promise<void>((resolve) => {
    entry.server.close(() => resolve());
  });
}

function syncLanListeners(enabled: boolean, attempt = 0): Promise<void> {
  lanSyncChain = lanSyncChain
    .catch(() => {})
    .then(async () => {
      clearTimeout(lanRetry);
      if (closing) return;
      if (!isPrimaryLoopback) {
        host.remoteAccess.setLanActive(true);
        return;
      }
      if (!enabled || boundPort <= 0) {
        const entries = [...lanListeners.values()];
        lanListeners.clear();
        await Promise.allSettled(entries.map((entry) => closeLanServer(entry)));
        host.remoteAccess.setLanActive(false);
        return;
      }
      // A just-resumed interface can be listed before it accepts binds. The
      // network fingerprint need not change again when it becomes usable.
      const retry = () => {
        const delay = [2_000, 10_000, 60_000][attempt];
        if (closing || delay === undefined) return;
        lanRetry = setTimeout(() => {
          if (!closing && host.remoteAccess.getConfig().lanEnabled) void syncLanListeners(true, attempt + 1);
        }, delay).unref();
      };
      let targetIps: Set<string>;
      try {
        targetIps = new Set(listLanIps());
      } catch (err) {
        console.warn("[host] Could not enumerate LAN interfaces:", err);
        host.remoteAccess.setLanActive(lanListeners.size > 0, [...lanListeners.keys()]);
        retry();
        return;
      }
      for (const [ip, entry] of [...lanListeners.entries()]) {
        if (!targetIps.has(ip)) {
          lanListeners.delete(ip);
          await closeLanServer(entry);
        }
      }
      for (const ip of targetIps) {
        if (lanListeners.has(ip) || closing) continue;
        let pending: LanListenerEntry["server"] | undefined;
        try {
          const lanServer = serve({
            fetch(request, context) {
              if (!app) return new Response("Host is starting", { status: 503 });
              const current = app;
              return dispatch(request, () => current.fetch(request, context));
            },
            hostname: ip,
            port: boundPort,
          });
          pending = lanServer;
          await new Promise<void>((resolve, reject) => {
            const onListening = () => {
              lanServer.off("error", onError);
              resolve();
            };
            const onError = (err: Error) => {
              lanServer.off("listening", onListening);
              reject(err);
            };
            lanServer.once("listening", onListening);
            lanServer.once("error", onError);
          });
          if (closing) {
            await new Promise<void>((resolve) => lanServer.close(() => resolve()));
            break;
          }
          configureHttpServerTimeouts(lanServer);
          lanServer.on("error", (err) => {
            health.record({
              subsystem: "transport",
              code: "lan_server_error",
              severity: "warn",
              detail: `${ip}:${boundPort} — ${formatHostError(err)}`,
            });
          });
          const lanDetach = attachServerUpgrade(lanServer as Parameters<typeof attachServerUpgrade>[0], host);
          lanListeners.set(ip, { server: lanServer, detachUpgrade: lanDetach });
        } catch (err) {
          console.warn(`[host] Could not bind LAN listener on ${ip}:${boundPort}:`, err);
          pending?.close();
        }
      }
      const bound = [...targetIps].filter((ip) => lanListeners.has(ip));
      host.remoteAccess.setLanActive(bound.length > 0, bound);
      if (bound.length < targetIps.size) retry();
    });
  return lanSyncChain;
}

async function closeAllLanListeners(): Promise<void> {
  clearTimeout(lanRetry);
  await lanSyncChain.catch(() => {});
  const entries = [...lanListeners.values()];
  lanListeners.clear();
  await Promise.allSettled(entries.map((entry) => closeLanServer(entry)));
}

type RelayHandle = Awaited<ReturnType<typeof startConfiguredRelay>>;
let relay: RelayHandle = null;
let activeRelayKey: string | null = null;
let relaySyncChain: Promise<void> = Promise.resolve();

function desiredRelayConfigKey(): { key: string | null; hasAnyEnv: boolean } {
  const hasAnyEnv = Boolean(
    env.RAMULUS_RELAY_URL?.trim() ||
      env.RAMULUS_RELAY_ADDITIONAL_URLS?.trim() ||
      env.RAMULUS_RELAY_REGISTRATION_TOKEN?.trim() ||
      env.RAMULUS_RELAY_ACCESS_TOKEN?.trim(),
  );
  const cfg = host.remoteAccess.getRelayRuntimeConfig();
  if (!cfg) return { key: null, hasAnyEnv };
  const entitlementsJwt = host.cloudAccount?.getEntitlementsJwt()?.trim() ?? "";
  const entHash = entitlementsJwt ? createHash("sha256").update(entitlementsJwt).digest("base64url").slice(0, 16) : "";
  const relaySuffix = env.RAMULUS_RELAY_ADDITIONAL_URLS?.trim() ?? "";
  return {
    key: `${cfg.relayUrl}\0${relaySuffix}\0${cfg.registrationToken}\0${cfg.accessToken}\0${entHash}`,
    hasAnyEnv,
  };
}

function syncRelayRuntime(): Promise<void> {
  relaySyncChain = relaySyncChain
    .catch(() => {})
    .then(async () => {
      if (closing) return;
      const { key, hasAnyEnv } = desiredRelayConfigKey();
      if (key === activeRelayKey && (key !== null || !hasAnyEnv)) return;

      const prev = relay;
      relay = null;
      activeRelayKey = null;
      relayApp = undefined;
      host.setRelayRoute(null);
      if (prev) {
        await prev.close().catch(() => {});
      }
      if (closing) return;

      if (!key) {
        if (hasAnyEnv) {
          host.remoteAccess.setRelayStatus({
            state: "error",
            connected: false,
            error: "Relay requires a valid WSS/loopback-WS URL and distinct 32–128 char URL-safe tokens",
            hostPublicKey: null,
          });
        } else {
          const mode = host.remoteAccess.getConfig().relayMode;
          host.remoteAccess.setRelayStatus({
            state: mode === "off" ? "off" : "unconfigured",
            connected: false,
            error: null,
            hostPublicKey: null,
          });
        }
        return;
      }

      try {
        relayApp = createApp(host, { relay: true, maintenance });
        const connector = await startConfiguredRelay(host, env, (request, relayPeer) => {
          const current = relayApp;
          return current
            ? dispatch(request, () => current.fetch(request, { relayPeer }))
            : new Response("Host is starting", { status: 503 });
        });
        if (!connector) {
          relayApp = undefined;
          host.setRelayRoute(null);
          return;
        }
        if (closing) {
          await connector.close();
          relayApp = undefined;
          host.setRelayRoute(null);
          return;
        }
        relay = connector;
        activeRelayKey = key;
      } catch (error) {
        relayApp = undefined;
        host.setRelayRoute(null);
        const msg = error instanceof Error ? error.message : String(error);
        host.remoteAccess.setRelayStatus({
          state: "error",
          connected: false,
          error: msg,
          hostPublicKey: null,
        });
        console.error("[host] Relay startup failed (local Host remains active):", error);
      }
    });
  return relaySyncChain;
}

host.remoteAccess.setRuntimeHooks({
  onLanEnabledChanged: (enabled) => syncLanListeners(enabled),
  onRelayConfigChanged: () => syncRelayRuntime(),
  onRelayPowerWake: () => {
    void relay?.probeNow(3_000).catch(() => {});
  },
});

const stopNetworkWatch = watchHostNetwork(
  () => host.peers.hasAutomaticRelayPeer() || host.remoteAccess.hasPathHintSubscribers(),
  () => host.remoteAccess.refreshRuntimeOnPowerWake(),
);

// Restore persisted LAN listener & Relay runtimes in the background after local HTTP is mounted.
if (host.remoteAccess.getConfig().lanEnabled && isPrimaryLoopback) {
  void syncLanListeners(true);
}
void syncRelayRuntime();

async function closeRelay(): Promise<void> {
  await Promise.race([
    relaySyncChain.catch(() => {}),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      timer.unref?.();
    }),
  ]);
  const active = relay;
  relay = null;
  activeRelayKey = null;
  if (active) {
    await active.close();
  }
}

async function shutdown(signal: string, fatal = false) {
  if (closing) return;
  closing = true;
  console.log(`Received ${signal}, closing Agent sessions…`);
  const hardWatchdog = setTimeout(() => {
    console.error(`[host] Shutdown exceeded ${HOST_SHUTDOWN_DEADLINE_MS}ms hard deadline; forcing exit`);
    try {
      release();
    } catch {
      // ignore lease release error during forced exit
    }
    try {
      if (managed) recordManagedClosure(config.home, managed, false);
    } catch {
      // ignore closure write error during forced exit
    }
    process.exit(1);
  }, HOST_SHUTDOWN_DEADLINE_MS);
  hardWatchdog.unref?.();
  stopSelfHotWatcher?.();
  stopSelfHotWatcher = null;
  stopNetworkWatch();
  detachUpgrade();
  app = undefined;
  relayApp = undefined;
  agentApp = undefined;
  host.setAgentSocketPath(null);
  const agentSocketClosed = agentSocket ? agentSocket.close() : Promise.resolve();
  agentSocket = null;
  const listenerClosed = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if ("closeAllConnections" in server) server.closeAllConnections();
  try {
    await hangWatchdog?.stop();
    const results = await Promise.allSettled([listenerClosed, closeAllLanListeners(), agentSocketClosed, closeRelay()]);
    await host.close();
    await computerDaemon.stop().catch(() => {});
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Host transport cleanup failed",
      );
    release();
    clearTimeout(hardWatchdog);
    if (managed) recordManagedClosure(config.home, managed, true);
    // Resources closed cleanly, but a fatal runtime fault still needs supervisor recovery.
    process.exit(fatal ? 1 : 0);
  } catch (error) {
    console.error("Host resource cleanup failed:", error);
    release();
    clearTimeout(hardWatchdog);
    if (managed) recordManagedClosure(config.home, managed, false);
    process.exit(1);
  }
}
settleUpgrade?.();
// Install runtime process guards only after startup, socket bind, lease acquisition, and Host boot succeed,
// so fatal startup failures (EADDRINUSE, active lease conflict, corrupt schema) still fail fast with exit code 1.
installProcessGuards({
  health,
  onFatal(reason) {
    void shutdown(reason, true);
  },
});
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
if (managed) {
  process.on("disconnect", () => void shutdown("supervisor disconnect"));
  process.on(
    "message",
    (
      message: {
        type?: unknown;
        instanceId?: unknown;
        endpoint?: unknown;
        sessionId?: unknown;
        requestId?: unknown;
        expiresAt?: unknown;
      } | null,
    ) => {
      if (message?.type === "shutdown" && message.instanceId === managed) void shutdown("supervisor request");
      if (closing || !process.connected) return;
      if (
        message?.type === "reserveIdle" &&
        message.instanceId === managed &&
        typeof message.requestId === "string" &&
        typeof message.expiresAt === "number"
      ) {
        let idle = false;
        try {
          idle = reserveActivity(idleLimit, message.expiresAt);
        } catch {
          /* An unavailable observation must never permit replacement. */
        }
        process.send?.({ type: "idleReserved", requestId: message.requestId, instanceId: managed, idle }, () => {});
        return;
      }
      if (process.platform === "darwin" && message?.type === "agent.session" && message.instanceId === managed) {
        const { endpoint, sessionId } = message;
        if (isSessionEndpoint(endpoint) && typeof sessionId === "string" && /^[0-9a-f]{1,8}$/.test(sessionId)) {
          const macLauncher = (spec: SessionLaunchSpec) => launchInSession(endpoint, spec);
          activeMacSessionLauncher = macLauncher;
          setAgentSessionLauncher(macLauncher);
          host.browser.setSessionLauncher(macLauncher);
          computerDaemon.setSessionLauncher(macLauncher, sessionId);
          host.extensions.invalidateProbeCache();
          host.runtime.invalidateAllIdleSessions();
          void host.executors
            .recoverLoginSession(sessionId)
            .catch(() => console.warn("[host] Could not recheck Agent availability after login"));
        }
      }
      const reply = managedHostLivenessReply(message, managed);
      if (reply) process.send?.(reply, () => {});
    },
  );
  if (process.connected)
    process.send?.(
      { type: "ready", instanceId: managed, idleReservation: true, livenessVersion: MANAGED_HOST_LIVENESS_VERSION },
      (error) => {
        if (error) void shutdown("supervisor disconnect");
      },
    );
  else void shutdown("supervisor disconnect");
}

if (devIpc || selfHotSwap) {
  const srcDir = dirname(fileURLToPath(import.meta.url));
  const { createAppHotSwapper, startSelfHotWatcher } = await import("./dev/hot-swap.ts");
  const swapper = createAppHotSwapper({
    srcDir,
    host,
    includeRelay: true,
    includeAgentSocket: Boolean(agentSocket),
    onSwap({ app: nextApp, relayApp: nextRelayApp, agentApp: nextAgentApp }) {
      if (closing) return;
      app = nextApp;
      if (nextRelayApp && relay) relayApp = nextRelayApp;
      if (nextAgentApp && agentSocket) agentApp = nextAgentApp;
    },
  });
  if (devIpc) {
    const reply = (msg: DevChildMessage) => {
      if (process.connected) process.send?.(msg);
    };
    process.on("disconnect", () => void shutdown("dev runner disconnect"));
    process.on("message", (raw: DevParentMessage | null) => {
      if (!raw || typeof raw !== "object") return;
      if (raw.type === "dev.shutdown") {
        void shutdown("dev reload");
      } else if (raw.type === "dev.hotSwap") {
        void swapper.swap().then((result) => {
          reply({ type: "dev.hotSwapped", requestId: raw.requestId, ...result });
        });
      } else if (raw.type === "dev.queryStatus") {
        const activeTurns = host.repo.activeAgentStatusRows().filter((a) => host.runtime.isActive(a.id)).length;
        reply({
          type: "dev.status",
          requestId: raw.requestId,
          activeTurns,
          openTerminals: host.terminals.activeCount(),
        });
      }
    });
    reply({
      type: "dev.ready",
      pid: process.pid,
      url: listeningUrl,
      instanceId,
      hydratedExecutors: host.executors.hasHydrated(),
      startupMs: Math.round(performance.now() - bootStart),
    });
  } else if (selfHotSwap) {
    stopSelfHotWatcher = startSelfHotWatcher(srcDir, swapper);
  }
}
