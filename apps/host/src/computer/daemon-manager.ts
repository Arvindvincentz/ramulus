// Host-side fallback manager for the native `ramulus-computer` daemon.
// Keeps Desktop as the sole owner while Ramulus Desktop is running (preserving macOS TCC
// attribution to Ramulus.app), and seamlessly starts/stops a scoped daemon on the same
// canonical socket when Host runs standalone (`pnpm host`, `pnpm dev:host`, `ramulus host start`)
// or continues running after Desktop quits.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createComputerWarningForwarder } from "@ramulus/host-service/computer-stdio";
import { reclaimDeadUnixSocket } from "@ramulus/host-service/ipc-endpoint";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { resolveExecutableComputerBinary } from "../extensions/computer.ts";
import { defaultMediaSocketPath } from "./ipc-client.ts";

export const DESKTOP_COMPUTER_OWNER_PID_FILE = "computer-owner.pid";

export interface HostComputerDaemonManagerOptions {
  home?: string;
  desktopDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  binaryCandidates?: readonly string[];
  /** Disable spawning new processes (only probe existing socket). */
  autoStart?: boolean;
}

export interface HostComputerDaemonManager {
  readonly socketPath: string;
  readonly mediaSocketPath: string;
  readonly binaryPath: string | null;
  isOwnedByHost(): boolean;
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

function stopStaleDaemonAsync(binaryPath: string, socketPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    try {
      execFile(binaryPath, ["stop", "--socket", socketPath], { env, timeout: 1_500 }, () => {
        resolvePromise();
      });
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
  let child: ChildProcess | null = null;
  let starting: Promise<boolean> | null = null;
  let stopping: Promise<void> | null = null;
  let closed = false;
  let consecutiveFailures = 0;
  let nextAllowedSpawnAt = 0;

  async function waitUntilListening(deadlineMs: number, signal?: AbortSignal): Promise<boolean> {
    while (Date.now() < deadlineMs && !closed && !signal?.aborted) {
      if (await probeSocketConnectable(socketPath, 200)) return true;
      if (child && child.exitCode !== null) return false;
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

    if (child && child.exitCode === null) {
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
        await stopStaleDaemonAsync(binaryPath, socketPath, env);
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

    const args = [
      "serve",
      "--embedded",
      "--socket",
      socketPath,
      "--media-socket",
      mediaSocketPath,
      "--no-permissions-gate",
    ];
    let spawned: ChildProcess;
    try {
      spawned = spawn(binaryPath, args, {
        env: {
          ...env,
          RAMULUS_COMPUTER_EMBEDDED: "1",
          RAMULUS_COMPUTER_PARENT_LIVENESS_STDIN: "1",
        },
        stdio: ["pipe", "ignore", "pipe"],
      });
    } catch {
      consecutiveFailures = Math.min(consecutiveFailures + 1, MAX_CONSECUTIVE_SPAWN_FAILURES);
      nextAllowedSpawnAt =
        Date.now() + Math.min(SPAWN_BACKOFF_MAX_MS, SPAWN_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1));
      return false;
    }

    forwardComputerWarnings(spawned.stderr);
    spawned.once("exit", () => {
      if (child === spawned) child = null;
    });
    spawned.once("error", () => {
      if (child === spawned) child = null;
    });
    child = spawned;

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

  async function ensureRunning(signal?: AbortSignal): Promise<boolean> {
    if (closed || signal?.aborted) return false;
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
      if (starting) {
        await Promise.race([starting.catch(() => false), sleep(Math.min(1_000, timeoutMs))]);
      }
      const running = child;
      if (!running || running.exitCode !== null) {
        child = null;
        return;
      }
      await new Promise<void>((resolveStop) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (child === running) child = null;
          resolveStop();
        };
        running.once("exit", done);
        running.stdin?.end();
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
    isOwnedByHost: () => !!child && child.exitCode === null,
    ensureRunning,
    stop,
  };
}
