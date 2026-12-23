// Operator-controlled installation, inspection, repair, and removal of global `ramulus`
// and `ramulus-computer` CLI shims in the user's local bin directory (`~/.local/bin` on POSIX,
// `%LOCALAPPDATA%\Ramulus\bin` or `%LOCALAPPDATA%\Ramulus Nightly\bin` on Windows) without ever mutating shell startup files.
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeWindowsEnv } from "@ramulus/agents/launch";
import type {
  BuiltinCatalogSummary,
  CliBinaryStatus,
  CliInstallActionResult,
  CliInstallInput,
  CliInstallStatus,
} from "@ramulus/core";
import {
  type RamulusDistribution,
  ramulusCliName,
  ramulusComputerCliName,
  ramulusProductName,
  resolveRamulusDistribution,
} from "@ramulus/host-service/paths";
import { loadHelpTopics, type ProfileCatalog } from "@ramulus/profile";
import { defaultBinaryCandidates } from "../extensions/computer.ts";
import { detectHardcodedNodeShim, isElectronAsNode, renderHostCliShim, resolveCliEntry } from "../util/cli-shim.ts";
import { batchPath } from "../util/paths.ts";

export const CLI_SHIM_MARKER = "ramulus-managed-cli-shim";
const COMPUTER_SHIM_MARKER = "ramulus-managed-computer-shim";

type ComputerShimChannel = "official" | "nightly";

function computerShimChannel(distribution: RamulusDistribution): ComputerShimChannel {
  return distribution === "nightly" ? "nightly" : "official";
}

function computerCommandFilename(distribution: RamulusDistribution, platform: NodeJS.Platform): string {
  const command = ramulusComputerCliName(distribution);
  return platform === "win32" ? `${command}.cmd` : command;
}

export interface CliInstallServiceOptions {
  dataDir: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeBin?: string;
  cliEntry?: string;
  builtinsDir?: string | null;
  profileCatalog?: ProfileCatalog;
  /** Override target install directory (defaults to `~/.local/bin` or a product-specific Windows bin directory). */
  installDir?: string;
  distribution?: RamulusDistribution;
  /** Override `ramulus-computer` source binary lookup for tests or packaged setups. */
  computerCandidates?: readonly string[];
}

function installEnvironment(options: CliInstallServiceOptions) {
  const platform = options.platform ?? process.platform;
  const source = options.env ?? process.env;
  const env = platform === "win32" ? normalizeWindowsEnv(source) : source;
  const profile = platform === "win32" ? env.USERPROFILE?.trim() : undefined;
  const home = options.home ?? (profile || env.HOME?.trim() || homedir());
  return { platform, env, home };
}

function isExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform !== "win32") accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function normalizeDir(dir: string, home: string, platform: NodeJS.Platform): string {
  let expanded = dir.trim();
  if (platform !== "win32" && (expanded === "~" || expanded.startsWith("~/"))) {
    expanded = join(home, expanded.slice(2));
  }
  const resolved = resolve(expanded);
  return platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function defaultCliInstallDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  distribution: RamulusDistribution = resolveRamulusDistribution(env),
): string {
  const override = env.RAMULUS_CLI_INSTALL_DIR?.trim();
  if (override) return resolve(override);
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    const productDir = ramulusProductName(distribution);
    return join(localAppData, productDir, "bin");
  }
  return join(home, ".local", "bin");
}

function splitPathEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : ":";
  return raw
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function isDirOnPath(dir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): boolean {
  const target = normalizeDir(dir, home, platform);
  return splitPathEnv(env, platform).some((segment) => normalizeDir(segment, home, platform) === target);
}

function isHostInternalRamulusShim(filePath: string, command: string): boolean {
  if (command !== "ramulus" && command !== "ramulus-nightly") return false;
  const parent = dirname(filePath).replaceAll("\\", "/").toLowerCase();
  if (!parent.endsWith("/host/bin")) return false;
  const text = readExistingShimText(filePath);
  if (!text || text.includes(CLI_SHIM_MARKER)) return false;
  return text.includes("_ramulus_cli=") || /^set "RAMULUS_CLI=/imu.test(text);
}

function windowsCommandExtensions(env: NodeJS.ProcessEnv): string[] {
  return (env.PATHEXT?.trim() || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => /^\.(?:com|exe|bat|cmd)$/.test(ext));
}

function findCommandOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
  excludeDirs: readonly string[] = [],
): string | null {
  const excluded = new Set(excludeDirs.map((dir) => normalizeDir(dir, home, platform)));
  // Match shell lookup within a directory, including a native executable shadowing our .cmd.
  const candidates = platform === "win32" ? windowsCommandExtensions(env).map((ext) => command + ext) : [command];
  for (const segment of splitPathEnv(env, platform)) {
    const expanded =
      platform !== "win32" && (segment === "~" || segment.startsWith("~/")) ? join(home, segment.slice(2)) : segment;
    if (excluded.has(normalizeDir(expanded, home, platform))) continue;
    for (const file of candidates) {
      const full = join(expanded, file);
      if (existsSync(full) && isExecutable(full, platform)) {
        if (isHostInternalRamulusShim(full, command)) continue;
        return full;
      }
    }
  }
  return null;
}

function buildPathHint(installDir: string, platform: NodeJS.Platform, home: string): string {
  if (platform === "win32") {
    return `$env:Path = '${installDir.replaceAll("'", "''")};' + $env:Path`;
  }
  const tildePath = installDir.startsWith(`${home}/`) ? `$HOME/${installDir.slice(home.length + 1)}` : installDir;
  return `export PATH="${tildePath}:$PATH"`;
}

function renderManagedRamulusShim(options: {
  nodeBin?: string;
  cliEntry: string;
  platform: NodeJS.Platform;
  electronAsNode: boolean;
  builtinsDir?: string | null;
  distribution: RamulusDistribution;
}): { filename: string; content: string } {
  const base = renderHostCliShim(options);
  if (options.platform === "win32") {
    const lines = base.content.split("\r\n");
    lines.splice(1, 0, `REM ${CLI_SHIM_MARKER}`);
    return { filename: base.filename, content: lines.join("\r\n") };
  }
  const lines = base.content.split("\n");
  lines.splice(1, 0, `# ${CLI_SHIM_MARKER}`);
  return { filename: base.filename, content: lines.join("\n") };
}

function renderManagedComputerWrapper(
  sourcePath: string,
  platform: NodeJS.Platform,
  distribution: RamulusDistribution,
): { filename: string; content: string } {
  const filename = computerCommandFilename(distribution, platform);
  const channelMarker = `${COMPUTER_SHIM_MARKER}:${computerShimChannel(distribution)}`;
  if (platform === "win32") {
    return {
      filename,
      content: `@echo off\r\nREM ${CLI_SHIM_MARKER}\r\nREM ${channelMarker}\r\nsetlocal DisableDelayedExpansion\r\n"${batchPath(sourcePath)}" %*\r\n`,
    };
  }
  return {
    filename,
    content: `#!/bin/sh\n# ${CLI_SHIM_MARKER}\n# ${channelMarker}\nexec '${sourcePath.replaceAll("'", "'\\''")}' "$@"\n`,
  };
}

function isLegacyRamulusWrapper(content: string): boolean {
  return (
    content.includes("apps/cli/src/main.ts") ||
    content.includes("Resources/cli/main.mjs") ||
    /pnpm\s+--dir\s+[^\n]*ramulus["']?\s+ramulus\b/.test(content)
  );
}

const SOURCE_DEV_CLI_ENTRY_RE = /(?:^|[\\/])apps[\\/]cli[\\/]src[\\/]main\.ts$/iu;

/** Returns true when `cliEntry` points into a live repository source checkout (`apps/cli/src/main.ts`). */
export function isSourceDevCliEntry(cliEntry: string): boolean {
  return SOURCE_DEV_CLI_ENTRY_RE.test(cliEntry.trim());
}

function extractShimCliEntry(content: string): string | null {
  const posix = /^_ramulus_cli='([^']+)'$/mu.exec(content);
  if (posix?.[1]) return posix[1].replaceAll("'\\''", "'");
  const win = /^set "RAMULUS_CLI=([^"]+)"$/imu.exec(content);
  if (win?.[1]) return win[1].replaceAll("%%", "%");
  return null;
}

function isHealthyPackagedRamulusShim(content: string): boolean {
  if (!content.includes(CLI_SHIM_MARKER)) return false;
  if (detectHardcodedNodeShim(content).hardcoded) return false;
  const referencedCli = extractShimCliEntry(content);
  if (!referencedCli || isSourceDevCliEntry(referencedCli)) return false;
  return existsSync(referencedCli);
}

function extractComputerWrapperTarget(content: string): string | null {
  const posix = /^exec\s+'([^']+)'\s+"\$@"$/mu.exec(content);
  if (posix?.[1]) return posix[1].replaceAll("'\\''", "'");
  const win = /^"([^"]+)"\s+%\*$/imu.exec(content);
  if (win?.[1]) return win[1].replaceAll("%%", "%");
  return null;
}

function extractComputerWrapperChannel(content: string): ComputerShimChannel | null {
  const match = new RegExp(`^(?:#|REM) ${COMPUTER_SHIM_MARKER}:(official|nightly)$`, "imu").exec(content);
  return match?.[1] === "official" || match?.[1] === "nightly" ? match[1] : null;
}

function packagedComputerChannel(filePath: string): ComputerShimChannel | null {
  const parts = filePath.replaceAll("\\", "/").toLowerCase().split("/");
  const resourceIndex = parts.lastIndexOf("resources");
  const executable = parts.at(-1);
  if (
    resourceIndex < 0 ||
    parts[resourceIndex + 1] !== "bin" ||
    (executable !== "ramulus-computer" && executable !== "ramulus-computer.exe")
  ) {
    return null;
  }
  // A source checkout may itself live under ~/Ramulus/Worktrees.
  const parent = parts[resourceIndex - 1];
  const app = parent === "contents" ? parts[resourceIndex - 2] : parent;
  if (app === "ramulus nightly" || app === "ramulus nightly.app") return "nightly";
  if (app === "ramulus" || app === "ramulus.app") return "official";
  return null;
}

function isHealthyPackagedComputerTarget(
  filePath: string,
  platform: NodeJS.Platform,
  distribution: RamulusDistribution,
): boolean {
  return (
    packagedComputerChannel(filePath) === computerShimChannel(distribution) &&
    existsSync(filePath) &&
    isExecutable(filePath, platform)
  );
}

function inspectComputerShimTarget(
  targetPath: string,
  sourcePath: string,
  platform: NodeJS.Platform,
  distribution: RamulusDistribution,
  runningFromSourceDev: boolean,
): { managed: boolean; belongsToOtherDistribution: boolean; upToDate: boolean; detail: string | null } {
  const channel = computerShimChannel(distribution);
  try {
    const st = lstatSync(targetPath);
    let target: string | null = null;
    let wrapperChannel: ComputerShimChannel | null = null;
    if (st.isSymbolicLink()) {
      target = resolve(dirname(targetPath), readlinkSync(targetPath));
    } else if (st.isFile()) {
      const text = readExistingShimText(targetPath);
      if (text?.includes(CLI_SHIM_MARKER)) {
        target = extractComputerWrapperTarget(text);
        wrapperChannel = extractComputerWrapperChannel(text);
      }
    }

    if (wrapperChannel && wrapperChannel !== channel) {
      return {
        managed: false,
        belongsToOtherDistribution: true,
        upToDate: false,
        detail: `Existing ${wrapperChannel} Computer shim at ${targetPath}`,
      };
    }
    if (target && isSamePath(target, sourcePath, platform)) {
      return { managed: true, belongsToOtherDistribution: false, upToDate: true, detail: null };
    }

    const targetChannel = target ? packagedComputerChannel(target) : null;
    if (targetChannel && targetChannel !== channel) {
      return {
        managed: false,
        belongsToOtherDistribution: true,
        upToDate: false,
        detail: `Existing ${targetChannel} Computer shim at ${targetPath} points to ${target}`,
      };
    }
    if (target && targetChannel === channel) {
      const healthy = runningFromSourceDev && isHealthyPackagedComputerTarget(target, platform, distribution);
      return {
        managed: true,
        belongsToOtherDistribution: false,
        upToDate: healthy,
        detail: healthy ? null : `Points to ${target} instead of ${sourcePath}`,
      };
    }
    if (wrapperChannel === channel) {
      return {
        managed: true,
        belongsToOtherDistribution: false,
        upToDate: false,
        detail: target ? `Points to ${target} instead of ${sourcePath}` : "Managed Computer shim is incomplete",
      };
    }
    return {
      managed: false,
      belongsToOtherDistribution: false,
      upToDate: false,
      detail: target ? `Existing symlink or wrapper points to ${target}` : `Existing non-Ramulus file at ${targetPath}`,
    };
  } catch {
    return { managed: false, belongsToOtherDistribution: false, upToDate: false, detail: null };
  }
}

function resolveComputerSourceBinary(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cliEntry: string,
  extraCandidates: readonly string[] | undefined,
  distribution: RamulusDistribution,
): string | null {
  const exe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
  const candidates: string[] = [];
  const explicit = env.RAMULUS_COMPUTER_BIN?.trim();
  if (explicit) candidates.push(explicit);
  if (extraCandidates) candidates.push(...extraCandidates);

  // Packaged Desktop resources sibling: .../Resources/cli/main.mjs -> .../Resources/bin/ramulus-computer
  const cliDir = dirname(cliEntry);
  candidates.push(join(resolve(cliDir, ".."), "bin", exe));
  if (platform === "darwin") {
    const appName = ramulusProductName(distribution);
    candidates.push(`/Applications/${appName}.app/Contents/Resources/bin/ramulus-computer`);
  }
  candidates.push(...defaultBinaryCandidates(platform, env));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!existsSync(resolved) || !isExecutable(resolved, platform)) continue;
    const source = safeRealpath(resolved);
    const channel = packagedComputerChannel(source);
    if (channel && channel !== computerShimChannel(distribution)) continue;
    // An explicit override can be the very shim being repaired.
    return lstatSync(resolved).isSymbolicLink() ? source : resolved;
  }
  return null;
}

const helpTopicCountCache = new Map<string, number>();

function readBuiltinSummary(profileCatalog?: ProfileCatalog, builtinsDir?: string | null): BuiltinCatalogSummary {
  if (!profileCatalog) {
    return { skills: 0, profiles: 0, suites: 0, topics: 0, dir: builtinsDir ?? null };
  }
  try {
    const dir = profileCatalog.getBuiltinsDir();
    const skills = profileCatalog.listSkills().filter((s) => s.source === "builtin").length;
    const profiles = profileCatalog.listProfiles().filter((p) => p.source === "builtin").length;
    const suites = profileCatalog.listSuites().filter((s) => s.source === "builtin").length;
    let topics = helpTopicCountCache.get(dir);
    if (topics === undefined) {
      topics = loadHelpTopics(dir).length;
      if (helpTopicCountCache.size > 16) helpTopicCountCache.clear();
      helpTopicCountCache.set(dir, topics);
    }
    return { skills, profiles, suites, topics, dir };
  } catch {
    return { skills: 0, profiles: 0, suites: 0, topics: 0, dir: builtinsDir ?? null };
  }
}

function readExistingShimText(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isDirectory()) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function writeAtomicExecutable(targetPath: string, content: string, platform: NodeJS.Platform): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o755 });
    if (platform !== "win32") chmodSync(tmp, 0o755);
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function isSamePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const ra = safeRealpath(a);
  const rb = safeRealpath(b);
  return platform === "win32" || platform === "darwin" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function inspectCliInstallStatus(options: CliInstallServiceOptions): CliInstallStatus {
  const { platform, env, home } = installEnvironment(options);
  const distribution = options.distribution ?? resolveRamulusDistribution(env);
  const cliCommand = ramulusCliName(distribution);
  const installDir = options.installDir
    ? resolve(options.installDir)
    : defaultCliInstallDir(platform, home, env, distribution);
  const installDirOnPath = isDirOnPath(installDir, env, platform, home);
  const cmdEnabled = platform !== "win32" || windowsCommandExtensions(env).includes(".cmd");
  const shimOnPath = installDirOnPath && cmdEnabled;
  const pathHint = installDirOnPath ? null : buildPathHint(installDir, platform, home);

  const cliEntry = options.cliEntry ?? resolveCliEntry(env);
  const electronAsNode = isElectronAsNode(env);
  const nodeBin = options.nodeBin ?? (electronAsNode ? process.execPath : undefined);
  const builtinsDir =
    options.builtinsDir !== undefined
      ? options.builtinsDir
      : (options.profileCatalog?.getBuiltinsDir() ?? env.RAMULUS_BUILTINS_DIR?.trim() ?? null);
  const expectedShim = renderManagedRamulusShim({
    ...(nodeBin ? { nodeBin } : {}),
    cliEntry,
    platform,
    electronAsNode,
    builtinsDir,
    distribution,
  });
  const hostBinDir = join(options.dataDir, "bin");
  const internalHostBinDirs = [
    hostBinDir,
    join(home, ".ramulus", "host", "bin"),
    join(home, ".ramulus-nightly", "host", "bin"),
  ];
  const hostShimPath = join(hostBinDir, expectedShim.filename);
  const normInstallDir = normalizeDir(installDir, home, platform);
  const pathExcludeDirs = internalHostBinDirs.filter((dir) => normalizeDir(dir, home, platform) !== normInstallDir);
  const runningFromSourceDev = isSourceDevCliEntry(cliEntry);

  // 1. Inspect `ramulus`
  const ramulusTarget = join(installDir, expectedShim.filename);
  const ramulusResolved = findCommandOnPath(cliCommand, env, platform, home, pathExcludeDirs);
  let ramulusStatus: CliBinaryStatus;
  let ramulusExists = false;
  let ramulusManaged = false;
  let ramulusUpToDate = false;
  let ramulusDetail: string | null = null;

  try {
    const st = lstatSync(ramulusTarget);
    ramulusExists = true;
    if (st.isSymbolicLink()) {
      const linkDest = resolve(dirname(ramulusTarget), readlinkSync(ramulusTarget));
      if (isSamePath(linkDest, hostShimPath, platform)) {
        ramulusManaged = true;
        ramulusUpToDate = true;
      }
    } else if (st.isFile()) {
      const text = readExistingShimText(ramulusTarget);
      if (text !== null) {
        if (text.includes(CLI_SHIM_MARKER)) {
          ramulusManaged = true;
          ramulusUpToDate =
            text === expectedShim.content || (runningFromSourceDev && isHealthyPackagedRamulusShim(text));
          if (!ramulusUpToDate) {
            const hardcoded = detectHardcodedNodeShim(text);
            if (hardcoded.hardcoded) {
              const broken = hardcoded.nodePath && !isExecutable(hardcoded.nodePath, platform);
              ramulusDetail = broken
                ? `Shim points to missing Node binary (${hardcoded.nodePath}); repair to switch to dynamic Node resolution`
                : "Shim hardcodes a Node installation path that can break after Node updates; repair to switch to dynamic Node resolution";
            } else {
              ramulusDetail = "Shim points to an older Ramulus runtime or entrypoint";
            }
          }
        } else if (isLegacyRamulusWrapper(text)) {
          ramulusManaged = true;
          ramulusUpToDate = false;
          ramulusDetail = "Legacy Ramulus wrapper detected; repair to upgrade to a clean direct shim";
        } else {
          ramulusDetail = `Existing non-Ramulus file at ${ramulusTarget}`;
        }
      }
    }
  } catch {
    ramulusExists = false;
  }

  if (!ramulusExists) {
    if (ramulusResolved) {
      ramulusStatus = {
        command: cliCommand,
        status: "shadowed",
        targetPath: ramulusTarget,
        resolvedPath: ramulusResolved,
        sourcePath: cliEntry,
        managedByRamulus: false,
        onPath: installDirOnPath,
        version: null,
        detail: `Another ${cliCommand} executable resolves on PATH at ${ramulusResolved}`,
      };
    } else {
      ramulusStatus = {
        command: cliCommand,
        status: "missing",
        targetPath: ramulusTarget,
        resolvedPath: null,
        sourcePath: cliEntry,
        managedByRamulus: false,
        onPath: installDirOnPath,
        version: null,
        detail: null,
      };
    }
  } else if (!ramulusManaged) {
    ramulusStatus = {
      command: cliCommand,
      status: "conflict",
      targetPath: ramulusTarget,
      resolvedPath: ramulusResolved,
      sourcePath: cliEntry,
      managedByRamulus: false,
      onPath: installDirOnPath,
      version: null,
      detail: ramulusDetail,
    };
  } else if (!ramulusUpToDate) {
    ramulusStatus = {
      command: cliCommand,
      status: "outdated",
      targetPath: ramulusTarget,
      resolvedPath: ramulusResolved,
      sourcePath: cliEntry,
      managedByRamulus: true,
      onPath: installDirOnPath,
      version: null,
      detail: ramulusDetail,
    };
  } else if (ramulusResolved && !isSamePath(ramulusResolved, ramulusTarget, platform)) {
    ramulusStatus = {
      command: cliCommand,
      status: "shadowed",
      targetPath: ramulusTarget,
      resolvedPath: ramulusResolved,
      sourcePath: cliEntry,
      managedByRamulus: true,
      onPath: installDirOnPath,
      version: null,
      detail: `Shadowed by ${ramulusResolved} earlier on PATH`,
    };
  } else {
    ramulusStatus = {
      command: cliCommand,
      status: "installed",
      targetPath: ramulusTarget,
      resolvedPath: ramulusResolved ?? (shimOnPath ? ramulusTarget : null),
      sourcePath: cliEntry,
      managedByRamulus: true,
      onPath: shimOnPath,
      version: null,
      detail: shimOnPath
        ? null
        : installDirOnPath
          ? "PATHEXT does not include .CMD"
          : `Installed at ${ramulusTarget}, but ${installDir} is not in PATH`,
    };
  }

  // 2. Inspect the channel-specific Computer command. The bundled executable keeps its
  // `ramulus-computer` name; only the user-installed shim is channel-specific.
  const computerCommand = ramulusComputerCliName(distribution);
  const computerSource = resolveComputerSourceBinary(env, platform, cliEntry, options.computerCandidates, distribution);
  const computerTarget = join(installDir, computerCommandFilename(distribution, platform));
  const computerResolved = findCommandOnPath(computerCommand, env, platform, home, pathExcludeDirs);
  let computerStatus: CliBinaryStatus;

  if (!computerSource) {
    computerStatus = {
      command: computerCommand,
      status: "unavailable",
      targetPath: computerTarget,
      resolvedPath: computerResolved,
      sourcePath: null,
      managedByRamulus: false,
      onPath: installDirOnPath,
      version: null,
      detail: `Native ${computerCommand} driver binary is not bundled in this build`,
    };
  } else {
    let compExists = false;
    try {
      lstatSync(computerTarget);
      compExists = true;
    } catch {
      compExists = false;
    }

    const ownership = compExists
      ? inspectComputerShimTarget(computerTarget, computerSource, platform, distribution, runningFromSourceDev)
      : null;

    if (!compExists) {
      computerStatus = {
        command: computerCommand,
        status: computerResolved ? "shadowed" : "missing",
        targetPath: computerTarget,
        resolvedPath: computerResolved,
        sourcePath: computerSource,
        managedByRamulus: false,
        onPath: installDirOnPath,
        version: null,
        detail: computerResolved ? `Another ${computerCommand} resolves on PATH at ${computerResolved}` : null,
      };
    } else if (!ownership?.managed) {
      computerStatus = {
        command: computerCommand,
        status: "conflict",
        targetPath: computerTarget,
        resolvedPath: computerResolved,
        sourcePath: computerSource,
        managedByRamulus: false,
        onPath: installDirOnPath,
        version: null,
        detail: ownership?.detail ?? `Existing file at ${computerTarget}`,
      };
    } else if (!ownership.upToDate) {
      computerStatus = {
        command: computerCommand,
        status: "outdated",
        targetPath: computerTarget,
        resolvedPath: computerResolved,
        sourcePath: computerSource,
        managedByRamulus: true,
        onPath: installDirOnPath,
        version: null,
        detail: ownership.detail,
      };
    } else if (computerResolved && !isSamePath(computerResolved, computerTarget, platform)) {
      computerStatus = {
        command: computerCommand,
        status: "shadowed",
        targetPath: computerTarget,
        resolvedPath: computerResolved,
        sourcePath: computerSource,
        managedByRamulus: true,
        onPath: installDirOnPath,
        version: null,
        detail: `Shadowed by ${computerResolved} earlier on PATH`,
      };
    } else {
      computerStatus = {
        command: computerCommand,
        status: "installed",
        targetPath: computerTarget,
        resolvedPath: computerResolved ?? (shimOnPath ? computerTarget : null),
        sourcePath: computerSource,
        managedByRamulus: true,
        onPath: shimOnPath,
        version: null,
        detail: shimOnPath
          ? null
          : installDirOnPath
            ? "PATHEXT does not include .CMD"
            : `Installed at ${computerTarget}, but ${installDir} is not in PATH`,
      };
    }
  }

  const anyShadowed = ramulusStatus.status === "shadowed" || computerStatus.status === "shadowed";
  const effectivePathHint =
    !installDirOnPath || anyShadowed ? (pathHint ?? buildPathHint(installDir, platform, home)) : null;

  return {
    installDir,
    installDirOnPath,
    pathHint: cmdEnabled
      ? effectivePathHint
      : [effectivePathHint, '$env:PATHEXT += ";.CMD"'].filter(Boolean).join("\n"),
    ramulus: ramulusStatus,
    computer: computerStatus,
    builtins: readBuiltinSummary(options.profileCatalog, builtinsDir),
  };
}

export interface CliReconcileResult {
  reconciled: CliBinaryStatus["command"][];
  status: CliInstallStatus;
}

/**
 * Quietly refreshes already-installed Ramulus-managed global CLI shims in `installDir` when they
 * are outdated (for example after upgrading Ramulus or migrating off a legacy hardcoded-Node shim).
 * Strictly opt-in: never installs new shims when absent and never overwrites foreign `conflict` files.
 */
export function reconcileManagedCliShims(options: CliInstallServiceOptions): CliReconcileResult {
  const { platform, env, home } = installEnvironment(options);
  const cliEntry = options.cliEntry ?? resolveCliEntry(env);
  const before = inspectCliInstallStatus({ ...options, home, env, platform, cliEntry });

  const needsRamulus = before.ramulus.managedByRamulus && before.ramulus.status === "outdated";
  const needsComputer =
    before.computer.managedByRamulus && before.computer.status === "outdated" && Boolean(before.computer.sourcePath);

  if (!needsRamulus && !needsComputer) {
    return { reconciled: [], status: before };
  }

  const reconciled: Array<"ramulus" | "ramulus-nightly" | "ramulus-computer" | "ramulus-computer-nightly"> = [];

  if (needsRamulus) {
    const electronAsNode = isElectronAsNode(env);
    const nodeBin = options.nodeBin ?? (electronAsNode ? process.execPath : undefined);
    const builtinsDir =
      options.builtinsDir !== undefined
        ? options.builtinsDir
        : (options.profileCatalog?.getBuiltinsDir() ?? env.RAMULUS_BUILTINS_DIR?.trim() ?? null);
    const shim = renderManagedRamulusShim({
      ...(nodeBin ? { nodeBin } : {}),
      cliEntry,
      platform,
      electronAsNode,
      builtinsDir,
      distribution: options.distribution ?? resolveRamulusDistribution(env),
    });
    mkdirSync(before.installDir, { recursive: true });
    try {
      const st = lstatSync(before.ramulus.targetPath);
      if (st.isSymbolicLink()) unlinkSync(before.ramulus.targetPath);
    } catch {
      // absent
    }
    writeAtomicExecutable(before.ramulus.targetPath, shim.content, platform);
    reconciled.push(before.ramulus.command);
  }

  if (needsComputer && before.computer.sourcePath) {
    mkdirSync(before.installDir, { recursive: true });
    try {
      lstatSync(before.computer.targetPath);
      unlinkSync(before.computer.targetPath);
    } catch {
      // absent
    }
    if (platform === "win32") {
      const wrapper = renderManagedComputerWrapper(
        before.computer.sourcePath,
        platform,
        options.distribution ?? resolveRamulusDistribution(env),
      );
      writeAtomicExecutable(before.computer.targetPath, wrapper.content, platform);
    } else {
      symlinkSync(before.computer.sourcePath, before.computer.targetPath);
    }
    reconciled.push(before.computer.command);
  }

  const after = inspectCliInstallStatus({ ...options, home, env, platform, cliEntry });
  return { reconciled, status: after };
}

export function installCliToPath(
  options: CliInstallServiceOptions,
  input: CliInstallInput = {},
): CliInstallActionResult {
  const { platform, env, home } = installEnvironment(options);
  const force = Boolean(input.force);
  const includeComputer = input.includeComputer !== false;

  const before = inspectCliInstallStatus(options);
  if (before.ramulus.status === "conflict" && !force) {
    return {
      ok: false,
      status: before,
      message: `Refused to overwrite non-Ramulus file at ${before.ramulus.targetPath}. Pass force to replace it.`,
    };
  }

  const cliEntry = options.cliEntry ?? resolveCliEntry(env);
  const distribution = options.distribution ?? resolveRamulusDistribution(env);
  const electronAsNode = isElectronAsNode(env);
  const nodeBin = options.nodeBin ?? (electronAsNode ? process.execPath : undefined);
  const builtinsDir =
    options.builtinsDir !== undefined
      ? options.builtinsDir
      : (options.profileCatalog?.getBuiltinsDir() ?? env.RAMULUS_BUILTINS_DIR?.trim() ?? null);
  const shim = renderManagedRamulusShim({
    ...(nodeBin ? { nodeBin } : {}),
    cliEntry,
    platform,
    electronAsNode,
    builtinsDir,
    distribution,
  });
  mkdirSync(before.installDir, { recursive: true });

  // Remove any symlink before atomic rename so we don't accidentally write through an old link
  try {
    const st = lstatSync(before.ramulus.targetPath);
    if (st.isSymbolicLink()) unlinkSync(before.ramulus.targetPath);
  } catch {
    // not present
  }
  writeAtomicExecutable(before.ramulus.targetPath, shim.content, platform);

  let computerNote = "";
  if (includeComputer && before.computer.sourcePath) {
    const computerOwnership =
      before.computer.status === "conflict"
        ? inspectComputerShimTarget(
            before.computer.targetPath,
            before.computer.sourcePath,
            platform,
            distribution,
            isSourceDevCliEntry(cliEntry),
          )
        : null;
    const belongsToOtherDistribution = Boolean(computerOwnership?.belongsToOtherDistribution);
    if (before.computer.status === "conflict" && (!force || belongsToOtherDistribution)) {
      computerNote = ` (kept existing ${before.computer.targetPath})`;
    } else {
      try {
        try {
          lstatSync(before.computer.targetPath);
          unlinkSync(before.computer.targetPath);
        } catch {
          // absent
        }
        if (platform === "win32") {
          const wrapper = renderManagedComputerWrapper(before.computer.sourcePath, platform, distribution);
          writeAtomicExecutable(before.computer.targetPath, wrapper.content, platform);
        } else {
          symlinkSync(before.computer.sourcePath, before.computer.targetPath);
        }
        computerNote = ` and ${before.computer.command}`;
      } catch (err) {
        computerNote = ` (${before.computer.command} skipped: ${err instanceof Error ? err.message : String(err)})`;
      }
    }
  }

  const after = inspectCliInstallStatus({ ...options, home, env, platform });
  const pathNote = after.installDirOnPath ? "" : ` Add ${after.installDir} to your PATH to invoke it directly.`;
  return {
    ok: true,
    status: after,
    message: `Installed ${ramulusCliName(distribution)}${computerNote} in ${after.installDir}.${pathNote}`,
  };
}

export function uninstallCliFromPath(options: CliInstallServiceOptions): CliInstallActionResult {
  const before = inspectCliInstallStatus(options);
  const removed: string[] = [];

  if (before.ramulus.managedByRamulus && existsSync(before.ramulus.targetPath)) {
    const text = readExistingShimText(before.ramulus.targetPath);
    const isLink = (() => {
      try {
        return lstatSync(before.ramulus.targetPath).isSymbolicLink();
      } catch {
        return false;
      }
    })();
    if (isLink || (text !== null && (text.includes(CLI_SHIM_MARKER) || isLegacyRamulusWrapper(text)))) {
      unlinkSync(before.ramulus.targetPath);
      removed.push(before.ramulus.command);
    }
  }

  if (before.computer.managedByRamulus) {
    try {
      lstatSync(before.computer.targetPath);
      unlinkSync(before.computer.targetPath);
      removed.push(before.computer.command);
    } catch {
      // absent
    }
  }

  const after = inspectCliInstallStatus(options);
  return {
    ok: true,
    status: after,
    message:
      removed.length > 0
        ? `Removed ${removed.join(" and ")} from ${after.installDir}.`
        : `No Ramulus-managed CLI shims found in ${after.installDir}.`,
  };
}
