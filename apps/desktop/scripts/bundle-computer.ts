// Stages native ramulus-computer binaries, Host/CLI bundles, builtins, managed runtimes,
// and brand icons into a Desktop resources directory, and optionally assembles a local
// macOS .app bundle signed with "Ramulus Local" (or APPLE_SIGNING_IDENTITY, falling back to ad-hoc).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { DESKTOP_HOST_PROTOCOL } from "@ramulus/host-service";
import { distributionNotices, toolVersions } from "../../../scripts/distribution-notices.mjs";
import { buildMacPermissionGuide } from "./build-permission-guide.ts";
import {
  DEFAULT_LOCAL_MAC_SIGNING_IDENTITY,
  inspectBundleSigningRequirement,
  resolveMacSigningIdentity,
  signMacAppBundle,
} from "./mac-signing.ts";
import {
  detectRuntimeShim,
  RAMULUS_RUNTIME_SHIM_MARKER,
  validateNativeBinaryForTarget,
  verifyPackagedResources,
} from "./verify-packaged-host.mjs";

const require = createRequire(import.meta.url);
const desktopRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopRoot, "../..");
const nativeManifest = resolve(repoRoot, "native/computer/Cargo.toml");
const nativeUiaManifest = resolve(repoRoot, "native/computer/crates/ramulus-computer-uia/Cargo.toml");

function run(cmd: string, cmdArgs: string[], cwd = desktopRoot) {
  execFileSync(cmd, cmdArgs, { cwd, stdio: "inherit" });
}

export function runPnpm(pnpmArgs: string[], cwd = repoRoot): void {
  const npmExecPath = process.env.npm_execpath?.trim();
  if (npmExecPath && /\.(?:c|m)?js$/iu.test(npmExecPath) && existsSync(npmExecPath)) {
    execFileSync(process.execPath, [npmExecPath, ...pnpmArgs], { cwd, stdio: "inherit" });
    return;
  }
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/d", "/s", "/c", "pnpm", ...pnpmArgs], { cwd, stdio: "inherit" });
    return;
  }
  execFileSync("pnpm", pnpmArgs, { cwd, stdio: "inherit" });
}

export interface StageComputerBinaryOptions {
  resourcesDir?: string | undefined;
  skipCargo?: boolean | undefined;
  platform?: NodeJS.Platform | undefined;
  arch?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  cargoTargetDir?: string | undefined;
}

export interface StagedComputerBinaries {
  primary: string;
  uia: string | null;
}

export function stageComputerBinaries(options: StageComputerBinaryOptions = {}): StagedComputerBinaries {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const skipCargo = options.skipCargo ?? false;
  const exe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
  const uiaExe = "ramulus-computer-uia.exe";
  const cargoTargetDir =
    options.cargoTargetDir?.trim() || env.CARGO_TARGET_DIR?.trim() || resolve(repoRoot, "native/computer/target");
  const explicitPrimary = env.RAMULUS_COMPUTER_BIN?.trim();
  const explicitUia = env.RAMULUS_COMPUTER_UIA_BIN?.trim();
  const nativeBin = explicitPrimary || resolve(cargoTargetDir, "release", exe);
  const nativeUiaBin = explicitUia || resolve(cargoTargetDir, "release", uiaExe);
  const targetResourcesDir = options.resourcesDir ? resolve(options.resourcesDir) : resolve(desktopRoot, "resources");
  const targetBinDir = join(targetResourcesDir, "bin");
  const stagedBin = join(targetBinDir, exe);

  if (!skipCargo && !explicitPrimary) {
    const cargoBins = ["--bin", "ramulus-computer"];
    if (platform === "win32" && !explicitUia && existsSync(nativeUiaManifest)) {
      cargoBins.push("--bin", "ramulus-computer-uia");
    }
    run("cargo", ["build", "--locked", "--release", "--manifest-path", nativeManifest, ...cargoBins], repoRoot);
  }
  if (!existsSync(nativeBin)) {
    throw new Error(`ramulus-computer binary not found at ${nativeBin}`);
  }
  const targetArch = options.arch ?? (platform === process.platform ? process.arch : undefined);
  const realNativeBin = realpathSync(nativeBin);
  const nativeCheck = validateNativeBinaryForTarget(realNativeBin, platform, targetArch);
  if (!nativeCheck.ok) {
    throw new Error(`Invalid ramulus-computer binary at ${realNativeBin}: ${nativeCheck.reason}`);
  }

  mkdirSync(targetBinDir, { recursive: true });
  copyFileSync(realNativeBin, stagedBin);
  if (platform !== "win32") {
    chmodSync(stagedBin, 0o755);
  }
  console.log(`[bundle-computer] staged ${stagedBin}`);

  let stagedUia: string | null = null;
  if (platform === "win32" && existsSync(nativeUiaBin)) {
    const realUiaBin = realpathSync(nativeUiaBin);
    const uiaCheck = validateNativeBinaryForTarget(realUiaBin, "win32", targetArch);
    if (!uiaCheck.ok) {
      throw new Error(`Invalid ramulus-computer-uia binary at ${realUiaBin}: ${uiaCheck.reason}`);
    }
    stagedUia = join(targetBinDir, uiaExe);
    copyFileSync(realUiaBin, stagedUia);
    console.log(`[bundle-computer] staged ${stagedUia}`);
  } else if (platform === "win32" && explicitUia) {
    throw new Error(`ramulus-computer-uia binary not found at ${nativeUiaBin}`);
  }

  return { primary: stagedBin, uia: stagedUia };
}

export function stageComputerBinary(options: StageComputerBinaryOptions = {}): string {
  return stageComputerBinaries(options).primary;
}

const REQUIRED_BRAND_ICONS = [
  "ramulus-app-alabaster.png",
  "ramulus-mark.png",
  "ramulus-tray-template.png",
  "ramulus-tray-template@2x.png",
  "ramulus-tray-attention-template.png",
  "ramulus-tray-attention-template@2x.png",
  "ramulus-tray-offline-template.png",
  "ramulus-tray-offline-template@2x.png",
  "ramulus-tray-dark.png",
  "ramulus-tray-dark-attention.png",
  "ramulus-tray-dark-running.png",
  "ramulus-tray-dark-offline.png",
  "ramulus-tray-light.png",
  "ramulus-tray-light-attention.png",
  "ramulus-tray-light-running.png",
  "ramulus-tray-light-offline.png",
] as const;
const OPTIONAL_BRAND_ICONS = ["ramulus-mark-light.png", "ramulus-app-obsidian.png"] as const;
const NIGHTLY_BRAND_ICON = "ramulus-app-nightly.png";

export function stageBrandIcons(resourcesDir: string): string[] {
  const brandDir = resolve(repoRoot, "design/assets/brand");
  mkdirSync(resourcesDir, { recursive: true });
  const staged: string[] = [];

  for (const filename of REQUIRED_BRAND_ICONS) {
    const src = join(brandDir, filename);
    if (!existsSync(src)) {
      throw new Error(`Required brand icon not found at ${src}`);
    }
    const dest = join(resourcesDir, filename);
    copyFileSync(src, dest);
    staged.push(dest);
  }
  for (const filename of OPTIONAL_BRAND_ICONS) {
    const src = join(brandDir, filename);
    if (!existsSync(src)) continue;
    const dest = join(resourcesDir, filename);
    copyFileSync(src, dest);
    staged.push(dest);
  }
  if (process.env.RAMULUS_DISTRIBUTION === "nightly") {
    const src = join(brandDir, NIGHTLY_BRAND_ICON);
    if (!existsSync(src)) throw new Error(`Required Nightly icon not found at ${src}`);
    const dest = join(resourcesDir, NIGHTLY_BRAND_ICON);
    copyFileSync(src, dest);
    staged.push(dest);
  }

  console.log(`[bundle-computer] staged brand icons in ${resourcesDir} (${staged.length} files)`);
  return staged;
}

const NATIVE_HOST_PACKAGES = ["better-sqlite3", "node-pty"] as const;

function copyHostNativePackage(pkgName: string, hostRequire: NodeRequire, targetNodeModules: string) {
  const pkgJsonPath = realpathSync(hostRequire.resolve(`${pkgName}/package.json`));
  const pkgRoot = dirname(pkgJsonPath);
  const dest = join(targetNodeModules, pkgName);
  const currentPlatArch = `${process.platform}-${process.arch}`;
  rmSync(dest, { recursive: true, force: true });
  cpSync(pkgRoot, dest, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const rel = src.slice(pkgRoot.length).replaceAll("\\", "/");
      if (rel.startsWith("/build/Release/obj.target") || rel.startsWith("/build/Release/.deps")) return false;
      if (rel.startsWith("/src") || rel.startsWith("/deps") || rel.startsWith("/docs") || rel.startsWith("/test")) {
        return false;
      }
      const prebuildMatch = /^\/prebuilds\/([^/]+)/.exec(rel);
      if (prebuildMatch?.[1]) {
        const entry = prebuildMatch[1];
        if (!entry.startsWith(currentPlatArch)) return false;
      }
      return true;
    },
  });
  const spawnHelper = join(dest, "prebuilds", currentPlatArch, "spawn-helper");
  if (existsSync(spawnHelper) && process.platform !== "win32") {
    chmodSync(spawnHelper, 0o755);
  }
}

const BUILTIN_RUNTIME_SUBDIRS = ["skills", "profiles", "suites", "topics"] as const;

export function stageBuiltinsCatalog(resourcesDir: string): string {
  const builtinsSrc = resolve(repoRoot, "builtins");
  if (!existsSync(join(builtinsSrc, "skills"))) {
    throw new Error(`Unified builtins catalog not found at ${builtinsSrc}`);
  }
  const builtinsOut = join(resourcesDir, "builtins");
  rmSync(builtinsOut, { recursive: true, force: true });
  mkdirSync(builtinsOut, { recursive: true });
  for (const sub of BUILTIN_RUNTIME_SUBDIRS) {
    const srcSub = join(builtinsSrc, sub);
    if (!existsSync(srcSub)) continue;
    cpSync(srcSub, join(builtinsOut, sub), {
      recursive: true,
      filter: (src) => !src.endsWith("/.DS_Store") && !src.endsWith("\\.DS_Store"),
    });
  }
  console.log(`[bundle-computer] staged unified builtins catalog at ${builtinsOut}`);
  return builtinsOut;
}

export interface StagedRuntimeEntry {
  file: string;
  sha256: string;
  version: string | null;
  shims: string[];
}

export interface StagedRuntimesManifest {
  schemaVersion: 1;
  generatedAt: string;
  platform: NodeJS.Platform;
  arch: string;
  runtimes: Record<string, StagedRuntimeEntry>;
  missing: string[];
}

export interface StageManagedRuntimesOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  stageRuntimesDir?: string;
  requireBundled?: boolean;
  probeVersion?: boolean;
  /** Test-only escape hatch allowing non-native mock scripts inside an explicit `stageRuntimesDir`. */
  allowScriptBinaries?: boolean;
}

export interface StageManagedRuntimesResult {
  binDir: string;
  manifestPath: string;
  staged: string[];
  missing: string[];
}

function isRunnableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform): string {
  const normalized = resolve(p).replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
}

function isPathInside(candidatePath: string, parentDir: string, platform: NodeJS.Platform): boolean {
  const normCand = normalizePathForCompare(candidatePath, platform);
  const normParent = normalizePathForCompare(parentDir, platform);
  return normCand === normParent || normCand.startsWith(`${normParent}/`);
}

function isExcludedRamulusRuntimeDir(
  dir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  resourcesDir?: string,
): boolean {
  const slashPath = dir.replaceAll("\\", "/");
  // Never re-stage binaries from Ramulus-managed shim dirs or any packaged Ramulus resources dir.
  if (/(?:^|\/)\.ramulus[^/]*\/runtimes(?:\/|$)/iu.test(slashPath)) return true;
  if (/\.app\/Contents\/Resources\/runtimes(?:\/|$)/iu.test(slashPath)) return true;
  if (/\/resources\/runtimes(?:\/|$)/iu.test(slashPath)) return true;

  const home = (platform === "win32" ? env.USERPROFILE : env.HOME)?.trim() || homedir();
  const ramulusHome = env.RAMULUS_HOME?.trim() || join(home, ".ramulus");
  const excludedRoots = [
    join(ramulusHome, "runtimes"),
    ...(env.RAMULUS_BUNDLED_RUNTIMES_DIR?.trim() ? [env.RAMULUS_BUNDLED_RUNTIMES_DIR.trim()] : []),
    ...(resourcesDir ? [resourcesDir] : []),
  ];
  return excludedRoots.some((root) => isPathInside(dir, root, platform));
}

function defaultHostSearchDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, resourcesDir?: string): string[] {
  const pathSep = platform === "win32" ? ";" : delimiter;
  const rawPath = platform === "win32" ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const fromPath = rawPath
    .split(pathSep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const home = (platform === "win32" ? env.USERPROFILE : env.HOME)?.trim() || homedir();
  const extras =
    platform === "win32"
      ? [join(home, ".local", "bin"), join(home, ".cargo", "bin")]
      : [join(home, ".local", "bin"), join(home, ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...fromPath, ...extras]) {
    if (isExcludedRamulusRuntimeDir(dir, platform, env, resourcesDir)) continue;
    const key = platform === "win32" || platform === "darwin" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

function probeRuntimeVersion(binaryPath: string, platform: NodeJS.Platform = process.platform): string | null {
  try {
    // Run version probe with a clean minimal PATH so wrapper shims can never silently bounce
    // through ~/.ramulus/runtimes/bin or another installed Ramulus.app.
    const probeEnv: NodeJS.ProcessEnv =
      platform === "win32"
        ? { ...process.env }
        : {
            HOME: process.env.HOME ?? homedir(),
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          };
    const out = execFileSync(binaryPath, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: probeEnv,
    });
    const firstLine = out
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine ?? null;
  } catch {
    return null;
  }
}

function isValidRuntimeCandidate(
  candidatePath: string,
  options: {
    platform: NodeJS.Platform;
    arch: string;
    env: NodeJS.ProcessEnv;
    resourcesDir: string;
    fromStageDir: boolean;
    allowScriptBinaries: boolean;
    probeVersion: boolean;
  },
): { ok: true; realPath: string; version: string | null } | { ok: false; reason: string } {
  if (!isRunnableFile(candidatePath, options.platform)) {
    return { ok: false, reason: "not executable" };
  }
  let realPath: string;
  try {
    realPath = realpathSync(candidatePath);
  } catch {
    return { ok: false, reason: "broken symlink" };
  }
  if (
    !options.fromStageDir &&
    (isExcludedRamulusRuntimeDir(dirname(candidatePath), options.platform, options.env, options.resourcesDir) ||
      isExcludedRamulusRuntimeDir(dirname(realPath), options.platform, options.env, options.resourcesDir))
  ) {
    return { ok: false, reason: "inside Ramulus-managed or packaged runtimes directory" };
  }
  const shimCheck = detectRuntimeShim(realPath);
  if (shimCheck.isRamulusShim) {
    return { ok: false, reason: shimCheck.reason ?? "Ramulus forwarding shim" };
  }
  if (!options.allowScriptBinaries) {
    const nativeCheck = validateNativeBinaryForTarget(realPath, options.platform, options.arch);
    if (!nativeCheck.ok) {
      return { ok: false, reason: nativeCheck.reason ?? "not a native binary for target platform/arch" };
    }
  }
  if (options.probeVersion) {
    const version = probeRuntimeVersion(realPath, options.platform);
    if (!version) {
      return { ok: false, reason: "failed --version probe" };
    }
    return { ok: true, realPath, version };
  }
  return { ok: true, realPath, version: null };
}

function findRuntimeSourceBinary(
  name: string,
  options: {
    platform: NodeJS.Platform;
    arch: string;
    env: NodeJS.ProcessEnv;
    resourcesDir: string;
    stageSourceDir: string | undefined;
    allowScriptBinaries: boolean;
    probeVersion: boolean;
  },
): { src: string; realSrc: string; version: string | null } | null {
  const exeName = options.platform === "win32" ? `${name}.exe` : name;
  if (options.stageSourceDir) {
    for (const candidate of [join(options.stageSourceDir, exeName), join(options.stageSourceDir, "bin", exeName)]) {
      if (!isRunnableFile(candidate, options.platform)) continue;
      const check = isValidRuntimeCandidate(candidate, {
        platform: options.platform,
        arch: options.arch,
        env: options.env,
        resourcesDir: options.resourcesDir,
        fromStageDir: true,
        allowScriptBinaries: options.allowScriptBinaries,
        probeVersion: options.probeVersion,
      });
      if (!check.ok) {
        throw new Error(`[bundle-computer] invalid staged runtime "${name}" at ${candidate}: ${check.reason}`);
      }
      return { src: candidate, realSrc: check.realPath, version: check.version };
    }
    return null;
  }

  for (const dir of defaultHostSearchDirs(options.platform, options.env, options.resourcesDir)) {
    const candidate = join(dir, exeName);
    if (!isRunnableFile(candidate, options.platform)) continue;
    const check = isValidRuntimeCandidate(candidate, {
      platform: options.platform,
      arch: options.arch,
      env: options.env,
      resourcesDir: options.resourcesDir,
      fromStageDir: false,
      allowScriptBinaries: false,
      probeVersion: options.probeVersion,
    });
    if (check.ok) {
      return { src: candidate, realSrc: check.realPath, version: check.version };
    }
    console.warn(`[bundle-computer] skipping unusable ${name} candidate ${candidate}: ${check.reason}`);
  }
  return null;
}

function writePosixShim(targetPath: string, command: string): void {
  writeFileSync(
    targetPath,
    `#!/bin/sh\n# ${RAMULUS_RUNTIME_SHIM_MARKER}\nset -eu\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec ${command}\n`,
  );
  chmodSync(targetPath, 0o755);
}

function writeWin32Shim(targetPath: string, command: string): void {
  writeFileSync(targetPath, `@echo off\r\nREM ${RAMULUS_RUNTIME_SHIM_MARKER}\r\n${command}\r\n`);
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function stageManagedRuntimes(
  resourcesDir: string,
  options: StageManagedRuntimesOptions = {},
): StageManagedRuntimesResult {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const requireBundled = options.requireBundled ?? env.RAMULUS_REQUIRE_BUNDLED_RUNTIMES === "1";
  const stageSourceDir = options.stageRuntimesDir?.trim() || env.RAMULUS_STAGE_RUNTIMES_DIR?.trim() || undefined;
  const shouldProbeVersion = options.probeVersion ?? (platform === process.platform && arch === process.arch);
  const allowScriptBinaries = Boolean(options.allowScriptBinaries && stageSourceDir);

  const runtimesRoot = join(resourcesDir, "runtimes");
  const binDir = join(runtimesRoot, "bin");
  rmSync(runtimesRoot, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });

  const requiredIds = ["uv", "rg"] as const;
  const runtimes: Record<string, StagedRuntimeEntry> = {};
  const missing: string[] = [];

  for (const id of requiredIds) {
    const found = findRuntimeSourceBinary(id, {
      platform,
      arch,
      env,
      resourcesDir,
      stageSourceDir,
      allowScriptBinaries,
      probeVersion: shouldProbeVersion,
    });
    if (!found || (shouldProbeVersion && found.version?.split(/\s+/)[1] !== toolVersions[id])) {
      missing.push(id);
      continue;
    }
    const exeName = platform === "win32" ? `${id}.exe` : id;
    const { src, realSrc } = found;
    const dest = join(binDir, exeName);
    copyFileSync(realSrc, dest);
    if (platform !== "win32") {
      chmodSync(dest, 0o755);
    }

    const shims: string[] = [];
    if (id === "uv") {
      const uvxExe = platform === "win32" ? "uvx.exe" : "uvx";
      const siblingUvx = [join(dirname(src), uvxExe), join(dirname(realSrc), uvxExe)].find((candidate) => {
        const check = isValidRuntimeCandidate(candidate, {
          platform,
          arch,
          env,
          resourcesDir,
          fromStageDir: Boolean(stageSourceDir),
          allowScriptBinaries,
          probeVersion: shouldProbeVersion,
        });
        return check.ok && (!shouldProbeVersion || check.version?.split(/\s+/)[1] === toolVersions.uv);
      });
      if (siblingUvx) {
        const uvxDest = join(binDir, uvxExe);
        copyFileSync(realpathSync(siblingUvx), uvxDest);
        if (platform !== "win32") chmodSync(uvxDest, 0o755);
        shims.push(`bin/${uvxExe}`);
      } else if (platform === "win32") {
        writeWin32Shim(join(binDir, "uvx.cmd"), '"%~dp0uv.exe" tool run %*');
        shims.push("bin/uvx.cmd");
      } else {
        writePosixShim(join(binDir, "uvx"), '"$DIR/uv" tool run "$@"');
        shims.push("bin/uvx");
      }
    }

    const version = shouldProbeVersion ? probeRuntimeVersion(dest, platform) : null;
    if (shouldProbeVersion && !version) {
      throw new Error(`[bundle-computer] staged runtime "${id}" at ${dest} failed post-copy --version check`);
    }

    runtimes[id] = {
      file: `bin/${exeName}`,
      sha256: sha256File(dest),
      version,
      shims,
    };
  }

  if (missing.length > 0) {
    const msg =
      `[bundle-computer] missing managed runtime binaries (${missing.join(", ")})` +
      (stageSourceDir
        ? ` in RAMULUS_STAGE_RUNTIMES_DIR=${stageSourceDir}`
        : " on build host PATH; install them locally or set RAMULUS_STAGE_RUNTIMES_DIR");
    if (requireBundled) {
      throw new Error(`${msg} (RAMULUS_REQUIRE_BUNDLED_RUNTIMES=1)`);
    }
    console.warn(`${msg} — continuing local dev bundle without them.`);
  }

  const manifest: StagedRuntimesManifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    platform,
    arch,
    runtimes,
    missing,
  };
  const manifestPath = join(runtimesRoot, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `[bundle-computer] staged managed runtimes at ${binDir} (staged: ${Object.keys(runtimes).join(", ") || "none"})`,
  );
  return { binDir, manifestPath, staged: Object.keys(runtimes), missing };
}

function loadEsbuild(hostRoot: string): typeof import("esbuild") {
  const esbuildPath = require.resolve("esbuild", { paths: [hostRoot, repoRoot] });
  return require(esbuildPath) as typeof import("esbuild");
}

export interface BundleHostRuntimeOptions {
  /** The npm packer emits its own notices and does not distribute Electron. */
  distribution?: "desktop" | "npm" | undefined;
  managedRuntimes?: StageManagedRuntimesOptions | undefined;
}

function hashDirectoryTree(rootDir: string): string | null {
  if (!existsSync(rootDir)) return null;
  const hash = createHash("sha256");
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}\0`);
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  walk(rootDir, "");
  return hash.digest("hex");
}

function writeHostBuildManifest(
  resourcesDir: string,
  hostOutDir: string,
  hostEntryOut: string,
  distribution: "desktop" | "npm",
  releaseVersion: string,
): void {
  const hashFile = (filePath: string): string | null =>
    existsSync(filePath) ? createHash("sha256").update(readFileSync(filePath)).digest("hex") : null;
  const manifest = {
    schemaVersion: 1,
    distribution,
    releaseVersion,
    ...(process.env.RAMULUS_BUILD_SHA ? { buildSha: process.env.RAMULUS_BUILD_SHA } : {}),
    desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
    hostEntry: hashFile(hostEntryOut),
    supervisor: hashFile(join(hostOutDir, "supervisor.mjs")),
    mcpWorker: hashFile(join(hostOutDir, "mcp-code-worker.mjs")),
    walCheckpointWorker: hashFile(join(hostOutDir, "wal-checkpoint-worker.mjs")),
    ptyHolder: hashFile(join(hostOutDir, "pty-holder.mjs")),
    agentHolder: hashFile(join(hostOutDir, "agent-holder.mjs")),
    web: hashDirectoryTree(join(hostOutDir, "web")),
    builtins: hashDirectoryTree(join(resourcesDir, "builtins")),
    cli: hashDirectoryTree(join(resourcesDir, "cli")),
    runtimes: hashFile(join(resourcesDir, "runtimes", "manifest.json")),
  };
  writeFileSync(join(hostOutDir, "build-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

export function bundleHostRuntime(resourcesDir: string, options: BundleHostRuntimeOptions = {}): string {
  const hostRoot = resolve(repoRoot, "apps/host");
  const cliRoot = resolve(repoRoot, "apps/cli");
  const hostServiceRoot = resolve(repoRoot, "packages/host-service");
  const esbuild = loadEsbuild(hostRoot);

  const hostOutDir = join(resourcesDir, "host");
  const cliOutDir = join(resourcesDir, "cli");
  const hostEntryOut = join(hostOutDir, "main.mjs");
  const supervisorSrc = join(hostServiceRoot, "src/supervisor.ts");
  const supervisorOut = join(hostOutDir, "supervisor.mjs");
  const mcpWorkerSrc = join(hostRoot, "src/application/library/mcp-code-worker.ts");
  const mcpWorkerOut = join(hostOutDir, "mcp-code-worker.mjs");
  const walWorkerSrc = join(hostRoot, "src/storage/wal-checkpoint-worker.ts");
  const ptyHolderSrc = join(hostRoot, "src/workspace/pty-holder-daemon.ts");
  const agentHolderSrc = join(hostRoot, "src/agents/agent-holder-daemon.ts");
  rmSync(hostOutDir, { recursive: true, force: true });
  rmSync(cliOutDir, { recursive: true, force: true });
  mkdirSync(hostOutDir, { recursive: true });
  mkdirSync(cliOutDir, { recursive: true });

  const releaseVersion = process.env.RAMULUS_RELEASE_VERSION ?? "0.0.1";
  const nightly = releaseVersion.includes("-nightly.");
  const buildSha = process.env.RAMULUS_BUILD_SHA;
  if (nightly && !/^[a-f0-9]{40}$/.test(buildSha ?? ""))
    throw new Error("Nightly Host packaging requires a full build SHA");
  // The bundled CLI and Host can be launched directly, outside the Desktop process.
  // Seed their runtime environment before any bundled module reads paths or identity.
  const stamp = nightly
    ? JSON.stringify({
        RAMULUS_RELEASE_VERSION: releaseVersion,
        RAMULUS_DISTRIBUTION: "nightly",
        RAMULUS_BUILD_SHA: buildSha,
      })
    : null;
  const esmRequireBanner =
    'import { createRequire as __ramulusCreateRequire } from "node:module"; const require = __ramulusCreateRequire(import.meta.url);' +
    (stamp ? `Object.assign(process.env, ${stamp});` : "");
  const releaseDefines = { "process.env.RAMULUS_RELEASE_VERSION": JSON.stringify(releaseVersion) };

  esbuild.buildSync({
    entryPoints: [join(hostRoot, "src/main.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: hostEntryOut,
    define: releaseDefines,
    banner: { js: esmRequireBanner },
    external: [...NATIVE_HOST_PACKAGES],
    absWorkingDir: hostRoot,
    logLevel: "warning",
  });

  if (existsSync(supervisorSrc)) {
    // Stage an un-asared self-contained supervisor alongside `Resources/host/main.mjs` so both
    // external system Node (when Electron uses `asar: true`) and the packaged CLI (`Resources/cli/`)
    // can spawn and inspect the supervisor without reading inside `app.asar` or `node_modules/`.
    esbuild.buildSync({
      entryPoints: [supervisorSrc],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      outfile: supervisorOut,
      define: releaseDefines,
      banner: { js: esmRequireBanner },
      absWorkingDir: hostServiceRoot,
      logLevel: "warning",
    });
  }

  if (existsSync(mcpWorkerSrc)) {
    esbuild.buildSync({
      entryPoints: [mcpWorkerSrc],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      outfile: mcpWorkerOut,
      banner: { js: esmRequireBanner },
      absWorkingDir: hostRoot,
      logLevel: "warning",
    });
  }
  esbuild.buildSync({
    entryPoints: [walWorkerSrc],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: join(hostOutDir, "wal-checkpoint-worker.mjs"),
    external: ["better-sqlite3"],
    absWorkingDir: hostRoot,
    logLevel: "warning",
  });
  esbuild.buildSync({
    entryPoints: [ptyHolderSrc],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: join(hostOutDir, "pty-holder.mjs"),
    banner: { js: esmRequireBanner },
    external: ["node-pty"],
    absWorkingDir: hostRoot,
    logLevel: "warning",
  });
  esbuild.buildSync({
    entryPoints: [agentHolderSrc],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: join(hostOutDir, "agent-holder.mjs"),
    banner: { js: esmRequireBanner },
    absWorkingDir: hostRoot,
    logLevel: "warning",
  });
  writeFileSync(join(hostOutDir, "package.json"), `${JSON.stringify({ type: "module", private: true }, null, 2)}\n`);

  const hostRequire = createRequire(join(hostRoot, "package.json"));
  const hostNodeModules = join(hostOutDir, "node_modules");
  mkdirSync(hostNodeModules, { recursive: true });
  for (const pkgName of NATIVE_HOST_PACKAGES) {
    copyHostNativePackage(pkgName, hostRequire, hostNodeModules);
  }
  // Hardened macOS builds cannot rely on DYLD_LIBRARY_PATH. Stage the
  // matching libraries next to the bridge for @loader_path and sign them
  // with the other native Host dependencies. Models stay in the managed runtime.
  const voicePackage = `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
  if (JSON.parse(readFileSync(join(hostRoot, "package.json"), "utf8")).optionalDependencies?.[voicePackage]) {
    const target = join(hostNodeModules, voicePackage);
    mkdirSync(target, { recursive: true });
    const files = ["package.json", "sherpa-onnx.node"];
    if (process.platform === "darwin") files.push("libsherpa-onnx-c-api.dylib", "libonnxruntime.dylib");
    for (const file of files) {
      copyFileSync(hostRequire.resolve(`${voicePackage}/${file}`), join(target, file));
    }
  }

  if (existsSync(join(cliRoot, "src/main.ts"))) {
    esbuild.buildSync({
      entryPoints: [join(cliRoot, "src/main.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      splitting: true,
      outdir: cliOutDir,
      define: releaseDefines,
      outExtension: { ".js": ".mjs" },
      chunkNames: "chunks/[name]-[hash]",
      banner: { js: esmRequireBanner },
      absWorkingDir: cliRoot,
      logLevel: "warning",
    });
  }

  const webDist = resolve(repoRoot, "apps/web/dist");
  const hostWebOut = join(hostOutDir, "web");
  rmSync(hostWebOut, { recursive: true, force: true });
  if (existsSync(join(webDist, "index.html"))) {
    cpSync(webDist, hostWebOut, { recursive: true });
    distributionNotices("web", hostWebOut);
  } else {
    console.warn(`[bundle-computer] apps/web/dist/index.html not found at ${webDist}; Host web UI will be omitted.`);
  }

  stageBuiltinsCatalog(resourcesDir);
  stageManagedRuntimes(resourcesDir, options.managedRuntimes);
  if (options.distribution !== "npm") {
    // Electron downloads its versioned archive on first require, including Chromium notices.
    require("electron");
    distributionNotices("desktop", resourcesDir);
  }
  writeHostBuildManifest(resourcesDir, hostOutDir, hostEntryOut, options.distribution ?? "desktop", releaseVersion);

  console.log(`[bundle-computer] bundled local Host runtime at ${hostEntryOut}`);
  return hostEntryOut;
}

function setPlistString(plistPath: string, key: string, value: string): void {
  run("/usr/bin/plutil", ["-replace", key, "-string", value, plistPath]);
}

const LOCAL_MAC_APP_NAME = "Ramulus";
const LOCAL_MAC_BUNDLE_ID = "dev.ramulus.desktop";
const LOCAL_MAC_HELPERS = [
  { suffix: "", bundleIdSuffix: "" },
  { suffix: " (GPU)", bundleIdSuffix: ".GPU" },
  { suffix: " (Plugin)", bundleIdSuffix: ".Plugin" },
  { suffix: " (Renderer)", bundleIdSuffix: ".Renderer" },
] as const;

export interface RebrandMacAppBundleOptions {
  appName?: string | undefined;
  bundleId?: string | undefined;
  version?: string | undefined;
  setPlistString?: ((plistPath: string, key: string, value: string) => void) | undefined;
}

/**
 * Rebrands a copied stock `Electron.app` bundle in place: renames `Contents/MacOS/Electron`
 * to `<appName>`, updates outer `Info.plist` identity keys (`CFBundleExecutable`,
 * `CFBundleIdentifier`, `CFBundleName`, `CFBundleDisplayName`), and renames every nested
 * `Contents/Frameworks/Electron Helper*.app` bundle, its inner executable, and its helper
 * `Info.plist` entries so macOS LaunchServices, Activity Monitor, and window switchers
 * never confuse Ramulus with stock `Electron` or `com.github.Electron.helper`.
 */
export function rebrandMacAppBundle(appPath: string, options: RebrandMacAppBundleOptions = {}): void {
  const appName = options.appName?.trim() || LOCAL_MAC_APP_NAME;
  const bundleId = options.bundleId?.trim() || LOCAL_MAC_BUNDLE_ID;
  const writePlist = options.setPlistString ?? setPlistString;

  const contentsDir = join(appPath, "Contents");
  const macOsDir = join(contentsDir, "MacOS");
  const oldMainBin = join(macOsDir, "Electron");
  const newMainBin = join(macOsDir, appName);
  if (existsSync(oldMainBin) && oldMainBin !== newMainBin) {
    renameSync(oldMainBin, newMainBin);
  }

  const plistPath = join(contentsDir, "Info.plist");
  if (existsSync(plistPath)) {
    writePlist(plistPath, "CFBundleIdentifier", bundleId);
    writePlist(plistPath, "CFBundleName", appName);
    writePlist(plistPath, "CFBundleDisplayName", appName);
    if (existsSync(newMainBin)) {
      writePlist(plistPath, "CFBundleExecutable", appName);
    }
    if (options.version) {
      writePlist(plistPath, "CFBundleShortVersionString", options.version);
      writePlist(plistPath, "CFBundleVersion", options.version);
    }
  }

  const frameworksDir = join(contentsDir, "Frameworks");
  if (!existsSync(frameworksDir)) return;
  for (const helper of LOCAL_MAC_HELPERS) {
    const oldHelperName = `Electron Helper${helper.suffix}`;
    const newHelperName = `${appName} Helper${helper.suffix}`;
    const oldHelperApp = join(frameworksDir, `${oldHelperName}.app`);
    const newHelperApp = join(frameworksDir, `${newHelperName}.app`);
    if (existsSync(oldHelperApp) && oldHelperApp !== newHelperApp) {
      renameSync(oldHelperApp, newHelperApp);
    }
    if (!existsSync(newHelperApp)) continue;

    const helperMacOsDir = join(newHelperApp, "Contents", "MacOS");
    const oldHelperBin = join(helperMacOsDir, oldHelperName);
    const newHelperBin = join(helperMacOsDir, newHelperName);
    if (existsSync(oldHelperBin) && oldHelperBin !== newHelperBin) {
      renameSync(oldHelperBin, newHelperBin);
    }

    const helperPlistPath = join(newHelperApp, "Contents", "Info.plist");
    if (existsSync(helperPlistPath)) {
      writePlist(helperPlistPath, "CFBundleIdentifier", `${bundleId}.helper${helper.bundleIdSuffix}`);
      writePlist(helperPlistPath, "CFBundleName", newHelperName);
      writePlist(helperPlistPath, "CFBundleDisplayName", newHelperName);
      if (existsSync(newHelperBin)) {
        writePlist(helperPlistPath, "CFBundleExecutable", newHelperName);
      }
    }
  }
}

function setPlistUrlScheme(plistPath: string, urlName: string, scheme: string): void {
  try {
    run("/usr/libexec/PlistBuddy", ["-c", "Delete :CFBundleURLTypes", plistPath]);
  } catch {
    // Key did not exist yet.
  }
  run("/usr/libexec/PlistBuddy", ["-c", "Add :CFBundleURLTypes array", plistPath]);
  run("/usr/libexec/PlistBuddy", ["-c", "Add :CFBundleURLTypes:0 dict", plistPath]);
  run("/usr/libexec/PlistBuddy", ["-c", `Add :CFBundleURLTypes:0:CFBundleURLName string ${urlName}`, plistPath]);
  run("/usr/libexec/PlistBuddy", ["-c", "Add :CFBundleURLTypes:0:CFBundleURLSchemes array", plistPath]);
  run("/usr/libexec/PlistBuddy", ["-c", `Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string ${scheme}`, plistPath]);
}

function deletePlistKey(plistPath: string, key: string): void {
  try {
    run("/usr/libexec/PlistBuddy", ["-c", `Delete :${key}`, plistPath]);
  } catch {
    // Key did not exist.
  }
}

function setPlistStringArray(plistPath: string, key: string, values: readonly string[]): void {
  deletePlistKey(plistPath, key);
  run("/usr/libexec/PlistBuddy", ["-c", `Add :${key} array`, plistPath]);
  for (let i = 0; i < values.length; i++) {
    run("/usr/libexec/PlistBuddy", ["-c", `Add :${key}:${i} string ${values[i]}`, plistPath]);
  }
}

export interface AssembleLocalMacAppOptions {
  skipBuild?: boolean | undefined;
}

export interface AssembleLocalMacAppResult {
  appPath: string;
  signedMode: "ad-hoc" | "signed" | "unsigned";
  signingIdentity?: string | undefined;
  signingLabel?: string | undefined;
  designatedRequirement?: string | null | undefined;
}

export function assembleLocalMacApp(
  stagedBinaryPath: string,
  options: AssembleLocalMacAppOptions = {},
): AssembleLocalMacAppResult {
  if (process.platform !== "darwin") {
    throw new Error("--package-local currently assembles macOS .app bundles only on darwin");
  }
  if (!options.skipBuild) {
    runPnpm(["--filter", "@ramulus/web", "build"], repoRoot);
    runPnpm(["build"], desktopRoot);
  }
  const outDir = resolve(desktopRoot, "out");
  if (!existsSync(join(outDir, "main/index.js"))) {
    throw new Error(`Desktop build output missing at ${outDir}; run pnpm --filter @ramulus/desktop build first`);
  }

  const electronBin = require("electron") as string;
  const electronApp = resolve(dirname(electronBin), "../..");
  if (!existsSync(electronApp)) {
    throw new Error(`Electron.app template not found at ${electronApp}`);
  }

  const outBase = resolve(
    process.env.RAMULUS_DESKTOP_BUNDLE_OUT?.trim() || join(desktopRoot, "dist", `mac-${process.arch}`),
  );
  const appPath = join(outBase, "Ramulus.app");
  const previousSigning = inspectBundleSigningRequirement(appPath);
  rmSync(appPath, { recursive: true, force: true });
  mkdirSync(outBase, { recursive: true });
  cpSync(electronApp, appPath, { recursive: true, verbatimSymlinks: true });

  const contentsDir = join(appPath, "Contents");
  const resourcesDir = join(contentsDir, "Resources");
  const appResourcesDir = join(resourcesDir, "app");
  const binDir = join(resourcesDir, "bin");
  const exe = "ramulus-computer";
  rmSync(join(resourcesDir, "default_app.asar"), { force: true });
  mkdirSync(appResourcesDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  cpSync(outDir, join(appResourcesDir, "out"), { recursive: true });
  const pkgJson = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")) as Record<string, unknown>;
  const appVersion = typeof pkgJson.version === "string" && pkgJson.version.trim() ? pkgJson.version.trim() : "0.0.0";
  const appPkg = {
    name: "ramulus-desktop",
    productName: LOCAL_MAC_APP_NAME,
    version: appVersion,
    private: true,
    type: "module",
    main: "out/main/index.js",
  };
  writeFileSync(join(appResourcesDir, "package.json"), `${JSON.stringify(appPkg, null, 2)}\n`);
  copyFileSync(stagedBinaryPath, join(binDir, exe));
  chmodSync(join(binDir, exe), 0o755);
  buildMacPermissionGuide({ resourcesDir, arch: process.arch, platform: "darwin" });
  bundleHostRuntime(resourcesDir);
  stageBrandIcons(resourcesDir);
  verifyPackagedResources(resourcesDir, {
    platform: "darwin",
    arch: process.arch,
    requireComputer: true,
    requireRuntimes: process.env.RAMULUS_REQUIRE_BUNDLED_RUNTIMES === "1",
    requireWeb: existsSync(resolve(repoRoot, "apps/web/dist/index.html")),
    requireCli: true,
    requireBuiltins: true,
  });

  const sourceIcon = resolve(repoRoot, "design/assets/brand/ramulus.icns");
  if (existsSync(sourceIcon)) {
    rmSync(join(resourcesDir, "electron.icns"), { force: true });
    copyFileSync(sourceIcon, join(resourcesDir, "ramulus.icns"));
  }

  const buildResourcesDir = resolve(desktopRoot, "build");
  if (existsSync(buildResourcesDir)) {
    for (const entry of readdirSync(buildResourcesDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith(".lproj")) {
        cpSync(join(buildResourcesDir, entry.name), join(resourcesDir, entry.name), { recursive: true });
      }
    }
  }

  const plistPath = join(contentsDir, "Info.plist");
  if (existsSync(plistPath)) {
    try {
      deletePlistKey(plistPath, "ElectronAsarIntegrity");
      rebrandMacAppBundle(appPath, {
        appName: LOCAL_MAC_APP_NAME,
        bundleId: LOCAL_MAC_BUNDLE_ID,
        version: appVersion,
      });
      if (existsSync(join(resourcesDir, "ramulus.icns"))) {
        setPlistString(plistPath, "CFBundleIconFile", "ramulus.icns");
      }
      setPlistUrlScheme(plistPath, LOCAL_MAC_BUNDLE_ID, "ramulus");
      setPlistString(
        plistPath,
        "NSMicrophoneUsageDescription",
        "Ramulus uses the microphone for local voice input and audio transcription.",
      );
      setPlistString(
        plistPath,
        "NSCameraUsageDescription",
        "Ramulus uses the camera to scan pairing QR codes and capture visual context.",
      );
      setPlistString(
        plistPath,
        "NSAppleEventsUsageDescription",
        "Ramulus sends Apple Events when automating macOS applications on your behalf.",
      );
      setPlistString(
        plistPath,
        "NSScreenCaptureUsageDescription",
        "Ramulus captures your screen for Quick Entry screenshots and Ramulus Computer automation.",
      );
      setPlistString(
        plistPath,
        "NSLocalNetworkUsageDescription",
        "Ramulus discovers and connects to local network Hosts, paired devices, and local development services.",
      );
      setPlistStringArray(plistPath, "NSBonjourServices", ["_ramulus._tcp"]);
      setPlistStringArray(plistPath, "CFBundleLocalizations", [
        "en",
        "zh_CN",
        "zh_TW",
        "ja",
        "ko",
        "es",
        "fr",
        "de",
        "pt_BR",
        "ru",
      ]);
    } catch {
      // Keep original Electron Info.plist values if PlistBuddy keys differ.
    }
  }

  const installedAppPath = `/Applications/${LOCAL_MAC_APP_NAME}.app`;
  const installedSigning = inspectBundleSigningRequirement(installedAppPath, { platform: process.platform });
  const resolvedSigning = resolveMacSigningIdentity({
    env: process.env,
    platform: process.platform,
    previousRequirement: previousSigning?.designatedRequirement,
    matchingTeamId: installedSigning?.developerIdTeamId ?? undefined,
  });
  const entitlementsPath = resolve(desktopRoot, "build/entitlements.mac.plist");
  let result: AssembleLocalMacAppResult;
  try {
    const signed = signMacAppBundle(appPath, {
      resolved: resolvedSigning,
      entitlementsPath,
    });
    console.log(
      `[bundle-computer] packaged ${appPath} (codesign=${signed.label}${signed.signedMode === "signed" ? ` [${signed.identity}]` : ""}${signed.designatedRequirement ? `; DR=${signed.designatedRequirement}` : ""})`,
    );
    if (signed.signedMode === "ad-hoc") {
      console.log(
        `[bundle-computer] note: ad-hoc signing changes CDHash on each rebuild (macOS TCC & Keychain will re-prompt); run \`pnpm --filter @ramulus/desktop setup:mac-cert\` to create a trusted "${DEFAULT_LOCAL_MAC_SIGNING_IDENTITY}" certificate, or set APPLE_SIGNING_IDENTITY.`,
      );
    } else if (
      installedSigning?.designatedRequirement &&
      signed.designatedRequirement &&
      installedSigning.designatedRequirement !== signed.designatedRequirement
    ) {
      console.warn(
        `[bundle-computer] Local signing differs from ${installedAppPath}. macOS may request permission when switching builds. Use a consistent signing identity for both when possible.`,
      );
    }
    result = {
      appPath,
      signedMode: signed.signedMode,
      signingIdentity: signed.identity,
      signingLabel: signed.label,
      designatedRequirement: signed.designatedRequirement,
    };
  } catch (err) {
    console.warn(`[bundle-computer] codesign skipped/failed: ${(err as Error).message}`);
    result = { appPath, signedMode: "unsigned" };
  }

  // Post-signing smoke check: confirm every staged runtime executes cleanly after codesign.
  const voiceDir = join(resourcesDir, "host", "node_modules", `sherpa-onnx-darwin-${process.arch}`);
  if (existsSync(voiceDir)) {
    execFileSync(
      join(contentsDir, "MacOS", "Ramulus"),
      [
        "--input-type=commonjs",
        "-e",
        "if (typeof require(process.argv[1]).createOfflineRecognizer !== 'function') process.exit(1)",
        join(voiceDir, "sherpa-onnx.node"),
      ],
      { env: { ELECTRON_RUN_AS_NODE: "1" }, timeout: 30000 },
    );
  }
  const stagedManifestPath = join(resourcesDir, "runtimes", "manifest.json");
  if (existsSync(stagedManifestPath)) {
    const stagedManifest = JSON.parse(readFileSync(stagedManifestPath, "utf8")) as StagedRuntimesManifest;
    for (const [id, entry] of Object.entries(stagedManifest.runtimes)) {
      const binPath = join(resourcesDir, "runtimes", entry.file);
      if (!probeRuntimeVersion(binPath, "darwin")) {
        throw new Error(`Packaged runtime "${id}" failed post-codesign --version smoke check: ${binPath}`);
      }
    }
  }

  return result;
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  const staged = stageComputerBinary({ skipCargo: args.has("--skip-cargo") });
  if (args.has("--package-local")) {
    const res = assembleLocalMacApp(staged, { skipBuild: args.has("--skip-build") });
    console.log(
      `[bundle-computer] local bundle ready at ${res.appPath} (signing: ${res.signedMode}; not Apple-notarized)`,
    );
  }
}
