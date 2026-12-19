import { execFile, execFileSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildVersion } from "../../../scripts/release-version.mjs";
import { inspectMacArchives, inspectMacArchivesAsync } from "./mac-archives.mjs";

function run(command, args, env = {}) {
  return execFileSync(command, args, { encoding: "utf8", env: { ...process.env, ...env } });
}

function runAsync(command, args, env = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });
}

function developerIdRequirement(teamId) {
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "")) throw new Error("Invalid APPLE_TEAM_ID");
  // Apple TN3127, Developer ID Application.
  return [
    "anchor apple generic",
    "certificate 1[field.1.2.840.113635.100.6.2.6]",
    "certificate leaf[field.1.2.840.113635.100.6.1.13]",
    `certificate leaf[subject.OU] = "${teamId}"`,
  ].join(" and ");
}

export function verifyDmgSignature(dmg, teamId, execute = run) {
  execute("/usr/bin/codesign", ["--verify", "--strict", `-R=${developerIdRequirement(teamId)}`, dmg]);
}

function verifyMac(zip, dmg, teamId, execute, mountRoot, appName, appId) {
  verifyDmgSignature(dmg, teamId, execute);
  execute("/usr/bin/xcrun", ["stapler", "validate", dmg]);
  execute("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", dmg]);
  const requirement = `identifier "${appId}" and ${developerIdRequirement(teamId)}`;
  function verifyApp(app) {
    execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    execute("/usr/bin/codesign", ["--verify", `-R=${requirement}`, app]);
    execute("/usr/bin/xcrun", ["stapler", "validate", app]);
    execute("/usr/bin/syspolicy_check", ["distribution", app]);
  }

  inspectMacArchives(zip, dmg, verifyApp, execute, mountRoot, appName);
}

async function verifyMacAsync(zip, dmg, teamId, execute, mountRoot, appName, appId) {
  await Promise.all([
    execute("/usr/bin/codesign", ["--verify", "--strict", `-R=${developerIdRequirement(teamId)}`, dmg]),
    execute("/usr/bin/xcrun", ["stapler", "validate", dmg]),
    execute("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", dmg]),
  ]);
  const requirement = `identifier "${appId}" and ${developerIdRequirement(teamId)}`;
  async function verifyApp(app) {
    await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    await execute("/usr/bin/codesign", ["--verify", `-R=${requirement}`, app]);
    await execute("/usr/bin/xcrun", ["stapler", "validate", app]);
    await execute("/usr/bin/syspolicy_check", ["distribution", app]);
  }

  await inspectMacArchivesAsync(zip, dmg, verifyApp, execute, mountRoot, appName);
}

function windowsSigner(path, execute) {
  const result = execute("pwsh", ["-NoProfile", "-NonInteractive", "-Command", windowsSignerProbe()], {
    RAMULUS_SIGNATURE_PATH: path,
  });
  return parseWindowsSignerResult(result, path);
}

function windowsSignerProbe() {
  return `
    $ErrorActionPreference = 'Stop'
    $signature = Get-AuthenticodeSignature -LiteralPath $env:RAMULUS_SIGNATURE_PATH
    $certificate = $signature.SignerCertificate
    [pscustomobject]@{
      status = [string]$signature.Status
      type = [string]$signature.SignatureType
      sha256 = if ($certificate) { $certificate.GetCertHashString([System.Security.Cryptography.HashAlgorithmName]::SHA256) }
    } | ConvertTo-Json -Compress
  `;
}

function parseWindowsSignerResult(result, path) {
  const { status, type, sha256 } = JSON.parse(result);
  if (status !== "Valid" || type !== "Authenticode" || !/^[0-9A-F]{64}$/i.test(sha256 ?? "")) {
    throw new Error(`Invalid Authenticode signature on ${path} (${status})`);
  }
  return sha256.toUpperCase();
}

async function windowsSignerAsync(path, execute) {
  const result = await execute("pwsh", ["-NoProfile", "-NonInteractive", "-Command", windowsSignerProbe()], {
    RAMULUS_SIGNATURE_PATH: path,
  });
  return parseWindowsSignerResult(result, path);
}

function releaseArtifact(dir, version, arch, appName, nightly, extension) {
  const matches = readdirSync(dir, { withFileTypes: true }).filter(
    (entry) => !entry.isDirectory() && entry.name.endsWith(extension),
  );
  const name = matches[0]?.name;
  const prefix = nightly ? `Ramulus-Nightly-${version}-` : `Ramulus-${version}-`;
  if (matches.length !== 1 || !name.startsWith(prefix) || !name.endsWith(`-${arch}${extension}`)) {
    throw new Error(`Expected one ${appName} ${version} ${arch} ${extension} in ${dir}`);
  }
  const path = join(dir, name);
  const file = lstatSync(path);
  if (!file.isFile() || !file.size) throw new Error(`Invalid release artifact ${path}`);
  return path;
}

export function verifyReleaseSignatures(
  { dir, version, platform, arch, teamId, winSignerSha256, mountRoot },
  execute = run,
) {
  const nightly = version.includes("-nightly.");
  buildVersion(version);
  const appName = nightly ? "Ramulus Nightly" : "Ramulus";
  const appId = nightly ? "dev.ramulus.desktop.nightly" : "dev.ramulus.desktop";
  const artifact = (extension) => releaseArtifact(dir, version, arch, appName, nightly, extension);
  if (platform === "mac" && (arch === "arm64" || arch === "x64")) {
    verifyMac(artifact(".zip"), artifact(".dmg"), teamId, execute, mountRoot, appName, appId);
  } else if (platform === "win" && arch === "x64") {
    if (!/^[0-9A-F]{64}$/i.test(winSignerSha256 ?? "")) throw new Error("Invalid WIN_SIGNER_SHA256");
    const installer = windowsSigner(artifact(".exe"), execute);
    const app = windowsSigner(join(dir, "win-unpacked", `${appName}.exe`), execute);
    if (installer !== app) throw new Error("Windows installer and application use different signing certificates");
    if (installer !== winSignerSha256.toUpperCase()) throw new Error("Unexpected Windows signing certificate");
  } else {
    throw new Error(`Unexpected signing target ${platform}-${arch}`);
  }
}

export async function verifyReleaseSignaturesAsync(
  { dir, version, platform, arch, teamId, winSignerSha256, mountRoot },
  execute = runAsync,
) {
  const nightly = version.includes("-nightly.");
  buildVersion(version);
  const appName = nightly ? "Ramulus Nightly" : "Ramulus";
  const appId = nightly ? "dev.ramulus.desktop.nightly" : "dev.ramulus.desktop";
  const artifact = (extension) => releaseArtifact(dir, version, arch, appName, nightly, extension);
  if (platform === "mac" && (arch === "arm64" || arch === "x64")) {
    await verifyMacAsync(artifact(".zip"), artifact(".dmg"), teamId, execute, mountRoot, appName, appId);
  } else if (platform === "win" && arch === "x64") {
    if (!/^[0-9A-F]{64}$/i.test(winSignerSha256 ?? "")) throw new Error("Invalid WIN_SIGNER_SHA256");
    const [installer, app] = await Promise.all([
      windowsSignerAsync(artifact(".exe"), execute),
      windowsSignerAsync(join(dir, "win-unpacked", `${appName}.exe`), execute),
    ]);
    if (installer !== app) throw new Error("Windows installer and application use different signing certificates");
    if (installer !== winSignerSha256.toUpperCase()) throw new Error("Unexpected Windows signing certificate");
  } else {
    throw new Error(`Unexpected signing target ${platform}-${arch}`);
  }
}

if (import.meta.main) {
  const [platform, arch] = process.argv.slice(2);
  await verifyReleaseSignaturesAsync({
    dir: resolve(import.meta.dirname, "../dist"),
    version: process.env.RAMULUS_RELEASE_VERSION,
    platform,
    arch,
    teamId: process.env.APPLE_TEAM_ID,
    winSignerSha256: process.env.WIN_SIGNER_SHA256,
  });
  console.log(`Verified ${platform}-${arch} release signatures.`);
}
