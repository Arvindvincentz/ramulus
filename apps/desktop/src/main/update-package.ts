import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { desktopRuntimeIdentity, resolveDesktopUpdateTarget as resolveTarget } from "./distribution.ts";

export interface UpdateAsset {
  name: string;
  url: string;
  size: number;
  sha256: string;
  sha512: string;
  signing: "signed" | "unsigned" | "not-applicable";
  kind: "desktop" | "host" | "android" | "metadata";
  target: string;
}

export interface DesktopUpdateTarget {
  platform: NodeJS.Platform;
  arch: string;
  target: string;
  feedSuffix: "-mac" | "" | "-linux";
  installerExtension: ".zip" | ".exe" | ".AppImage";
  signing: "required" | "optional" | "not-applicable";
}

export function resolveDesktopUpdateTarget(
  platform: NodeJS.Platform,
  arch: string,
  glibc = true,
  isArm64Mac = false,
): DesktopUpdateTarget | null {
  const targetArch = platform === "darwin" && isArm64Mac ? "arm64" : arch;
  const target = resolveTarget(platform, targetArch, glibc);
  if (!target) return null;
  if (platform === "darwin") {
    return {
      platform,
      arch: targetArch,
      target,
      feedSuffix: "-mac",
      installerExtension: ".zip",
      signing: "required",
    };
  }
  if (platform === "win32") {
    return {
      platform,
      arch,
      target,
      feedSuffix: "",
      installerExtension: ".exe",
      signing: "optional",
    };
  }
  return {
    platform,
    arch,
    target,
    feedSuffix: "-linux",
    installerExtension: ".AppImage",
    signing: "not-applicable",
  };
}

export function selectDesktopAsset(manifest: { assets: UpdateAsset[] }, target: DesktopUpdateTarget): UpdateAsset {
  const matching = manifest.assets.filter(
    (asset) =>
      asset.kind === "desktop" &&
      asset.target === target.target &&
      asset.url.toLowerCase().endsWith(target.installerExtension.toLowerCase()),
  );
  if (matching.length !== 1)
    throw new Error("Desktop update manifest does not contain exactly one compatible Desktop package");
  const asset = matching[0] as UpdateAsset;
  const validSigning =
    target.signing === "required"
      ? asset.signing === "signed"
      : target.signing === "not-applicable"
        ? asset.signing === "not-applicable"
        : asset.signing === "signed" || asset.signing === "unsigned";
  if (!validSigning) throw new Error("Desktop package has an unexpected signing status");
  return asset;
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
    throw new Error("Windows update cannot downgrade a signed installation to an unsigned package");
  }
  if (update.status === "signed" && !update.thumbprint) {
    throw new Error("Windows update does not have a valid Authenticode signer");
  }
}

export async function verifyDesktopUpdateFile(
  filePath: string,
  asset: UpdateAsset,
  platform: NodeJS.Platform,
  options: {
    appId?: string;
    currentExecutable?: string;
    inspectWindowsSignature?: (path: string) => WindowsCodeSignature;
  } = {},
): Promise<void> {
  const info = await stat(filePath);
  if (!info.isFile() || info.size !== asset.size) throw new Error("Downloaded Desktop update has an unexpected size");
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  for await (const chunk of createReadStream(filePath)) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  if (sha256.digest("hex") !== asset.sha256 || sha512.digest("base64") !== asset.sha512) {
    throw new Error("Downloaded Desktop update failed its SHA-256 or SHA-512 check");
  }
  if (platform === "darwin") {
    await verifyMacUpdateSignature(
      filePath,
      options.appId ?? desktopRuntimeIdentity("nightly").appId,
      options.currentExecutable ?? process.execPath,
    );
  } else if (platform === "win32") {
    const inspect = options.inspectWindowsSignature ?? readWindowsCodeSignature;
    const installed = await inspect(options.currentExecutable ?? process.execPath);
    const update = await inspect(filePath);
    validateWindowsUpdateSignatureTransition(installed, update);
    if (asset.signing !== update.status) {
      throw new Error("Windows package signing status does not match its verified manifest");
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
    "$signature = Get-AuthenticodeSignature -LiteralPath $env:RAMULUS_UPDATE_SIGNATURE_PATH",
    "if ($signature.Status -eq 'NotSigned') { Write-Output 'unsigned'; exit 0 }",
    "if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate) { throw ('Invalid Authenticode signature: ' + $signature.Status) }",
    "Write-Output ('signed:' + $signature.SignerCertificate.Thumbprint)",
  ].join("; ");
  const output = (
    await runSignatureCommand("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      RAMULUS_UPDATE_SIGNATURE_PATH: path,
    })
  ).trim();
  if (output === "unsigned") return { status: "unsigned" };
  const match = /^signed:([a-fA-F0-9]+)$/.exec(output);
  if (!match?.[1]) throw new Error("Could not identify Windows update signer");
  return { status: "signed", thumbprint: match[1].toUpperCase() };
}

async function readMacCodeIdentity(path: string): Promise<{ identifier: string; teamIdentifier: string }> {
  const output = await runSignatureCommand("/usr/bin/codesign", ["-dv", "--verbose=4", path]);
  const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]?.trim();
  const teamIdentifier = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim();
  if (!identifier || !teamIdentifier || teamIdentifier === "not set") {
    throw new Error("Desktop update does not have a Developer ID signature");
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
    throw new Error("Installed app identity does not match the update channel");
  const scratch = await mkdtemp(join(tmpdir(), "ramulus-update-signature-"));
  try {
    await runSignatureCommand("/usr/bin/ditto", ["-x", "-k", filePath, scratch]);
    const entries = await readdir(scratch, { withFileTypes: true });
    const apps = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
    if (apps.length !== 1 || !apps[0]) throw new Error("Desktop update archive does not contain one app bundle");
    const bundlePath = join(scratch, apps[0].name);
    await runSignatureCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", bundlePath]);
    const update = await readMacCodeIdentity(bundlePath);
    if (update.identifier !== expectedAppId || update.teamIdentifier !== installed.teamIdentifier) {
      throw new Error("Desktop update signer or application identity does not match the installed app");
    }
  } finally {
    const originalFs = process.getBuiltinModule("original-fs") as typeof import("node:fs") | undefined;
    await (originalFs?.promises.rm ?? rm)(scratch, { recursive: true, force: true });
  }
}
