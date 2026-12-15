import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";

import { distributionNotices, toolVersions } from "../../../scripts/distribution-notices.mjs";

const NODE_BUILTIN_SET = new Set(
  builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])),
);

const STATIC_IMPORT_RE =
  /(?:^|[;\n])\s*(?:import\s*["']([^"'\n]+)["']|(?:import|export)\s*(?:\*\s*as\s+[$\w]+|\{[^}]*\})\s*from\s*["']([^"'\n]+)["']|import\s+[$\w]+(?:\s*,\s*(?:\*\s*as\s+[$\w]+|\{[^}]*\}))?\s*from\s*["']([^"'\n]+)["'])|(?<![.$\w])require\s*\(\s*["']([^"'\n]+)["']\s*\)/g;

/**
 * Scans a compiled JS file or directory tree (`.js`, `.mjs`, `.cjs`) and throws if any
 * static ESM `import`/`export ... from` or CommonJS `require(...)` references a bare package
 * outside Node built-ins and `allowedExternals`.
 */
export function verifySelfContainedJsBundle(targetPath, options = {}) {
  const root = resolve(targetPath);
  if (!existsSync(root)) return;
  const label = options.label ?? root;
  const allowed = new Set(options.allowedExternals ?? []);
  const violations = [];

  const scanFile = (filePath) => {
    const source = readFileSync(filePath, "utf8");
    const imports = source.matchAll(STATIC_IMPORT_RE);
    // Electron also loads bundled chunks (including the updater) on demand.
    const dynamic = options.checkDynamicImports ? source.matchAll(/(?<![.$\w])import\s*\(\s*["']([^"'\n]+)["']/g) : [];
    for (const match of [...imports, ...dynamic]) {
      const spec = match[1] || match[2] || match[3] || match[4];
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || NODE_BUILTIN_SET.has(spec) || allowed.has(spec)) {
        continue;
      }
      violations.push(`${filePath}: unbundled external import "${spec}"`);
    }
  };

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(full);
        continue;
      }
      if (!/\.(?:js|mjs|cjs)$/i.test(entry.name)) continue;
      scanFile(full);
    }
  };

  const st = statSync(root);
  if (st.isDirectory()) {
    walk(root);
  } else if (st.isFile()) {
    scanFile(root);
  }

  if (violations.length > 0) {
    const hint = options.hint ? ` (${options.hint})` : "";
    throw new Error(`${label} contains unbundled external imports${hint}:\n  - ${violations.join("\n  - ")}`);
  }
}

/**
 * Verifies compiled Electron main/preload bundles do not leave unbundled bare package imports,
 * because packaged `.app` / `.asar` bundles do not ship `node_modules/`.
 */
export function verifySelfContainedElectronEntries(appOutRoot) {
  const dirs = ["main", "preload"].map((sub) => join(appOutRoot, sub)).filter((dir) => existsSync(dir));
  for (const dir of dirs) {
    verifySelfContainedJsBundle(dir, {
      label: "Packaged Electron main/preload bundle",
      allowedExternals: ["electron"],
      checkDynamicImports: true,
      hint: "bundle all runtime dependencies in apps/desktop/electron.vite.config.ts",
    });
  }
}

export const RAMULUS_RUNTIME_SHIM_MARKER = "ramulus-managed-runtime-shim";

const NATIVE_ADDONS = [
  ["better-sqlite3", /^(?:better_sqlite3|(?:darwin|linux(?:musl)?|win32)-(?:x64|arm64))\.node$/],
  ["node-pty", /^pty\.node$/],
];

const ELECTRON_BUILDER_ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
};

function mapMachOCpuType(cpuType) {
  if (cpuType === 0x0100000c) return "arm64";
  if (cpuType === 0x01000007) return "x64";
  if (cpuType === 0x00000007) return "ia32";
  return null;
}

function mapElfMachine(machine) {
  if (machine === 0x00b7) return "arm64";
  if (machine === 0x003e) return "x64";
  if (machine === 0x0003) return "ia32";
  return null;
}

function mapPeMachine(machine) {
  if (machine === 0xaa64) return "arm64";
  if (machine === 0x8664) return "x64";
  if (machine === 0x014c) return "ia32";
  return null;
}

function readHeaderSlice(filePath, maxBytes = 4096) {
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return null;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, len, 0);
    return { buf: buf.subarray(0, bytesRead), size: st.size };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Inspects a file header to determine whether it is a genuine native Mach-O, ELF, or PE binary
 * and extracts the CPU architectures it targets.
 */
export function inspectNativeExecutable(filePath) {
  const head = readHeaderSlice(filePath, 4096);
  if (!head || head.buf.length < 4) {
    return { format: "unknown", arches: [] };
  }
  const { buf, size } = head;

  // ELF (\x7fELF)
  if (buf.length >= 20 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const eiData = buf[5];
    const machine = eiData === 2 ? buf.readUInt16BE(18) : buf.readUInt16LE(18);
    const arch = mapElfMachine(machine);
    return { format: "elf", arches: arch ? [arch] : [] };
  }

  // PE (MZ ... PE\0\0)
  if (buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOffset = buf.readUInt32LE(60);
    if (peOffset >= 64 && peOffset + 6 <= size) {
      let peSig = null;
      if (peOffset + 6 <= buf.length) {
        peSig = buf.subarray(peOffset, peOffset + 6);
      } else {
        let fd = null;
        try {
          const tmp = Buffer.alloc(6);
          fd = openSync(filePath, "r");
          if (readSync(fd, tmp, 0, 6, peOffset) === 6) peSig = tmp;
        } catch {
          peSig = null;
        } finally {
          if (fd !== null) {
            try {
              closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
      }
      if (peSig && peSig[0] === 0x50 && peSig[1] === 0x45 && peSig[2] === 0x00 && peSig[3] === 0x00) {
        const arch = mapPeMachine(peSig.readUInt16LE(4));
        return { format: "pe", arches: arch ? [arch] : [] };
      }
    }
    return { format: "unknown", arches: [] };
  }

  // Mach-O (thin 32/64 & universal fat 32/64)
  if (buf.length >= 8) {
    const magicBE = buf.readUInt32BE(0);
    if (magicBE === 0xcffaedfe || magicBE === 0xcefaedfe) {
      const arch = mapMachOCpuType(buf.readUInt32LE(4));
      return { format: "macho", arches: arch ? [arch] : [] };
    }
    if (magicBE === 0xfeedfacf || magicBE === 0xfeedface) {
      const arch = mapMachOCpuType(buf.readUInt32BE(4));
      return { format: "macho", arches: arch ? [arch] : [] };
    }
    if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
      const nfat = buf.readUInt32BE(4);
      if (nfat >= 1 && nfat <= 20) {
        const stride = magicBE === 0xcafebabf ? 32 : 20;
        const arches = new Set();
        for (let i = 0; i < nfat; i += 1) {
          const off = 8 + i * stride;
          if (off + 4 > buf.length) break;
          const arch = mapMachOCpuType(buf.readUInt32BE(off));
          if (arch) arches.add(arch);
        }
        return { format: "macho", arches: [...arches] };
      }
    }
    if (magicBE === 0xbebafeca || magicBE === 0xbfbafeca) {
      const nfat = buf.readUInt32LE(4);
      if (nfat >= 1 && nfat <= 20) {
        const stride = magicBE === 0xbfbafeca ? 32 : 20;
        const arches = new Set();
        for (let i = 0; i < nfat; i += 1) {
          const off = 8 + i * stride;
          if (off + 4 > buf.length) break;
          const arch = mapMachOCpuType(buf.readUInt32LE(off));
          if (arch) arches.add(arch);
        }
        return { format: "macho", arches: [...arches] };
      }
    }
  }

  return { format: "unknown", arches: [] };
}

/**
 * Inspects a small file to detect Ramulus-generated shims, self-forwarding runtime wrappers,
 * or general shell/batch wrapper scripts.
 */
export function detectRuntimeShim(filePath) {
  const head = readHeaderSlice(filePath, 2048);
  if (!head) return { isShim: false, isRamulusShim: false, reason: null };
  if (head.size > 16 * 1024) return { isShim: false, isRamulusShim: false, reason: null };

  const text = head.buf.toString("utf8");
  const normalized = text.replaceAll("\\", "/");
  if (text.includes(RAMULUS_RUNTIME_SHIM_MARKER)) {
    return { isShim: true, isRamulusShim: true, reason: "Ramulus-managed runtime shim script" };
  }
  const looksLikeScript = text.startsWith("#!") || /^@echo off\b/iu.test(text.trimStart());
  if (!looksLikeScript) {
    return { isShim: false, isRamulusShim: false, reason: null };
  }
  if (
    /Contents\/Resources\/runtimes\//u.test(normalized) ||
    /\/\.ramulus[^/\s'"]*\/runtimes\/bin\//u.test(normalized) ||
    /\/runtimes\/bin\/(?:bun|bunx|npx|uv|uvx|rg|git|ffmpeg)(?:['"\s]|$)/u.test(normalized)
  ) {
    return {
      isShim: true,
      isRamulusShim: true,
      reason: "Self-referencing or Ramulus runtime forwarding shim script",
    };
  }
  return {
    isShim: true,
    isRamulusShim: false,
    reason: "Shell or batch wrapper script instead of a standalone native binary",
  };
}

/**
 * True only for the relative uvx helper generated by stageManagedRuntimes.
 */
export function isRelativeBundledAliasShim(filePath) {
  const head = readHeaderSlice(filePath, 2048);
  if (!head || head.size > 4096) return false;
  const text = head.buf.toString("utf8");
  if (/^#!\/bin\/sh\b/u.test(text) && text.includes('"$DIR/') && !text.includes("Contents/Resources/runtimes")) {
    return true;
  }
  if (/^@echo off\b/iu.test(text.trimStart()) && text.includes("%~dp0")) {
    return true;
  }
  return false;
}

/**
 * Validates that `filePath` is a genuine standalone native binary matching `(platform, arch)`,
 * rejecting shell/batch shims (including Ramulus forwarding shims, mise/asdf shims, etc.) and
 * mismatched-platform or mismatched-architecture binaries.
 */
export function validateNativeBinaryForTarget(filePath, platform, arch) {
  const shim = detectRuntimeShim(filePath);
  if (shim.isShim) {
    return { ok: false, reason: shim.reason ?? "Runtime shim script is not a native binary" };
  }
  const info = inspectNativeExecutable(filePath);
  if (platform === "darwin") {
    if (info.format !== "macho") {
      return { ok: false, reason: `Expected macOS Mach-O binary, found ${info.format}` };
    }
    if ((arch === "arm64" || arch === "x64") && info.arches.length > 0 && !info.arches.includes(arch)) {
      return {
        ok: false,
        reason: `Mach-O architecture mismatch: expected ${arch}, found ${info.arches.join(", ")}`,
      };
    }
    return { ok: true, reason: null, info };
  }
  if (platform === "linux") {
    if (info.format !== "elf") {
      return { ok: false, reason: `Expected Linux ELF binary, found ${info.format}` };
    }
    if ((arch === "arm64" || arch === "x64") && info.arches.length > 0 && !info.arches.includes(arch)) {
      return {
        ok: false,
        reason: `ELF architecture mismatch: expected ${arch}, found ${info.arches.join(", ")}`,
      };
    }
    return { ok: true, reason: null, info };
  }
  if (platform === "win32") {
    if (info.format !== "pe") {
      return { ok: false, reason: `Expected Windows PE binary, found ${info.format}` };
    }
    if (arch === "x64" && info.arches.length > 0 && !info.arches.includes("x64")) {
      return {
        ok: false,
        reason: `PE architecture mismatch: expected x64, found ${info.arches.join(", ")}`,
      };
    }
    if (arch === "arm64" && info.arches.length > 0 && !info.arches.includes("arm64") && !info.arches.includes("x64")) {
      return {
        ok: false,
        reason: `PE architecture mismatch: expected arm64 (or x64), found ${info.arches.join(", ")}`,
      };
    }
    return { ok: true, reason: null, info };
  }
  return { ok: true, reason: null, info };
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function assertExecutableBit(filePath, platform, label) {
  if (platform === "win32") return;
  try {
    accessSync(filePath, constants.X_OK);
  } catch {
    throw new Error(`Packaged ${label} is missing executable permissions: ${filePath}`);
  }
}

/**
 * Verifies the integrity of a packaged Desktop `Resources/` directory across both
 * `electron-builder` (`afterPack`) and local macOS `.app` packaging (`package:local`).
 */
export function verifyPackagedResources(resourcesDir, options = {}) {
  const root = resolve(resourcesDir);
  const platform = options.platform ?? process.platform;
  const arch = options.arch && options.arch !== "universal" ? options.arch : undefined;
  const requireComputer = options.requireComputer ?? false;
  const requireRuntimes = options.requireRuntimes ?? false;
  const requireWeb = options.requireWeb ?? false;
  const requireCli = options.requireCli ?? true;
  const requireSupervisor = options.requireSupervisor ?? true;
  const requireBuiltins = options.requireBuiltins ?? true;
  const allowScriptRuntimes = options.allowScriptRuntimes ?? false;

  // 1. Host entry, supervisor, package.json, build-manifest, and native Node addons
  const hostDir = join(root, "host");
  const hostEntry = join(hostDir, "main.mjs");
  const hostStat = statSync(hostEntry, { throwIfNoEntry: false });
  if (!hostStat?.isFile() || hostStat.size === 0) {
    throw new Error(`Packaged Ramulus Host entry is missing or empty at ${hostEntry}`);
  }
  verifySelfContainedJsBundle(hostEntry, {
    label: "Packaged Ramulus Host bundle",
    allowedExternals: NATIVE_ADDONS.map(([name]) => name),
    hint: "only native addons staged in host/node_modules may remain external",
  });
  const supervisorEntry = join(hostDir, "supervisor.mjs");
  const supervisorStat = statSync(supervisorEntry, { throwIfNoEntry: false });
  if (requireSupervisor && (!supervisorStat?.isFile() || supervisorStat.size === 0)) {
    throw new Error(`Packaged Ramulus Host supervisor entry is missing or empty at ${supervisorEntry}`);
  }
  if (supervisorStat?.isFile()) {
    verifySelfContainedJsBundle(supervisorEntry, {
      label: "Packaged Ramulus Host supervisor bundle",
      hint: "Resources/host/supervisor.mjs must be fully self-contained",
    });
  }
  const mcpWorkerEntry = join(hostDir, "mcp-code-worker.mjs");
  if (statSync(mcpWorkerEntry, { throwIfNoEntry: false })?.isFile()) {
    verifySelfContainedJsBundle(mcpWorkerEntry, {
      label: "Packaged MCP code worker bundle",
      hint: "Resources/host/mcp-code-worker.mjs must be fully self-contained",
    });
  }
  const walWorkerEntry = join(hostDir, "wal-checkpoint-worker.mjs");
  const walWorkerStat = statSync(walWorkerEntry, { throwIfNoEntry: false });
  if (!walWorkerStat?.isFile() || walWorkerStat.size === 0) {
    throw new Error(`Packaged Ramulus Host WAL checkpoint worker entry is missing or empty at ${walWorkerEntry}`);
  }
  verifySelfContainedJsBundle(walWorkerEntry, {
    label: "Packaged WAL checkpoint worker bundle",
    allowedExternals: ["better-sqlite3"],
    hint: "the checkpoint worker uses the SQLite addon staged in host/node_modules",
  });
  const ptyHolderEntry = join(hostDir, "pty-holder.mjs");
  const ptyHolderStat = statSync(ptyHolderEntry, { throwIfNoEntry: false });
  if (!ptyHolderStat?.isFile() || ptyHolderStat.size === 0) {
    throw new Error(`Packaged Ramulus Host PTY holder entry is missing or empty at ${ptyHolderEntry}`);
  }
  verifySelfContainedJsBundle(ptyHolderEntry, {
    label: "Packaged PTY holder bundle",
    allowedExternals: ["node-pty"],
    hint: "the PTY holder uses the node-pty addon staged in host/node_modules",
  });
  const agentHolderEntry = join(hostDir, "agent-holder.mjs");
  const agentHolderStat = statSync(agentHolderEntry, { throwIfNoEntry: false });
  if (!agentHolderStat?.isFile() || agentHolderStat.size === 0) {
    throw new Error(`Packaged Ramulus Host Agent holder entry is missing or empty at ${agentHolderEntry}`);
  }
  verifySelfContainedJsBundle(agentHolderEntry, {
    label: "Packaged Agent holder bundle",
    allowedExternals: [],
    hint: "the Agent holder is pure Node and must bundle all internal dependencies",
  });
  if (!statSync(join(hostDir, "package.json"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Packaged Ramulus Host package.json is missing in ${hostDir}`);
  }
  if (!statSync(join(hostDir, "build-manifest.json"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Packaged Ramulus Host build-manifest.json is missing in ${hostDir}`);
  }

  const hostModules = join(hostDir, "node_modules");
  for (const [name, addon] of NATIVE_ADDONS) {
    const moduleDir = join(hostModules, name);
    const manifest = statSync(join(moduleDir, "package.json"), { throwIfNoEntry: false });
    if (!manifest?.isFile()) {
      throw new Error(`Packaged Ramulus Host is missing the ${name} native package in ${hostModules}`);
    }
    const entries = readdirSync(moduleDir, { recursive: true, withFileTypes: true });
    const foundAddon = entries.find((entry) => entry.isFile() && addon.test(entry.name));
    if (!foundAddon) {
      throw new Error(`Packaged Ramulus Host is missing the ${name} native binary in ${moduleDir}`);
    }
    if (name === "node-pty" && platform !== "win32") {
      const spawnHelper = entries.find((entry) => entry.isFile() && entry.name === "spawn-helper");
      if (spawnHelper) {
        const helperDir = spawnHelper.parentPath ?? moduleDir;
        assertExecutableBit(join(helperDir, spawnHelper.name), platform, "node-pty spawn-helper");
      }
    }
  }

  // 1b. Self-contained Electron main/preload bundles when staged under Resources/app/out (local .app bundles)
  const appOutDir = join(root, "app", "out");
  if (existsSync(appOutDir)) {
    verifySelfContainedElectronEntries(appOutDir);
  }

  // 2. Web bundle (when required)
  if (requireWeb && !statSync(join(hostDir, "web", "index.html"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Packaged Host web bundle is missing index.html in ${join(hostDir, "web")}`);
  }

  // 3. CLI bundle (including split chunks under Resources/cli/chunks)
  const cliDir = join(root, "cli");
  const cliEntry = join(cliDir, "main.mjs");
  if (requireCli && !statSync(cliEntry, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Packaged Ramulus CLI entry is missing at ${cliEntry}`);
  }
  if (existsSync(cliDir)) {
    verifySelfContainedJsBundle(cliDir, {
      label: "Packaged Ramulus CLI bundle",
      hint: "Resources/cli/ does not ship node_modules",
    });
  }

  // 4. Unified builtins catalog
  if (
    requireBuiltins &&
    !statSync(join(root, "builtins", "skills", "ramulus-core", "SKILL.md"), { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`Packaged unified builtins catalog is missing ramulus-core skill in ${join(root, "builtins")}`);
  }

  // 5. Embedded ramulus-computer binary
  const computerExe = platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer";
  const computerBin = join(root, "bin", computerExe);
  const computerExists = existsSync(computerBin);
  if (requireComputer && !computerExists) {
    throw new Error(`Packaged ramulus-computer binary is missing at ${computerBin}`);
  }
  if (computerExists) {
    assertExecutableBit(computerBin, platform, computerExe);
    const computerCheck = validateNativeBinaryForTarget(computerBin, platform, arch);
    if (!computerCheck.ok) {
      throw new Error(`Packaged ${computerExe} failed binary validation (${computerBin}): ${computerCheck.reason}`);
    }
  }

  // 6. Bundled managed runtimes integrity (prevents shipping self-looping shims or wrong-arch binaries)
  const runtimesRoot = join(root, "runtimes");
  const manifestPath = join(runtimesRoot, "manifest.json");
  if (!existsSync(manifestPath)) {
    if (requireRuntimes) {
      throw new Error(`Packaged managed runtimes manifest.json is missing at ${manifestPath}`);
    }
    return;
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest || manifest.schemaVersion !== 1 || typeof manifest.runtimes !== "object" || !manifest.runtimes) {
    throw new Error(`Packaged managed runtimes manifest.json is invalid at ${manifestPath}`);
  }
  if (requireRuntimes) {
    const requiredIds = Object.keys(toolVersions);
    const missing = requiredIds.filter((id) => !manifest.runtimes[id]);
    if (missing.length > 0) {
      throw new Error(`Packaged managed runtimes missing required entries: ${missing.join(", ")}`);
    }
  }

  const allowedFiles = platform === "win32" ? ["uv.exe", "uvx.exe", "uvx.cmd", "rg.exe"] : ["uv", "uvx", "rg"];
  const binDir = join(runtimesRoot, "bin");
  for (const name of existsSync(binDir) ? readdirSync(binDir) : []) {
    if (!allowedFiles.includes(name)) throw new Error(`Unreviewed packaged runtime: ${name}`);
  }
  for (const [id, entry] of Object.entries(manifest.runtimes)) {
    if (!Object.hasOwn(toolVersions, id)) throw new Error(`Unreviewed packaged runtime: ${id}`);
    if (!entry || typeof entry.file !== "string" || typeof entry.sha256 !== "string") {
      throw new Error(`Packaged managed runtime entry "${id}" is malformed in ${manifestPath}`);
    }
    const targetPath = join(runtimesRoot, entry.file);
    if (!statSync(targetPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Packaged managed runtime "${id}" is missing binary at ${targetPath}`);
    }
    assertExecutableBit(targetPath, platform, `managed runtime "${id}"`);

    const actualSha = sha256File(targetPath);
    if (actualSha.toLowerCase() !== entry.sha256.toLowerCase()) {
      throw new Error(
        `Packaged managed runtime "${id}" SHA-256 mismatch at ${targetPath}: expected ${entry.sha256}, got ${actualSha}`,
      );
    }

    const shimCheck = detectRuntimeShim(targetPath);
    if (shimCheck.isRamulusShim) {
      throw new Error(
        `Packaged managed runtime "${id}" is a Ramulus forwarding/self-loop shim (${targetPath}): ${shimCheck.reason}`,
      );
    }
    if (!allowScriptRuntimes) {
      const nativeCheck = validateNativeBinaryForTarget(targetPath, platform, arch);
      if (!nativeCheck.ok) {
        throw new Error(
          `Packaged managed runtime "${id}" failed native binary validation (${targetPath}): ${nativeCheck.reason}`,
        );
      }
    }

    const shims = Array.isArray(entry.shims) ? entry.shims : [];
    for (const shimRel of shims) {
      const shimPath = join(runtimesRoot, shimRel);
      if (!statSync(shimPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Packaged managed runtime shim "${shimRel}" is missing at ${shimPath}`);
      }
      assertExecutableBit(shimPath, platform, `runtime shim "${shimRel}"`);
      if (isRelativeBundledAliasShim(shimPath)) continue;
      const aliasShimCheck = detectRuntimeShim(shimPath);
      if (aliasShimCheck.isRamulusShim) {
        throw new Error(
          `Packaged managed runtime alias "${shimRel}" is a Ramulus forwarding/self-loop shim (${shimPath}): ${aliasShimCheck.reason}`,
        );
      }
      if (!allowScriptRuntimes) {
        const aliasNativeCheck = validateNativeBinaryForTarget(shimPath, platform, arch);
        if (!aliasNativeCheck.ok) {
          throw new Error(
            `Packaged managed runtime alias "${shimRel}" failed native binary validation (${shimPath}): ${aliasNativeCheck.reason}`,
          );
        }
      }
    }
  }
}

export function verifyDesktopBuild(out) {
  for (const entry of ["main/index.js", "preload/index.cjs", "renderer/index.html"]) {
    const file = statSync(join(out, entry), { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size) throw new Error(`Missing or empty Desktop entry ${entry}`);
  }
  verifySelfContainedElectronEntries(out);
}

// Returning false tells electron-builder that we handle node_modules ourselves.
// npmRebuild: false alone still collects and archives the workspace dependencies.
export function beforeBuild({ appDir }) {
  verifyDesktopBuild(join(appDir, "out"));
  return false;
}

export default function verifyPackagedHost({ appOutDir, packager, arch }) {
  const resourcesDir = packager.getResourcesDir(appOutDir);
  distributionNotices("desktop", resourcesDir, true);
  distributionNotices("web", join(resourcesDir, "host/web"), true);
  const platform = packager?.platform?.nodeName ?? process.platform;
  const resolvedArch = typeof arch === "number" ? ELECTRON_BUILDER_ARCH_NAMES[arch] : arch;
  verifyPackagedResources(resourcesDir, {
    platform,
    arch: resolvedArch,
    requireComputer: true,
    requireRuntimes: process.env.RAMULUS_REQUIRE_BUNDLED_RUNTIMES === "1",
    requireWeb: true,
    requireCli: true,
    requireBuiltins: true,
  });
}
