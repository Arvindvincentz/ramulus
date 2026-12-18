import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isNightlyReleaseVersion, resolveNightlyUpdateTarget as resolveTarget } from "./distribution.ts";

export const NIGHTLY_DESKTOP_APP_ID = "dev.ramulus.desktop.nightly";
export const NIGHTLY_FEED_URL = "https://releases.ramulus.dev/nightly/";

export interface NightlyManifestAsset {
  name: string;
  url: string;
  size: number;
  sha256: string;
  sha512: string;
  signing: "signed" | "unsigned" | "not-applicable";
  kind: "desktop" | "host" | "android" | "metadata";
  target: string;
}

export interface NightlyManifest {
  schema: 1;
  channel: "nightly";
  appId: typeof NIGHTLY_DESKTOP_APP_ID;
  version: string;
  sha: string;
  builtAt: string;
  summary: string;
  regressionRunId: number;
  packagingRunId: number;
  desktopHostProtocol: number;
  assets: NightlyManifestAsset[];
}

export interface NightlyUpdateTarget {
  platform: NodeJS.Platform;
  arch: string;
  target: string;
  feedChannel: "nightly-mac" | "nightly" | "nightly-linux";
  installerExtension: ".zip" | ".exe" | ".AppImage";
  signing: "required" | "optional" | "not-applicable";
}

const VALID_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "android",
  "all",
]);
const VALID_KINDS = new Set<NightlyManifestAsset["kind"]>(["desktop", "host", "android", "metadata"]);
const SAFE_SHA512 = /^[A-Za-z0-9+/]{86}==$/;
const SAFE_SHA256 = /^[a-f0-9]{64}$/;
const FIXED_ASSET_NAMES = new Set([
  "nightly-mac.yml",
  "nightly.yml",
  "nightly-linux.yml",
  "Ramulus-computer-source.tar.gz",
  "THIRD_PARTY_NOTICES.md",
  "LICENSE",
  "provenance.json",
  "ramulus-app-nightly.png",
  "web-assets.json",
  "web.tar",
  "SHA256SUMS",
]);
const DESKTOP_ASSET_SUFFIXES = [
  "mac-arm64.dmg",
  "mac-arm64.zip",
  "mac-x64.dmg",
  "mac-x64.zip",
  "win-x64.exe",
  "linux-x86_64.AppImage",
  "linux-amd64.deb",
  "linux-x86_64.rpm",
  "android.apk",
] as const;
const HOST_ASSET_TARGETS = ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64-gnu", "linux-arm64-gnu"] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Nightly update metadata has an invalid ${name}`);
  return value;
}

function requirePositiveInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new Error(`Nightly update metadata has an invalid ${name}`);
  }
  return Number(value);
}

function parseSha512(value: unknown): string {
  if (typeof value !== "string" || !SAFE_SHA512.test(value) || Buffer.from(value, "base64").length !== 64) {
    throw new Error("Nightly update metadata has an invalid SHA-512 digest");
  }
  return value;
}

function isNightlyAssetName(name: string, version: string): boolean {
  if (FIXED_ASSET_NAMES.has(name)) return true;
  const desktopPrefix = `Ramulus-Nightly-${version}-`;
  for (const suffix of DESKTOP_ASSET_SUFFIXES) {
    const desktopName = `${desktopPrefix}${suffix}`;
    if (name === desktopName) return true;
    if ((suffix.endsWith(".zip") || suffix.endsWith(".exe")) && name === `${desktopName}.blockmap`) return true;
  }
  return HOST_ASSET_TARGETS.some((target) => {
    const hostPrefix = `ramulus-ai-host-${target}-${version}`;
    return name === `${hostPrefix}.tgz` || (target.startsWith("linux-") && name === `${hostPrefix}.tar.gz`);
  });
}

function validateAsset(value: unknown, version: string): NightlyManifestAsset {
  const raw = record(value);
  if (!raw) throw new Error("Nightly update metadata contains an invalid asset");
  const name = requireText(raw.name, "asset name");
  if (!isNightlyAssetName(name, version))
    throw new Error("Nightly update metadata contains an invalid project asset name");
  const urlText = requireText(raw.url, "asset URL");
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new Error("Nightly update metadata contains an invalid asset URL");
  }
  const expectedUrl = new URL(`builds/${version}/${name}`, NIGHTLY_FEED_URL).href;
  if (
    url.protocol !== "https:" ||
    url.origin !== new URL(NIGHTLY_FEED_URL).origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    urlText !== expectedUrl
  ) {
    throw new Error("Nightly update metadata contains a non-immutable or untrusted asset URL");
  }
  if (!Number.isSafeInteger(raw.size) || Number(raw.size) <= 0) {
    throw new Error("Nightly update metadata contains an invalid asset size");
  }
  if (typeof raw.sha256 !== "string" || !SAFE_SHA256.test(raw.sha256)) {
    throw new Error("Nightly update metadata contains an invalid SHA-256 digest");
  }
  const sha512 = parseSha512(raw.sha512);
  if (raw.signing !== "signed" && raw.signing !== "unsigned" && raw.signing !== "not-applicable") {
    throw new Error("Nightly update metadata contains an invalid signing status");
  }
  if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind as NightlyManifestAsset["kind"])) {
    throw new Error("Nightly update metadata contains an invalid asset kind");
  }
  if (typeof raw.target !== "string" || !VALID_TARGETS.has(raw.target)) {
    throw new Error("Nightly update metadata contains an invalid target");
  }
  return {
    name,
    url: url.href,
    size: Number(raw.size),
    sha256: raw.sha256,
    sha512,
    signing: raw.signing,
    kind: raw.kind as NightlyManifestAsset["kind"],
    target: raw.target,
  };
}

export function parseNightlyManifest(value: unknown): NightlyManifest {
  const raw = record(value);
  if (
    !raw ||
    raw.schema !== 1 ||
    raw.channel !== "nightly" ||
    raw.appId !== NIGHTLY_DESKTOP_APP_ID ||
    typeof raw.version !== "string" ||
    !isNightlyReleaseVersion(raw.version)
  ) {
    throw new Error("Nightly update manifest has an invalid channel, identity, or version");
  }
  const sha = raw.sha;
  const builtAt = requireText(raw.builtAt, "build time");
  const summary = requireText(raw.summary, "summary");
  if (
    typeof sha !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
    !builtAt.endsWith("Z") ||
    !Number.isFinite(Date.parse(builtAt)) ||
    /[\r\n]/.test(summary) ||
    !Array.isArray(raw.assets) ||
    raw.assets.length === 0
  ) {
    throw new Error("Nightly update manifest is incomplete or malformed");
  }
  const assets = raw.assets.map((asset) => validateAsset(asset, raw.version as string));
  const uniqueUrls = new Set(assets.map((asset) => asset.url));
  if (uniqueUrls.size !== assets.length) throw new Error("Nightly update manifest contains duplicate asset URLs");
  return {
    schema: 1,
    channel: "nightly",
    appId: NIGHTLY_DESKTOP_APP_ID,
    version: raw.version,
    sha,
    builtAt,
    summary: summary.trim(),
    regressionRunId: requirePositiveInteger(raw.regressionRunId, "regression run ID"),
    packagingRunId: requirePositiveInteger(raw.packagingRunId, "packaging run ID"),
    desktopHostProtocol: requirePositiveInteger(raw.desktopHostProtocol, "Desktop Host protocol"),
    assets,
  };
}

export function resolveNightlyUpdateTarget(
  platform: NodeJS.Platform,
  arch: string,
  glibc = true,
  isArm64Mac = false,
): NightlyUpdateTarget | null {
  const targetArch = platform === "darwin" && isArm64Mac ? "arm64" : arch;
  const target = resolveTarget(platform, targetArch, glibc);
  if (!target) return null;
  if (platform === "darwin") {
    return {
      platform,
      arch: targetArch,
      target,
      feedChannel: "nightly-mac",
      installerExtension: ".zip",
      signing: "required",
    };
  }
  if (platform === "win32") {
    return {
      platform,
      arch,
      target,
      feedChannel: "nightly",
      installerExtension: ".exe",
      signing: "optional",
    };
  }
  return {
    platform,
    arch,
    target,
    feedChannel: "nightly-linux",
    installerExtension: ".AppImage",
    signing: "not-applicable",
  };
}

export function selectNightlyDesktopAsset(
  manifest: NightlyManifest,
  target: NightlyUpdateTarget,
): NightlyManifestAsset {
  const matching = manifest.assets.filter(
    (asset) =>
      asset.kind === "desktop" &&
      asset.target === target.target &&
      asset.url.toLowerCase().endsWith(target.installerExtension.toLowerCase()),
  );
  if (matching.length !== 1)
    throw new Error("Nightly update manifest does not contain exactly one compatible Desktop package");
  const asset = matching[0] as NightlyManifestAsset;
  const validSigning =
    target.signing === "required"
      ? asset.signing === "signed"
      : target.signing === "not-applicable"
        ? asset.signing === "not-applicable"
        : asset.signing === "signed" || asset.signing === "unsigned";
  if (!validSigning) throw new Error("Nightly Desktop package has an unexpected signing status");
  return asset;
}

export function validateNightlyUpdateInfo(
  value: unknown,
  manifest: NightlyManifest,
  target: NightlyUpdateTarget,
): NightlyManifestAsset {
  const raw = record(value);
  if (
    !raw ||
    raw.channel !== "nightly" ||
    raw.appId !== NIGHTLY_DESKTOP_APP_ID ||
    raw.version !== manifest.version ||
    raw.buildSha !== manifest.sha ||
    raw.builtAt !== manifest.builtAt ||
    typeof raw.releaseName !== "string" ||
    !raw.releaseName.trim() ||
    typeof raw.ramulusSummary !== "string" ||
    raw.ramulusSummary !== manifest.summary ||
    (raw.target !== undefined && raw.target !== target.target) ||
    !Array.isArray(raw.files) ||
    raw.files.length === 0
  ) {
    throw new Error("Nightly updater metadata has the wrong channel, app identity, architecture, or version");
  }
  const assetsByUrl = new Map(
    manifest.assets.filter((asset) => asset.kind === "desktop").map((asset) => [asset.url, asset]),
  );
  let selected: NightlyManifestAsset | undefined;
  for (const rawFile of raw.files) {
    const file = record(rawFile);
    if (!file || typeof file.url !== "string")
      throw new Error("Nightly updater metadata contains an invalid file entry");
    const asset = assetsByUrl.get(file.url);
    if (
      !asset ||
      (target.platform === "darwin" ? !asset.target.startsWith("darwin-") : asset.target !== target.target) ||
      file.size !== asset.size ||
      file.sha512 !== asset.sha512
    ) {
      throw new Error("Nightly updater metadata does not match the verified manifest assets");
    }
    if (asset.target === target.target && asset.url.toLowerCase().endsWith(target.installerExtension.toLowerCase())) {
      if (selected) throw new Error("Nightly updater metadata contains duplicate compatible packages");
      selected = asset;
    }
  }
  const requiredAsset = selectNightlyDesktopAsset(manifest, target);
  if (!selected || selected.url !== requiredAsset.url) {
    throw new Error("Nightly updater metadata is missing the compatible Desktop package");
  }
  return selected;
}

export async function fetchNightlyManifest(
  target: NightlyUpdateTarget,
  fetcher: typeof fetch = fetch,
): Promise<NightlyManifest> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("Nightly manifest request timed out")), 10_000);
  timeout.unref?.();
  try {
    const response = await fetcher(new URL("manifest.json", NIGHTLY_FEED_URL), {
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Nightly manifest request failed with HTTP ${response.status}`);
    const manifest = parseNightlyManifest(await response.json());
    selectNightlyDesktopAsset(manifest, target);
    return manifest;
  } finally {
    clearTimeout(timeout);
  }
}

export interface WindowsCodeSignature {
  status: "signed" | "unsigned";
  thumbprint?: string;
}

export function validateWindowsUpdateSignatureTransition(
  installed: WindowsCodeSignature,
  update: WindowsCodeSignature,
): void {
  if (installed.status === "signed" && update.status !== "signed") {
    throw new Error("Nightly Windows update cannot downgrade a signed installation to an unsigned package");
  }
  if (update.status === "signed" && !update.thumbprint) {
    throw new Error("Nightly Windows update does not have a valid Authenticode signer");
  }
}

export async function verifyNightlyUpdateFile(
  filePath: string,
  asset: NightlyManifestAsset,
  platform: NodeJS.Platform,
  options: {
    appId?: string;
    currentExecutable?: string;
    inspectWindowsSignature?: (path: string) => WindowsCodeSignature;
  } = {},
): Promise<void> {
  const info = await stat(filePath);
  if (!info.isFile() || info.size !== asset.size) throw new Error("Downloaded Nightly update has an unexpected size");
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  for await (const chunk of createReadStream(filePath)) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  if (sha256.digest("hex") !== asset.sha256 || sha512.digest("base64") !== asset.sha512) {
    throw new Error("Downloaded Nightly update failed its SHA-256 or SHA-512 check");
  }
  if (platform === "darwin") {
    await verifyMacUpdateSignature(
      filePath,
      options.appId ?? NIGHTLY_DESKTOP_APP_ID,
      options.currentExecutable ?? process.execPath,
    );
  } else if (platform === "win32") {
    const inspect = options.inspectWindowsSignature ?? readWindowsCodeSignature;
    const installed = await inspect(options.currentExecutable ?? process.execPath);
    const update = await inspect(filePath);
    validateWindowsUpdateSignatureTransition(installed, update);
    if (asset.signing !== update.status) {
      throw new Error("Nightly Windows package signing status does not match its verified manifest");
    }
  }
}

const executeSignatureCommand = promisify(execFile);

async function runSignatureCommand(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await executeSignatureCommand(command, args, {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  return `${result.stdout}\n${result.stderr}`;
}

async function readWindowsCodeSignature(path: string): Promise<WindowsCodeSignature> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$signature = Get-AuthenticodeSignature -LiteralPath $env:RAMULUS_NIGHTLY_SIGNATURE_PATH",
    "if ($signature.Status -eq 'NotSigned') { Write-Output 'unsigned'; exit 0 }",
    "if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate) { throw ('Invalid Authenticode signature: ' + $signature.Status) }",
    "Write-Output ('signed:' + $signature.SignerCertificate.Thumbprint)",
  ].join("; ");
  const output = (
    await runSignatureCommand("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      RAMULUS_NIGHTLY_SIGNATURE_PATH: path,
    })
  ).trim();
  if (output === "unsigned") return { status: "unsigned" };
  const match = /^signed:([a-fA-F0-9]+)$/.exec(output);
  if (!match?.[1]) throw new Error("Could not identify Nightly Windows update signer");
  return { status: "signed", thumbprint: match[1].toUpperCase() };
}

async function readMacCodeIdentity(path: string): Promise<{ identifier: string; teamIdentifier: string }> {
  const output = await runSignatureCommand("/usr/bin/codesign", ["-dv", "--verbose=4", path]);
  const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]?.trim();
  const teamIdentifier = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim();
  if (!identifier || !teamIdentifier || teamIdentifier === "not set") {
    throw new Error("Nightly update does not have a Developer ID signature");
  }
  return { identifier, teamIdentifier };
}

async function verifyMacUpdateSignature(
  filePath: string,
  expectedAppId: string,
  currentExecutable: string,
): Promise<void> {
  const installed = await readMacCodeIdentity(currentExecutable);
  if (installed.identifier !== expectedAppId)
    throw new Error("Installed Nightly app identity does not match the update channel");
  const scratch = await mkdtemp(join(tmpdir(), "ramulus-nightly-signature-"));
  try {
    await runSignatureCommand("/usr/bin/ditto", ["-x", "-k", filePath, scratch]);
    const entries = await readdir(scratch, { withFileTypes: true });
    const apps = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
    if (apps.length !== 1 || !apps[0]) throw new Error("Nightly update archive does not contain one app bundle");
    const bundlePath = join(scratch, apps[0].name);
    await runSignatureCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", bundlePath]);
    const update = await readMacCodeIdentity(bundlePath);
    if (update.identifier !== expectedAppId || update.teamIdentifier !== installed.teamIdentifier) {
      throw new Error("Nightly update signer or application identity does not match the installed app");
    }
  } finally {
    const originalFs = process.getBuiltinModule("original-fs") as typeof import("node:fs") | undefined;
    await (originalFs?.promises.rm ?? rm)(scratch, { recursive: true, force: true });
  }
}

export function expectedNightlyFeedMetadataUrl(target: NightlyUpdateTarget): URL {
  return new URL(`${target.feedChannel}.yml`, NIGHTLY_FEED_URL);
}
