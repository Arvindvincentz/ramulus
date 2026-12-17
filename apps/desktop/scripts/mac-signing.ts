// macOS local code-signing helpers for Ramulus Desktop:
// - Discovers a stable locally trusted "Ramulus Local" Code Signing certificate so
//   macOS TCC (Accessibility, Screen Recording, Local Network, Mic/Camera) and Keychain
//   ACLs ("Ramulus Safe Storage") stay bound across local rebuilds instead of breaking
//   every time ad-hoc CDHash changes.
// - Provides an idempotent setup command (`pnpm --filter @ramulus/desktop setup:mac-cert`)
//   using macOS built-in `/usr/bin/openssl` and `/usr/bin/security`.
// - Signs all nested Mach-O binaries, frameworks, and helper apps inside-out before
//   sealing the outer `.app` bundle and verifying with `codesign --verify --deep --strict`.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export const DEFAULT_LOCAL_MAC_SIGNING_IDENTITY = "Ramulus Local";
export const COMPUTER_BINARY_IDENTIFIER = "dev.ramulus.computer";

const DEVELOPER_ID_APP_PREFIX = "Developer ID Application:";
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;

export function isDeveloperIdIdentityLabel(label: string): boolean {
  return label.startsWith(DEVELOPER_ID_APP_PREFIX);
}

export function parseDeveloperIdTeamId(label: string): string | null {
  if (!isDeveloperIdIdentityLabel(label)) return null;
  const match = /\(([A-Z0-9]{10})\)\s*$/.exec(label.trim());
  return match?.[1] ?? null;
}

export function extractDeveloperIdTeamFromRequirement(designatedRequirement: string | null): string | null {
  if (!designatedRequirement) return null;
  if (!designatedRequirement.includes("anchor apple generic")) return null;
  const match = /certificate leaf\[subject\.OU\]\s*=\s*"?([A-Z0-9]{10})"?/.exec(designatedRequirement);
  return match?.[1] ?? null;
}

export function inspectBundleSigningRequirement(
  appPath: string,
  options: { platform?: NodeJS.Platform; execCapture?: ExecCapture } = {},
): { designatedRequirement: string | null; developerIdTeamId: string | null } | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" || !existsSync(appPath)) return null;
  const execCapture = options.execCapture ?? defaultExecCapture;
  try {
    const out = execCapture("codesign", ["-d", "-r", "-", appPath]);
    const designatedRequirement = parseDesignatedRequirement(out);
    return {
      designatedRequirement,
      developerIdTeamId: extractDeveloperIdTeamFromRequirement(designatedRequirement),
    };
  } catch {
    return null;
  }
}

export interface MacSigningIdentity {
  sha1: string;
  name: string;
}

export interface ResolvedMacSigningIdentity {
  /** Value passed to `codesign --sign` (40-hex SHA-1, explicit identity string, or "-"). */
  identity: string;
  /** Human-readable label for logs and status output. */
  label: string;
  mode: "signed" | "ad-hoc";
  source: "env" | "keychain" | "ad-hoc";
}

export type ExecCapture = (cmd: string, args: readonly string[]) => string;
export type ExecRun = (cmd: string, args: readonly string[]) => void;

function defaultExecCapture(cmd: string, args: readonly string[]): string {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function defaultExecRun(cmd: string, args: readonly string[]): void {
  execFileSync(cmd, args, { stdio: "inherit" });
}

/**
 * Parses `/usr/bin/security find-identity [-v] -p codesigning` output.
 * Lines with a trailing `(CSSMERR_...)` error token are excluded so only usable
 * trusted identities are returned.
 */
export function parseSecurityIdentities(output: string): MacSigningIdentity[] {
  const identities: MacSigningIdentity[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?\s*$/.exec(line);
    if (!match) continue;
    const sha1 = match[1]?.toUpperCase();
    const name = match[2];
    const errorTag = match[3];
    if (!sha1 || !name || errorTag) continue;
    if (seen.has(sha1)) continue;
    seen.add(sha1);
    identities.push({ sha1, name });
  }
  return identities;
}

export function listValidMacSigningIdentities(
  options: { platform?: NodeJS.Platform; execCapture?: ExecCapture } = {},
): MacSigningIdentity[] {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return [];
  const execCapture = options.execCapture ?? defaultExecCapture;
  try {
    const out = execCapture("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]);
    return parseSecurityIdentities(out);
  } catch {
    return [];
  }
}

export interface ResolveMacSigningIdentityOptions {
  env?: NodeJS.ProcessEnv | undefined;
  platform?: NodeJS.Platform | undefined;
  preferredName?: string | undefined;
  /** Existing local build in the same output directory, before replacement. */
  previousRequirement?: string | null | undefined;
  /**
   * Optional Apple Developer Team ID (e.g. detected from an installed `/Applications/Ramulus.app`).
   * When a matching valid `Developer ID Application: … (<TEAM_ID>)` certificate exists in the
   * keychain, prefer it over self-signed `"Ramulus Local"` so local builds keep the exact same
   * macOS TCC Designated Requirement (`csreq`) as official releases.
   */
  matchingTeamId?: string | null | undefined;
  identities?: readonly MacSigningIdentity[] | undefined;
  execCapture?: ExecCapture | undefined;
}

export function resolveMacSigningIdentity(options: ResolveMacSigningIdentityOptions = {}): ResolvedMacSigningIdentity {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { identity: "-", label: "ad-hoc", mode: "ad-hoc", source: "ad-hoc" };
  }
  const env = options.env ?? process.env;
  const preferredName = options.preferredName?.trim() || DEFAULT_LOCAL_MAC_SIGNING_IDENTITY;
  const loadIdentities = (): readonly MacSigningIdentity[] =>
    options.identities ??
    listValidMacSigningIdentities({ platform, ...(options.execCapture ? { execCapture: options.execCapture } : {}) });

  const explicit = env.APPLE_SIGNING_IDENTITY?.trim() || env.CSC_NAME?.trim() || "";
  if (explicit) {
    if (explicit === "-") {
      return { identity: "-", label: "ad-hoc", mode: "ad-hoc", source: "env" };
    }
    const identities = loadIdentities();
    const upper = explicit.toUpperCase();
    const bySha = identities.find((id) => id.sha1 === upper);
    if (bySha) {
      return { identity: bySha.sha1, label: bySha.name, mode: "signed", source: "env" };
    }
    const byName = identities.filter((id) => id.name === explicit);
    if (byName.length === 1 && byName[0]) {
      return { identity: byName[0].sha1, label: byName[0].name, mode: "signed", source: "env" };
    }
    return { identity: explicit, label: explicit, mode: "signed", source: "env" };
  }

  const identities = loadIdentities();
  const envTeamId = env.APPLE_TEAM_ID?.trim().toUpperCase() || "";
  // Installing a release must not change the identity of a previously
  // authorized local preview. Only reuse our own trusted local certificate.
  // Explicit signing options always win, including an explicit team.
  if (!TEAM_ID_RE.test(envTeamId) && options.previousRequirement) {
    const previousLocal = /^identifier "dev\.ramulus\.desktop" and certificate leaf = H"([a-f0-9]{40})"$/i
      .exec(options.previousRequirement)?.[1]
      ?.toUpperCase();
    const prior = identities.find((id) => id.name === preferredName && id.sha1 === previousLocal);
    if (prior) return { identity: prior.sha1, label: prior.name, mode: "signed", source: "keychain" };
  }
  const matchedTeamId = options.matchingTeamId?.trim().toUpperCase() || "";
  const targetTeamId = TEAM_ID_RE.test(envTeamId) ? envTeamId : TEAM_ID_RE.test(matchedTeamId) ? matchedTeamId : "";
  if (targetTeamId) {
    const devId = identities.find((id) => parseDeveloperIdTeamId(id.name) === targetTeamId);
    if (devId) {
      return {
        identity: devId.sha1,
        label: devId.name,
        mode: "signed",
        source: TEAM_ID_RE.test(envTeamId) ? "env" : "keychain",
      };
    }
  }

  const preferred = identities.find((id) => id.name === preferredName);
  if (preferred) {
    return { identity: preferred.sha1, label: preferred.name, mode: "signed", source: "keychain" };
  }

  return { identity: "-", label: "ad-hoc", mode: "ad-hoc", source: "ad-hoc" };
}

/**
 * Checks whether `filePath` is a regular Mach-O (thin or universal/fat) binary
 * without following symlinks. Distinguishes universal Mach-O (`0xcafebabe` with
 * small `nfat_arch` count) from Java `.class` files (`0xcafebabe` with class version >= 45).
 */
export function isMachOBinary(filePath: string): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size < 8) return false;

  const header = Buffer.alloc(8);
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, header, 0, 8, 0);
    if (bytesRead < 8) return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  const magicBE = header.readUInt32BE(0);
  if (
    magicBE === 0xfeedface || // MH_MAGIC (32-bit BE)
    magicBE === 0xcefaedfe || // MH_CIGAM (32-bit LE)
    magicBE === 0xfeedfacf || // MH_MAGIC_64 (64-bit BE)
    magicBE === 0xcffaedfe || // MH_CIGAM_64 (64-bit LE)
    magicBE === 0xcafebabf || // FAT_MAGIC_64
    magicBE === 0xbfbafeca // FAT_CIGAM_64
  ) {
    return true;
  }
  if (magicBE === 0xcafebabe) {
    // Universal Mach-O header has big-endian nfat_arch at offset 4 (typically 1..16).
    // Java class files have minor_version(u16) + major_version(u16 >= 45) at offset 4.
    const nfatArch = header.readUInt32BE(4);
    return nfatArch >= 1 && nfatArch <= 20;
  }
  if (magicBE === 0xbebafeca) {
    const nfatArch = header.readUInt32LE(4);
    return nfatArch >= 1 && nfatArch <= 20;
  }
  return false;
}

export function findMachOBinaries(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".DS_Store" || entry === "_CodeSignature") continue;
      const fullPath = join(dir, entry);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile() && isMachOBinary(fullPath)) {
        results.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return results.sort();
}

export interface SignMacAppBundleOptions {
  resolved?: ResolvedMacSigningIdentity | undefined;
  entitlementsPath?: string | undefined;
  computerIdentifier?: string | undefined;
  /** Enable macOS Hardened Runtime (`--options runtime`). Defaults to true for Developer ID certs. */
  hardenedRuntime?: boolean | undefined;
  verify?: boolean | undefined;
  execRun?: ExecRun | undefined;
  execCapture?: ExecCapture | undefined;
}

export interface SignMacAppBundleResult {
  signedMode: "signed" | "ad-hoc";
  identity: string;
  label: string;
  source: "env" | "keychain" | "ad-hoc";
  designatedRequirement: string | null;
  signedTargets: string[];
}

export function parseDesignatedRequirement(output: string): string | null {
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(?:#\s*)?designated\s*=>\s*(.+?)\s*$/.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function signTarget(
  execRun: ExecRun,
  targetPath: string,
  identity: string,
  options: { identifier?: string; entitlementsPath?: string; hardenedRuntime?: boolean } = {},
): void {
  const args = ["--force", "--sign", identity];
  if (options.hardenedRuntime) {
    args.push("--options", "runtime");
  }
  if (options.identifier) {
    args.push("--identifier", options.identifier);
  }
  if (options.entitlementsPath && existsSync(options.entitlementsPath)) {
    args.push("--entitlements", options.entitlementsPath);
  }
  args.push(targetPath);
  execRun("codesign", args);
}

/**
 * Signs a macOS `.app` bundle inside-out so every nested Mach-O binary, framework,
 * helper app, and the outer bundle share the exact same signing identity without
 * relying on deprecated `--deep`.
 */
export function signMacAppBundle(appPath: string, options: SignMacAppBundleOptions = {}): SignMacAppBundleResult {
  const execRun = options.execRun ?? defaultExecRun;
  const execCapture = options.execCapture ?? defaultExecCapture;
  const resolved = options.resolved ?? resolveMacSigningIdentity({ execCapture });
  const hardenedRuntime = options.hardenedRuntime ?? isDeveloperIdIdentityLabel(resolved.label);
  const entitlementsPath =
    options.entitlementsPath && existsSync(options.entitlementsPath) ? options.entitlementsPath : undefined;
  const computerIdentifier = options.computerIdentifier ?? COMPUTER_BINARY_IDENTIFIER;
  const signedTargets: string[] = [];

  const contentsDir = join(appPath, "Contents");
  const resourcesDir = join(contentsDir, "Resources");
  const frameworksDir = join(contentsDir, "Frameworks");

  // 1. Embedded Ramulus Computer daemon & native macOS permission guide (stable explicit identifiers).
  const computerBin = join(resourcesDir, "bin", "ramulus-computer");
  if (existsSync(computerBin)) {
    signTarget(execRun, computerBin, resolved.identity, {
      identifier: computerIdentifier,
      ...(hardenedRuntime ? { hardenedRuntime: true, ...(entitlementsPath ? { entitlementsPath } : {}) } : {}),
    });
    signedTargets.push(computerBin);
  }
  const permissionGuideBin = join(resourcesDir, "bin", "ramulus-permission-guide");
  if (existsSync(permissionGuideBin)) {
    signTarget(execRun, permissionGuideBin, resolved.identity, {
      identifier: "dev.ramulus.desktop.permission-guide",
    });
    signedTargets.push(permissionGuideBin);
  }

  // 2. Staged managed runtime Mach-O binaries (uv, uvx, rg; skips #! shell shims).
  for (const binPath of findMachOBinaries(join(resourcesDir, "runtimes", "bin"))) {
    signTarget(execRun, binPath, resolved.identity, hardenedRuntime ? { hardenedRuntime: true } : {});
    signedTargets.push(binPath);
  }

  // 3. Bundled Host native Node addons & helpers (better-sqlite3, node-pty, spawn-helper).
  for (const nativePath of findMachOBinaries(join(resourcesDir, "host", "node_modules"))) {
    signTarget(execRun, nativePath, resolved.identity, hardenedRuntime ? { hardenedRuntime: true } : {});
    signedTargets.push(nativePath);
  }

  // 4. Nested Frameworks inside-out (dylibs / inner helpers first, then framework bundle).
  if (existsSync(frameworksDir)) {
    const entries = readdirSync(frameworksDir).sort();
    for (const entry of entries) {
      if (!entry.endsWith(".framework")) continue;
      const frameworkPath = join(frameworksDir, entry);
      const frameworkName = basename(entry, ".framework");
      const innerMachOs = findMachOBinaries(frameworkPath);
      for (const inner of innerMachOs) {
        // The framework's main Mach-O executable is signed when signing the `.framework` bundle.
        if (basename(inner) === frameworkName) continue;
        signTarget(execRun, inner, resolved.identity, hardenedRuntime ? { hardenedRuntime: true } : {});
        signedTargets.push(inner);
      }
      signTarget(execRun, frameworkPath, resolved.identity, hardenedRuntime ? { hardenedRuntime: true } : {});
      signedTargets.push(frameworkPath);
    }

    // 5. Nested Electron Helper *.app bundles.
    for (const entry of entries) {
      if (!entry.endsWith(".app")) continue;
      const helperAppPath = join(frameworksDir, entry);
      signTarget(execRun, helperAppPath, resolved.identity, {
        ...(hardenedRuntime ? { hardenedRuntime: true } : {}),
        ...(entitlementsPath ? { entitlementsPath } : {}),
      });
      signedTargets.push(helperAppPath);
    }
  }

  // 6. Outer `.app` bundle (no `--deep` so inner identifiers and signatures stay intact).
  signTarget(execRun, appPath, resolved.identity, {
    ...(hardenedRuntime ? { hardenedRuntime: true } : {}),
    ...(entitlementsPath ? { entitlementsPath } : {}),
  });
  signedTargets.push(appPath);

  if (options.verify !== false) {
    execRun("codesign", ["--verify", "--deep", "--strict", appPath]);
  }

  let designatedRequirement: string | null = null;
  try {
    // `codesign -d -r -` writes the requirement to stdout and metadata to stderr.
    const reqOut = execCapture("codesign", ["-d", "-r", "-", appPath]);
    designatedRequirement = parseDesignatedRequirement(reqOut);
  } catch {
    designatedRequirement = null;
  }

  return {
    signedMode: resolved.mode,
    identity: resolved.identity,
    label: resolved.label,
    source: resolved.source,
    designatedRequirement,
    signedTargets,
  };
}

function parseDefaultKeychainPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unquoted = trimmed.replace(/^"(.*)"$/u, "$1").trim();
  return unquoted.length > 0 ? unquoted : null;
}

export interface EnsureLocalMacSigningCertOptions {
  commonName?: string | undefined;
  validityDays?: number | undefined;
  tempRoot?: string | undefined;
  execCapture?: ExecCapture | undefined;
  execRun?: ExecRun | undefined;
}

export interface EnsureLocalMacSigningCertResult {
  sha1: string;
  name: string;
  created: boolean;
  trusted: boolean;
}

function hasUntrustedIdentity(commonName: string, execCapture: ExecCapture): boolean {
  try {
    const raw = execCapture("/usr/bin/security", ["find-identity", "-p", "codesigning"]);
    const escaped = commonName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`"${escaped}"`, "u").test(raw);
  } catch {
    return false;
  }
}

/**
 * Ensures a locally trusted self-signed macOS Code Signing certificate (`Ramulus Local`)
 * exists in the user's default login keychain. Uses `/usr/bin/openssl` (macOS LibreSSL)
 * for PKCS#12 compatibility with `/usr/bin/security import`, grants `/usr/bin/codesign`
 * non-interactive key access (`-T /usr/bin/codesign`), and trusts the cert for Code Signing
 * in user trust settings (macOS will prompt once for Touch ID / login password).
 */
export function ensureLocalMacSigningCert(
  options: EnsureLocalMacSigningCertOptions = {},
): EnsureLocalMacSigningCertResult {
  if (process.platform !== "darwin") {
    throw new Error("Local macOS code-signing certificate setup is supported only on macOS (darwin).");
  }
  const commonName = options.commonName?.trim() || DEFAULT_LOCAL_MAC_SIGNING_IDENTITY;
  const validityDays = options.validityDays ?? 3650;
  const execCapture = options.execCapture ?? defaultExecCapture;
  const execRun = options.execRun ?? defaultExecRun;

  const existingValid = listValidMacSigningIdentities({ execCapture }).find((id) => id.name === commonName);
  if (existingValid) {
    return { sha1: existingValid.sha1, name: existingValid.name, created: false, trusted: true };
  }

  const keychainPath = parseDefaultKeychainPath(execCapture("/usr/bin/security", ["default-keychain"]));
  if (!keychainPath || !existsSync(keychainPath)) {
    throw new Error("Could not locate default macOS login keychain.");
  }

  const workDir = mkdtempSync(join(options.tempRoot ? resolve(options.tempRoot) : tmpdir(), "ramulus-mac-cert-"));
  chmodSync(workDir, 0o700);
  try {
    const certPath = join(workDir, "cert.pem");
    let created = false;

    if (hasUntrustedIdentity(commonName, execCapture)) {
      // Certificate + private key already exist in keychain; export public cert only and trust it.
      const existingPem = execCapture("/usr/bin/security", ["find-certificate", "-c", commonName, "-p", keychainPath]);
      writeFileSync(certPath, existingPem, { mode: 0o600 });
    } else {
      const confPath = join(workDir, "openssl.cnf");
      const keyPath = join(workDir, "key.pem");
      const p12Path = join(workDir, "identity.p12");
      const passphrase = randomBytes(24).toString("hex");

      const opensslConf = [
        "[req]",
        "distinguished_name = dn",
        "x509_extensions = v3_codesign",
        "prompt = no",
        "",
        "[dn]",
        `CN = ${commonName}`,
        "",
        "[v3_codesign]",
        "basicConstraints = critical, CA:FALSE",
        "keyUsage = critical, digitalSignature",
        "extendedKeyUsage = critical, codeSigning",
        "subjectKeyIdentifier = hash",
        "",
      ].join("\n");
      writeFileSync(confPath, opensslConf, { mode: 0o600 });

      execCapture("/usr/bin/openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-sha256",
        "-days",
        String(validityDays),
        "-config",
        confPath,
        "-keyout",
        keyPath,
        "-out",
        certPath,
      ]);

      execCapture("/usr/bin/openssl", [
        "pkcs12",
        "-export",
        "-inkey",
        keyPath,
        "-in",
        certPath,
        "-name",
        commonName,
        "-passout",
        `pass:${passphrase}`,
        "-out",
        p12Path,
      ]);

      execCapture("/usr/bin/security", [
        "import",
        p12Path,
        "-k",
        keychainPath,
        "-P",
        passphrase,
        "-f",
        "pkcs12",
        "-T",
        "/usr/bin/codesign",
        "-T",
        "/usr/bin/security",
      ]);
      created = true;
    }

    console.log(
      `[mac-signing] Trusting "${commonName}" for Code Signing in macOS user trust settings (approve the macOS Touch ID / password prompt if shown)...`,
    );
    execRun("/usr/bin/security", ["add-trusted-cert", "-r", "trustRoot", "-p", "codeSign", certPath]);

    const verified = listValidMacSigningIdentities({ execCapture }).find((id) => id.name === commonName);
    if (!verified) {
      throw new Error(
        `Certificate "${commonName}" was imported, but is still not reported as valid for codesigning by \`security find-identity -v -p codesigning\`.`,
      );
    }
    return { sha1: verified.sha1, name: verified.name, created, trusted: true };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  if (args.has("--setup")) {
    const result = ensureLocalMacSigningCert();
    console.log(
      `[mac-signing] ${result.created ? "created and trusted" : "verified existing"} "${result.name}" (${result.sha1})`,
    );
  } else if (args.has("--resolve")) {
    const resolved = resolveMacSigningIdentity();
    console.log(JSON.stringify(resolved, null, 2));
  } else {
    console.log("Usage: node scripts/mac-signing.ts [--setup | --resolve]");
  }
}
