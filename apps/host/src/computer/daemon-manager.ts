// Host-side fallback manager for the native `ramulus-computer` daemon.
// Keeps Desktop as the sole owner while Ramulus Desktop is running (preserving macOS TCC
// attribution to Ramulus.app), and seamlessly starts/stops a scoped daemon on the same
// canonical socket when Host runs standalone (`pnpm host`, `pnpm dev:host`, `ramulus host start`)
// or continues running after Desktop quits.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { createComputerWarningForwarder } from "@ramulus/host-service/computer-stdio";
import { reclaimDeadUnixSocket } from "@ramulus/host-service/ipc-endpoint";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { resolveExecutableComputerBinary } from "../extensions/computer.ts";
import { stripHostInternalChildEnv } from "../util/child-env.ts";
import { defaultMediaSocketPath } from "./ipc-client.ts";

export const DESKTOP_COMPUTER_OWNER_PID_FILE = "computer-owner.pid";

export interface ComputerDaemonProcessHandle {
  readonly stdin: NodeJS.WritableStream | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "error", listener: (err: Error) => void): unknown;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type ComputerProcessLauncher = (spec: {
  binary: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: boolean;
  output: false;
  stderr?: boolean;
  background: boolean;
}) => ComputerDaemonProcessHandle;

export interface HostComputerDaemonManagerOptions {
  home?: string;
  desktopDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  binaryCandidates?: readonly string[];
  /** Disable spawning new processes (only probe existing socket). */
  autoStart?: boolean;
  /** Optional macOS login-session process launcher used after a GUI re-login handoff. */
  sessionLauncher?: ComputerProcessLauncher;
}

export interface HostComputerDaemonManager {
  readonly socketPath: string;
  readonly mediaSocketPath: string;
  readonly binaryPath: string | null;
  isOwnedByHost(): boolean;
  setSessionLauncher(launcher: ComputerProcessLauncher | undefined, sessionId?: string): void;
  ensureRunning(signal?: AbortSignal): Promise<boolean>;
  stop(timeoutMs?: number): Promise<void>;
}

/** Matches Desktop's deterministic Unix socket layout (`<= 96` UTF-8 bytes for macOS `sun_path`). */
export function resolveCanonicalComputerSocketPaths(
  desktopDir: string,
  platform: NodeJS.Platform = process.platform,
): { socketPath: string; mediaSocketPath: string } {
  if (platform === "win32") {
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
  const hash = createHash("sha256").update(desktopDir).digest("hex").slice(0, 12);
  // Always use `/tmp` (independent of per-process TMPDIR) so Desktop, Host, and CLI always
  // derive the exact same short socket path for a given `desktopDir`.
  return {
    socketPath: join("/tmp", `rc-${hash}.sock`),
    mediaSocketPath: join("/tmp", `rc-${hash}-m.sock`),
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readDesktopOwnerPid(desktopDir: string, env: NodeJS.ProcessEnv): number | null {
  const pidFile = join(desktopDir, DESKTOP_COMPUTER_OWNER_PID_FILE);
  try {
    if (existsSync(pidFile)) {
      const parsed = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      if (Number.isInteger(parsed) && parsed > 1) return parsed;
    }
  } catch {
    // Ignore unreadable PID marker and fall back to env.
  }
  const fromEnv = env.RAMULUS_COMPUTER_OWNER_PID?.trim();
  if (fromEnv) {
    const parsed = Number.parseInt(fromEnv, 10);
    if (Number.isInteger(parsed) && parsed > 1) return parsed;
  }
  return null;
}

function probeSocketConnectable(socketPath: string, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const sock = createConnection(socketPath);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolvePromise(ok);
    };
    const timer = setTimeout(() => {
      finish(false);
      sock.destroy();
    }, timeoutMs);
    timer.unref?.();
    sock.once("close", () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.once("connect", () => {
      finish(true);
      // Keep the read side open until the daemon checks the peer and sees EOF.
      sock.end().resume();
    });
    sock.once("error", () => finish(false));
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallbackValue: T): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallbackValue);
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => resolvePromise(fallbackValue);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isChildAlive(proc: ComputerDaemonProcessHandle | null): proc is ComputerDaemonProcessHandle {
  return Boolean(proc && !proc.killed && proc.exitCode === null && proc.signalCode === null);
}

function stopStaleDaemonAsync(
  binaryPath: string,
  socketPath: string,
  env: NodeJS.ProcessEnv,
  sessionLauncher?: ComputerProcessLauncher,
): Promise<void> {
  if (sessionLauncher) {
    return new Promise<void>((resolvePromise) => {
      let settled = false;
      let proc: ComputerDaemonProcessHandle;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise();
      };
      try {
        proc = sessionLauncher({
          binary: binaryPath,
          args: ["stop", "--socket", socketPath],
          cwd: dirname(socketPath),
          env: stripHostInternalChildEnv(env),
          input: false,
          output: false,
          stderr: false,
          background: true,
        });
      } catch {
        resolvePromise();
        return;
      }
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore kill failure.
        }
        done();
      }, 1_500);
      timer.unref?.();
      proc.once("exit", done);
      proc.once("close", done);
      proc.once("error", done);
    });
  }
  return new Promise<void>((resolvePromise) => {
    try {
      execFile(
        binaryPath,
        ["stop", "--socket", socketPath],
        { env: stripHostInternalChildEnv(env), timeout: 1_500 },
        () => {
          resolvePromise();
        },
      );
    } catch {
      resolvePromise();
    }
  });
}

const MAX_CONSECUTIVE_SPAWN_FAILURES = 5;
const SPAWN_BACKOFF_BASE_MS = 500;
const SPAWN_BACKOFF_MAX_MS = 10_000;

export function createHostComputerDaemonManager(
  options: HostComputerDaemonManagerOptions = {},
): HostComputerDaemonManager {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const paths = resolveRamulusPaths({ ...env, ...(options.home ? { RAMULUS_HOME: options.home } : {}) });
  const desktopDir = options.desktopDir ?? paths.desktopDir;
  const defaults = resolveCanonicalComputerSocketPaths(desktopDir, platform);

  const explicitSocket = env.RAMULUS_COMPUTER_SOCKET?.trim() || null;
  const socketPath = explicitSocket || defaults.socketPath;
  const mediaSocketPath =
    env.RAMULUS_COMPUTER_MEDIA_SOCKET?.trim() ||
    (explicitSocket
      ? (defaultMediaSocketPath(explicitSocket, platform) ?? defaults.mediaSocketPath)
      : defaults.mediaSocketPath);
  const autoStart = options.autoStart ?? env.RAMULUS_COMPUTER_AUTOSTART !== "0";
  const forwardComputerWarnings = createComputerWarningForwarder("[host:ramulus-computer]");

  const resolveBinary = () => resolveExecutableComputerBinary(env, platform, options.binaryCandidates);
  let cachedBinary = resolveBinary();
  let child: ComputerDaemonProcessHandle | null = null;
  let sessionLauncher: ComputerProcessLauncher | undefined = options.sessionLauncher;
  let activeSessionId: string | null = null;
  let childSessionId: string | null = null;
  let starting: Promise<boolean> | null = null;
  let recycling: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let closed = false;
  let consecutiveFailures = 0;
  let nextAllowedSpawnAt = 0;

  async function terminateChild(running: ComputerDaemonProcessHandle, timeoutMs: number): Promise<void> {
    if (!isChildAlive(running)) {
      if (child === running) {
        child = null;
        childSessionId = null;
      }
      return;
    }
    await new Promise<void>((resolveStop) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        running.off("exit", done);
        running.off("close", done);
        running.off("error", done);
        if (child === running) {
          child = null;
          childSessionId = null;
        }
        resolveStop();
      };
      running.once("exit", done);
      running.once("close", done);
      running.once("error", done);
      try {
        running.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }
      try {
        running.kill("SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      const timer = setTimeout(() => {
        try {
          running.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        done();
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async function waitUntilListening(deadlineMs: number, signal?: AbortSignal): Promise<boolean> {
    while (Date.now() < deadlineMs && !closed && !signal?.aborted) {
      if (await probeSocketConnectable(socketPath, 200)) return true;
      if (child && !isChildAlive(child)) return false;
      await sleep(80, signal);
    }
    return !closed && !signal?.aborted ? probeSocketConnectable(socketPath, 200) : false;
  }

  async function ensureRunningInternal(): Promise<boolean> {
    if (closed) return false;
    if (await probeSocketConnectable(socketPath, 200)) {
      consecutiveFailures = 0;
      nextAllowedSpawnAt = 0;
      return true;
    }
    if (closed || !autoStart) return false;

    // Never compete with a live Desktop process that owns macOS TCC attribution for this socket.
    const ownerPid = readDesktopOwnerPid(desktopDir, env);
    if (ownerPid !== null && isPidAlive(ownerPid)) {
      return waitUntilListening(Date.now() + 800);
    }

    const binaryPath = cachedBinary ?? resolveBinary();
    cachedBinary = binaryPath;
    if (!binaryPath) return false;

    if (isChildAlive(child)) {
      return waitUntilListening(Date.now() + 2_000);
    }

    if (Date.now() < nextAllowedSpawnAt) {
      return false;
    }

    if (platform !== "win32") {
      try {
        mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
        mkdirSync(dirname(mediaSocketPath), { recursive: true, mode: 0o700 });
      } catch {
        // Best-effort parent dir creation.
      }
      if (existsSync(socketPath)) {
        await stopStaleDaemonAsync(binaryPath, socketPath, env, sessionLauncher);
        if (closed) return false;
      }
      const ctrlReclaim = await reclaimDeadUnixSocket(socketPath);
      if (closed) return false;
      if (ctrlReclaim === "live") {
        consecutiveFailures = 0;
        nextAllowedSpawnAt = 0;
        return true;
      }
      if (ctrlReclaim === "indeterminate") return false;
      const mediaReclaim = await reclaimDeadUnixSocket(mediaSocketPath);
      if (closed) return false;
      if (mediaReclaim === "live" || mediaReclaim === "indeterminate") return false;
    }

    if (closed) return false;

    // Re-read launcher/session right before spawning so an agent.session handoff that arrived
    // during async stale-socket cleanup launches directly into the live Aqua session.
    const activeLauncher = sessionLauncher;
    const launchSessionId = activeSessionId;

    const args = [
      "serve",
      "--embedded",
      "--socket",
      socketPath,
      "--media-socket",
      mediaSocketPath,
      "--no-permissions-gate",
    ];
    const spawnEnv: NodeJS.ProcessEnv = {
      // The standalone Host is the parent. A Desktop bundle ID from the launcher is stale.
      ...stripHostInternalChildEnv(env, ["RAMULUS_COMPUTER_HOST_BUNDLE_ID"]),
      RAMULUS_COMPUTER_EMBEDDED: "1",
      RAMULUS_COMPUTER_PARENT_LIVENESS_STDIN: "1",
    };
    let spawned: ComputerDaemonProcessHandle;
    try {
      spawned = activeLauncher
        ? activeLauncher({
            binary: binaryPath,
            args,
            cwd: dirname(socketPath),
            env: spawnEnv,
            input: true,
            output: false,
            stderr: true,
            background: false,
          })
        : spawn(binaryPath, args, {
            env: spawnEnv,
            stdio: ["pipe", "ignore", "pipe"],
          });
    } catch {
      consecutiveFailures = Math.min(consecutiveFailures + 1, MAX_CONSECUTIVE_SPAWN_FAILURES);
      nextAllowedSpawnAt =
        Date.now() + Math.min(SPAWN_BACKOFF_MAX_MS, SPAWN_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1));
      return false;
    }

    forwardComputerWarnings(spawned.stderr);
    const onChildGone = () => {
      if (child === spawned) {
        child = null;
        childSessionId = null;
      }
    };
    spawned.once("exit", onChildGone);
    spawned.once("close", onChildGone);
    spawned.once("error", onChildGone);
    child = spawned;
    childSessionId = launchSessionId;

    const ok = await waitUntilListening(Date.now() + 4_000);
    if (closed) {
      try {
        spawned.stdin?.end();
        spawned.kill("SIGTERM");
      } catch {}
      return false;
    }
    if (ok) {
      consecutiveFailures = 0;
      nextAllowedSpawnAt = 0;
    } else {
      consecutiveFailures = Math.min(consecutiveFailures + 1, MAX_CONSECUTIVE_SPAWN_FAILURES);
      nextAllowedSpawnAt =
        Date.now() + Math.min(SPAWN_BACKOFF_MAX_MS, SPAWN_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1));
    }
    return ok;
  }

  function setSessionLauncher(launcher: ComputerProcessLauncher | undefined, sessionId?: string): void {
    const nextSessionId = sessionId ?? null;
    sessionLauncher = launcher;
    activeSessionId = nextSessionId;
    consecutiveFailures = 0;
    nextAllowedSpawnAt = 0;
    if (closed || !launcher) return;
    // If Host owns an embedded daemon (or is mid-flight starting one) inside an expired login
    // session, serialize a recycle into the live Aqua session so LaunchServices / WindowServer recover.
    if (!stopping && ((isChildAlive(child) && childSessionId !== nextSessionId) || starting !== null)) {
      const prevRecycle = recycling;
      const prevStarting = starting;
      const task = (async () => {
        if (prevRecycle) await prevRecycle.catch(() => {});
        if (prevStarting) await prevStarting.catch(() => false);
        if (closed) return;
        if (isChildAlive(child) && childSessionId !== activeSessionId) {
          await terminateChild(child, 2_000);
          if (closed) return;
          await ensureRunningInternal().catch(() => false);
        }
      })().finally(() => {
        if (recycling === task) recycling = null;
      });
      recycling = task;
    }
  }

  async function ensureRunning(signal?: AbortSignal): Promise<boolean> {
    if (closed) return false;
    if (recycling) {
      await raceAbort(recycling, signal, undefined);
      if (closed || signal?.aborted) return false;
    }
    if (!starting) {
      starting = ensureRunningInternal().finally(() => {
        starting = null;
      });
    }
    // Decouple per-caller AbortSignal so one short probe timeout never aborts another caller's launch.
    return raceAbort(starting, signal, false);
  }

  function stop(timeoutMs = 2_500): Promise<void> {
    closed = true;
    if (stopping) return stopping;
    stopping = (async () => {
      if (recycling) {
        await Promise.race([recycling.catch(() => {}), sleep(Math.min(1_000, timeoutMs))]);
      }
      if (starting) {
        await Promise.race([starting.catch(() => false), sleep(Math.min(1_000, timeoutMs))]);
      }
      const running = child;
      if (!running || !isChildAlive(running)) {
        child = null;
        childSessionId = null;
        return;
      }
      await terminateChild(running, timeoutMs);
    })().finally(() => {
      stopping = null;
    });
    return stopping;
  }

  return {
    socketPath,
    mediaSocketPath,
    get binaryPath() {
      return cachedBinary;
    },
    isOwnedByHost: () => isChildAlive(child),
    setSessionLauncher,
    ensureRunning,
    stop,
  };
}
