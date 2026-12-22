// Installation provenance detection & non-secret native environment inspection.
import { access, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExecutorId, InstallProvenance, NativeConfigFile, NativeEnvironmentInfo } from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { detectNativeGatewayForExecutor } from "../internal/native-gateways.ts";
import { binaryOverrideVar } from "../internal/process.ts";
import { forwardingTarget } from "../internal/windows-launch.ts";
import { getAgentManifest } from "../registry.ts";

async function safeRealpath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Inspect a tiny shell wrapper script (like `~/.local/bin/gemini` or Homebrew shims)
 * to discover the underlying real binary/package path it execs.
 */
async function inspectWrapperTarget(binaryPath: string): Promise<string | null> {
  try {
    const info = await lstat(binaryPath);
    if (!info.isFile() || info.size > 16_384) return null;
    const text = await readFile(binaryPath, "utf8");
    if (/\.(cmd|bat)$/i.test(binaryPath) || process.platform === "win32") {
      return forwardingTarget(binaryPath, text)?.path ?? null;
    }
    if (!text.startsWith("#!")) return null;
    // Match `exec ... "/path/to/target"` or `node /path/to/node_modules/...`
    const matches = text.match(/(?:\/[^\s"'`;]+|(?:\$HOME|~)\/[^\s"'`;]+)/g) ?? [];
    for (const candidate of matches) {
      const expanded = candidate.replace(/^(?:\$HOME|~)(?=\/)/, homedir());
      if (
        expanded.includes("/node_modules/") ||
        expanded.includes("/Cellar/") ||
        expanded.includes("/Caskroom/") ||
        expanded.includes("/.local/share/") ||
        expanded.includes("/.codex/") ||
        expanded.includes("/.pi/") ||
        expanded.includes("/.kilo/") ||
        expanded.includes("/.factory/") ||
        expanded.includes("/.minimax-code/") ||
        expanded.includes("/.devin/") ||
        expanded.includes("/.kimi-code/") ||
        expanded.includes("/.hermes/") ||
        expanded.includes("/.goose/") ||
        expanded.includes("/.kiro/") ||
        expanded.includes("/.codebuddy/") ||
        expanded.includes("/.omp/") ||
        expanded.includes("/.gemini/antigravity-cli/") ||
        expanded.includes("/toolchains-standalone/")
      ) {
        return expanded;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function detectPackageManagerFromPath(
  realPath: string,
  defaultPackageName: string,
  env?: NodeJS.ProcessEnv,
): Promise<Extract<InstallProvenance, { kind: "package_manager" }> | null> {
  const normalized = realPath.replaceAll("\\", "/");
  // Extract scoped or unscoped package name after node_modules/
  // pnpm stores packages under node_modules/.pnpm/<key>/node_modules/<name>.
  // The store directory is never a package to upgrade.
  const nmMatch = [...normalized.matchAll(/\/node_modules\/((?:@[^/]+\/)?[^/]+)(?=\/|$)/g)].at(-1);
  const pkgName = nmMatch?.[1] ?? defaultPackageName;

  if (normalized.includes("/pnpm/") || normalized.includes("/.pnpm/") || normalized.includes("/pnpm-global/")) {
    return {
      kind: "package_manager",
      manager: "pnpm",
      packageName: pkgName,
      prefix: null,
      scope: "global",
      label: `pnpm global (${pkgName})`,
    };
  }
  if (normalized.includes("/.bun/")) {
    return {
      kind: "package_manager",
      manager: "bun",
      packageName: pkgName,
      prefix: null,
      scope: "global",
      label: `bun global (${pkgName})`,
    };
  }
  if (normalized.includes("/yarn/") || normalized.includes("/.yarn/")) {
    return {
      kind: "package_manager",
      manager: "yarn",
      packageName: pkgName,
      prefix: null,
      scope: "global",
      label: `yarn global (${pkgName})`,
    };
  }
  if (normalized.includes("/.cargo/bin/")) {
    return {
      kind: "package_manager",
      manager: "cargo",
      packageName: pkgName,
      prefix: null,
      scope: "global",
      label: "cargo global install",
    };
  }
  if (normalized.includes("/uv/tools/") || normalized.includes("/.local/share/uv/")) {
    return {
      kind: "package_manager",
      manager: "uv",
      packageName: pkgName,
      prefix: null,
      scope: "global",
      label: "uv tool global install",
    };
  }
  if (nmMatch) {
    const libIdx = normalized.indexOf("/lib/node_modules/");
    if (libIdx > 0) {
      const prefix = normalized.slice(0, libIdx);
      return {
        kind: "package_manager",
        manager: "npm",
        packageName: pkgName,
        prefix,
        scope: "global",
        label: `npm global (${pkgName})`,
      };
    }
    // Windows global npm prefix: `%APPDATA%\npm\node_modules\<pkg>` (no `/lib/` segment).
    const appDataNpmMatch = normalized.match(/^(.+\/AppData\/Roaming\/npm)\/node_modules\//i);
    if (appDataNpmMatch?.[1]) {
      return {
        kind: "package_manager",
        manager: "npm",
        packageName: pkgName,
        prefix: appDataNpmMatch[1],
        scope: "global",
        label: `npm global (${pkgName})`,
      };
    }
    const envAppData = env?.APPDATA?.trim().replaceAll("\\", "/").replace(/\/+$/, "");
    if (envAppData) {
      const appDataPrefix = `${envAppData}/npm`;
      if (normalized.toLowerCase().startsWith(`${appDataPrefix.toLowerCase()}/node_modules/`)) {
        return {
          kind: "package_manager",
          manager: "npm",
          packageName: pkgName,
          prefix: normalized.slice(0, appDataPrefix.length),
          scope: "global",
          label: `npm global (${pkgName})`,
        };
      }
    }
    const nmIdx = normalized.indexOf("/node_modules/");
    if (nmIdx > 0) {
      const parentDir = normalized.slice(0, nmIdx);
      if (await exists(join(parentDir, "package.json"))) {
        return {
          kind: "package_manager",
          manager: "npm",
          packageName: pkgName,
          prefix: parentDir,
          scope: "local",
          label: `npm isolated directory (${pkgName})`,
        };
      }
    }
    return {
      kind: "package_manager",
      manager: "npm",
      packageName: pkgName,
      prefix: null,
      scope: "global",
      label: `npm global (${pkgName})`,
    };
  }
  return null;
}

function detectHomebrewFromPath(
  realPath: string,
  fallbackFormula?: string,
  fallbackCask?: string,
): Extract<InstallProvenance, { kind: "homebrew" }> | null {
  const normalized = realPath.replaceAll("\\", "/");
  const cellar = normalized.match(/\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/Cellar\/([^/]+)\//);
  if (cellar?.[1]) {
    return {
      kind: "homebrew",
      formula: cellar[1],
      isCask: false,
      label: `Homebrew (${cellar[1]})`,
    };
  }
  const cask = normalized.match(/\/(?:opt\/homebrew|usr\/local)\/Caskroom\/([^/]+)\//);
  if (cask?.[1]) {
    return {
      kind: "homebrew",
      formula: cask[1],
      isCask: true,
      label: `Homebrew Cask (${cask[1]})`,
    };
  }
  if (
    (normalized.startsWith("/opt/homebrew/bin/") || normalized.startsWith("/usr/local/Homebrew/")) &&
    (fallbackFormula || fallbackCask)
  ) {
    const isCask = !fallbackFormula && Boolean(fallbackCask);
    const formula = fallbackFormula ?? fallbackCask ?? "unknown";
    return {
      kind: "homebrew",
      formula,
      isCask,
      label: isCask ? `Homebrew Cask (${formula})` : `Homebrew (${formula})`,
    };
  }
  return null;
}

function detectNativeSelfManaged(realPath: string): Extract<InstallProvenance, { kind: "native_self_managed" }> | null {
  const normalized = realPath.replaceAll("\\", "/");
  const patterns: Array<{ regex: RegExp; label: string }> = [
    { regex: /(\/\.codex\/packages\/standalone)(?:\/|$)/, label: "Native standalone install (~/.codex)" },
    { regex: /(\/\.local\/share\/claude\/versions)(?:\/|$)/, label: "Official native install (~/.local/share/claude)" },
    {
      regex: /(\/\.grok\/bin)(?:\/|$)/,
      label: "Official native install (~/.grok)",
    },
    {
      regex: /(\/\.local\/share\/devin\/cli\/_versions)(?:\/|$)/,
      label: "Official native install (~/.local/share/devin)",
    },
    { regex: /(\/\.opencode\/bin)(?:\/|$)/, label: "Official native install (~/.opencode)" },
    { regex: /(\/\.kilo\/bin)(?:\/|$)/, label: "Official Kilo install" },
    { regex: /(\/\.factory\/bin)(?:\/|$)/, label: "Official Factory Droid install" },
    { regex: /(\/\.minimax-code\/(?:bin|releases))(?:\/|$)/, label: "Official MiniMax Code install" },
    { regex: /(\/\.local\/toolchains-standalone\/[^/]+)(?:\/|$)/, label: "Native standalone toolchain" },
    { regex: /(\/\.pi\/agent\/bin)(?:\/|$)/, label: "Native install (~/.pi/agent)" },
    { regex: /(\/\.kimi-code\/bin)(?:\/|$)/, label: "Official native install (~/.kimi-code)" },
    {
      regex: /(\/\.hermes\/(?:bin|hermes-agent(?:\/[^/]+)?\/bin))(?:\/|$)/,
      label: "Official native install (~/.hermes)",
    },
    {
      regex: /(\/\.goose\/bin|\/\.local\/share\/goose(?:\/bin)?)(?:\/|$)/,
      label: "Official native install (~/.goose)",
    },
    {
      regex: /(\/\.kiro\/bin|\/\.local\/share\/kiro(?:\/bin)?)(?:\/|$)/,
      label: "Official native install (~/.kiro)",
    },
    {
      regex: /(\/\.codebuddy\/(?:bin|versions)|\/\.local\/share\/codebuddy(?:\/bin)?)(?:\/|$)/,
      label: "Official native install (~/.codebuddy)",
    },
    {
      regex: /(\/\.gemini\/antigravity-cli\/bin|\/\.antigravity\/bin|\/\.local\/share\/antigravity(?:\/bin)?)(?:\/|$)/,
      label: "Official native install (~/.gemini/antigravity-cli)",
    },
    {
      regex: /(\/\.omp\/(?:agent\/)?bin|\/\.local\/share\/omp(?:\/bin)?)(?:\/|$)/,
      label: "Official native install (~/.omp)",
    },
  ];
  for (const { regex, label } of patterns) {
    const match = normalized.match(regex);
    if (match?.[1]) {
      const idx = normalized.indexOf(match[1]);
      return {
        kind: "native_self_managed",
        root: normalized.slice(0, idx + match[1].length),
        label,
      };
    }
  }
  return null;
}

export interface ProvenanceOptions {
  managedRoot?: string | undefined;
  managedVersion?: string | null | undefined;
  source?: "managed" | "override" | "path" | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

/**
 * Determine how an installed Agent binary was provisioned so Ramulus can display
 * accurate origin badges and update it in-place along its native lifecycle.
 */
export async function detectInstallProvenance(
  executor: ExecutorId,
  binaryPath: string,
  options: ProvenanceOptions = {},
): Promise<InstallProvenance> {
  const manifest = getAgentManifest(executor);
  const envVar = binaryOverrideVar(executor);

  if (options.source === "override") {
    return {
      kind: "custom_override",
      path: binaryPath,
      envVar: options.env?.[envVar]?.trim() ? envVar : null,
      label: options.env?.[envVar]?.trim() ? `Custom path (${envVar})` : "Custom path",
    };
  }

  const resolvedBinary = await safeRealpath(binaryPath);
  if (options.managedRoot) {
    const resolvedManaged = await safeRealpath(options.managedRoot);
    if (options.source === "managed" || isInside(resolvedManaged, resolvedBinary)) {
      return {
        kind: "ramulus_managed",
        version: options.managedVersion ?? "unknown",
        root: join(resolvedManaged, executor),
        label: "Ramulus Managed",
      };
    }
  }

  // Check realpath first, then inspect wrapper scripts (e.g. ~/.local/bin/gemini exec'ing npm bundle)
  const wrapperTarget = await inspectWrapperTarget(resolvedBinary);
  const candidates = [resolvedBinary, ...(wrapperTarget ? [await safeRealpath(wrapperTarget)] : [])];

  for (const target of candidates) {
    const homebrew = detectHomebrewFromPath(
      target,
      manifest?.installer?.homebrewFormula,
      manifest?.installer?.homebrewCask,
    );
    if (homebrew) return homebrew;

    const nativeSelf = detectNativeSelfManaged(target);
    if (nativeSelf) return nativeSelf;

    const pkgManager = await detectPackageManagerFromPath(
      target,
      manifest?.installer?.npmPackage ?? manifest?.command ?? executor,
      options.env,
    );
    if (pkgManager) return pkgManager;
  }

  // If the CLI has a native self-update command and lives in ~/.local/bin or similar user dir,
  // treat as native self-managed or standalone binary cleanly.
  if (manifest?.installer?.selfUpdateArgs?.length) {
    return {
      kind: "native_self_managed",
      root: dirname(resolvedBinary),
      label: "Native standalone install",
    };
  }

  return {
    kind: "standalone_binary",
    path: resolvedBinary,
    label: "Standalone binary",
  };
}

const PLATFORM_TARGET_SUFFIX =
  /-(?:aarch64|arm64|x86_64|x64|amd64)-(?:apple-darwin|unknown-linux-[\w.-]+|pc-windows-[\w.-]+)$/i;
const CLEAN_VERSION_TOKEN = /^\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/;

function normalizePathVersion(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^v(?=\d)/i, "")
    .replace(PLATFORM_TARGET_SUFFIX, "");
  return CLEAN_VERSION_TOKEN.test(cleaned) ? cleaned : null;
}

async function readPackageJsonVersion(pkgDir: string, expectedName?: string): Promise<string | null> {
  try {
    const raw = await readFile(join(pkgDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
    if (expectedName && typeof parsed.name === "string" && parsed.name !== expectedName) return null;
    if (typeof parsed.version !== "string") return null;
    return normalizePathVersion(parsed.version);
  } catch {
    return null;
  }
}

async function detectVersionFromTarget(targetPath: string): Promise<string | null> {
  const normalized = targetPath.replaceAll("\\", "/");

  // 1. npm / pnpm / bun / yarn package directory (`.../node_modules/<pkg>/...`)
  const nmMatches = [...normalized.matchAll(/\/node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/g)];
  const lastNm = nmMatches.at(-1);
  if (lastNm?.[1] && lastNm.index !== undefined) {
    const pkgName = lastNm[1];
    const pkgDir = join(targetPath.slice(0, lastNm.index), "node_modules", pkgName);
    const pkgVersion = await readPackageJsonVersion(pkgDir, pkgName);
    if (pkgVersion) return pkgVersion;
  }

  // 2. Pi managed launcher (`~/.pi/agent/bin/pi` → `../install/current-version`)
  if (/\/\.pi\/agent\/bin\/pi$/i.test(normalized)) {
    const agentDir = dirname(dirname(targetPath));
    try {
      const rawVer = (await readFile(join(agentDir, "install", "current-version"), "utf8")).trim();
      const parsed = normalizePathVersion(rawVer);
      if (parsed && !rawVer.includes("/") && !rawVer.includes("\\") && !rawVer.includes("..")) {
        const releaseBin = join(agentDir, "install", "releases", rawVer, "node_modules", ".bin", "pi");
        if (await exists(releaseBin)) return parsed;
      }
    } catch {
      // fall through to CLI --version
    }
  }

  // 3. Claude Code official native install (`~/.local/share/claude/versions/<ver>`)
  const claudeMatch = normalized.match(/\/\.local\/share\/claude\/versions\/([^/]+)$/);
  if (claudeMatch?.[1]) {
    const parsed = normalizePathVersion(claudeMatch[1]);
    if (parsed) return parsed;
  }

  // 4. Grok Build official native install (`~/.grok/bin/grok` → `../version.json`)
  if (/\/\.grok\/bin\/grok(?:\.exe)?$/i.test(normalized)) {
    const grokRoot = dirname(dirname(targetPath));
    try {
      const parsed = JSON.parse(await readFile(join(grokRoot, "version.json"), "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string") {
        const ver = normalizePathVersion(parsed.version);
        if (ver) return ver;
      }
    } catch {
      // fall through to CLI --version
    }
  }

  // 5. Devin official native install (`~/.local/share/devin/cli/_versions/<ver>/...`)
  const devinMatch = normalized.match(/\/\.local\/share\/devin\/cli\/_versions\/([^/]+)\//);
  if (devinMatch?.[1] && devinMatch[1] !== "current" && !devinMatch[1].startsWith("_")) {
    const parsed = normalizePathVersion(devinMatch[1]);
    if (parsed) return parsed;
  }

  // 6. Codex standalone install (`~/.codex/packages/standalone/releases/<ver>-<target>/...`)
  const codexMatch = normalized.match(/\/\.codex\/packages\/standalone\/releases\/([^/]+)\//);
  if (codexMatch?.[1]) {
    const parsed = normalizePathVersion(codexMatch[1]);
    if (parsed) return parsed;
  }

  // 7. Standalone versioned toolchain directory (`~/.local/toolchains-standalone/<tool>-<ver>/...`)
  const toolchainMatch = normalized.match(
    /\/\.local\/toolchains-standalone\/[^/]+?-(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\//,
  );
  if (toolchainMatch?.[1]) {
    const parsed = normalizePathVersion(toolchainMatch[1]);
    if (parsed) return parsed;
  }

  // 8. Homebrew Cellar (`.../Cellar/<formula>/<ver>/...`)
  const cellarMatch = normalized.match(
    /\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/Cellar\/[^/]+\/([^/]+)\//,
  );
  if (cellarMatch?.[1]) {
    const parsed = normalizePathVersion(cellarMatch[1].replace(/_\d+$/, ""));
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Fast, zero-process version reader for canonical package-manager, Homebrew, and versioned native
 * self-managed layouts. Returns null for custom overrides, managed staging, or plain standalone binaries
 * so callers fall back to spawning `binary --version`.
 */
/**
 * Single-pass inspection returning both `InstallProvenance` and zero-process version from the binary path,
 * eliminating duplicate `realpath`, `lstat`, and 16 KiB wrapper script reads during `probeCli()`.
 */
export async function inspectBinaryProvenanceAndVersion(
  executor: ExecutorId,
  binaryPath: string,
  options: ProvenanceOptions = {},
): Promise<{ provenance: InstallProvenance; version: string | null }> {
  const manifest = getAgentManifest(executor);
  const envVar = binaryOverrideVar(executor);

  if (options.source === "override") {
    return {
      provenance: {
        kind: "custom_override",
        path: binaryPath,
        envVar: options.env?.[envVar]?.trim() ? envVar : null,
        label: options.env?.[envVar]?.trim() ? `Custom path (${envVar})` : "Custom path",
      },
      version: null,
    };
  }

  const resolvedBinary = await safeRealpath(binaryPath);
  if (options.managedRoot) {
    const resolvedManaged = await safeRealpath(options.managedRoot);
    if (options.source === "managed" || isInside(resolvedManaged, resolvedBinary)) {
      return {
        provenance: {
          kind: "ramulus_managed",
          version: options.managedVersion ?? "unknown",
          root: join(resolvedManaged, executor),
          label: "Ramulus Managed",
        },
        version: options.managedVersion ?? null,
      };
    }
  }

  const wrapperTarget = await inspectWrapperTarget(resolvedBinary);
  const candidates = [resolvedBinary, ...(wrapperTarget ? [await safeRealpath(wrapperTarget)] : [])];

  let provenance: InstallProvenance | null = null;
  let version: string | null = null;
  for (const target of candidates) {
    if (!provenance) {
      const homebrew = detectHomebrewFromPath(
        target,
        manifest?.installer?.homebrewFormula,
        manifest?.installer?.homebrewCask,
      );
      if (homebrew) provenance = homebrew;
      else {
        const nativeSelf = detectNativeSelfManaged(target);
        if (nativeSelf) provenance = nativeSelf;
        else {
          const pkgManager = await detectPackageManagerFromPath(
            target,
            manifest?.installer?.npmPackage ?? manifest?.command ?? executor,
            options.env,
          );
          if (pkgManager) provenance = pkgManager;
        }
      }
    }
    if (!version) {
      version = await detectVersionFromTarget(target);
    }
    if (provenance && version) break;
  }

  if (!provenance) {
    provenance = manifest?.installer?.selfUpdateArgs?.length
      ? {
          kind: "native_self_managed",
          root: dirname(resolvedBinary),
          label: "Native standalone install",
        }
      : {
          kind: "standalone_binary",
          path: resolvedBinary,
          label: "Standalone binary",
        };
  }

  return { provenance, version };
}

export async function detectInstalledVersionFromPath(
  binaryPath: string,
  options: Pick<ProvenanceOptions, "source"> = {},
): Promise<string | null> {
  if (options.source === "override" || options.source === "managed") return null;
  const resolvedBinary = await safeRealpath(binaryPath);
  const wrapperTarget = await inspectWrapperTarget(resolvedBinary);
  const candidates = [resolvedBinary, ...(wrapperTarget ? [await safeRealpath(wrapperTarget)] : [])];
  for (const target of candidates) {
    const version = await detectVersionFromTarget(target);
    if (version) return version;
  }
  return null;
}

function safeOriginLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1") {
      if (parsed.port === "3425") return `Magpie Local Gateway (${parsed.origin})`;
      if (parsed.port === "11434") return `Ollama (${parsed.origin})`;
      if (parsed.port === "1234") return `LM Studio (${parsed.origin})`;
    }
    return parsed.origin;
  } catch {
    return rawUrl.slice(0, 64);
  }
}

async function countJsonMcpServers(filePath: string): Promise<number | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
    const servers = parsed.mcpServers;
    if (servers && typeof servers === "object" && !Array.isArray(servers)) {
      return Object.keys(servers).length;
    }
    return 0;
  } catch {
    return null;
  }
}

async function countTomlMcpServers(filePath: string): Promise<number | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const names = new Set<string>();
    const sectionRe = /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.[^\]]+)?\]\s*(?:#.*)?$/;
    for (const line of raw.split(/\r?\n/)) {
      const match = sectionRe.exec(line);
      const name = match?.[1] ?? match?.[2] ?? match?.[3];
      if (name) names.add(name);
    }
    return names.size;
  } catch {
    return null;
  }
}

async function countMcpServers(filePath: string): Promise<number | null> {
  if (filePath.toLowerCase().endsWith(".toml")) {
    return countTomlMcpServers(filePath);
  }
  return countJsonMcpServers(filePath);
}

async function countDirEntries(dirPath: string): Promise<number | null> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries.filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isFile())).length;
  } catch {
    return null;
  }
}

/**
 * Inspect native Agent configuration files, proxy/gateway settings, cloud auth flags,
 * and non-secret MCP/skill counts. Never returns secret values.
 */
export async function inspectNativeEnvironment(
  executor: ExecutorId,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NativeEnvironmentInfo> {
  const manifest = getAgentManifest(executor);
  const home = env.HOME || env.USERPROFILE || homedir();
  if (!manifest) {
    return {
      configFiles: [],
      detectedGateway: null,
      detectedCloudAuth: null,
      nativeMcpCount: null,
      nativeSkillCount: null,
    };
  }

  const [configFiles, nativeMcpCount, nativeSkillCount] = await Promise.all([
    Promise.all(
      manifest.nativeEnv.configFiles.map(async (item): Promise<NativeConfigFile> => {
        const fullPath = join(home, item.relPath);
        return {
          path: fullPath,
          exists: await exists(fullPath),
          label: item.label,
        };
      }),
    ),
    manifest.nativeEnv.mcpConfigRelPath
      ? countMcpServers(join(home, manifest.nativeEnv.mcpConfigRelPath))
      : Promise.resolve(null),
    manifest.nativeEnv.skillsDirRelPath
      ? countDirEntries(join(home, manifest.nativeEnv.skillsDirRelPath))
      : Promise.resolve(null),
  ]);

  let detectedGateway: string | null = null;
  for (const key of manifest.nativeEnv.gatewayEnvVars) {
    const value = env[key]?.trim();
    if (value) {
      detectedGateway = safeOriginLabel(value);
      break;
    }
  }
  if (!detectedGateway) {
    const configGateway = await detectNativeGatewayForExecutor(executor, env).catch(() => null);
    if (configGateway) {
      detectedGateway = configGateway.label;
    }
  }

  let detectedCloudAuth: string | null = null;
  for (const { envVar, label } of manifest.nativeEnv.cloudAuthEnvVars) {
    const value = env[envVar]?.trim();
    if (value && value !== "0" && value.toLowerCase() !== "false") {
      detectedCloudAuth = label;
      break;
    }
  }

  return {
    configFiles,
    detectedGateway,
    detectedCloudAuth,
    nativeMcpCount,
    nativeSkillCount,
  };
}
