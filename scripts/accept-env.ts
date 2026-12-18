// Isolated Acceptance Environment Harness (`pnpm accept:env`).
// Spins up a clean, task-owned test-port Host + Dev H5 (default) — or Prod H5 / Host-only /
// Desktop Dev / Multi-Host (+ optional local Relay) only when strictly needed — with complete
// env/home/port isolation, outer Ramulus token stripping, `inner-ramulus` CLI shim(s),
// optional Git workspace seeding, targeted Host/Peer/Relay restart, and auto-TTL watchdog teardown.

import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { releaseBudget, reserve } from "./ci/local-budget.mjs";

type AcceptMode = "dev-h5" | "prod-h5" | "host-only" | "desktop" | "multi-host";
type SeedMode = "empty" | "workspace" | "git-worktree";
type ComputerMode = "off" | "isolated";

interface AcceptPeerState {
  alias: string;
  hostPort: number;
  hostUrl: string;
  homeDir: string;
  spacesDir: string;
  hostTokenFile: string;
  innerCli: string;
  workspaceId: string | null;
  workspacePath: string | null;
  hostId: string | null;
  paired: boolean;
  pid: number | null;
  log: string;
}

interface AcceptRelayState {
  port: number;
  url: string;
  httpUrl: string;
  secretFile: string;
  pid: number | null;
  log: string;
}

interface DevAcceptFaultConfig {
  offline?: boolean;
  latencyMs?: number;
  dropSse?: boolean;
  dropWs?: boolean;
  failPathPrefix?: string;
  failStatus?: number;
}

interface AcceptEnvState {
  budgetId?: string;
  version: 1;
  name: string;
  mode: AcceptMode;
  seed: SeedMode;
  computer: ComputerMode;
  hotReload: boolean;
  rootDir: string;
  homeDir: string;
  spacesDir: string;
  tmpDir: string;
  artifactsDir: string;
  logsDir: string;
  hostPort: number;
  hostUrl: string;
  webPort: number | null;
  webUrl: string | null;
  fixturesUrl: string | null;
  pairUrl: string | null;
  hostTokenFile: string;
  faultFile: string;
  innerCli: string;
  workspaceId: string | null;
  workspacePath: string | null;
  computerBin: string | null;
  peers: AcceptPeerState[];
  relay: AcceptRelayState | null;
  pids: {
    host: number | null;
    web: number | null;
    desktop: number | null;
    relay: number | null;
    watchdog: number | null;
  };
  logs: {
    host: string;
    web: string | null;
    desktop: string | null;
    relay: string | null;
  };
  source: {
    repoRoot: string;
    gitHead: string | null;
    gitDirty: boolean;
  };
  createdAt: number;
  expiresAt: number | null;
}

const DEFAULT_HOST_PORT = 4317;
const DEFAULT_RELAY_PORT = 4318;
const DEFAULT_TTL_MS = 30 * 60_000;
const MAX_PEERS = 4;
const STATE_FILENAME = "accept-state.json";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostMainEntry = resolve(repoRoot, "apps/host/src/main.ts");
const hostDevEntry = resolve(repoRoot, "apps/host/src/dev.ts");
const relayMainEntry = resolve(repoRoot, "apps/relay/src/main.ts");
const cliEntry = resolve(repoRoot, "apps/cli/src/main.ts");
const webDir = resolve(repoRoot, "apps/web");
const webDistDir = resolve(webDir, "dist");
const viteBin = resolve(webDir, "node_modules/vite/bin/vite.js");
const thisScript = fileURLToPath(import.meta.url);

/** Outer Ramulus session / Host-internal variables that must never leak into the isolated SUT. */
const OUTER_RAMULUS_ENV_KEYS = new Set([
  "RAMULUS_AGENT_TOKEN",
  "RAMULUS_AGENT_ID",
  "RAMULUS_HOST_SOCKET",
  "RAMULUS_HOST_URL",
  "RAMULUS_HOST_PORT",
  "RAMULUS_HOST_LISTEN",
  "RAMULUS_HOST_NAME",
  "RAMULUS_HOST_TOKEN",
  "RAMULUS_CLI_BIN",
  "RAMULUS_SKILLS_DIR",
  "RAMULUS_INSTRUCTIONS_FILE",
  "RAMULUS_WORKSPACE_ID",
  "RAMULUS_PROJECT_ID",
  "RAMULUS_BUILTINS_DIR",
  "RAMULUS_HOME",
  "RAMULUS_DATA_DIR",
  "RAMULUS_SPACES_DIR",
  "RAMULUS_PERSONAL_DIR",
  "RAMULUS_WEB_DIST",
  "RAMULUS_LAN_ORIGIN",
  "RAMULUS_TAILSCALE_ORIGIN",
  "RAMULUS_RELAY_URL",
  "RAMULUS_RELAY_REGISTRATION_TOKEN",
  "RAMULUS_RELAY_ACCESS_TOKEN",
  "RAMULUS_RELAY_MASTER_SECRET",
  "RAMULUS_RELAY_ROUTES_FILE",
  "RAMULUS_RELAY_ENROLLMENT_KEY",
  "RAMULUS_RELAY_HOST",
  "RAMULUS_RELAY_PORT",
  "RAMULUS_RELAY_WEB_DIST",
  "RAMULUS_RELAY_PUBLIC_URL",
  "RAMULUS_VAULT_KEY_FILE",
  "RAMULUS_PUSH_GATEWAY_TOKEN",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_URL",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN",
  "RAMULUS_DESKTOP_RENDER_BRIDGE_URL",
  "RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN",
  "RAMULUS_COMPUTER_SOCKET",
  "RAMULUS_COMPUTER_MEDIA_SOCKET",
  "RAMULUS_COMPUTER_OWNER_PID",
  "RAMULUS_COMPUTER_AUTOSTART",
  "RAMULUS_COMPUTER_BIN",
  "RAMULUS_MANAGED_INSTANCE_ID",
  "RAMULUS_MANAGED_HOST_ID",
  "RAMULUS_COMPANION_ID",
  "RAMULUS_COMPANION_ROLE",
  "RAMULUS_COMPANION_WORKER_ID",
  "RAMULUS_COMPANION_DELEGATION_ID",
  "RAMULUS_COMPANION_SCRATCH_DIR",
  "RAMULUS_SPEC_SOURCE_ID",
  "RAMULUS_SPEC_CHANGE_ID",
  "RAMULUS_ACCEPT_FAULT_FILE",
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "hot-reload",
  "build",
  "reuse",
  "all",
  "keep-artifacts",
  "help",
  "relay",
  "no-pair",
  "no-web",
  "offline",
  "drop-sse",
  "drop-ws",
  "clear",
  "skip-screenshots",
]);

function usage(): string {
  return [
    "Usage: pnpm accept:env <subcommand> [options]",
    "",
    "Subcommands:",
    "  up            Start an isolated acceptance environment (default: --mode dev-h5 --seed workspace)",
    "  status        Inspect one or all acceptance environments and live health",
    "  cli           Run the inner Ramulus CLI against primary or a peer Host (pass args after --)",
    "  restart-host  Restart primary Host, a specific peer (--target peer-1), or local relay (--target relay)",
    "  fault         Inject or clear live weak-net / SSE / WS / HTTP faults on Dev H5 proxy (no restart)",
    "  smoke         Run a one-command automated acceptance sweep (WS proxy, fault recovery, restart, screenshots)",
    "  down          Stop process groups and clean up one (--name) or all (--all) environments",
    "",
    "Common options:",
    "  --name <slug>              Task-owned environment slug (auto-generated on `up` if omitted)",
    "  --root <dir>               Base directory outside the repo (default: $RAMULUS_ACCEPT_ROOT or <tmpdir>/ramulus-accept)",
    "  --json                     Print structured JSON output",
    "",
    "`up` options:",
    "  --mode <mode>              dev-h5 (default) | prod-h5 | host-only | desktop | multi-host",
    "  --seed <seed>              workspace (default) | git-worktree | empty",
    "  --computer <mode>          off (default) | isolated",
    "  --computer-bin <path>      Explicit ramulus-computer binary when --computer isolated",
    "  --host-port <port>         Explicit primary Host port (never 4317; auto-picked if omitted)",
    "  --web-port <port>          Explicit Vite dev H5 port (auto-picked if omitted)",
    "  --hot-reload               Use apps/host/src/dev.ts instead of apps/host/src/main.ts",
    "  --build                    Build @ramulus/web automatically in prod-h5 mode",
    "  --fault <spec>             Initial Dev H5 fault spec (e.g. latency=300,drop-sse,drop-ws,offline)",
    "  --reuse                    Reuse an already running environment with the same --name",
    "  --ttl <dur>                Auto-teardown idle TTL (default: 30m; e.g. 15m, 2h, 0 to disable)",
    "",
    "`fault` options (live Dev H5 proxy fault injection):",
    "  --offline                  Return HTTP 503 for all /api/* requests and WS upgrades",
    "  --latency <ms>             Add artificial delay (0-30000 ms) before proxying /api/*",
    "  --drop-sse                 Return HTTP 503 for /api/events SSE streams",
    "  --drop-ws                  Reject /api/* WebSocket upgrades with HTTP 503",
    "  --fail-path <prefix>       Return --fail-status (default 502) for /api/* matching prefix",
    "  --fail-status <400-599>    HTTP status code for --fail-path (default: 502)",
    "  --clear                    Remove all active faults immediately",
    "",
    "`smoke` options:",
    "  --skip-screenshots         Skip outer Ramulus Browser multi-viewport screenshot capture",
    "  --browser-smoke            Verify Dev H5 mounts in system headless Chrome/Chromium with zero page/console errors",
    "  --tablet-cdp               Run standalone headless CDP tablet geometry sweep (`accept:tablet --driver cdp`)",
    "  --prod-h5                  Also verify built Web bundle: unpaired 401 guard, `/pair#<code>` cookie auth, reload survival",
    "  --multi-host               Also verify isolated multi-Host + loopback Relay pairing and restart recovery",
    "  --build                    Build `@ramulus/web` before `--prod-h5` smoke if needed",
    "  --keep-artifacts           Keep logs/ and artifacts/ after teardown (auto-kept on failure or screenshots)",
    "",
    "`multi-host` options (escalate ONLY for T5 multi-Host / Relay / cross-Host workflows):",
    "  --peers <1-4>              Number of isolated Peer Hosts alongside primary (default: 1)",
    "  --relay                    Start an isolated loopback Relay and auto-provision primary + peers",
    "  --no-pair                  Skip automatic peer pairing (leave hosts unpaired for manual pairing tests)",
    "  --no-web                   Skip Vite Dev H5 attached to primary (headless multi-Host CLI/API mode)",
    "",
    "`cli` / `restart-host` targeting:",
    "  --target <name>            primary (default) | peer-1..peer-4 | relay (`restart-host` only)",
    "",
    "`down` options:",
    "  --all                      Tear down all environments under --root",
    "  --keep-artifacts           Preserve logs/ and artifacts/ directories after stopping processes",
  ].join("\n");
}

function fail(message: string, json: boolean, code = 1): never {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  } else {
    console.error(`[accept:env] ${message}`);
  }
  process.exit(code);
}

function sanitizeName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!cleaned) throw new Error(`Invalid environment name: "${raw}"`);
  return cleaned;
}

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "0" || trimmed === "off" || trimmed === "none") return 0;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed);
  if (!match?.[1]) throw new Error(`Invalid duration "${raw}" (expected e.g. 30m, 2h, 600s, or 0)`);
  const n = Number(match[1]);
  const unit = match[2] ?? "m";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "h" ? 3_600_000 : 60_000;
  return Math.round(n * mult);
}

function canonicalReal(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    let cur = abs;
    const tail: string[] = [];
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail);
      } catch {
        // Walk upward to nearest existing ancestor.
      }
    }
  }
}

function isInsideDir(parent: string, child: string): boolean {
  const p = canonicalReal(parent);
  const c = canonicalReal(child);
  const rel = relative(p, c);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function resolveBaseRoot(explicitRoot: string | undefined): string {
  const raw = explicitRoot?.trim() || process.env.RAMULUS_ACCEPT_ROOT?.trim() || join(tmpdir(), "ramulus-accept");
  const resolved = resolve(raw);
  if (isInsideDir(repoRoot, resolved)) {
    throw new Error(
      `Refusing --root inside the Git repository (${resolved}). Choose an out-of-repo directory or set RAMULUS_ACCEPT_ROOT.`,
    );
  }
  return resolved;
}

function stripOuterRamulusEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const normalized = process.platform === "win32" ? key.toUpperCase() : key;
    if (OUTER_RAMULUS_ENV_KEYS.has(normalized)) continue;
    out[key] = value;
  }
  return out;
}

function parsePort(raw: string | undefined, label: string): number | null {
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`Invalid ${label}: "${raw}"`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${label}: ${port}`);
  if (port === DEFAULT_HOST_PORT || port === DEFAULT_RELAY_PORT) {
    throw new Error(`Refusing ${label}=${port} to protect the user's live Ramulus Host/Relay.`);
  }
  return port;
}

function parsePeerCount(raw: string | undefined): number {
  if (raw === undefined) return 1;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`Invalid --peers value: "${raw}"`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PEERS) {
    throw new Error(`--peers must be between 1 and ${MAX_PEERS} (got ${raw})`);
  }
  return n;
}

function allocateFreePort(reserved: ReadonlySet<number> = new Set()): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral TCP port")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else if (port === DEFAULT_HOST_PORT || port === DEFAULT_RELAY_PORT || reserved.has(port)) {
          resolvePort(allocateFreePort(reserved));
        } else {
          resolvePort(port);
        }
      });
    });
  });
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcessGroup(pid: number | null | undefined, graceMs = 4_000): Promise<void> {
  if (!isPidAlive(pid) || !pid) return;
  const sendSignal = (sig: NodeJS.Signals) => {
    if (process.platform === "win32") {
      try {
        process.kill(pid, sig);
      } catch {
        // Already exited.
      }
      return;
    }
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // Already exited.
      }
    }
  };

  sendSignal("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await delay(100);
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
  } else {
    sendSignal("SIGKILL");
  }
  const killDeadline = Date.now() + 1_500;
  while (Date.now() < killDeadline && isPidAlive(pid)) {
    await delay(50);
  }
}

function readGitSourceInfo(): { repoRoot: string; gitHead: string | null; gitDirty: boolean } {
  const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
  return {
    repoRoot,
    gitHead: head.status === 0 ? head.stdout.trim() || null : null,
    gitDirty: status.status === 0 ? status.stdout.trim().length > 0 : false,
  };
}

function readState(envDir: string): AcceptEnvState | null {
  const path = join(envDir, STATE_FILENAME);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as AcceptEnvState;
    return {
      ...parsed,
      faultFile: parsed.faultFile ?? join(envDir, "fault.json"),
      peers: Array.isArray(parsed.peers) ? parsed.peers : [],
      relay: parsed.relay ?? null,
      pids: {
        host: parsed.pids?.host ?? null,
        web: parsed.pids?.web ?? null,
        desktop: parsed.pids?.desktop ?? null,
        relay: parsed.pids?.relay ?? null,
        watchdog: parsed.pids?.watchdog ?? null,
      },
      logs: {
        host: parsed.logs?.host ?? join(envDir, "logs", "host.log"),
        web: parsed.logs?.web ?? null,
        desktop: parsed.logs?.desktop ?? null,
        relay: parsed.logs?.relay ?? null,
      },
    };
  } catch {
    return null;
  }
}

function writeState(state: AcceptEnvState): void {
  writeFileSync(join(state.rootDir, STATE_FILENAME), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function buildInnerHostEnv(opts: {
  displayName: string;
  homeDir: string;
  spacesDir: string;
  tmpDir: string;
  hostUrl: string;
  computer: ComputerMode;
  computerBin: string | null;
  webDist?: string | null;
}): NodeJS.ProcessEnv {
  const env = stripOuterRamulusEnv(process.env);
  env.RAMULUS_HOME = opts.homeDir;
  env.RAMULUS_SPACES_DIR = opts.spacesDir;
  env.RAMULUS_VAULT_FILE_ONLY = "1";
  env.RAMULUS_SKIP_SHELL_ENV = "1";
  env.RAMULUS_HOST_NAME = opts.displayName;
  // Advertise loopback route so `host invite` works cleanly for local Peer Hosts and Mobile Simulators
  // while keeping `--listen 127.0.0.1` strictly loopback-bound.
  env.RAMULUS_LAN_ORIGIN = opts.hostUrl;
  env.TMPDIR = opts.tmpDir;
  env.TMP = opts.tmpDir;
  env.TEMP = opts.tmpDir;
  if (opts.webDist) env.RAMULUS_WEB_DIST = opts.webDist;
  const desktopDir = join(opts.homeDir, "desktop");
  mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  if (opts.computer === "off") {
    env.RAMULUS_COMPUTER_AUTOSTART = "0";
    env.RAMULUS_COMPUTER_BIN = join(desktopDir, "__computer_disabled__");
    env.RAMULUS_COMPUTER_SOCKET = join(desktopDir, "computer-off.sock");
    env.RAMULUS_COMPUTER_MEDIA_SOCKET = join(desktopDir, "computer-off-media.sock");
  } else {
    env.RAMULUS_COMPUTER_AUTOSTART = "1";
    const computerSockets = resolveIsolatedComputerSocketPaths(desktopDir);
    env.RAMULUS_COMPUTER_SOCKET = computerSockets.socketPath;
    env.RAMULUS_COMPUTER_MEDIA_SOCKET = computerSockets.mediaSocketPath;
    if (opts.computerBin) env.RAMULUS_COMPUTER_BIN = opts.computerBin;
  }
  return env;
}

function resolveIsolatedComputerSocketPaths(desktopDir: string): { socketPath: string; mediaSocketPath: string } {
  if (process.platform === "win32") {
    const hash = createHash("sha256").update(desktopDir).digest("hex").slice(0, 12);
    return {
      socketPath: `\\\\.\\pipe\\ramulus-computer-${hash}`,
      mediaSocketPath: `\\\\.\\pipe\\ramulus-computer-media-${hash}`,
    };
  }
  const directControl = join(desktopDir, "computer.sock");
  const directMedia = join(desktopDir, "computer-media.sock");
  if (Buffer.byteLength(directMedia, "utf8") <= 96) {
    return { socketPath: directControl, mediaSocketPath: directMedia };
  }
  // macOS sockaddr_un.sun_path limit is 104 bytes; use `/tmp` (independent of TMPDIR)
  // to match daemon-manager.ts & desktop/computer.ts across up and restart-host.
  const hash = createHash("sha256").update(desktopDir).digest("hex").slice(0, 12);
  return {
    socketPath: join("/tmp", `rc-${hash}.sock`),
    mediaSocketPath: join("/tmp", `rc-${hash}-m.sock`),
  };
}

function buildInnerCliEnv(target: { homeDir: string; hostUrl: string; tmpDir: string }): NodeJS.ProcessEnv {
  const env = stripOuterRamulusEnv(process.env);
  env.RAMULUS_HOME = target.homeDir;
  env.RAMULUS_HOST_URL = target.hostUrl;
  env.TMPDIR = target.tmpDir;
  env.TMP = target.tmpDir;
  env.TEMP = target.tmpDir;
  return env;
}

function writeInnerCliShim(
  binDir: string,
  shimName: string,
  target: { homeDir: string; hostUrl: string; tmpDir: string },
): string {
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    const cmdPath = join(binDir, `${shimName}.cmd`);
    const lines = [
      "@echo off",
      "setlocal",
      ...[...OUTER_RAMULUS_ENV_KEYS].map((k) => `set "${k}="`),
      `set "RAMULUS_HOME=${target.homeDir}"`,
      `set "RAMULUS_HOST_URL=${target.hostUrl}"`,
      `set "TMPDIR=${target.tmpDir}"`,
      `set "TMP=${target.tmpDir}"`,
      `set "TEMP=${target.tmpDir}"`,
      `"${process.execPath}" "${cliEntry}" %*`,
      "",
    ];
    writeFileSync(cmdPath, lines.join("\r\n"), "utf8");
    return cmdPath;
  }

  const shPath = join(binDir, shimName);
  const shQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const unsetKeys = [...OUTER_RAMULUS_ENV_KEYS].join(" ");
  const script = [
    "#!/bin/sh",
    "set -eu",
    `unset ${unsetKeys} || true`,
    `export RAMULUS_HOME=${shQuote(target.homeDir)}`,
    `export RAMULUS_HOST_URL=${shQuote(target.hostUrl)}`,
    `export TMPDIR=${shQuote(target.tmpDir)}`,
    `export TMP=${shQuote(target.tmpDir)}`,
    `export TEMP=${shQuote(target.tmpDir)}`,
    `exec ${shQuote(process.execPath)} ${shQuote(cliEntry)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(shPath, script, { encoding: "utf8", mode: 0o700 });
  chmodSync(shPath, 0o700);
  return shPath;
}

function spawnDetachedLogged(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
): ChildProcess {
  mkdirSync(dirname(options.logPath), { recursive: true, mode: 0o700 });
  const fd = openSync(options.logPath, "a", 0o600);
  try {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

function probeHttpOk(url: string, headers: Record<string, string> = {}, timeoutMs = 1_500): Promise<boolean> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolveProbe(ok);
    };
    const req = httpRequest(url, { method: "GET", headers, timeout: timeoutMs }, (res) => {
      const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
      res.resume();
      res.once("end", () => finish(ok));
      res.once("close", () => finish(ok));
      res.once("error", () => finish(false));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

async function waitForHostReady(
  hostUrl: string,
  tokenFile: string,
  pid: number,
  logPath: string,
  timeoutMs = 25_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2_000) : "";
      throw new Error(`Isolated Host exited during startup (pid ${pid}). Log tail:\n${tail}`);
    }
    if (existsSync(tokenFile)) {
      const token = readFileSync(tokenFile, "utf8").trim();
      if (token && (await probeHttpOk(`${hostUrl}/api/snapshot`, { authorization: `Bearer ${token}` }, 1_500))) {
        return token;
      }
    }
    await delay(150);
  }
  const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2_000) : "";
  throw new Error(`Timed out waiting for isolated Host at ${hostUrl}. Log tail:\n${tail}`);
}

async function waitForRelayReady(httpUrl: string, pid: number, logPath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2_000) : "";
      throw new Error(`Isolated Relay exited during startup (pid ${pid}). Log tail:\n${tail}`);
    }
    if (await probeHttpOk(`${httpUrl}/v1/info`, {}, 1_500)) return;
    await delay(150);
  }
  const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2_000) : "";
  throw new Error(`Timed out waiting for isolated Relay at ${httpUrl}. Log tail:\n${tail}`);
}

async function waitForWebReady(webUrl: string, pid: number, logPath: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const origin = webUrl.replace(/\/+$/, "");
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2_000) : "";
      throw new Error(`Vite Dev H5 server exited during startup (pid ${pid}). Log tail:\n${tail}`);
    }
    const [pageOk, apiOk] = await Promise.all([
      probeHttpOk(`${origin}/`, {}, 2_000),
      probeHttpOk(`${origin}/api/snapshot`, {}, 2_000),
    ]);
    if (pageOk && apiOk) return;
    await delay(200);
  }
  const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-2_000) : "";
  throw new Error(`Timed out waiting for Dev H5 at ${webUrl}. Log tail:\n${tail}`);
}

function runInnerCliJson<T>(
  target: { homeDir: string; hostUrl: string; tmpDir: string },
  cliArgs: readonly string[],
): T {
  const stdout = execFileSync(process.execPath, [cliEntry, ...cliArgs, "--json"], {
    cwd: repoRoot,
    env: buildInnerCliEnv(target),
    encoding: "utf8",
    timeout: 25_000,
  });
  return JSON.parse(stdout) as T;
}

async function provisionAndWaitRelay(
  target: { homeDir: string; hostUrl: string; tmpDir: string },
  relayUrl: string,
  timeoutMs = 12_000,
): Promise<void> {
  runInnerCliJson(target, ["host", "relay", "--provision", "--mode", "self_hosted", "--url", relayUrl]);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = runInnerCliJson<{ data?: { relay?: { connected?: boolean; state?: string } | null } }>(target, [
      "host",
      "relay",
    ]);
    if (res.data?.relay?.connected) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for isolated Host at ${target.hostUrl} to connect to Relay ${relayUrl}`);
}

function initDisposableGitRepo(wsDir: string, withFeatureBranch: boolean): void {
  mkdirSync(wsDir, { recursive: true });
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: wsDir,
    GIT_AUTHOR_NAME: "Ramulus Accept",
    GIT_AUTHOR_EMAIL: "accept@ramulus.local",
    GIT_COMMITTER_NAME: "Ramulus Accept",
    GIT_COMMITTER_EMAIL: "accept@ramulus.local",
  };
  const git = (gitArgs: readonly string[]) => {
    const res = spawnSync("git", gitArgs, { cwd: wsDir, env: gitEnv, encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`git ${gitArgs.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
    }
  };
  git(["init", "-b", "main"]);
  writeFileSync(join(wsDir, "README.md"), "# Disposable Acceptance Workspace\n", "utf8");
  writeFileSync(join(wsDir, "app.txt"), "initial\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "chore: initial acceptance seed"]);
  if (withFeatureBranch) {
    git(["checkout", "-b", "feat/demo"]);
    writeFileSync(join(wsDir, "feature.txt"), "demo branch change\n", "utf8");
    git(["add", "feature.txt"]);
    git(["commit", "-m", "feat: seed demo branch"]);
    git(["checkout", "main"]);
  }
}

function spawnWatchdog(statePath: string): number | null {
  const child = spawn(process.execPath, [thisScript, "_watchdog", "--state", statePath], {
    cwd: repoRoot,
    env: stripOuterRamulusEnv(process.env),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return child.pid ?? null;
}

interface ParsedFlags {
  flags: Map<string, string | boolean>;
  positionals: string[];
  passthrough: string[];
}

function parseArgs(argv: readonly string[]): ParsedFlags {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  const passthrough: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (afterDashDash) {
      passthrough.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
        continue;
      }
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(key)) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
      continue;
    }
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals, passthrough };
}

function strFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const v = flags.get(key);
  return v === true || v === "true" || v === "1";
}

async function checkEnvHealth(state: AcceptEnvState): Promise<{
  hostAlive: boolean;
  hostHealthy: boolean;
  webAlive: boolean;
  webHealthy: boolean;
  desktopAlive: boolean;
  relayAlive: boolean;
  relayHealthy: boolean;
  peers: Array<{ alias: string; alive: boolean; healthy: boolean }>;
  expired: boolean;
}> {
  const hostAlive = isPidAlive(state.pids.host);
  let hostHealthy = false;
  if (hostAlive && existsSync(state.hostTokenFile)) {
    const token = readFileSync(state.hostTokenFile, "utf8").trim();
    if (token) {
      hostHealthy = await probeHttpOk(`${state.hostUrl}/api/snapshot`, { authorization: `Bearer ${token}` }, 1_200);
    }
  }
  const webAlive = state.pids.web ? isPidAlive(state.pids.web) : false;
  let webHealthy = false;
  if (state.webUrl && (webAlive || state.mode === "prod-h5")) {
    webHealthy = await probeHttpOk(state.webUrl, {}, 1_200);
  }
  const desktopAlive = state.pids.desktop ? isPidAlive(state.pids.desktop) : false;
  const relayAlive = state.relay?.pid ? isPidAlive(state.relay.pid) : false;
  const relayHealthy =
    relayAlive && state.relay ? await probeHttpOk(`${state.relay.httpUrl}/v1/info`, {}, 1_200) : false;

  const peers = await Promise.all(
    state.peers.map(async (peer) => {
      const alive = isPidAlive(peer.pid);
      let healthy = false;
      if (alive && existsSync(peer.hostTokenFile)) {
        const token = readFileSync(peer.hostTokenFile, "utf8").trim();
        if (token) {
          healthy = await probeHttpOk(`${peer.hostUrl}/api/snapshot`, { authorization: `Bearer ${token}` }, 1_200);
        }
      }
      return { alias: peer.alias, alive, healthy };
    }),
  );

  const expired = state.expiresAt !== null && Date.now() >= state.expiresAt;
  return { hostAlive, hostHealthy, webAlive, webHealthy, desktopAlive, relayAlive, relayHealthy, peers, expired };
}

function readDetachedHolderPids(homeDir: string): number[] {
  const holderDir = join(homeDir, "host-service", "holder");
  const pids: number[] = [];
  for (const name of ["pty-holder.pid", "agent-holder.pid"]) {
    const file = join(holderDir, name);
    if (!existsSync(file)) continue;
    try {
      const parsed = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
      if (Number.isInteger(parsed) && parsed > 1) pids.push(parsed);
    } catch {
      // Ignore unreadable PID marker during teardown.
    }
  }
  return pids;
}

async function teardownState(state: AcceptEnvState, keepArtifacts: boolean): Promise<void> {
  const holderPids = [
    ...readDetachedHolderPids(state.homeDir),
    ...state.peers.flatMap((peer) => readDetachedHolderPids(peer.homeDir)),
  ];
  await Promise.all([
    stopProcessGroup(state.pids.desktop),
    stopProcessGroup(state.pids.web),
    stopProcessGroup(state.pids.host),
    ...state.peers.map((peer) => stopProcessGroup(peer.pid)),
    ...holderPids.map((pid) => stopProcessGroup(pid, 2_000)),
    stopProcessGroup(state.relay?.pid ?? state.pids.relay),
    stopProcessGroup(state.pids.watchdog, 1_000),
  ]);
  releaseBudget(state.budgetId);
  if (!keepArtifacts) {
    rmSync(state.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    return;
  }
  // Keep logs/ and artifacts/, remove state/home/peers/relay/tmp/workspace/bin/fault so no stale sockets or secrets remain.
  for (const sub of ["home", "spaces", "peers", "relay", "tmp", "workspace", "bin", "fault.json", STATE_FILENAME]) {
    rmSync(join(state.rootDir, sub), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function spawnRelayProcess(relay: AcceptRelayState, tmpDir: string): number {
  const secret = readFileSync(relay.secretFile, "utf8").trim();
  const relayEnv = stripOuterRamulusEnv(process.env);
  relayEnv.RAMULUS_RELAY_HOST = "127.0.0.1";
  relayEnv.RAMULUS_RELAY_PORT = String(relay.port);
  relayEnv.RAMULUS_RELAY_MASTER_SECRET = secret;
  relayEnv.TMPDIR = tmpDir;
  relayEnv.TMP = tmpDir;
  relayEnv.TEMP = tmpDir;
  const proc = spawnDetachedLogged(process.execPath, [relayMainEntry], {
    cwd: repoRoot,
    env: relayEnv,
    logPath: relay.log,
  });
  if (!proc.pid) throw new Error("Failed to spawn isolated Relay process");
  return proc.pid;
}

async function cmdUp(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const name = sanitizeName(strFlag(parsed.flags, "name") ?? `accept-${Date.now().toString(36)}`);
  const modeRaw = strFlag(parsed.flags, "mode") ?? "dev-h5";
  if (
    modeRaw !== "dev-h5" &&
    modeRaw !== "prod-h5" &&
    modeRaw !== "host-only" &&
    modeRaw !== "desktop" &&
    modeRaw !== "multi-host"
  ) {
    throw new Error(`Invalid --mode "${modeRaw}" (expected dev-h5 | prod-h5 | host-only | desktop | multi-host)`);
  }
  const mode: AcceptMode = modeRaw;

  const seedRaw = strFlag(parsed.flags, "seed") ?? "workspace";
  if (seedRaw !== "empty" && seedRaw !== "workspace" && seedRaw !== "git-worktree") {
    throw new Error(`Invalid --seed "${seedRaw}" (expected workspace | git-worktree | empty)`);
  }
  const seed: SeedMode = seedRaw;

  const compRaw = strFlag(parsed.flags, "computer") ?? "off";
  if (compRaw !== "off" && compRaw !== "isolated") {
    throw new Error(`Invalid --computer "${compRaw}" (expected off | isolated)`);
  }
  const computer: ComputerMode = compRaw;
  const computerBin = strFlag(parsed.flags, "computer-bin")?.trim() || null;
  const hotReload = boolFlag(parsed.flags, "hot-reload");
  const autoBuild = boolFlag(parsed.flags, "build");
  const reuse = boolFlag(parsed.flags, "reuse");
  const enableRelay = boolFlag(parsed.flags, "relay");
  const autoPair = !boolFlag(parsed.flags, "no-pair");
  const includeDevWeb = mode === "dev-h5" || (mode === "multi-host" && !boolFlag(parsed.flags, "no-web"));
  const peerCount = mode === "multi-host" ? parsePeerCount(strFlag(parsed.flags, "peers")) : 0;
  const ttlRaw = strFlag(parsed.flags, "ttl");
  const ttlMs = ttlRaw !== undefined ? parseDurationMs(ttlRaw) : DEFAULT_TTL_MS;

  const envDir = join(baseRoot, name);
  const existing = readState(envDir);
  if (existing) {
    const health = await checkEnvHealth(existing);
    const peersAllHealthy = health.peers.every((p) => p.healthy);
    const relayOk = !existing.relay || health.relayHealthy;
    const webOk = !existing.webUrl || existing.mode === "prod-h5" || health.webHealthy;
    if (reuse && health.hostHealthy && peersAllHealthy && relayOk && webOk) {
      if (json) {
        process.stdout.write(`${JSON.stringify({ ok: true, reused: true, ...existing }, null, 2)}\n`);
      } else {
        console.log(`[accept:env] Reusing live environment "${existing.name}" (${existing.mode})`);
        console.log(`  Primary:   ${existing.hostUrl}`);
        if (existing.webUrl) console.log(`  Web/H5:    ${existing.webUrl}`);
        if (existing.fixturesUrl) console.log(`  Fixtures:  ${existing.fixturesUrl}`);
        if (existing.relay) console.log(`  Relay:     ${existing.relay.url}`);
        for (const p of existing.peers) {
          console.log(`  Peer ${p.alias}: ${p.hostUrl} (${p.paired ? "paired" : "unpaired"}) cli=${p.innerCli}`);
        }
        console.log(`  Inner CLI: ${existing.innerCli}`);
      }
      return;
    }
    const anyAlive =
      health.hostAlive ||
      health.webAlive ||
      health.desktopAlive ||
      health.relayAlive ||
      health.peers.some((p) => p.alive);
    if (anyAlive) {
      throw new Error(
        `Acceptance environment "${name}" is already running at ${envDir}. Pass --reuse or run \`pnpm accept:env down --name ${name}\`.`,
      );
    }
    await teardownState(existing, false);
  }

  const budgetId = await reserve(`accept:env ${name}`, { state: join(envDir, STATE_FILENAME) });
  if (mode === "prod-h5") {
    if (autoBuild || !existsSync(join(webDistDir, "index.html"))) {
      if (!autoBuild) {
        throw new Error(
          `apps/web/dist/index.html is missing for --mode prod-h5. Run \`pnpm --filter @ramulus/web build\` or pass --build.`,
        );
      }
      const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
      const buildRes = spawnSync(pnpmCmd, ["--filter", "@ramulus/web", "build"], {
        cwd: repoRoot,
        stdio: json ? "pipe" : "inherit",
        encoding: "utf8",
      });
      if (buildRes.status !== 0) {
        throw new Error(`@ramulus/web build failed: ${(buildRes.stderr || buildRes.stdout || "").slice(-1_200)}`);
      }
    }
  }

  const reservedPorts = new Set<number>();
  const hostPort = parsePort(strFlag(parsed.flags, "host-port"), "--host-port") ?? (await allocateFreePort());
  reservedPorts.add(hostPort);

  const webPort = includeDevWeb
    ? (parsePort(strFlag(parsed.flags, "web-port"), "--web-port") ?? (await allocateFreePort(reservedPorts)))
    : null;
  if (webPort) reservedPorts.add(webPort);

  const relayPort = enableRelay ? await allocateFreePort(reservedPorts) : null;
  if (relayPort) reservedPorts.add(relayPort);

  const homeDir = join(envDir, "home");
  const spacesDir = join(envDir, "spaces");
  const tmpDir = join(envDir, "tmp");
  const artifactsDir = join(envDir, "artifacts");
  const logsDir = join(envDir, "logs");
  const binDir = join(envDir, "bin");
  for (const dir of [envDir, homeDir, spacesDir, tmpDir, artifactsDir, logsDir, binDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const hostUrl = `http://127.0.0.1:${hostPort}`;
  const hostTokenFile = join(homeDir, "host", "token");
  const faultFile = join(envDir, "fault.json");
  const hostLog = join(logsDir, "host.log");
  const webLog = includeDevWeb ? join(logsDir, "web.log") : null;
  const desktopLog = mode === "desktop" ? join(logsDir, "desktop.log") : null;
  const relayLog = relayPort ? join(logsDir, "relay.log") : null;
  const innerCli = writeInnerCliShim(binDir, "inner-ramulus", { homeDir, hostUrl, tmpDir });
  if (mode === "multi-host") {
    writeInnerCliShim(binDir, "inner-ramulus-primary", { homeDir, hostUrl, tmpDir });
  }

  const relayState: AcceptRelayState | null =
    relayPort && relayLog
      ? {
          port: relayPort,
          url: `ws://127.0.0.1:${relayPort}`,
          httpUrl: `http://127.0.0.1:${relayPort}`,
          secretFile: join(envDir, "relay", "master-secret"),
          pid: null,
          log: relayLog,
        }
      : null;

  const state: AcceptEnvState = {
    version: 1,
    name,
    mode,
    seed,
    computer,
    hotReload,
    rootDir: envDir,
    budgetId,
    homeDir,
    spacesDir,
    tmpDir,
    artifactsDir,
    logsDir,
    hostPort,
    hostUrl,
    webPort,
    webUrl: includeDevWeb && webPort ? `http://127.0.0.1:${webPort}/` : mode === "prod-h5" ? `${hostUrl}/` : null,
    fixturesUrl: includeDevWeb && webPort ? `http://127.0.0.1:${webPort}/fixtures.html` : null,
    pairUrl: null,
    hostTokenFile,
    faultFile,
    innerCli,
    workspaceId: null,
    workspacePath: null,
    computerBin,
    peers: [],
    relay: relayState,
    pids: { host: null, web: null, desktop: null, relay: null, watchdog: null },
    logs: { host: hostLog, web: webLog, desktop: desktopLog, relay: relayLog },
    source: readGitSourceInfo(),
    createdAt: Date.now(),
    expiresAt: ttlMs > 0 ? Date.now() + ttlMs : null,
  };

  try {
    // 0. Start optional isolated loopback Relay before provisioning Hosts.
    if (state.relay) {
      mkdirSync(dirname(state.relay.secretFile), { recursive: true, mode: 0o700 });
      writeFileSync(state.relay.secretFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
      const relayPid = spawnRelayProcess(state.relay, tmpDir);
      state.relay.pid = relayPid;
      state.pids.relay = relayPid;
      writeState(state);
      await waitForRelayReady(state.relay.httpUrl, relayPid, state.relay.log);
    }

    // 1. Start isolated primary Host.
    const hostEntry = hotReload ? hostDevEntry : hostMainEntry;
    const hostEnv = buildInnerHostEnv({
      displayName: mode === "multi-host" ? `Ramulus Accept (${name} · primary)` : `Ramulus Accept (${name})`,
      homeDir,
      spacesDir,
      tmpDir,
      hostUrl,
      computer,
      computerBin,
      webDist: mode === "prod-h5" ? webDistDir : null,
    });
    const hostProc = spawnDetachedLogged(
      process.execPath,
      [hostEntry, "--listen", "127.0.0.1", "--port", String(hostPort)],
      { cwd: repoRoot, env: hostEnv, logPath: hostLog },
    );
    state.pids.host = hostProc.pid ?? null;
    if (!state.pids.host) throw new Error("Failed to spawn isolated Host process");
    writeState(state);

    await waitForHostReady(hostUrl, hostTokenFile, state.pids.host, hostLog);

    if (state.relay) {
      await provisionAndWaitRelay({ homeDir, hostUrl, tmpDir }, state.relay.url);
    }

    // 2. Seed disposable Git workspace on primary if requested.
    if (seed !== "empty") {
      const wsPath = join(envDir, "workspace");
      initDisposableGitRepo(wsPath, seed === "git-worktree");
      const added = runInnerCliJson<{ data?: { workspaceId?: string; id?: string } }>({ homeDir, hostUrl, tmpDir }, [
        "workspace",
        "add",
        wsPath,
        "--name",
        `accept-${name}`,
      ]);
      state.workspacePath = wsPath;
      state.workspaceId = added.data?.workspaceId ?? added.data?.id ?? null;
    }

    // 3. For multi-host mode, spin up isolated Peer Hosts (and optionally provision Relay + auto-pair into primary).
    if (mode === "multi-host") {
      for (let idx = 1; idx <= peerCount; idx += 1) {
        const alias = `peer-${idx}`;
        const peerPort = await allocateFreePort(reservedPorts);
        reservedPorts.add(peerPort);
        const peerUrl = `http://127.0.0.1:${peerPort}`;
        const peerRoot = join(envDir, "peers", alias);
        const peerHome = join(peerRoot, "home");
        const peerSpaces = join(peerRoot, "spaces");
        mkdirSync(peerHome, { recursive: true, mode: 0o700 });
        mkdirSync(peerSpaces, { recursive: true, mode: 0o700 });
        const peerLog = join(logsDir, `${alias}.log`);
        const peerTokenFile = join(peerHome, "host", "token");
        const peerCli = writeInnerCliShim(binDir, `inner-ramulus-${alias}`, {
          homeDir: peerHome,
          hostUrl: peerUrl,
          tmpDir,
        });
        const peerState: AcceptPeerState = {
          alias,
          hostPort: peerPort,
          hostUrl: peerUrl,
          homeDir: peerHome,
          spacesDir: peerSpaces,
          hostTokenFile: peerTokenFile,
          innerCli: peerCli,
          workspaceId: null,
          workspacePath: null,
          hostId: null,
          paired: false,
          pid: null,
          log: peerLog,
        };
        state.peers.push(peerState);

        const peerEnv = buildInnerHostEnv({
          displayName: `Ramulus Accept (${name} · ${alias})`,
          homeDir: peerHome,
          spacesDir: peerSpaces,
          tmpDir,
          hostUrl: peerUrl,
          computer: "off",
          computerBin: null,
        });
        const peerProc = spawnDetachedLogged(
          process.execPath,
          [hostEntry, "--listen", "127.0.0.1", "--port", String(peerPort)],
          { cwd: repoRoot, env: peerEnv, logPath: peerLog },
        );
        peerState.pid = peerProc.pid ?? null;
        if (!peerState.pid) throw new Error(`Failed to spawn isolated Peer Host "${alias}"`);
        writeState(state);

        await waitForHostReady(peerUrl, peerTokenFile, peerState.pid, peerLog);

        if (state.relay) {
          await provisionAndWaitRelay({ homeDir: peerHome, hostUrl: peerUrl, tmpDir }, state.relay.url);
        }

        if (seed !== "empty") {
          const peerWsPath = join(peerRoot, "workspace");
          initDisposableGitRepo(peerWsPath, seed === "git-worktree");
          const addedPeer = runInnerCliJson<{ data?: { workspaceId?: string; id?: string } }>(
            { homeDir: peerHome, hostUrl: peerUrl, tmpDir },
            ["workspace", "add", peerWsPath, "--name", `accept-${name}-${alias}`],
          );
          peerState.workspacePath = peerWsPath;
          peerState.workspaceId = addedPeer.data?.workspaceId ?? addedPeer.data?.id ?? null;
        }

        const peerStatus = runInnerCliJson<{ hostId?: string | null }>(
          { homeDir: peerHome, hostUrl: peerUrl, tmpDir },
          ["status"],
        );
        peerState.hostId = peerStatus.hostId ?? null;

        if (autoPair) {
          const inviteArgs = ["host", "invite", "--quick", ...(state.relay ? ["--relay"] : [])];
          const inviteRes = runInnerCliJson<{ data?: { invitation?: string } }>(
            { homeDir: peerHome, hostUrl: peerUrl, tmpDir },
            inviteArgs,
          );
          const invitation = inviteRes.data?.invitation;
          if (!invitation) throw new Error(`Peer Host "${alias}" did not return an invitation`);
          runInnerCliJson({ homeDir, hostUrl, tmpDir }, [
            "host",
            "peer",
            "add",
            "--invitation",
            invitation,
            "--alias",
            alias,
          ]);
          peerState.paired = true;
        }
        writeState(state);
      }
    }

    // 4. Start Dev H5 / Pair Prod H5 / Start Desktop Dev.
    if (includeDevWeb && webPort && webLog) {
      const webEnv = stripOuterRamulusEnv(process.env);
      webEnv.RAMULUS_HOME = homeDir;
      webEnv.RAMULUS_HOST_URL = hostUrl;
      webEnv.RAMULUS_ACCEPT_FAULT_FILE = faultFile;
      webEnv.TMPDIR = tmpDir;
      webEnv.TMP = tmpDir;
      webEnv.TEMP = tmpDir;
      const webProc = spawnDetachedLogged(
        process.execPath,
        [viteBin, "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"],
        { cwd: webDir, env: webEnv, logPath: webLog },
      );
      state.pids.web = webProc.pid ?? null;
      if (!state.pids.web) throw new Error("Failed to spawn Vite Dev H5 process");
      writeState(state);
      if (state.webUrl) {
        await waitForWebReady(state.webUrl, state.pids.web, webLog);
      }
      const initialFaultRaw = strFlag(parsed.flags, "fault");
      if (initialFaultRaw) {
        writeFaultConfig(faultFile, parseFaultSpec(initialFaultRaw));
      }
    } else if (mode === "prod-h5") {
      const pairRes = runInnerCliJson<{ data?: { code?: string; urls?: string[] } }>({ homeDir, hostUrl, tmpDir }, [
        "host",
        "pair",
      ]);
      const urls = pairRes.data?.urls ?? [];
      state.pairUrl =
        urls.find((u) => u.startsWith(`${state.hostUrl}/`)) ??
        urls[0] ??
        (pairRes.data?.code ? `${state.hostUrl}/pair#${pairRes.data.code}` : null);
    } else if (mode === "desktop" && desktopLog) {
      const desktopEnv = buildInnerHostEnv({
        displayName: `Ramulus Accept (${name})`,
        homeDir,
        spacesDir,
        tmpDir,
        hostUrl,
        computer,
        computerBin,
      });
      desktopEnv.RAMULUS_HOST_URL = hostUrl;
      desktopEnv.RAMULUS_HOST_PORT = String(hostPort);
      desktopEnv.RAMULUS_HOST_HOT_SWAP = "0";
      const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
      const deskProc = spawnDetachedLogged(pnpmCmd, ["--filter", "@ramulus/desktop", "dev"], {
        cwd: repoRoot,
        env: desktopEnv,
        logPath: desktopLog,
      });
      state.pids.desktop = deskProc.pid ?? null;
      writeState(state);
      const markerPath = join(homeDir, "desktop", "browser-bridge.json");
      const deskDeadline = Date.now() + 12_000;
      while (Date.now() < deskDeadline) {
        if (!isPidAlive(state.pids.desktop)) {
          const tail = existsSync(desktopLog) ? readFileSync(desktopLog, "utf8").slice(-2_000) : "";
          throw new Error(`Desktop dev process exited during startup. Log tail:\n${tail}`);
        }
        if (existsSync(markerPath)) break;
        await delay(250);
      }
    }

    // 5. Spawn auto-TTL watchdog so abandoned environments always self-clean.
    writeState(state);
    if (state.expiresAt !== null) {
      state.pids.watchdog = spawnWatchdog(join(envDir, STATE_FILENAME));
      writeState(state);
    }

    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, reused: false, ...state }, null, 2)}\n`);
    } else {
      console.log(`[accept:env] Started "${state.name}" (${state.mode})`);
      console.log(`  Primary:   ${state.hostUrl} (pid ${state.pids.host})`);
      if (state.webUrl) console.log(`  Web/H5:    ${state.webUrl}${state.pids.web ? ` (pid ${state.pids.web})` : ""}`);
      if (state.fixturesUrl) console.log(`  Fixtures:  ${state.fixturesUrl}`);
      if (state.pairUrl) console.log(`  Pair URL:  ${state.pairUrl}`);
      if (state.relay) console.log(`  Relay:     ${state.relay.url} (pid ${state.relay.pid})`);
      if (state.workspaceId) console.log(`  Workspace: ${state.workspaceId} (${state.workspacePath})`);
      for (const peer of state.peers) {
        console.log(
          `  Peer ${peer.alias}: ${peer.hostUrl} (pid ${peer.pid}, ${peer.paired ? "paired" : "unpaired"}) cli=${peer.innerCli}`,
        );
      }
      console.log(`  Inner CLI: ${state.innerCli}`);
      console.log(`  Artifacts: ${state.artifactsDir}`);
      console.log(`  Teardown:  pnpm accept:env down --name ${state.name}`);
    }
  } catch (error) {
    await teardownState(state, false).catch(() => {});
    throw error;
  }
}

async function cmdStatus(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const targetName = strFlag(parsed.flags, "name");
  const names = targetName
    ? [sanitizeName(targetName)]
    : existsSync(baseRoot)
      ? readdirSync(baseRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
      : [];

  const rows: Array<AcceptEnvState & { health: Awaited<ReturnType<typeof checkEnvHealth>> }> = [];
  for (const name of names) {
    const st = readState(join(baseRoot, name));
    if (!st) continue;
    rows.push({ ...st, health: await checkEnvHealth(st) });
  }

  if (targetName && rows.length === 0) {
    throw new Error(`Acceptance environment "${targetName}" not found under ${baseRoot}`);
  }

  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, root: baseRoot, environments: targetName ? rows[0] : rows }, null, 2)}\n`,
    );
    return;
  }
  if (rows.length === 0) {
    console.log(`[accept:env] No acceptance environments under ${baseRoot}`);
    return;
  }
  for (const r of rows) {
    const hostTag = r.health.hostHealthy ? "host:ok" : r.health.hostAlive ? "host:starting" : "host:dead";
    const webTag = r.webUrl ? (r.health.webHealthy ? " web:ok" : " web:down") : "";
    const relayTag = r.relay ? (r.health.relayHealthy ? " relay:ok" : " relay:down") : "";
    const peersTag = r.health.peers.length
      ? ` peers:${r.health.peers.filter((p) => p.healthy).length}/${r.health.peers.length}`
      : "";
    console.log(
      `${r.name}  [${r.mode}]  ${hostTag}${webTag}${relayTag}${peersTag}  ${r.webUrl ?? r.hostUrl}  cli=${r.innerCli}`,
    );
  }
}

function resolveCliTarget(
  state: AcceptEnvState,
  targetName: string | undefined,
): { homeDir: string; hostUrl: string; tmpDir: string } {
  if (!targetName || targetName === "primary") {
    return { homeDir: state.homeDir, hostUrl: state.hostUrl, tmpDir: state.tmpDir };
  }
  const peer = state.peers.find((p) => p.alias === targetName);
  if (!peer) {
    const available = ["primary", ...state.peers.map((p) => p.alias)].join(", ");
    throw new Error(`Unknown --target "${targetName}" for environment "${state.name}". Available: ${available}`);
  }
  return { homeDir: peer.homeDir, hostUrl: peer.hostUrl, tmpDir: state.tmpDir };
}

async function cmdCli(parsed: ParsedFlags): Promise<void> {
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const rawName = strFlag(parsed.flags, "name");
  if (!rawName)
    throw new Error("`accept:env cli` requires --name <slug> [--target primary|peer-1] -- <ramulus args...>");
  const name = sanitizeName(rawName);
  const state = readState(join(baseRoot, name));
  if (!state) throw new Error(`Acceptance environment "${name}" not found under ${baseRoot}`);
  const target = resolveCliTarget(state, strFlag(parsed.flags, "target"));
  const cliArgs = parsed.passthrough.length > 0 ? parsed.passthrough : parsed.positionals;
  if (cliArgs.length === 0) throw new Error("Provide Ramulus CLI arguments after `--`");

  const res = spawnSync(process.execPath, [cliEntry, ...cliArgs], {
    cwd: repoRoot,
    env: buildInnerCliEnv(target),
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

async function cmdRestartHost(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const rawName = strFlag(parsed.flags, "name");
  if (!rawName) throw new Error("`accept:env restart-host` requires --name <slug> [--target primary|peer-1|relay]");
  const name = sanitizeName(rawName);
  const state = readState(join(baseRoot, name));
  if (!state) throw new Error(`Acceptance environment "${name}" not found under ${baseRoot}`);

  const target = strFlag(parsed.flags, "target") ?? "primary";

  if (target === "relay") {
    if (!state.relay) throw new Error(`Environment "${name}" does not have an isolated Relay`);
    const previousPid = state.relay.pid;
    await stopProcessGroup(previousPid);
    const nextPid = spawnRelayProcess(state.relay, state.tmpDir);
    state.relay.pid = nextPid;
    state.pids.relay = nextPid;
    writeState(state);
    await waitForRelayReady(state.relay.httpUrl, nextPid, state.relay.log);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, name: state.name, target: "relay", restarted: true, previousPid, pid: nextPid, url: state.relay.url }, null, 2)}\n`,
      );
    } else {
      console.log(`[accept:env] Restarted Relay for "${state.name}" at ${state.relay.url} (pid ${nextPid})`);
    }
    return;
  }

  const hostEntry = state.hotReload ? hostDevEntry : hostMainEntry;

  if (target !== "primary") {
    const peer = state.peers.find((p) => p.alias === target);
    if (!peer) {
      const available = ["primary", ...state.peers.map((p) => p.alias), ...(state.relay ? ["relay"] : [])].join(", ");
      throw new Error(`Unknown --target "${target}" for environment "${name}". Available: ${available}`);
    }
    const previousPid = peer.pid;
    await stopProcessGroup(previousPid);
    const peerEnv = buildInnerHostEnv({
      displayName: `Ramulus Accept (${state.name} · ${peer.alias})`,
      homeDir: peer.homeDir,
      spacesDir: peer.spacesDir,
      tmpDir: state.tmpDir,
      hostUrl: peer.hostUrl,
      computer: "off",
      computerBin: null,
    });
    const peerProc = spawnDetachedLogged(
      process.execPath,
      [hostEntry, "--listen", "127.0.0.1", "--port", String(peer.hostPort)],
      { cwd: repoRoot, env: peerEnv, logPath: peer.log },
    );
    peer.pid = peerProc.pid ?? null;
    if (!peer.pid) throw new Error(`Failed to respawn isolated Peer Host "${peer.alias}"`);
    writeState(state);
    await waitForHostReady(peer.hostUrl, peer.hostTokenFile, peer.pid, peer.log);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, name: state.name, target: peer.alias, restarted: true, previousPid, pid: peer.pid, hostUrl: peer.hostUrl }, null, 2)}\n`,
      );
    } else {
      console.log(
        `[accept:env] Restarted Peer "${peer.alias}" for "${state.name}" at ${peer.hostUrl} (pid ${peer.pid})`,
      );
    }
    return;
  }

  const previousPid = state.pids.host;
  await stopProcessGroup(previousPid);

  const hostEnv = buildInnerHostEnv({
    displayName:
      state.mode === "multi-host" ? `Ramulus Accept (${state.name} · primary)` : `Ramulus Accept (${state.name})`,
    homeDir: state.homeDir,
    spacesDir: state.spacesDir,
    tmpDir: state.tmpDir,
    hostUrl: state.hostUrl,
    computer: state.computer,
    computerBin: state.computerBin,
    webDist: state.mode === "prod-h5" ? webDistDir : null,
  });
  const hostProc = spawnDetachedLogged(
    process.execPath,
    [hostEntry, "--listen", "127.0.0.1", "--port", String(state.hostPort)],
    { cwd: repoRoot, env: hostEnv, logPath: state.logs.host },
  );
  state.pids.host = hostProc.pid ?? null;
  if (!state.pids.host) throw new Error("Failed to respawn isolated Host");
  writeState(state);
  await waitForHostReady(state.hostUrl, state.hostTokenFile, state.pids.host, state.logs.host);

  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, name: state.name, target: "primary", restarted: true, previousPid, pid: state.pids.host, hostUrl: state.hostUrl }, null, 2)}\n`,
    );
  } else {
    console.log(`[accept:env] Restarted Host for "${state.name}" at ${state.hostUrl} (pid ${state.pids.host})`);
  }
}

function parseFaultSpec(spec: string): DevAcceptFaultConfig {
  const cfg: DevAcceptFaultConfig = {};
  for (const part of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (part === "offline") cfg.offline = true;
    else if (part === "drop-sse") cfg.dropSse = true;
    else if (part === "drop-ws") cfg.dropWs = true;
    else if (part.startsWith("latency=")) {
      const ms = Number(part.slice("latency=".length).replace(/ms$/i, ""));
      if (!Number.isFinite(ms) || ms < 0 || ms > 30_000) throw new Error(`Invalid fault latency: "${part}"`);
      cfg.latencyMs = Math.round(ms);
    } else if (part.startsWith("fail-path=")) {
      cfg.failPathPrefix = part.slice("fail-path=".length);
    } else if (part.startsWith("fail-status=")) {
      const code = Number(part.slice("fail-status=".length));
      if (!Number.isInteger(code) || code < 400 || code > 599) throw new Error(`Invalid fault status: "${part}"`);
      cfg.failStatus = code;
    } else {
      throw new Error(
        `Unknown fault token "${part}" (expected offline, drop-sse, drop-ws, latency=<ms>, fail-path=..., fail-status=...)`,
      );
    }
  }
  return cfg;
}

function readFaultConfig(faultFile: string): DevAcceptFaultConfig | null {
  if (!existsSync(faultFile)) return null;
  try {
    return JSON.parse(readFileSync(faultFile, "utf8")) as DevAcceptFaultConfig;
  } catch {
    return null;
  }
}

function writeFaultConfig(faultFile: string, cfg: DevAcceptFaultConfig | null): void {
  if (!cfg || Object.keys(cfg).length === 0) {
    rmSync(faultFile, { force: true });
    return;
  }
  writeFileSync(faultFile, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

function probeHttpStatus(url: string, headers: Record<string, string> = {}, timeoutMs = 2_000): Promise<number> {
  return new Promise((resolveStatus) => {
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      resolveStatus(status);
    };
    const req = httpRequest(url, { method: "GET", headers, timeout: timeoutMs }, (res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      res.once("end", () => finish(status));
      res.once("close", () => finish(status));
      res.once("error", () => finish(0));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(0);
    });
    req.on("error", () => finish(0));
    req.end();
  });
}

function probeWsUpgradeStatus(port: number, path: string, originHeader: string): Promise<number> {
  return new Promise((resolveStatus) => {
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      resolveStatus(status);
    };
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      path,
      method: "GET",
      timeout: 3_000,
      headers: {
        Host: `127.0.0.1:${port}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        Origin: originHeader,
      },
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      res.once("end", () => finish(status));
      res.once("close", () => finish(status));
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      finish(res.statusCode ?? 101);
    });
    req.on("timeout", () => {
      req.destroy();
      finish(0);
    });
    req.on("error", () => finish(0));
    req.end();
  });
}

async function cmdFault(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const rawName = strFlag(parsed.flags, "name");
  if (!rawName) throw new Error("`accept:env fault` requires --name <slug>");
  const name = sanitizeName(rawName);
  const state = readState(join(baseRoot, name));
  if (!state) throw new Error(`Acceptance environment "${name}" not found under ${baseRoot}`);
  if (!state.webPort) throw new Error(`Environment "${name}" does not have a Dev H5 proxy to inject faults into.`);

  const clear = boolFlag(parsed.flags, "clear");
  const hasMutation =
    clear ||
    parsed.flags.has("offline") ||
    parsed.flags.has("latency") ||
    parsed.flags.has("drop-sse") ||
    parsed.flags.has("drop-ws") ||
    parsed.flags.has("fail-path") ||
    parsed.flags.has("fail-status") ||
    parsed.flags.has("fault");

  if (clear) {
    writeFaultConfig(state.faultFile, null);
  } else if (hasMutation) {
    const next: DevAcceptFaultConfig = strFlag(parsed.flags, "fault")
      ? parseFaultSpec(strFlag(parsed.flags, "fault") ?? "")
      : {};
    if (boolFlag(parsed.flags, "offline")) next.offline = true;
    if (boolFlag(parsed.flags, "drop-sse")) next.dropSse = true;
    if (boolFlag(parsed.flags, "drop-ws")) next.dropWs = true;
    const latencyRaw = strFlag(parsed.flags, "latency");
    if (latencyRaw !== undefined) {
      const ms = Number(latencyRaw);
      if (!Number.isFinite(ms) || ms < 0 || ms > 30_000)
        throw new Error(`Invalid --latency "${latencyRaw}" (0..30000)`);
      if (ms > 0) next.latencyMs = Math.round(ms);
    }
    const failPath = strFlag(parsed.flags, "fail-path");
    if (failPath) next.failPathPrefix = failPath;
    const failStatusRaw = strFlag(parsed.flags, "fail-status");
    if (failStatusRaw !== undefined) {
      const code = Number(failStatusRaw);
      if (!Number.isInteger(code) || code < 400 || code > 599) {
        throw new Error(`Invalid --fail-status "${failStatusRaw}" (400..599)`);
      }
      next.failStatus = code;
    }
    writeFaultConfig(state.faultFile, next);
  }

  const active = readFaultConfig(state.faultFile);
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, name: state.name, fault: active }, null, 2)}\n`);
  } else {
    console.log(
      active
        ? `[accept:env] Active Dev H5 proxy fault on "${state.name}": ${JSON.stringify(active)}`
        : `[accept:env] No active faults on "${state.name}"`,
    );
  }
}

function runSelfJson<T>(args: readonly string[], timeoutMs = 120_000): T {
  const stdout = execFileSync(process.execPath, [thisScript, ...args, "--json"], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return JSON.parse(stdout) as T;
}

interface BrowserSmokeResult {
  status: "passed" | "skipped";
  ok: boolean;
  browserBin: string | null;
  mounted: boolean;
  reloadedMounted?: boolean;
  elapsedMs: number;
  exceptionCount: number;
  consoleErrorCount: number;
  exceptions: string[];
  consoleErrors: string[];
}

function findSystemChromeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.RAMULUS_BROWSER_BIN?.trim();
  if (override && existsSync(override)) return override;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
          ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function formatCdpException(params: Record<string, unknown>): string {
  const details = params.exceptionDetails as Record<string, unknown> | undefined;
  const text = typeof details?.text === "string" ? details.text : "Uncaught exception";
  const exObj = details?.exception as Record<string, unknown> | undefined;
  const desc = typeof exObj?.description === "string" ? exObj.description : "";
  return desc ? `${text}: ${desc.split("\n")[0]}` : text;
}

function formatCdpConsoleArgs(params: Record<string, unknown>): string {
  const args = Array.isArray(params.args) ? (params.args as Array<Record<string, unknown>>) : [];
  const parts = args
    .map((arg) => {
      if (typeof arg.value === "string") return arg.value;
      if (typeof arg.description === "string") return arg.description;
      if (arg.value !== undefined) return JSON.stringify(arg.value);
      return "";
    })
    .filter(Boolean);
  return parts.join(" ") || "console.error";
}

async function runHeadlessBrowserSmoke(
  targetUrl: string,
  expectedText: string,
  profileDir: string,
  options: { verifyReload?: boolean; verifyPairedApiWorkspaceId?: string | null } = {},
): Promise<BrowserSmokeResult> {
  const startedAt = Date.now();
  const browserBin = findSystemChromeExecutable();
  if (!browserBin) {
    throw new Error(
      "Headless browser smoke requested (--browser-smoke), but no system Chrome/Chromium binary was found. Set RAMULUS_BROWSER_BIN to override.",
    );
  }
  mkdirSync(profileDir, { recursive: true });
  const chrome = spawn(
    browserBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--window-size=1280,800",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let ws: WebSocket | null = null;
  try {
    const devToolsPort = await new Promise<number>((resolvePort, rejectPort) => {
      let stderrBuf = "";
      const timer = setTimeout(() => {
        rejectPort(new Error(`Timed out waiting for headless Chrome DevTools port (${stderrBuf.slice(-400)})`));
      }, 30_000);
      const onData = (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
        if (match?.[1]) {
          clearTimeout(timer);
          chrome.stderr?.off("data", onData);
          resolvePort(Number(match[1]));
        }
      };
      chrome.stderr?.on("data", onData);
      chrome.once("exit", (code, signal) => {
        clearTimeout(timer);
        rejectPort(
          new Error(`Headless Chrome exited before exposing DevTools (code=${code} signal=${signal}): ${stderrBuf}`),
        );
      });
    });

    const listRes = await fetch(`http://127.0.0.1:${devToolsPort}/json/list`);
    if (!listRes.ok) throw new Error(`Chrome /json/list returned HTTP ${listRes.status}`);
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
    if (!pageWsUrl) throw new Error("Headless Chrome exposed no inspectable page target");

    const socket = new WebSocket(pageWsUrl);
    ws = socket;
    const exceptions: string[] = [];
    const consoleErrors: string[] = [];
    let nextCmdId = 1;
    const pending = new Map<
      number,
      { resolve: (result: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();

    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error("Timed out connecting to Chrome CDP WebSocket")), 10_000);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolveOpen();
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        rejectOpen(new Error("Chrome CDP WebSocket connection failed"));
      });
    });

    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
          else entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown" && msg.params) {
        exceptions.push(formatCdpException(msg.params));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        consoleErrors.push(formatCdpConsoleArgs(msg.params));
      } else if (msg.method === "Log.entryAdded" && msg.params) {
        const entry = msg.params.entry as Record<string, unknown> | undefined;
        if (entry?.level === "error") {
          const text = typeof entry.text === "string" ? entry.text : "browser log error";
          consoleErrors.push(text);
        }
      }
    });

    socket.addEventListener("close", () => {
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(new Error("Chrome CDP WebSocket closed"));
      }
    });

    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolveCmd, rejectCmd) => {
        if (socket.readyState !== WebSocket.OPEN) {
          rejectCmd(new Error(`CDP ${method} failed: Chrome CDP WebSocket is not open`));
          return;
        }
        const id = nextCmdId;
        nextCmdId += 1;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCmd(new Error(`CDP ${method} timed out`));
        }, 15_000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolveCmd(value);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectCmd(err);
          },
        });
        socket.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Log.enable");
    await cdp("Page.navigate", { url: targetUrl });

    const isTransientNavigationError = (err: unknown): boolean =>
      err instanceof Error &&
      /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id|No execution context/i.test(
        err.message,
      );

    const waitForMount = async (timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      const expectedWsId = options.verifyPairedApiWorkspaceId ?? null;
      while (Date.now() < deadline) {
        let evalRes: Record<string, unknown>;
        try {
          evalRes = await cdp("Runtime.evaluate", {
            expression: expectedWsId
              ? `(async () => {
                if (location.pathname.startsWith('/pair')) return { ok: false };
                const rootLen = document.getElementById('root')?.innerHTML.length ?? 0;
                if (rootLen <= 0) return { ok: false };
                try {
                  const res = await fetch('/api/snapshot', { credentials: 'include' });
                  if (!res.ok) return { ok: false, status: res.status };
                  const body = await res.json();
                  const ws = Array.isArray(body?.workspaces) ? body.workspaces : [];
                  return { ok: ws.some((w) => w && w.id === ${JSON.stringify(expectedWsId)}) };
                } catch {
                  return { ok: false };
                }
              })()`
              : `(() => {
                const rootLen = document.getElementById('root')?.innerHTML.length ?? 0;
                const text = document.body?.innerText ?? '';
                return { ok: rootLen > 0 && text.includes(${JSON.stringify(expectedText)}) };
              })()`,
            returnByValue: true,
            awaitPromise: true,
          });
        } catch (err) {
          // Navigating `/pair#<code>` -> `/` or running `Page.reload` destroys the active
          // execution context mid-poll; retry while Chrome and the CDP socket stay open.
          const targetAlive = () =>
            socket.readyState === WebSocket.OPEN && chrome.exitCode === null && chrome.signalCode === null;
          if (isTransientNavigationError(err) && targetAlive()) {
            await delay(250);
            if (targetAlive()) continue;
          }
          throw err;
        }
        const val = (evalRes.result as { value?: { ok?: boolean } } | undefined)?.value;
        if (val?.ok) {
          return true;
        }
        await delay(250);
      }
      return false;
    };

    const mounted = await waitForMount(75_000);
    if (mounted) await delay(500);

    let reloadedMounted: boolean | undefined;
    if (options.verifyReload && mounted) {
      // Navigate to the bare origin (clearing any `/pair#<code>` fragment) and reload to prove cookie auth persists.
      const bareOrigin = `${new URL(targetUrl).origin}/`;
      await cdp("Page.navigate", { url: bareOrigin });
      await delay(300);
      await cdp("Page.reload", { ignoreCache: false });
      reloadedMounted = await waitForMount(30_000);
      if (reloadedMounted) await delay(300);
    }

    return {
      status: "passed",
      ok:
        mounted &&
        (options.verifyReload ? Boolean(reloadedMounted) : true) &&
        exceptions.length === 0 &&
        consoleErrors.length === 0,
      browserBin,
      mounted,
      ...(options.verifyReload ? { reloadedMounted: Boolean(reloadedMounted) } : {}),
      elapsedMs: Date.now() - startedAt,
      exceptionCount: exceptions.length,
      consoleErrorCount: consoleErrors.length,
      exceptions: exceptions.slice(0, 5),
      consoleErrors: consoleErrors.slice(0, 5),
    };
  } finally {
    try {
      ws?.close();
    } catch {
      // Ignore close races during teardown.
    }
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolveExit) => chrome.once("exit", () => resolveExit())),
        delay(2_000).then(() => {
          if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
        }),
      ]);
    }
  }
}

async function runProdH5Smoke(
  baseRoot: string,
  name: string,
  autoBuild: boolean,
): Promise<{
  status: "passed" | "skipped";
  ok: boolean;
  unpairedStatus: number;
  browser: BrowserSmokeResult;
  logsDir: string | null;
}> {
  const prodName = sanitizeName(`${name}-prod`);
  const started = runSelfJson<AcceptEnvState & { ok: boolean }>(
    [
      "up",
      "--name",
      prodName,
      "--root",
      baseRoot,
      "--mode",
      "prod-h5",
      "--seed",
      "workspace",
      "--ttl",
      "10m",
      ...(autoBuild ? ["--build"] : []),
    ],
    autoBuild ? 240_000 : 120_000,
  );
  let keep = false;
  try {
    if (!started.ok || !started.pairUrl) {
      throw new Error("Prod H5 smoke failed to start isolated prod-h5 Host or issue pairUrl");
    }
    const unpairedStatus = await probeHttpStatus(`${started.hostUrl}/api/snapshot`);
    const browser = await runHeadlessBrowserSmoke(
      started.pairUrl,
      `accept-${prodName}`,
      join(started.tmpDir, "chrome-prod-smoke"),
      { verifyReload: true, verifyPairedApiWorkspaceId: started.workspaceId },
    );
    const ok = unpairedStatus === 401 && browser.ok;
    if (!ok) keep = true;
    runSelfJson(["down", "--name", prodName, "--root", baseRoot, ...(keep ? ["--keep-artifacts"] : [])]);
    return { status: "passed", ok, unpairedStatus, browser, logsDir: keep ? started.logsDir : null };
  } catch (err) {
    spawnSync(
      process.execPath,
      [thisScript, "down", "--name", prodName, "--root", baseRoot, "--keep-artifacts", "--json"],
      {
        cwd: repoRoot,
        stdio: "ignore",
      },
    );
    throw err;
  }
}

async function runMultiHostSmoke(
  baseRoot: string,
  name: string,
): Promise<{
  status: "passed" | "skipped";
  ok: boolean;
  peerCount: number;
  peerWorkspaceOk: boolean;
  relayRestartOk: boolean;
  peerRestartOk: boolean;
  logsDir: string | null;
}> {
  const mhName = sanitizeName(`${name}-mh`);
  const started = runSelfJson<AcceptEnvState & { ok: boolean }>([
    "up",
    "--name",
    mhName,
    "--root",
    baseRoot,
    "--mode",
    "multi-host",
    "--peers",
    "1",
    "--relay",
    "--no-web",
    "--seed",
    "workspace",
    "--ttl",
    "10m",
  ]);
  let keep = false;
  try {
    if (!started.ok || !started.relay || started.peers.length === 0) {
      throw new Error("Multi-host smoke failed to boot isolated primary + peer-1 + relay");
    }
    const peer = started.peers[0];
    if (!peer) throw new Error("Missing peer-1 state in multi-host smoke");

    const peersRes = runInnerCliJson<{ ok: boolean; data?: Array<{ hostId?: string; id?: string }> }>(
      { homeDir: started.homeDir, hostUrl: started.hostUrl, tmpDir: started.tmpDir },
      ["host", "peer", "list"],
    );
    const peerList = Array.isArray(peersRes.data) ? peersRes.data : [];
    const peerWsBefore = runInnerCliJson<{ ok: boolean; data?: Array<{ id: string }> }>(
      { homeDir: peer.homeDir, hostUrl: peer.hostUrl, tmpDir: started.tmpDir },
      ["workspace", "list"],
    );
    const peerWorkspaceBeforeOk =
      peerWsBefore.ok && Array.isArray(peerWsBefore.data) && peerWsBefore.data.some((w) => w.id === peer.workspaceId);

    const relayRestart = runSelfJson<{ ok: boolean; previousPid: number; pid: number }>([
      "restart-host",
      "--name",
      mhName,
      "--root",
      baseRoot,
      "--target",
      "relay",
    ]);
    const peerRestart = runSelfJson<{ ok: boolean; previousPid: number; pid: number }>([
      "restart-host",
      "--name",
      mhName,
      "--root",
      baseRoot,
      "--target",
      "peer-1",
    ]);

    const peerWsAfter = runInnerCliJson<{ ok: boolean; data?: Array<{ id: string }> }>(
      { homeDir: peer.homeDir, hostUrl: peer.hostUrl, tmpDir: started.tmpDir },
      ["workspace", "list"],
    );
    const peerWorkspaceAfterOk =
      peerWsAfter.ok && Array.isArray(peerWsAfter.data) && peerWsAfter.data.some((w) => w.id === peer.workspaceId);

    const relayRestartOk = relayRestart.ok && relayRestart.pid !== relayRestart.previousPid;
    const peerRestartOk = peerRestart.ok && peerRestart.pid !== peerRestart.previousPid && peerWorkspaceAfterOk;
    const ok = peerList.length >= 1 && peerWorkspaceBeforeOk && relayRestartOk && peerRestartOk;
    if (!ok) keep = true;

    runSelfJson(["down", "--name", mhName, "--root", baseRoot, ...(keep ? ["--keep-artifacts"] : [])]);
    return {
      status: "passed",
      ok,
      peerCount: peerList.length,
      peerWorkspaceOk: peerWorkspaceBeforeOk && peerWorkspaceAfterOk,
      relayRestartOk,
      peerRestartOk,
      logsDir: keep ? started.logsDir : null,
    };
  } catch (err) {
    spawnSync(
      process.execPath,
      [thisScript, "down", "--name", mhName, "--root", baseRoot, "--keep-artifacts", "--json"],
      {
        cwd: repoRoot,
        stdio: "ignore",
      },
    );
    throw err;
  }
}

async function cmdSmoke(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const name = sanitizeName(strFlag(parsed.flags, "name") ?? `smoke-${Date.now().toString(36)}`);
  const skipScreenshots = boolFlag(parsed.flags, "skip-screenshots");
  const browserSmokeEnabled = boolFlag(parsed.flags, "browser-smoke");
  const tabletCdpEnabled = boolFlag(parsed.flags, "tablet-cdp");
  const prodH5Enabled = boolFlag(parsed.flags, "prod-h5");
  const multiHostEnabled = boolFlag(parsed.flags, "multi-host");
  const autoBuild = boolFlag(parsed.flags, "build");
  const explicitKeep = boolFlag(parsed.flags, "keep-artifacts");
  const outerCliBin = process.env.RAMULUS_CLI_BIN?.trim() || null;

  const started = runSelfJson<AcceptEnvState & { ok: boolean }>([
    "up",
    "--name",
    name,
    "--root",
    baseRoot,
    "--mode",
    "dev-h5",
    "--seed",
    "git-worktree",
    "--ttl",
    "10m",
  ]);
  if (!started.ok || !started.webPort || !started.webUrl) {
    throw new Error("Smoke harness failed to boot isolated dev-h5 environment");
  }

  const screenshots: Array<{ id: string; viewport: string; appearance: string; locale: string; path: string }> = [];
  let browserSessionName: string | null = null;

  try {
    // 1. Inner CLI isolation + seeded workspace check
    const wsBefore = runInnerCliJson<{ ok: boolean; data: Array<{ id: string; name: string }> }>(
      { homeDir: started.homeDir, hostUrl: started.hostUrl, tmpDir: started.tmpDir },
      ["workspace", "list"],
    );
    const hasSeededBefore = wsBefore.ok && wsBefore.data.some((w) => w.id === started.workspaceId);

    // 2. Vite Dev Proxy WebSocket loopback + cross-origin guard
    const wsPath = "/api/computer/sessions/smoke-check/stream";
    const sameOriginWs = await probeWsUpgradeStatus(started.webPort, wsPath, `http://127.0.0.1:${started.webPort}`);
    const evilOriginWs = await probeWsUpgradeStatus(started.webPort, wsPath, "https://evil.example");

    // 3. Live weak-net / fault injection & recovery without restart
    writeFaultConfig(started.faultFile, { offline: true, dropWs: true });
    const offlineHttp = await probeHttpStatus(`${started.webUrl}api/snapshot`);
    const offlineWs = await probeWsUpgradeStatus(started.webPort, wsPath, `http://127.0.0.1:${started.webPort}`);
    writeFaultConfig(started.faultFile, null);
    const recoveredHttp = await probeHttpStatus(`${started.webUrl}api/snapshot`);
    const recoveredWs = await probeWsUpgradeStatus(started.webPort, wsPath, `http://127.0.0.1:${started.webPort}`);

    // 4. Restart Host durability check
    const restarted = runSelfJson<{ ok: boolean; previousPid: number; pid: number }>([
      "restart-host",
      "--name",
      name,
      "--root",
      baseRoot,
    ]);
    const wsAfter = runInnerCliJson<{ ok: boolean; data: Array<{ id: string; name: string }> }>(
      { homeDir: started.homeDir, hostUrl: started.hostUrl, tmpDir: started.tmpDir },
      ["workspace", "list"],
    );
    const hasSeededAfter = wsAfter.ok && wsAfter.data.some((w) => w.id === started.workspaceId);

    // 5. Optional lightweight headless browser mount & error-free check (CI-safe, zero Playwright)
    let browserSmoke: BrowserSmokeResult = {
      status: "skipped",
      ok: true,
      browserBin: null,
      mounted: false,
      elapsedMs: 0,
      exceptionCount: 0,
      consoleErrorCount: 0,
      exceptions: [],
      consoleErrors: [],
    };
    if (browserSmokeEnabled) {
      const smokeUrl = `${started.webUrl}?skipOnboarding=1&appearance=dark&locale=en`;
      browserSmoke = await runHeadlessBrowserSmoke(
        smokeUrl,
        `accept-${name}`,
        join(started.tmpDir, "chrome-smoke-profile"),
      );
    }

    // 5b. Optional standalone headless CDP tablet geometry sweep against the live Dev H5
    let tabletCdp: {
      status: "passed" | "skipped";
      ok: boolean;
      passedCount: number;
      failures?: string[];
      failedCount: number;
      error?: string;
    } = { status: "skipped", ok: true, passedCount: 0, failedCount: 0 };
    if (tabletCdpEnabled) {
      const tabletArgs = [
        resolve(repoRoot, "scripts/accept-tablet.ts"),
        "--url",
        started.webUrl,
        "--out",
        join(started.artifactsDir, "tablet-shots"),
        "--driver",
        "cdp",
        "--json",
        ...(skipScreenshots ? ["--skip-screenshots"] : []),
      ];
      const tabletRes = spawnSync(process.execPath, tabletArgs, {
        cwd: repoRoot,
        env: process.env,
        encoding: "utf8",
        timeout: 120_000,
      });
      try {
        const parsedTablet = JSON.parse(tabletRes.stdout || "{}") as {
          ok?: boolean;
          passedCount?: number;
          checks?: Array<{ ok: boolean; name: string }>;
          failedCount?: number;
        };
        tabletCdp = {
          status: "passed",
          ok: tabletRes.status === 0 && Boolean(parsedTablet.ok),
          passedCount: parsedTablet.passedCount ?? 0,
          failures: parsedTablet.checks?.filter((c) => !c.ok).map((c) => c.name),
          failedCount: parsedTablet.failedCount ?? 0,
          ...(tabletRes.status !== 0 ? { error: (tabletRes.stderr || tabletRes.stdout).trim().slice(-600) } : {}),
        };
      } catch {
        tabletCdp = {
          status: "passed",
          ok: false,
          passedCount: 0,
          failedCount: 1,
          error: (tabletRes.stderr || tabletRes.stdout || `exit=${tabletRes.status}`).trim().slice(-600),
        };
      }
    }

    // 6. Optional outer Ramulus Browser multi-viewport visual sweep
    let visualStatus: "passed" | "skipped" = "skipped";
    let consoleErrorCount = 0;
    if (!skipScreenshots && outerCliBin && existsSync(outerCliBin)) {
      browserSessionName = `accept-smoke-${name}`;
      const runOuterBrowser = (bArgs: readonly string[], timeoutMs = 45_000) => {
        const res = spawnSync(outerCliBin, ["browser", ...bArgs, "--json"], {
          cwd: repoRoot,
          env: process.env,
          encoding: "utf8",
          timeout: timeoutMs,
        });
        if (res.status !== 0) {
          const detail = (res.stderr || res.stdout || res.error?.message || `exit=${res.status} signal=${res.signal}`)
            .trim()
            .slice(-600);
          throw new Error(`Outer ramulus browser ${bArgs[0]} failed: ${detail}`);
        }
        return JSON.parse(res.stdout) as { ok: boolean; data?: unknown };
      };
      const captures = [
        { id: "desktop-light", w: 1440, h: 900, appearance: "light", locale: "zh-CN" },
        { id: "desktop-dark", w: 1440, h: 900, appearance: "dark", locale: "en" },
        { id: "phone-dark", w: 390, h: 844, appearance: "dark", locale: "zh-CN" },
      ] as const;

      for (let i = 0; i < captures.length; i += 1) {
        const cap = captures[i];
        if (!cap) continue;
        const targetUrl = `${started.webUrl}?skipOnboarding=1&appearance=${cap.appearance}&locale=${cap.locale}`;
        if (i === 0) {
          runOuterBrowser([
            "open",
            targetUrl,
            "--name",
            browserSessionName,
            "--viewport",
            "desktop",
            "--appearance",
            cap.appearance,
            "--lifecycle",
            "task",
          ]);
        } else {
          runOuterBrowser(["navigate", browserSessionName, targetUrl]);
        }
        runOuterBrowser([
          "viewport",
          browserSessionName,
          "--width",
          String(cap.w),
          "--height",
          String(cap.h),
          "--appearance",
          cap.appearance,
        ]);
        const waitDeadline = Date.now() + (i === 0 ? 60_000 : 25_000);
        let matchedWait = false;
        let lastWaitErr = "";
        while (Date.now() < waitDeadline) {
          const waitRes = spawnSync(
            outerCliBin,
            ["browser", "wait", browserSessionName, "--text", `accept-${name}`, "--timeout", "8000", "--json"],
            { cwd: repoRoot, env: process.env, encoding: "utf8", timeout: 20_000 },
          );
          if (waitRes.status === 0) {
            matchedWait = true;
            break;
          }
          lastWaitErr = (
            waitRes.stderr ||
            waitRes.stdout ||
            waitRes.error?.message ||
            `exit=${waitRes.status} signal=${waitRes.signal}`
          )
            .trim()
            .slice(-600);
          await delay(400);
        }
        if (!matchedWait) {
          throw new Error(`Outer ramulus browser wait (${cap.id}) timed out: ${lastWaitErr}`);
        }
        await delay(300);
        const outPath = join(started.artifactsDir, `smoke-${cap.id}.png`);
        runOuterBrowser(["screenshot", browserSessionName, "--format", "png", "--output", outPath]);
        screenshots.push({
          id: cap.id,
          viewport: `${cap.w}x${cap.h}`,
          appearance: cap.appearance,
          locale: cap.locale,
          path: outPath,
        });
      }
      const consoleRes = runOuterBrowser(["console", browserSessionName, "--level", "error"]);
      consoleErrorCount = Array.isArray(consoleRes.data) ? consoleRes.data.length : 0;
      visualStatus = "passed";
    }

    const checks = {
      innerCli: { ok: hasSeededBefore, workspaceId: started.workspaceId },
      wsProxy: { ok: sameOriginWs === 101 && evilOriginWs === 403, sameOriginWs, evilOriginWs },
      faultInjection: {
        ok: offlineHttp === 503 && offlineWs === 503 && recoveredHttp === 200 && recoveredWs === 101,
        offlineHttp,
        offlineWs,
        recoveredHttp,
        recoveredWs,
      },
      restartPersistence: {
        ok: restarted.ok && restarted.pid !== restarted.previousPid && hasSeededAfter,
        previousPid: restarted.previousPid,
        pid: restarted.pid,
      },
      browserSmoke,
      tabletCdp,
      visualMatrix: {
        status: visualStatus,
        ok: visualStatus === "skipped" || consoleErrorCount === 0,
        consoleErrorCount,
        screenshotCount: screenshots.length,
      },
      prodH5: { status: "skipped" as "passed" | "skipped", ok: true } as Record<string, unknown>,
      multiHost: { status: "skipped" as "passed" | "skipped", ok: true } as Record<string, unknown>,
    };

    const devOk =
      checks.innerCli.ok &&
      checks.wsProxy.ok &&
      checks.faultInjection.ok &&
      checks.restartPersistence.ok &&
      checks.browserSmoke.ok &&
      checks.tabletCdp.ok &&
      checks.visualMatrix.ok;

    const keepArtifacts = explicitKeep || screenshots.length > 0 || !devOk;
    if (browserSessionName && outerCliBin) {
      spawnSync(outerCliBin, ["browser", "close", browserSessionName, "--json"], { stdio: "ignore", timeout: 10_000 });
      browserSessionName = null;
    }
    runSelfJson(["down", "--name", name, "--root", baseRoot, ...(keepArtifacts ? ["--keep-artifacts"] : [])]);

    if (prodH5Enabled) {
      checks.prodH5 = await runProdH5Smoke(baseRoot, name, autoBuild);
    }
    if (multiHostEnabled) {
      checks.multiHost = await runMultiHostSmoke(baseRoot, name);
    }

    const allOk = devOk && Boolean(checks.prodH5.ok) && Boolean(checks.multiHost.ok);

    const summary = {
      ok: allOk,
      name,
      source: started.source,
      checks,
      screenshots,
      artifactsDir: keepArtifacts ? started.artifactsDir : null,
      logsDir: keepArtifacts ? started.logsDir : null,
    };
    if (json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      console.log(`[accept:env] Smoke "${name}": ${allOk ? "PASS" : "FAIL"}`);
      console.log(`  innerCli:           ${checks.innerCli.ok ? "ok" : "FAIL"}`);
      console.log(
        `  wsProxy:            ${checks.wsProxy.ok ? "ok" : "FAIL"} (same=${sameOriginWs}, evil=${evilOriginWs})`,
      );
      console.log(
        `  faultInjection:     ${checks.faultInjection.ok ? "ok" : "FAIL"} (off=${offlineHttp}/${offlineWs}, rec=${recoveredHttp}/${recoveredWs})`,
      );
      console.log(`  restartPersistence: ${checks.restartPersistence.ok ? "ok" : "FAIL"}`);
      console.log(
        `  browserSmoke:       ${browserSmoke.status} (mounted=${browserSmoke.mounted}, exceptions=${browserSmoke.exceptionCount}, consoleErrors=${browserSmoke.consoleErrorCount}, ${browserSmoke.elapsedMs}ms)`,
      );
      console.log(
        `  tabletCdp:          ${tabletCdp.status} (${tabletCdp.passedCount} passed, ${tabletCdp.failedCount} failed)`,
      );
      console.log(
        `  visualMatrix:       ${visualStatus} (${screenshots.length} shots, consoleErrors=${consoleErrorCount})`,
      );
      console.log(`  prodH5:             ${String(checks.prodH5.status)} (ok=${String(checks.prodH5.ok)})`);
      console.log(`  multiHost:          ${String(checks.multiHost.status)} (ok=${String(checks.multiHost.ok)})`);
      if (!allOk && summary.logsDir) {
        console.log(`  logsDir:            ${summary.logsDir}`);
      }
    }
    if (!allOk) process.exit(1);
  } catch (error) {
    if (browserSessionName && outerCliBin) {
      spawnSync(outerCliBin, ["browser", "close", browserSessionName, "--json"], { stdio: "ignore", timeout: 10_000 });
    }
    spawnSync(
      process.execPath,
      [thisScript, "down", "--name", name, "--root", baseRoot, "--keep-artifacts", "--json"],
      {
        cwd: repoRoot,
        stdio: "ignore",
      },
    );
    throw error;
  }
}

async function cmdDown(parsed: ParsedFlags): Promise<void> {
  const json = boolFlag(parsed.flags, "json");
  const baseRoot = resolveBaseRoot(strFlag(parsed.flags, "root"));
  const all = boolFlag(parsed.flags, "all");
  const keepArtifacts = boolFlag(parsed.flags, "keep-artifacts");
  const rawName = strFlag(parsed.flags, "name");
  if (!all && !rawName) throw new Error("`accept:env down` requires --name <slug> or --all");

  const targets: AcceptEnvState[] = [];
  if (all) {
    if (existsSync(baseRoot)) {
      for (const entry of readdirSync(baseRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const st = readState(join(baseRoot, entry.name));
        if (st) targets.push(st);
      }
    }
  } else if (rawName) {
    const st = readState(join(baseRoot, sanitizeName(rawName)));
    if (st) targets.push(st);
  }

  const stopped: string[] = [];
  for (const st of targets) {
    await teardownState(st, keepArtifacts);
    stopped.push(st.name);
  }

  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, stopped, keepArtifacts }, null, 2)}\n`);
  } else {
    console.log(
      stopped.length > 0
        ? `[accept:env] Stopped and cleaned: ${stopped.join(", ")}`
        : `[accept:env] Nothing to stop under ${baseRoot}`,
    );
  }
}

async function cmdWatchdog(parsed: ParsedFlags): Promise<void> {
  const statePath = strFlag(parsed.flags, "state");
  if (!statePath || !existsSync(statePath)) return;
  while (true) {
    if (!existsSync(statePath)) return;
    let state: AcceptEnvState | null = null;
    try {
      state = readState(dirname(statePath));
    } catch {
      return;
    }
    if (!state || state.expiresAt === null) return;
    const anyRunning =
      isPidAlive(state.pids.host) ||
      isPidAlive(state.pids.web) ||
      isPidAlive(state.pids.desktop) ||
      isPidAlive(state.relay?.pid) ||
      state.peers.some((p) => isPidAlive(p.pid));
    if (!anyRunning) return;
    const remaining = state.expiresAt - Date.now();
    if (remaining <= 0) {
      await teardownState({ ...state, pids: { ...state.pids, watchdog: null } }, false);
      return;
    }
    await delay(Math.min(remaining, 30_000));
  }
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  const parsed = parseArgs(rest);
  const json = boolFlag(parsed.flags, "json");

  if (!sub || sub === "--help" || sub === "-h" || sub === "help" || boolFlag(parsed.flags, "help")) {
    console.log(usage());
    return;
  }

  try {
    switch (sub) {
      case "up":
        await cmdUp(parsed);
        return;
      case "status":
        await cmdStatus(parsed);
        return;
      case "cli":
        await cmdCli(parsed);
        return;
      case "restart-host":
        await cmdRestartHost(parsed);
        return;
      case "fault":
        await cmdFault(parsed);
        return;
      case "smoke":
        await cmdSmoke(parsed);
        return;
      case "down":
        await cmdDown(parsed);
        return;
      case "_watchdog":
        await cmdWatchdog(parsed);
        return;
      default:
        fail(`Unknown subcommand "${sub}". Run \`pnpm accept:env --help\`.`, json, 2);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), json, 1);
  }
}

await main();
