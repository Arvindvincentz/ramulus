// Native global software recipes, strategy selection, and lightweight latest-version checks.
import { delimiter } from "node:path";
import type { ExecutorId, InstallProvenance, InstallStrategy } from "@ramulus/core";
import { AgentVersion } from "@ramulus/core";
import { findNpmAsync, npmRegistry } from "../distribution/npm.ts";
import { compareAgentVersions } from "../distribution/version.ts";
import { agentDistributionSupported, supportedPlatform } from "../distribution.ts";
import { parseVersion } from "../internal/probe.ts";
import {
  BINARY_CACHE_TTL_MS,
  collectExtraUserBinDirs,
  findExecutableOnPath,
  getBinaryCacheEpoch,
  readPathEnv,
  runCommand,
} from "../internal/process.ts";
import { windowsEnv } from "../internal/windows-launch.ts";
import { type AgentManifestEntry, getAgentManifest } from "../registry.ts";
import { fetchRelease } from "./release-fetch.ts";

export interface DetectedToolchains {
  brew: string | null;
  pnpm: string | null;
  npm: string | null;
  bun: string | null;
  yarn: string | null;
  bash: string | null;
  managedSupported?: boolean;
}

const MAX_TOOLCHAIN_CACHE_ENTRIES = 64;
const toolchainCache = new Map<string, { epoch: number; value: DetectedToolchains; expiresAt: number }>();
const toolchainInFlight = new Map<string, Promise<DetectedToolchains>>();

export async function detectToolchains(env: NodeJS.ProcessEnv): Promise<DetectedToolchains> {
  const epoch = getBinaryCacheEpoch();
  const pathEnv = readPathEnv(env);
  const pathext = process.platform === "win32" ? (windowsEnv(env, "PATHEXT") ?? "") : "";
  const extraDirs = collectExtraUserBinDirs(env);
  const key = [
    pathEnv,
    ...extraDirs,
    pathext,
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.RAMULUS_BUNDLED_RUNTIMES_DIR ?? "",
    env.PNPM_HOME ?? "",
    env.BUN_INSTALL ?? "",
    env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix ?? "",
  ].join("\0");
  const cached = toolchainCache.get(key);
  if (cached) {
    if (cached.epoch === epoch && Date.now() < cached.expiresAt) {
      return { ...cached.value };
    }
    toolchainCache.delete(key);
  }

  const inflightKey = `${epoch}\0${key}`;
  const existing = toolchainInFlight.get(inflightKey);
  if (existing) return existing.then((result) => ({ ...result }));

  const pathDirs = pathEnv.split(delimiter).filter(Boolean);
  const dirs = [...pathDirs, ...extraDirs];
  const shellDirs = process.platform !== "win32" && pathEnv.trim() !== "" ? [...dirs, "/bin", "/usr/bin"] : dirs;
  const pending = Promise.all([
    findExecutableOnPath("brew", dirs, env),
    findExecutableOnPath("pnpm", dirs, env),
    findExecutableOnPath("npm", dirs, env),
    findExecutableOnPath("bun", dirs, env),
    findExecutableOnPath("yarn", dirs, env),
    process.platform === "win32"
      ? findExecutableOnPath("powershell", dirs, env).then((p) => p ?? findExecutableOnPath("pwsh", dirs, env))
      : findExecutableOnPath("bash", shellDirs, env),
    // Pre-warm async npm/bun cache with the caller's enriched env so `resolveSoftwareCapabilities()` matches runtime PATH.
    findNpmAsync(env).catch(() => undefined),
  ]).then(([brew, pnpm, npm, bun, yarn, bash, managedTool]) => {
    const result: DetectedToolchains = {
      brew,
      pnpm,
      npm,
      bun,
      yarn,
      bash,
      managedSupported: Boolean(supportedPlatform() && managedTool),
    };
    if (toolchainInFlight.get(inflightKey) === pending) toolchainInFlight.delete(inflightKey);
    if (epoch === getBinaryCacheEpoch()) {
      if (toolchainCache.size >= MAX_TOOLCHAIN_CACHE_ENTRIES) {
        const oldest = toolchainCache.keys().next();
        if (!oldest.done) toolchainCache.delete(oldest.value);
      }
      toolchainCache.set(key, { epoch, value: result, expiresAt: Date.now() + BINARY_CACHE_TTL_MS });
    }
    return result;
  });

  toolchainInFlight.set(inflightKey, pending);
  return pending.then((result) => ({ ...result }));
}

export interface SoftwareCapabilities {
  canInstall: boolean;
  canUpdate: boolean;
  canRollback: boolean;
  canUninstall: boolean;
  requiresInstallConfirmation: boolean;
  installSummary: string | null;
  updateStrategyLabel: string | null;
  availableStrategies: InstallStrategy[];
}

/** Canonical priority order for global Node installs (`npm > pnpm > bun`), shared by display and execution. */
export function preferredGlobalNodeManager(toolchains: DetectedToolchains): "npm" | "pnpm" | "bun" {
  if (toolchains.npm) return "npm";
  if (toolchains.pnpm) return "pnpm";
  if (toolchains.bun) return "bun";
  return "npm";
}

export function strategyLabel(
  manifest: AgentManifestEntry,
  strategy: InstallStrategy,
  toolchains: DetectedToolchains,
): string {
  const inst = manifest.installer;
  if (!inst) return "Built-in Engine";
  switch (strategy) {
    case "native_default": {
      const scriptUrl = process.platform === "win32" ? inst.windowsPsUrl : inst.unixScriptUrl;
      const displayCmd =
        process.platform === "win32" ? (inst.windowsDisplayCommand ?? inst.displayCommand) : inst.displayCommand;
      return scriptUrl
        ? `Official native installer (${new URL(scriptUrl).hostname})`
        : `Native install (${displayCmd})`;
    }
    case "homebrew":
      return inst.homebrewCask
        ? `Homebrew Cask (${inst.homebrewCask})`
        : `Homebrew (${inst.homebrewFormula ?? manifest.command})`;
    case "npm_global": {
      const mgr = preferredGlobalNodeManager(toolchains);
      return `${mgr} global (${inst.npmPackage ?? manifest.command})`;
    }
    case "ramulus_managed":
      return "Ramulus Managed (isolated)";
  }
}

export function describeUpdateStrategy(
  manifest: AgentManifestEntry,
  provenance: InstallProvenance | null,
): string | null {
  const inst = manifest.installer;
  if (!inst || !provenance) return null;
  switch (provenance.kind) {
    case "ramulus_managed":
      return "Ramulus Managed update (one-click rollback)";
    case "homebrew":
      return provenance.isCask ? `brew upgrade --cask ${provenance.formula}` : `brew upgrade ${provenance.formula}`;
    case "package_manager":
      if (provenance.manager === "npm" && provenance.scope === "local" && provenance.prefix) {
        return `npm isolated-directory update (${provenance.packageName})`;
      }
      if (
        provenance.manager === "npm" ||
        provenance.manager === "pnpm" ||
        provenance.manager === "bun" ||
        provenance.manager === "yarn"
      ) {
        return `${provenance.manager} global in-place update (${provenance.packageName})`;
      }
      if (inst.selfUpdateArgs?.length && manifest.command) {
        return `${manifest.command} ${inst.selfUpdateArgs.join(" ")} (native self-update)`;
      }
      return `${provenance.manager} in-place update (${provenance.packageName})`;
    case "native_self_managed":
      if (inst.selfUpdateArgs?.length && manifest.command) {
        return `${manifest.command} ${inst.selfUpdateArgs.join(" ")}`;
      }
      return (process.platform === "win32" ? inst.windowsPsUrl : inst.unixScriptUrl)
        ? "Official native installer in-place update"
        : null;
    case "standalone_binary":
      if (inst.selfUpdateArgs?.length && manifest.command) {
        return `${manifest.command} ${inst.selfUpdateArgs.join(" ")}`;
      }
      return null;
    case "custom_override":
      return null;
  }
}

export function resolveSoftwareCapabilities(
  executor: ExecutorId,
  provenance: InstallProvenance | null,
  toolchains: DetectedToolchains,
  hasManagedRollback: boolean,
): SoftwareCapabilities {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) {
    return {
      canInstall: false,
      canUpdate: false,
      canRollback: false,
      canUninstall: false,
      requiresInstallConfirmation: false,
      installSummary: null,
      updateStrategyLabel: null,
      availableStrategies: [],
    };
  }

  const managedSupported = toolchains.managedSupported ?? agentDistributionSupported();
  const availableStrategies: InstallStrategy[] = [];
  for (const strategy of inst.preferredStrategies) {
    if (strategy === "native_default") {
      if ((process.platform === "win32" ? inst.windowsPsUrl : inst.unixScriptUrl) && toolchains.bash) {
        availableStrategies.push(strategy);
      }
    } else if (strategy === "homebrew") {
      if (toolchains.brew && (inst.homebrewFormula || inst.homebrewCask)) {
        availableStrategies.push(strategy);
      }
    } else if (strategy === "npm_global") {
      if (inst.npmPackage && (toolchains.npm || toolchains.pnpm || toolchains.bun)) {
        availableStrategies.push(strategy);
      }
    } else if (strategy === "ramulus_managed") {
      if (inst.managedNpmId && managedSupported) {
        availableStrategies.push(strategy);
      }
    }
  }

  const primary = availableStrategies[0] ?? null;
  const canInstall = availableStrategies.length > 0;
  const requiresInstallConfirmation = Boolean(primary === "native_default" && inst.usesRemoteScript);
  const fallbackCommand =
    process.platform === "win32" ? (inst.windowsDisplayCommand ?? inst.displayCommand) : inst.displayCommand;
  const installSummary = primary ? strategyLabel(manifest, primary, toolchains) : fallbackCommand;

  let canUpdate = false;
  let canRollback = false;
  let canUninstall = false;

  if (provenance) {
    switch (provenance.kind) {
      case "ramulus_managed":
        canUpdate = Boolean(inst.managedNpmId && managedSupported);
        canRollback = hasManagedRollback;
        canUninstall = true;
        break;
      case "homebrew":
        canUpdate = Boolean(toolchains.brew);
        canUninstall = Boolean(toolchains.brew);
        break;
      case "package_manager":
        canUpdate = Boolean(
          inst.selfUpdateArgs?.length ||
            (provenance.manager === "npm" && toolchains.npm) ||
            (provenance.manager === "pnpm" && toolchains.pnpm) ||
            (provenance.manager === "bun" && toolchains.bun) ||
            (provenance.manager === "yarn" && toolchains.yarn),
        );
        canRollback = Boolean(inst.rollbackArgs?.length);
        canUninstall = Boolean(
          inst.uninstallArgs?.length ||
            (provenance.manager === "npm" && toolchains.npm) ||
            (provenance.manager === "pnpm" && toolchains.pnpm) ||
            (provenance.manager === "bun" && toolchains.bun) ||
            (provenance.manager === "yarn" && toolchains.yarn),
        );
        break;
      case "native_self_managed": {
        const scriptUrl = process.platform === "win32" ? inst.windowsPsUrl : inst.unixScriptUrl;
        canUpdate = Boolean(inst.selfUpdateArgs?.length || (scriptUrl && toolchains.bash));
        canRollback = Boolean(inst.rollbackArgs?.length);
        canUninstall = Boolean(inst.uninstallArgs?.length);
        break;
      }
      case "custom_override":
        break;
      case "standalone_binary":
        canUpdate = Boolean(inst.selfUpdateArgs?.length);
        canRollback = Boolean(inst.rollbackArgs?.length);
        canUninstall = Boolean(inst.uninstallArgs?.length);
        break;
    }
  }

  return {
    canInstall,
    canUpdate,
    canRollback,
    canUninstall,
    requiresInstallConfirmation,
    installSummary,
    updateStrategyLabel: describeUpdateStrategy(manifest, provenance),
    availableStrategies,
  };
}

function resolveRegistryBase(env: NodeJS.ProcessEnv): string {
  const candidate = (env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY)?.trim();
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:") return parsed.origin + parsed.pathname.replace(/\/+$/, "");
    } catch {
      // fall back to official registry
    }
  }
  return npmRegistry;
}

// Leave time for a fallback within the 12s lookup deadline even if the
// preferred endpoint stalls before sending response headers.
function primaryLookup(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
}

// npm accepts a package with an unsatisfied engines.bun. Check the interpreter
// the launcher's /usr/bin/env shebang will use before replacing a working CLI.
export async function checkOmpRuntime(
  packageName: string,
  version: string | undefined,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const base = resolveRegistryBase(env);
  const path = `/${encodeURIComponent(packageName)}/${encodeURIComponent(version || "latest")}`;
  const mirror = base !== npmRegistry && packageName === getAgentManifest("omp")?.installer?.npmPackage;
  const primary = mirror
    ? await fetchRelease(base + path, { signal: primaryLookup(deadline) }).catch(() => null)
    : null;
  if (primary && !primary.ok) await primary.body?.cancel();
  const response = primary?.ok
    ? primary
    : await fetchRelease((mirror ? npmRegistry : base) + path, { signal: deadline });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Could not check Oh My Pi's Bun requirement (HTTP ${response.status})`);
  }
  const metadata = (await response.json()) as { engines?: { bun?: unknown } };
  const range = metadata.engines?.bun;
  if (typeof range !== "string" || !range.trim()) return;
  const binary = await findExecutableOnPath("bun", readPathEnv(env).split(delimiter).filter(Boolean), env, {
    fresh: true,
  });
  const result = binary ? await runCommand(binary, ["--version"], { env, signal: deadline, timeoutMs: 5000 }) : null;
  deadline.throwIfAborted();
  const installed = result?.ok ? AgentVersion.safeParse(parseVersion(result.stdout)).data : null;
  const minimum = /^>=\s*(\d+\.\d+\.\d+)$/.exec(range.trim())?.[1];
  if (!installed || (minimum && (compareAgentVersions(installed, minimum) ?? -1) < 0)) {
    throw new Error(
      `Oh My Pi requires Bun${minimum ? ` >=${minimum}` : ""} on PATH (found ${installed ?? "none"}). Install a compatible Bun before continuing.`,
    );
  }
}

async function fetchVersionJson(url: string, signal: AbortSignal, accept = "application/json"): Promise<string | null> {
  const response = await fetchRelease(url, {
    signal,
    headers: { Accept: accept },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const data = (await response.json()) as { version?: unknown };
  const parsed = AgentVersion.safeParse(data.version);
  return parsed.success ? parsed.data : null;
}

async function fetchNpmLatestVersion(
  packageName: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null> {
  const base = resolveRegistryBase(env);
  const path = `/${encodeURIComponent(packageName)}/latest`;
  const accept = "application/vnd.npm.install-v1+json, application/json";
  const primary = await fetchVersionJson(base + path, signal, accept).catch(() => null);
  if (primary) return primary;
  if (base !== npmRegistry) {
    return fetchVersionJson(npmRegistry + path, signal, accept).catch(() => null);
  }
  return null;
}

async function fetchHomebrewLatestVersion(
  formula: string,
  isCask: boolean,
  signal: AbortSignal,
): Promise<string | null> {
  const endpoint = isCask
    ? `https://formulae.brew.sh/api/cask/${encodeURIComponent(formula)}.json`
    : `https://formulae.brew.sh/api/formula/${encodeURIComponent(formula)}.json`;
  const response = await fetchRelease(endpoint, {
    signal,
    headers: { Accept: "application/json", "User-Agent": "Ramulus-Host" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const data = (await response.json()) as { version?: unknown; versions?: { stable?: unknown } };
  const raw = isCask ? data.version : data.versions?.stable;
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().split(",")[0]?.replace(/^v/i, "").trim() ?? "";
  const parsed = AgentVersion.safeParse(cleaned);
  return parsed.success ? parsed.data : null;
}

const MAX_GITHUB_REDIRECT_HOPS = 4;

function parseGithubTagVersion(tag: string): string | null {
  const cleaned = tag.replace(/^v/i, "").trim();
  const parsed = AgentVersion.safeParse(cleaned);
  return parsed.success ? parsed.data : null;
}

async function fetchGithubLatestViaRedirect(repo: string, signal: AbortSignal): Promise<string | null> {
  let currentUrl = `https://github.com/${repo}/releases/latest`;
  for (let hop = 0; hop < MAX_GITHUB_REDIRECT_HOPS; hop += 1) {
    const response = await fetchRelease(currentUrl, {
      method: "HEAD",
      redirect: "manual",
      signal,
      headers: { "User-Agent": "Ramulus-Host" },
    });
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400) return null;
    const location = response.headers.get("location");
    if (!location) return null;
    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      return null;
    }
    if (next.protocol !== "https:" || next.hostname !== "github.com") return null;
    const tagMatch = next.pathname.match(/\/releases\/tag\/([^/?#]+)/);
    if (tagMatch?.[1]) {
      try {
        return parseGithubTagVersion(decodeURIComponent(tagMatch[1]));
      } catch {
        return null;
      }
    }
    currentUrl = next.toString();
  }
  return null;
}

async function fetchGithubLatestViaApi(
  repo: string,
  token: string | null,
  signal: AbortSignal,
): Promise<string | null> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Ramulus-Host",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetchRelease(`https://api.github.com/repos/${repo}/releases/latest`, {
    signal,
    headers,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const data = (await response.json()) as { tag_name?: unknown };
  if (typeof data.tag_name !== "string") return null;
  return parseGithubTagVersion(data.tag_name);
}

async function fetchGithubLatestVersion(
  repo: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null> {
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || null;
  if (token) {
    const fromApi = await fetchGithubLatestViaApi(repo, token, primaryLookup(signal)).catch(() => null);
    if (fromApi) return fromApi;
    return fetchGithubLatestViaRedirect(repo, signal).catch(() => null);
  }
  // Prefer lightweight HEAD redirect when unauthenticated to avoid burning GitHub's 60 req/hr API quota.
  const fromRedirect = await fetchGithubLatestViaRedirect(repo, primaryLookup(signal)).catch(() => null);
  if (fromRedirect) return fromRedirect;
  return fetchGithubLatestViaApi(repo, null, signal).catch(() => null);
}

/**
 * Lightweight, non-mutating check for the latest published version of an Agent.
 * Honors AbortSignal and never throws on transient upstream errors (returns null).
 */
export async function checkLatestAgentVersion(
  executor: ExecutorId,
  options: {
    env: NodeJS.ProcessEnv;
    binary?: string | null;
    provenance?: InstallProvenance | null;
    signal?: AbortSignal;
  },
): Promise<string | null> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!inst) return null;
  const timeout = AbortSignal.timeout(12_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  try {
    // Different channels can publish at different times. An in-place updater
    // cannot install a release that is only available on another channel.
    const source = options.provenance;
    if (source?.kind === "homebrew") {
      return await fetchHomebrewLatestVersion(source.formula, source.isCask, signal);
    }
    if (inst.nativeVersionUrl && (source?.kind === "native_self_managed" || (!source && !inst.npmPackage))) {
      const os = process.platform === "win32" ? "windows" : process.platform;
      const arch = process.arch === "x64" ? "amd64" : process.arch;
      const url = inst.nativeVersionUrl.replace("{platform}", `${os}_${arch}`);
      if (source || !inst.homebrewCask) return await fetchVersionJson(url, signal);
      // A missing CLI can use the vendor feed before the Homebrew fallback.
      // Installed copies must stay on their own channel.
      const version = await fetchVersionJson(url, primaryLookup(signal)).catch(() => null);
      if (version) return version;
    }
    if (inst.npmPackage) {
      const fromNpm = await fetchNpmLatestVersion(inst.npmPackage, options.env, signal);
      if (fromNpm || source?.kind === "package_manager" || source?.kind === "ramulus_managed") return fromNpm;
    }
    if (inst.githubRepo) {
      const fromGh = await fetchGithubLatestVersion(inst.githubRepo, options.env, signal);
      if (fromGh) return fromGh;
    }
    if (inst.homebrewCask || inst.homebrewFormula) {
      const isCask = Boolean(inst.homebrewCask);
      const formula = inst.homebrewCask ?? inst.homebrewFormula ?? "";
      const fromBrew = await fetchHomebrewLatestVersion(formula, isCask, signal).catch(() => null);
      if (fromBrew) return fromBrew;
    }
    if (options.binary && inst.checkUpdateArgs?.length) {
      const result = await runCommand(options.binary, inst.checkUpdateArgs, {
        env: options.env,
        timeoutMs: 10_000,
        signal,
      });
      const text = `${result.stdout}\n${result.stderr}`;
      // Look for version numbers (prefer the last version mentioned, which is typically the target/latest version)
      const versions = text.match(/\b\d+\.\d+\.\d+(?:[-+][\w.]+)?\b/g);
      if (versions && versions.length > 0) {
        const candidate = versions[versions.length - 1];
        if (candidate && AgentVersion.safeParse(candidate).success) return candidate;
      }
      const parsed = parseVersion(text);
      if (parsed && AgentVersion.safeParse(parsed).success) return parsed;
    }
  } catch {
    return null;
  }
  return null;
}
