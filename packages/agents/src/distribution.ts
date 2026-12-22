import type { ManagedNpmExecutor } from "@ramulus/core";
import { z } from "zod";
import { geminiConfig, opencodeConfig } from "./acp.ts";
import {
  findBun,
  findNpm,
  npmIntegrity,
  npmRegistry,
  type PinnedPackage,
  type PinnedRelease,
  stageNpmRelease,
} from "./distribution/npm.ts";
import { isAgentVersion } from "./distribution/version.ts";
import type { SoftwareProgressUpdate } from "./software/progress.ts";
import { fetchRelease } from "./software/release-fetch.ts";

export { compareAgentVersions } from "./distribution/version.ts";

export type ManagedExecutor = ManagedNpmExecutor;

export const agentDistributions = {
  codex: { command: "codex", packageName: "@openai/codex" },
  claude: { command: "claude", packageName: "@anthropic-ai/claude-code" },
  opencode: { command: "opencode", packageName: "@opencode/cli" },
  gemini: { command: "gemini", packageName: "@google/gemini-cli" },
  pi: { command: "pi", packageName: "@earendil-works/pi-coding-agent" },
  kilo: { command: "kilo", packageName: "@kilocode/cli" },
  "factory-droid": { command: "droid", packageName: "droid" },
} as const satisfies Readonly<Record<ManagedExecutor, { command: string; packageName: string }>>;

export interface AgentRelease {
  readonly version: string;
}

// A release is a process-local handle to the exact artifacts agreed during resolution.
const pinnedReleases = new WeakMap<AgentRelease, PinnedRelease & { executor: ManagedExecutor }>();

const npmMetadata = z.object({
  name: z.string(),
  version: z.string().refine(isAgentVersion),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  dist: z.object({ tarball: z.string(), integrity: z.string().regex(npmIntegrity) }),
});

export interface SupportedPlatformTarget {
  platform: "darwin" | "linux" | "win32";
  arch: "x64" | "arm64";
}

export function supportedPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SupportedPlatformTarget | undefined {
  if ((platform === "darwin" || platform === "linux" || platform === "win32") && (arch === "x64" || arch === "arm64")) {
    return { platform, arch };
  }
  return undefined;
}

export function agentDistributionSupported(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(supportedPlatform() && findNpm(env));
}

async function readMetadata(name: string, version: string, signal: AbortSignal) {
  const url = `${npmRegistry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const response = await fetchRelease(url, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Could not resolve the npm release for ${name} (HTTP ${response.status})`);
  }
  const metadata = npmMetadata.parse(await response.json());
  const tarball = `${npmRegistry}/${name}/-/${name.split("/").at(-1)}-${metadata.version}.tgz`;
  if (
    metadata.name !== name ||
    metadata.dist.tarball !== tarball ||
    (version !== "latest" && metadata.version !== version)
  ) {
    throw new Error(`Unexpected npm artifact for ${name}`);
  }
  return metadata;
}

function pinnedPackage(
  metadata: z.infer<typeof npmMetadata>,
  entry: string,
  installName = metadata.name,
): PinnedPackage {
  return { installName, version: metadata.version, ...metadata.dist, entry };
}

function scriptEntry(metadata: z.infer<typeof npmMetadata>, command: string): string {
  const raw = typeof metadata.bin === "string" ? metadata.bin : metadata.bin?.[command];
  const entry = raw?.replace(/^\.\//, "");
  if (
    !entry ||
    !/^(?:[\w.-]+\/)*[\w.-]+\.[cm]?js$/.test(entry) ||
    entry.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error(`Invalid entry point for ${metadata.name}`);
  }
  return entry;
}

export async function resolveAgentRelease(
  executor: ManagedExecutor,
  signal: AbortSignal,
  targetOverride?: SupportedPlatformTarget,
): Promise<AgentRelease> {
  const target = targetOverride ?? supportedPlatform();
  if (!target) throw new Error("Agent distributions are unavailable on this platform");
  const { platform, arch } = target;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  deadline.throwIfAborted();
  const { command, packageName } = agentDistributions[executor];
  const metadata = await readMetadata(packageName, "latest", deadline);
  const version = metadata.version;
  let release: PinnedRelease;

  if (executor === "kilo" || executor === "factory-droid") {
    // Pin the native npm artifact referenced by the official wrapper. Managed installs never run postinstall.
    const kilo = executor === "kilo";
    const packagePrefix = kilo ? packageName : "@factory/cli";
    const os = kilo && platform === "win32" ? "windows" : platform;
    const musl =
      platform === "linux" &&
      !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
    const name = `${packagePrefix}-${os}-${arch}${arch === "x64" ? "-baseline" : ""}${musl ? "-musl" : ""}`;
    if (metadata.optionalDependencies?.[name] !== version) {
      throw new Error(`No matching native npm release for ${command} on this platform`);
    }
    const native = await readMetadata(name, version, deadline);
    release = {
      main: pinnedPackage(native, `bin/${command}${platform === "win32" ? ".exe" : ""}`),
      acp: kilo
        ? {
            args: ["acp"],
            env: { KILO_DISABLE_AUTOUPDATE: "1", KILO_DISABLE_PROJECT_CONFIG: "1", KILO_DISABLE_DEFAULT_PLUGINS: "1" },
          }
        : {
            args: ["exec", "--output-format", "acp-daemon"],
            env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
          },
    };
  } else if (executor === "claude" || executor === "opencode") {
    const header =
      platform === "linux"
        ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header
        : undefined;
    const baseline = executor === "opencode" && arch === "x64" ? "-baseline" : "";
    const libc = header && !header.glibcVersionRuntime ? "-musl" : "";
    const candidates =
      executor === "opencode" && platform === "win32"
        ? [
            `${packageName}-win32-${arch}${baseline}`,
            `${packageName}-windows-${arch}${baseline}`,
            `${packageName}-win32-${arch}`,
            `${packageName}-windows-${arch}`,
          ]
        : [`${packageName}-${platform}-${arch}${baseline}${libc}`];
    const name = candidates.find((candidate) => metadata.optionalDependencies?.[candidate] === version);
    if (!name) {
      throw new Error(`No matching native npm release for ${command} on this platform`);
    }
    const native = await readMetadata(name, version, deadline);
    const exeSuffix = platform === "win32" ? ".exe" : "";
    release = {
      main: pinnedPackage(native, executor === "claude" ? `claude${exeSuffix}` : `bin/opencode${exeSuffix}`),
    };
    if (executor === "opencode") {
      release.acp = {
        args: opencodeConfig.args,
        env: {
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        },
      };
    }
  } else {
    release = { main: pinnedPackage(metadata, scriptEntry(metadata, command)) };
    if (executor === "codex") {
      const alias = `${packageName}-${platform}-${arch}`;
      const nativeVersion = `${version}-${platform}-${arch}`;
      if (metadata.optionalDependencies?.[alias] !== `npm:${packageName}@${nativeVersion}`) {
        throw new Error("No matching Codex vendor bundle for this platform");
      }
      const vendor = await readMetadata(packageName, nativeVersion, deadline);
      const archTriple = arch === "arm64" ? "aarch64" : "x86_64";
      const osTriple =
        platform === "darwin" ? "apple-darwin" : platform === "win32" ? "pc-windows-msvc" : "unknown-linux-musl";
      const triple = `${archTriple}-${osTriple}`;
      const exeSuffix = platform === "win32" ? ".exe" : "";
      release.companion = pinnedPackage(vendor, `vendor/${triple}/bin/codex${exeSuffix}`, alias);
    } else if (executor === "gemini") {
      release.acp = { args: geminiConfig.args, env: { GEMINI_TELEMETRY_ENABLED: "false" } };
    }
  }

  deadline.throwIfAborted();
  const handle = Object.freeze({ version });
  pinnedReleases.set(handle, { executor, ...release });
  return handle;
}

export async function stageAgentRelease(
  executor: ManagedExecutor,
  release: AgentRelease,
  stage: string,
  signal: AbortSignal,
  onVerify: () => void,
  onProgress?: (update: SoftwareProgressUpdate) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  signal.throwIfAborted();
  const pinned = pinnedReleases.get(release);
  if (pinned?.executor !== executor) throw new Error("Resolve this Agent release before staging");
  const npm = supportedPlatform() && findNpm(env);
  if (!npm) throw new Error("Neither npm nor bun is available for managed Agent staging");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
  try {
    return await stageNpmRelease(npm, pinned, stage, deadline, onVerify, onProgress, env);
  } catch (error) {
    // Older npm releases (<11) lack `--allow-git=none` source restrictions; fall back to `bun` (with strict bun.lock
    // verification) when available so managed staging still succeeds securely.
    if (
      !deadline.aborted &&
      (npm.kind ?? "npm") === "npm" &&
      error instanceof Error &&
      /does not support managed Agent staging source restrictions/i.test(error.message)
    ) {
      const bun = findBun(env);
      if (bun) {
        return stageNpmRelease(bun, pinned, stage, deadline, onVerify, onProgress, env);
      }
    }
    throw error;
  }
}
