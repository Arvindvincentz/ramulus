// Desktop-owned embedded Ramulus Computer daemon lifecycle.
// Spawning directly as a child of Electron keeps macOS TCC permissions
// (Accessibility and Screen Recording) in the launching app's responsibility chain.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createComputerWarningForwarder } from "@ramulus/host-service/computer-stdio";
import { reclaimDeadUnixSocket } from "@ramulus/host-service/ipc-endpoint";
import { ramulusComputerCliName, resolveRamulusDistribution } from "@ramulus/host-service/paths";

const OWNER_PID_FILE = "computer-owner.pid";
const DEFAULT_RESTART_BASE_DELAY_MS = 500;
const MAX_RESTART_DELAY_MS = 8_000;
const MAX_CONSECUTIVE_RESTARTS = 5;
const HEALTHY_UPTIME_MS = 15_000;

export interface EmbeddedComputerOptions {
  desktopData: string;
  appPath: string;
  resourcesPath?: string;
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hostBundleId: string;
  binaryCandidates?: readonly string[];
  autoRestart?: boolean;
  restartBaseDelayMs?: number;
}

export interface EmbeddedComputerController {
  readonly socketPath: string;
  readonly mediaSocketPath: string;
  readonly binaryPath: string | null;
  isRunning(): boolean;
  start(): void;
  ensureRunning(): boolean;
  stop(timeoutMs?: number): Promise<void>;
  restart(timeoutMs?: number): Promise<boolean>;
  hostEnv(): NodeJS.ProcessEnv;
}

function isExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pickNewestExecutable(candidates: readonly string[], platform: NodeJS.Platform): string | null {
  let bestPath: string | null = null;
  let bestMtime = -1;
  for (const candidate of candidates) {
    if (!isExecutable(candidate, platform)) continue;
    let mtime = 0;
    try {
      mtime = statSync(candidate).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (bestPath === null || mtime > bestMtime) {
      bestPath = candidate;
      bestMtime = mtime;
    }
  }
  return bestPath;
}

export function resolveDesktopComputerBinary({
  appPath,
  resourcesPath,
  isPackaged,
  env = process.env,
  platform = process.platform,
  binaryCandidates,
}: Omit<EmbeddedComputerOptions, "desktopData" | "hostBundleId">): string | null {
  const explicit = env.RAMULUS_COMPUTER_BIN?.trim();
  if (explicit) return isExecutable(explicit, platform) ? explicit : null;

  const exe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
  if (binaryCandidates) {
    for (const candidate of binaryCandidates) {
      if (isExecutable(candidate, platform)) return candidate;
    }
    return null;
  }

  const packagedCandidates = resourcesPath ? [join(resourcesPath, "bin", exe), join(resourcesPath, exe)] : [];
  for (const candidate of packagedCandidates) {
    if (isExecutable(candidate, platform)) return candidate;
  }
  if (isPackaged) return null;

  const cargoTargetDir = env.CARGO_TARGET_DIR?.trim();
  const workspaceBuilds = [
    ...(cargoTargetDir ? [join(cargoTargetDir, "release", exe), join(cargoTargetDir, "debug", exe)] : []),
    resolve(appPath, "../../native/computer/target/release", exe),
    resolve(appPath, "../../native/computer/target/debug", exe),
    resolve(appPath, "resources/bin", exe),
  ];
  const newestLocal = pickNewestExecutable(workspaceBuilds, platform);
  if (newestLocal) return newestLocal;

  const command = ramulusComputerCliName(resolveRamulusDistribution(env));
  const installed = platform === "win32" ? `${command}.exe` : command;
  const pathCandidates = [join(homedir(), ".local", "bin", installed)];
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) pathCandidates.push(join(trimmed, installed));
  }
  for (const candidate of pathCandidates) {
    if (isExecutable(candidate, platform)) return candidate;
  }
  return null;
}

function resolveUnixSocketPaths(desktopData: string): { socketPath: string; mediaSocketPath: string } {
  const directControl = join(desktopData, "computer.sock");
  const directMedia = join(desktopData, "computer-media.sock");
  // macOS sockaddr_un.sun_path limit is 104 bytes (103 + NUL); keep headroom below 96 bytes.
  if (Buffer.byteLength(directMedia, "utf8") <= 96) {
    return { socketPath: directControl, mediaSocketPath: directMedia };
  }
  const hash = createHash("sha256").update(desktopData).digest("hex").slice(0, 12);
  // Always use `/tmp` (independent of per-process TMPDIR) so Desktop and Host derive the exact same socket path.
  return {
    socketPath: join("/tmp", `rc-${hash}.sock`),
    mediaSocketPath: join("/tmp", `rc-${hash}-m.sock`),
  };
}

export function createEmbeddedComputerController(options: EmbeddedComputerOptions): EmbeddedComputerController {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const { hostBundleId } = options;
  const defaultPaths =
    platform === "win32"
      ? (() => {
          const hash = createHash("sha256").update(options.desktopData).digest("hex").slice(0, 12);
          return {
            socketPath: `\\\\.\\pipe\\ramulus-computer-${hash}`,
            mediaSocketPath: `\\\\.\\pipe\\ramulus-computer-media-${hash}`,
          };
        })()
      : resolveUnixSocketPaths(options.desktopData);
  const socketPath = env.RAMULUS_COMPUTER_SOCKET?.trim() || defaultPaths.socketPath;
  const mediaSocketPath = env.RAMULUS_COMPUTER_MEDIA_SOCKET?.trim() || defaultPaths.mediaSocketPath;
  let binaryPathResolved = false;
  let cachedBinaryPath: string | null = null;
  function getBinaryPath(): string | null {
    if (!binaryPathResolved) {
      binaryPathResolved = true;
      cachedBinaryPath = resolveDesktopComputerBinary(options);
    }
    return cachedBinaryPath;
  }
  const autoRestart = options.autoRestart ?? true;
  const restartBaseDelayMs = Math.max(10, options.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS);
  const ownerPidPath = join(options.desktopData, OWNER_PID_FILE);
  const forwardComputerWarnings = createComputerWarningForwarder("[ramulus-computer]");

  let child: ChildProcess | null = null;
  let startingPromise: Promise<void> | null = null;
  let startGeneration = 0;
  let stopping: Promise<void> | null = null;
  let restarting: Promise<boolean> | null = null;
  let wantRunning = false;
  let ownerPidWritten = false;
  let startedAt = 0;
  let consecutiveRestarts = 0;
  let restartTimer: NodeJS.Timeout | null = null;

  function clearRestartTimer(): void {
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function writeOwnerPid(): void {
    if (ownerPidWritten && existsSync(ownerPidPath)) return;
    try {
      mkdirSync(options.desktopData, { recursive: true, mode: 0o700 });
      writeFileSync(ownerPidPath, `${process.pid}\n`, { mode: 0o600 });
      ownerPidWritten = true;
    } catch {
      // Best-effort owner marker.
    }
  }

  function removeOwnerPid(): void {
    ownerPidWritten = false;
    try {
      rmSync(ownerPidPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }

  function scheduleAutoRestart(): void {
    if (!autoRestart || !wantRunning || stopping || restarting || restartTimer !== null) return;
    if (startedAt > 0 && Date.now() - startedAt >= HEALTHY_UPTIME_MS) {
      consecutiveRestarts = 0;
    }
    if (consecutiveRestarts >= MAX_CONSECUTIVE_RESTARTS) {
      // Clear owner PID marker so standalone Host does not stall waiting on a paused Desktop daemon.
      removeOwnerPid();
      console.warn(
        `[ramulus-computer] embedded daemon exited ${MAX_CONSECUTIVE_RESTARTS} times in a row; pausing auto-restart until next recovery`,
      );
      return;
    }
    const delayMs = Math.min(MAX_RESTART_DELAY_MS, restartBaseDelayMs * 2 ** consecutiveRestarts);
    consecutiveRestarts += 1;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (wantRunning && !child && !stopping) {
        start();
      }
    }, delayMs);
    restartTimer.unref?.();
  }

  async function spawnDaemon(gen: number): Promise<void> {
    const binaryPath = getBinaryPath();
    if (!binaryPath || !wantRunning || startGeneration !== gen) return;
    if (platform !== "win32") {
      // Never blindly unlink a live or indeterminate socket; only remove proven-dead entries.
      const [ctrlReclaim, mediaReclaim] = await Promise.all([
        reclaimDeadUnixSocket(socketPath),
        reclaimDeadUnixSocket(mediaSocketPath),
      ]);
      if (!wantRunning || startGeneration !== gen) return;
      if (ctrlReclaim === "live" || ctrlReclaim === "indeterminate") {
        console.warn(
          `[ramulus-computer] refusing to replace ${ctrlReclaim} control socket before spawn: ${socketPath}`,
        );
        return;
      }
      if (mediaReclaim === "live" || mediaReclaim === "indeterminate") {
        console.warn(
          `[ramulus-computer] refusing to replace ${mediaReclaim} media socket before spawn: ${mediaSocketPath}`,
        );
        return;
      }
    }
    const args = [
      "serve",
      "--embedded",
      "--socket",
      socketPath,
      "--media-socket",
      mediaSocketPath,
      "--host-bundle-id",
      hostBundleId,
      "--no-permissions-gate",
    ];
    const spawned = spawn(binaryPath, args, {
      env: {
        ...env,
        RAMULUS_COMPUTER_EMBEDDED: "1",
        RAMULUS_COMPUTER_HOST_BUNDLE_ID: hostBundleId,
        RAMULUS_COMPUTER_PARENT_LIVENESS_STDIN: "1",
      },
      stdio: ["pipe", "ignore", "pipe"],
    });
    startedAt = Date.now();
    forwardComputerWarnings(spawned.stderr);
    spawned.once("exit", () => {
      if (child === spawned) {
        child = null;
        scheduleAutoRestart();
      }
    });
    spawned.once("error", (error) => {
      console.warn("[ramulus-computer] failed to start embedded daemon:", error.message);
      if (child === spawned) {
        child = null;
        scheduleAutoRestart();
      }
    });
    child = spawned;
  }

  function isActive(): boolean {
    return (!!child && child.exitCode === null) || (wantRunning && startingPromise !== null);
  }

  function start(): void {
    const binaryPath = getBinaryPath();
    if (!binaryPath) return;
    wantRunning = true;
    clearRestartTimer();
    writeOwnerPid();
    if ((child && child.exitCode === null) || startingPromise !== null) return;
    const gen = ++startGeneration;
    const pending = (async () => {
      if (platform !== "win32" && existsSync(socketPath)) {
        // Shut down any orphaned daemon asynchronously so a hung stale socket never
        // stalls Electron's main-process event loop during startup.
        await new Promise<void>((resolveStop) => {
          try {
            execFile(binaryPath, ["stop", "--socket", socketPath], { env, timeout: 1_500 }, () => {
              resolveStop();
            });
          } catch {
            resolveStop();
          }
        });
      }
      await spawnDaemon(gen);
    })().finally(() => {
      if (startingPromise === pending) startingPromise = null;
    });
    startingPromise = pending;
  }

  function ensureRunning(): boolean {
    if (!getBinaryPath()) return false;
    consecutiveRestarts = 0;
    clearRestartTimer();
    if (!isActive()) {
      start();
    } else {
      wantRunning = true;
      writeOwnerPid();
    }
    return isActive();
  }

  function stop(timeoutMs = 3_000): Promise<void> {
    wantRunning = false;
    startGeneration += 1;
    clearRestartTimer();
    removeOwnerPid();
    if (stopping) return stopping;
    const pendingStart = startingPromise;
    const running = child;
    if (!running || running.exitCode !== null) {
      child = null;
      return pendingStart ? pendingStart.then(() => undefined) : Promise.resolve();
    }
    stopping = new Promise<void>((resolveStop) => {
      let settled = false;
      let stopChild: ChildProcess | null = null;
      let stopChildTimer: NodeJS.Timeout | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (stopChildTimer) {
          clearTimeout(stopChildTimer);
          stopChildTimer = null;
        }
        stopChild?.unref();
        stopChild = null;
        if (child === running) child = null;
        stopping = null;
        resolveStop();
      };
      running.once("exit", done);
      // Closing stdin also signals parent liveness EOF to the embedded daemon.
      running.stdin?.end();
      const binaryPath = getBinaryPath();
      if (binaryPath) {
        try {
          const stopArgs = [
            "stop",
            "--socket",
            socketPath,
            ...(typeof running.pid === "number" ? ["--pid", String(running.pid)] : []),
          ];
          stopChild = spawn(binaryPath, stopArgs, {
            env,
            stdio: "ignore",
          });
          stopChildTimer = setTimeout(
            () => {
              if (stopChild && stopChild.exitCode === null) {
                try {
                  stopChild.kill("SIGKILL");
                } catch {}
              }
              if (!settled) {
                try {
                  running.kill("SIGTERM");
                } catch {}
              }
            },
            Math.min(1_500, timeoutMs),
          );
          stopChildTimer.unref();
          stopChild.once("error", () => {
            try {
              running.kill("SIGTERM");
            } catch {
              // Ignore if already exited.
            }
          });
          stopChild.once("exit", (code) => {
            if (stopChildTimer) {
              clearTimeout(stopChildTimer);
              stopChildTimer = null;
            }
            if (!settled && code !== 0) {
              try {
                running.kill("SIGTERM");
              } catch {
                // Ignore if already exited.
              }
            }
          });
        } catch {
          try {
            running.kill("SIGTERM");
          } catch {
            // Ignore.
          }
        }
      } else {
        try {
          running.kill("SIGTERM");
        } catch {
          // Ignore.
        }
      }
      const timer = setTimeout(() => {
        try {
          running.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        done();
      }, timeoutMs);
      timer.unref();
    });
    return stopping;
  }

  function hostEnv(): NodeJS.ProcessEnv {
    const binaryPath = getBinaryPath();
    if (!binaryPath) return { ...env };
    return {
      ...env,
      RAMULUS_COMPUTER_BIN: binaryPath,
      RAMULUS_COMPUTER_SOCKET: socketPath,
      RAMULUS_COMPUTER_MEDIA_SOCKET: mediaSocketPath,
      RAMULUS_COMPUTER_OWNER_PID: String(process.pid),
    };
  }

  function restart(timeoutMs = 3_000): Promise<boolean> {
    if (!getBinaryPath()) return Promise.resolve(false);
    if (restarting) return restarting;
    restarting = (async () => {
      consecutiveRestarts = 0;
      await stop(timeoutMs);
      start();
      if (startingPromise) {
        await startingPromise;
      }
      if (platform !== "win32") {
        const deadline = Date.now() + 250;
        while (Date.now() < deadline && child && child.exitCode === null && !existsSync(socketPath)) {
          await new Promise((r) => setTimeout(r, 35));
        }
      }
      return isActive();
    })().finally(() => {
      restarting = null;
    });
    return restarting;
  }

  return {
    socketPath,
    mediaSocketPath,
    get binaryPath() {
      return getBinaryPath();
    },
    isRunning: isActive,
    start,
    ensureRunning,
    stop,
    restart,
    hostEnv,
  };
}
