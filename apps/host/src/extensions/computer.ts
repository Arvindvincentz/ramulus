import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionReadiness } from "@ramulus/core";
import { type ComputerEndpointInfo, type ComputerExtension, EXTENSION_CONTRACT_VERSION } from "@ramulus/extensions";
import { z } from "zod";
import { defaultMediaSocketPath, type PersistentIpcClient } from "../computer/ipc-client.ts";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

export interface ComputerCliProcessHandle {
  readonly stdout: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type ComputerCliLauncher = (spec: {
  binary: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: false;
  output: true;
  stderr: false;
  background: true;
}) => ComputerCliProcessHandle;

export interface ComputerExtensionOptions {
  /** Environment used for executable/socket lookup and passed to the CLI. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to the Host platform. Tests can exercise any OS contract with a fixture. */
  platform?: NodeJS.Platform;
  /** Total probe time budget. Defaults to 3,000 ms. */
  timeoutMs?: number;
  /** Optional fallback binary candidates checked when RAMULUS_COMPUTER_BIN is unset. */
  binaryCandidates?: readonly string[];
  /** Optional connected V2 PersistentIpcClient used to probe without spawning subprocesses. */
  ipcClient?: PersistentIpcClient;
  /** Optional dynamic getter for the active macOS login-session process launcher. */
  getSessionLauncher?: () => ComputerCliLauncher | undefined;
}

type CliResult = { stdout: string | null; missing: boolean };
const MAX_OUTPUT_BYTES = 16 * 1024;
const SUPPORTED_PLATFORMS = new Set<NodeJS.Platform>(["darwin", "win32", "linux"]);

const daemonStatus = z.object({
  running: z.boolean(),
  tool_calls: z.enum(["open", "permissions_pending"]).optional(),
  starting: z.boolean().optional(),
  version: z.string().optional(),
});

const permissionStatus = z.object({
  daemon_running: z.literal(true),
  source: z.object({ attribution: z.enum(["host", "driver-daemon"]) }),
  accessibility: z.boolean(),
  screen_recording: z.boolean(),
});

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pickNewestExecutable(candidates: readonly string[]): string | null {
  let bestPath: string | null = null;
  let bestMtime = -1;
  for (const candidate of candidates) {
    if (!isExecutable(candidate)) continue;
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

export function defaultBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  fromUrl: string = import.meta.url,
): string[] {
  const exe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
  const here = dirname(fileURLToPath(fromUrl));
  const repoRoot = resolve(here, "../../../..");
  const cargoTargetDir = env.CARGO_TARGET_DIR?.trim();
  return [
    // Bundled Host layout: `Resources/host/main.mjs` -> sibling `Resources/bin/ramulus-computer`
    resolve(here, "..", "bin", exe),
    ...(cargoTargetDir ? [join(cargoTargetDir, "release", exe), join(cargoTargetDir, "debug", exe)] : []),
    join(repoRoot, "native", "computer", "target", "release", exe),
    join(repoRoot, "native", "computer", "target", "debug", exe),
    join(repoRoot, "apps", "desktop", "resources", "bin", exe),
    join(homedir(), ".local", "bin", exe),
  ];
}

export function resolveExecutableComputerBinary(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  candidates?: readonly string[],
): string | null {
  const explicit = env.RAMULUS_COMPUTER_BIN?.trim();
  if (explicit) return isExecutable(explicit) ? explicit : null;
  if (candidates !== undefined) {
    for (const candidate of candidates) {
      if (isExecutable(candidate)) return candidate;
    }
  } else {
    const exe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
    const here = dirname(fileURLToPath(import.meta.url));
    const bundledSibling = resolve(here, "..", "bin", exe);
    if (isExecutable(bundledSibling)) return bundledSibling;
    const repoRoot = resolve(here, "../../../..");
    const cargoTargetDir = env.CARGO_TARGET_DIR?.trim();
    const workspaceBuilds = [
      ...(cargoTargetDir ? [join(cargoTargetDir, "release", exe), join(cargoTargetDir, "debug", exe)] : []),
      join(repoRoot, "native", "computer", "target", "release", exe),
      join(repoRoot, "native", "computer", "target", "debug", exe),
      join(repoRoot, "apps", "desktop", "resources", "bin", exe),
    ];
    const newestLocal = pickNewestExecutable(workspaceBuilds);
    if (newestLocal) return newestLocal;
    const localBin = join(homedir(), ".local", "bin", exe);
    if (isExecutable(localBin)) return localBin;
  }
  const exe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, exe);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function resolveComputerBinary(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  candidates?: readonly string[],
): string {
  const explicit = env.RAMULUS_COMPUTER_BIN?.trim();
  if (explicit) return explicit;
  const resolved = resolveExecutableComputerBinary(env, platform, candidates);
  if (resolved) return resolved;
  return platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
}

function runCli(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  sessionLauncher?: ComputerCliLauncher,
): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    signal.throwIfAborted();
    let child: ComputerCliProcessHandle;
    const childEnv = stripHostInternalChildEnv(env);
    try {
      child = sessionLauncher
        ? sessionLauncher({
            binary,
            args,
            cwd: process.cwd(),
            env: childEnv,
            input: false,
            output: true,
            stderr: false,
            background: true,
          })
        : spawn(binary, args, { env: childEnv, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      resolvePromise({ stdout: null, missing });
      return;
    }
    const output: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    let missing = false;

    const terminate = () => {
      failed = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
      if (child.stdout && "destroy" in child.stdout && typeof child.stdout.destroy === "function") {
        child.stdout.destroy();
      }
    };
    const abort = addAbortListener(signal, terminate);
    child.once("error", (error: Error) => {
      failed = true;
      missing = (error as NodeJS.ErrnoException).code === "ENOENT" || /\bENOENT\b/.test(error.message);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) terminate();
      else output.push(chunk);
    });
    child.once("close", (code) => {
      abort[Symbol.dispose]();
      resolvePromise({ stdout: code === 0 && !failed ? Buffer.concat(output).toString("utf8") : null, missing });
    });
  });
}

export function computerPermissionsGuidance(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "Ramulus needs macOS Accessibility and Screen Recording permissions in System Settings > Privacy & Security.";
    case "win32":
      return "Ramulus Computer needs Windows Graphics Capture and UI Automation access. To automate elevated (Administrator) or UWP apps, install the Ramulus UIA helper or run at a matching privilege level.";
    case "linux":
      return "Ramulus Computer needs X11 (XTest/AT-SPI) or Wayland xdg-desktop-portal ScreenCast and RemoteDesktop consent, with AT-SPI accessibility enabled for your session.";
    default:
      return "Ramulus Computer requires OS-level screen capture and desktop automation permissions.";
  }
}

export function createComputerExtension({
  env = process.env,
  platform = process.platform,
  timeoutMs = 3_000,
  binaryCandidates,
  ipcClient,
  getSessionLauncher,
}: ComputerExtensionOptions = {}): ComputerExtension {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Invalid Ramulus Computer probe timeout");
  }
  const lifetime = new AbortController();
  const active = new Set<Promise<ExtensionReadiness>>();
  const supported = SUPPORTED_PLATFORMS.has(platform);
  const controlSocket = ipcClient?.socketPath ?? (env.RAMULUS_COMPUTER_SOCKET?.trim() || null);
  const mediaSocket =
    ipcClient?.mediaSocketPath ??
    (env.RAMULUS_COMPUTER_MEDIA_SOCKET?.trim() || defaultMediaSocketPath(controlSocket, platform));

  async function probe(caller: AbortSignal): Promise<ExtensionReadiness> {
    let version: string | null = null;
    const result = (status: ExtensionReadiness["status"], message: string | null): ExtensionReadiness => ({
      status,
      version,
      message,
    });
    if (caller.aborted || lifetime.signal.aborted) return result("unavailable", "Ramulus Computer probe was canceled.");
    if (!supported) return result("unsupported", "Ramulus Computer requires macOS, Windows, or Linux.");

    const deadline = new AbortController();
    const signal = AbortSignal.any([caller, lifetime.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const grantsRequired = computerPermissionsGuidance(platform);

    try {
      // Fast path: query persistent IPC directly when connected (zero subprocess spawns)
      if (ipcClient?.isConnected()) {
        try {
          const hello = await ipcClient.hello(signal);
          version = hello.version ?? null;
          if (platform === "darwin") {
            const perms = await ipcClient.permissionsStatus(signal);
            if (!perms.accessibility || !perms.screen_recording) {
              return result("permissions-required", grantsRequired);
            }
          }
          return result("ready", null);
        } catch {
          if (caller.aborted || lifetime.signal.aborted) {
            return result("unavailable", "Ramulus Computer probe was canceled.");
          }
          if (deadline.signal.aborted) return result("unavailable", "Ramulus Computer probe timed out.");
          // Fall through cleanly to CLI probe when IPC drops
        }
      }

      const cliEnv = { ...env };
      const binary = resolveComputerBinary(cliEnv, platform, binaryCandidates);
      const socket = cliEnv.RAMULUS_COMPUTER_SOCKET?.trim();
      const socketArgs = socket ? (["--socket", socket] as const) : ([] as const);
      const run = async (args: readonly string[]) => {
        const response = await runCli(binary, args, cliEnv, signal, getSessionLauncher?.());
        signal.throwIfAborted();
        return response;
      };

      const installed = await run(["--version"]);
      if (installed.missing) {
        return result("not-installed", "The Ramulus Computer executable could not be found.");
      }
      if (installed.stdout === null) return result("unavailable", "Ramulus Computer could not report its version.");
      const match = /^ramulus-computer ((\d{1,5})\.(\d{1,5})\.\d{1,5})$/.exec(installed.stdout.trim());
      version = match?.[1] ?? null;
      if (!match) {
        return result("unsupported", "The configured executable is not a supported Ramulus Computer build.");
      }

      const daemon = await run(["status", ...socketArgs, "--json"]);
      if (daemon.stdout === null) {
        return result("unavailable", "A running Ramulus Computer daemon could not be confirmed.");
      }
      const parsedStatus = daemonStatus.safeParse(JSON.parse(daemon.stdout));
      if (!parsedStatus.success || !parsedStatus.data.running) {
        return result("unavailable", "A running Ramulus Computer daemon could not be confirmed.");
      }
      if (parsedStatus.data.tool_calls === "permissions_pending") {
        return result("permissions-required", grantsRequired);
      }
      if (parsedStatus.data.tool_calls !== "open") {
        return result("unavailable", "Ramulus Computer tool status could not be confirmed.");
      }

      if (platform === "darwin") {
        const permissions = await run(["permissions", "status", ...socketArgs, "--json"]);
        const grants = permissionStatus.safeParse(permissions.stdout === null ? null : JSON.parse(permissions.stdout));
        if (!grants.success) return result("unavailable", "Ramulus Computer permissions could not be confirmed.");
        if (!grants.data.accessibility || !grants.data.screen_recording) {
          return result("permissions-required", grantsRequired);
        }
      }
      return result("ready", null);
    } catch {
      if (caller.aborted || lifetime.signal.aborted) {
        return result("unavailable", "Ramulus Computer probe was canceled.");
      }
      if (deadline.signal.aborted) return result("unavailable", "Ramulus Computer probe timed out.");
      return result("unavailable", "Ramulus Computer probe returned an unreadable response.");
    } finally {
      clearTimeout(timer);
    }
  }

  function endpointInfo(): ComputerEndpointInfo {
    const resolvedBin = resolveComputerBinary(env, platform, binaryCandidates);
    return {
      controlSocket,
      mediaSocket,
      binaryPath: isExecutable(resolvedBin) ? resolvedBin : null,
      platform,
      encoders: ipcClient?.helloInfo()?.encoders ?? [],
    };
  }

  return {
    manifest: {
      id: "computer",
      name: "Ramulus Computer",
      kind: "computer",
      version: "0.2.0",
      contractVersion: EXTENSION_CONTRACT_VERSION,
    },
    probe(signal) {
      const pending = probe(signal).finally(() => active.delete(pending));
      active.add(pending);
      return pending;
    },
    endpointInfo,
    async close() {
      lifetime.abort();
      await Promise.allSettled(active);
    },
  };
}
