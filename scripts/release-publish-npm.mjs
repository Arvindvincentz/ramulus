import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLIC_NPM_PACKAGES, REPOSITORY, sha256File } from "./release-channels.mjs";
import { releaseVersion } from "./release-version.mjs";

const NPM_REGISTRY = "https://registry.npmjs.org/";
const DEFAULT_VERIFY_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_VERIFY_INTERVAL_MS = 15_000;

function parseSums(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line.trim());
    if (match) map.set(match[2], match[1]);
  }
  return map;
}

export function isAlreadyPublishedConflict(output) {
  return /EPUBLISHCONFLICT|cannot publish over the previously published versions/i.test(String(output ?? ""));
}

export async function checkRegistryPackage({
  pkg,
  version,
  distTag,
  registry = NPM_REGISTRY,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const base = registry.replace(/\/$/, "");
  const url = `${base}/${encodeURIComponent(pkg)}?nocache=${now()}`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: "application/json",
        "cache-control": "no-cache",
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return { ok: false, exists: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!response.ok) {
    return { ok: false, exists: false, reason: `HTTP ${response.status}` };
  }
  let doc;
  try {
    doc = await response.json();
  } catch (error) {
    return { ok: false, exists: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const versionMeta = doc?.versions?.[version];
  if (!versionMeta) {
    return { ok: false, exists: false, reason: "version not yet visible" };
  }
  const observedTag = doc?.["dist-tags"]?.[distTag];
  if (observedTag !== version) {
    return { ok: false, exists: true, reason: `dist-tags.${distTag}=${observedTag ?? "unset"}` };
  }
  const attestUrl = versionMeta?.dist?.attestations?.url;
  if (typeof attestUrl !== "string" || !attestUrl.startsWith("https://")) {
    return { ok: false, exists: true, reason: "missing OIDC attestation URL" };
  }
  return { ok: true, exists: true, version, distTag, attestUrl };
}

export async function waitForPublishedPackages({
  packages = PUBLIC_NPM_PACKAGES,
  version,
  distTag,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  intervalMs = DEFAULT_VERIFY_INTERVAL_MS,
  registry = NPM_REGISTRY,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log = console.log,
}) {
  const deadline = now() + timeoutMs;
  const pending = new Set(packages);
  const verified = new Map();
  const lastReasons = new Map();

  while (pending.size > 0) {
    const batch = [...pending];
    const results = await Promise.all(
      batch.map(async (pkg) => ({
        pkg,
        result: await checkRegistryPackage({ pkg, version, distTag, registry, fetchImpl, now }),
      })),
    );
    for (const { pkg, result } of results) {
      if (result.ok) {
        pending.delete(pkg);
        verified.set(pkg, result);
        lastReasons.delete(pkg);
        log(`Verified ${pkg}@${version} on @${distTag} (${result.attestUrl})`);
      } else {
        lastReasons.set(pkg, result.reason);
      }
    }
    if (pending.size === 0) return verified;

    const remainingMs = deadline - now();
    const summary = [...pending].map((pkg) => `${pkg} (${lastReasons.get(pkg) ?? "pending"})`).join(", ");
    if (remainingMs <= 0) {
      throw new Error(
        `Timed out waiting for npm packages to finish async processing for ${version} (@${distTag}): ${summary}`,
      );
    }
    log(`Waiting for npm async processing (${verified.size}/${packages.length} live; pending: ${summary})...`);
    await sleep(Math.min(intervalMs, remainingMs));
  }
  return verified;
}

async function alreadyPublished(pkg, version, distTag) {
  const status = await checkRegistryPackage({ pkg, version, distTag });
  return status.exists;
}

export function verifyTarballManifest(file, expectedName, expectedVersion) {
  const raw = execFileSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" });
  const pkg = JSON.parse(raw);
  if (
    pkg.name !== expectedName ||
    pkg.version !== expectedVersion ||
    pkg.publishConfig?.access !== "public" ||
    pkg.private === true ||
    pkg.scripts
  ) {
    throw new Error(`Invalid npm tarball metadata in ${file}`);
  }
}

function publishTarball(pkg, version, file, channel) {
  const result = spawnSync(
    "npm",
    [
      "publish",
      file,
      "--tag",
      channel,
      "--access",
      "public",
      "--provenance",
      "--ignore-scripts",
      `--registry=${NPM_REGISTRY}`,
    ],
    { encoding: "utf8", timeout: 120_000 },
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status === 0) return;
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (isAlreadyPublishedConflict(combined)) {
    console.log(`Skipping ${pkg}@${version} (already accepted by npm; async verification will confirm visibility)`);
    return;
  }
  throw new Error(
    `npm publish failed for ${pkg}@${version} (exit ${result.status ?? "signal"})${result.error ? `: ${result.error.message}` : ""}`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify");
  const positional = args.filter((arg) => arg !== "--verify");
  const tag = positional[0] || process.env.RELEASE_TAG;
  if (!tag) throw new Error("Missing RELEASE_TAG");
  const version = releaseVersion(tag);
  const channel = version.includes("-beta.") ? "beta" : "latest";

  if (verifyOnly) {
    const requestedPackages = positional.slice(1);
    if (requestedPackages.length > 0) {
      const expected = [...PUBLIC_NPM_PACKAGES].sort();
      const actual = [...new Set(requestedPackages)].sort();
      if (actual.length !== expected.length || actual.some((pkg, idx) => pkg !== expected[idx])) {
        throw new Error(
          `Expected exact public npm package set (${expected.join(", ")}), got: ${requestedPackages.join(", ")}`,
        );
      }
    }
    const timeoutMs = Number(process.env.NPM_VERIFY_TIMEOUT_MS || DEFAULT_VERIFY_TIMEOUT_MS);
    const intervalMs = Number(process.env.NPM_VERIFY_INTERVAL_MS || DEFAULT_VERIFY_INTERVAL_MS);
    await waitForPublishedPackages({ version, distTag: channel, timeoutMs, intervalMs });
    return;
  }

  const repo = process.env.GITHUB_REPOSITORY || REPOSITORY;
  const release = JSON.parse(
    execFileSync("gh", ["api", `repos/${repo}/releases/tags/${tag}`], { encoding: "utf8", timeout: 30_000 }),
  );
  if (release.draft !== false || release.immutable !== true) {
    throw new Error(`Release ${tag} must be published and immutable before npm publication`);
  }

  const workDir = mkdtempSync(join(tmpdir(), "ramulus-npm-publish-"));
  try {
    const launcherFile = `ramulus-ai-${version}.tgz`;
    execFileSync(
      "gh",
      [
        "release",
        "download",
        tag,
        "--repo",
        repo,
        "--dir",
        workDir,
        "--pattern",
        "SHA256SUMS",
        "--pattern",
        launcherFile,
      ],
      { stdio: "inherit", timeout: 120_000 },
    );

    const sums = parseSums(readFileSync(join(workDir, "SHA256SUMS"), "utf8"));
    const launcherPath = join(workDir, launcherFile);
    const expectedLauncherHash = sums.get(launcherFile);
    if (!expectedLauncherHash || sha256File(launcherPath) !== expectedLauncherHash) {
      throw new Error(`SHA-256 mismatch for ${launcherFile}`);
    }

    // Pack the 4 pure-JS developer SDKs directly from the checked-out immutable release tag
    // so GitHub Releases stays clean without redundant SDK tarballs.
    execFileSync(process.execPath, ["scripts/npm/pack.mjs", "developer", "--version", version, "--out", workDir], {
      stdio: "inherit",
      timeout: 120_000,
    });

    for (const pkg of PUBLIC_NPM_PACKAGES) {
      const filename = `${pkg.replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
      const file = join(workDir, filename);
      verifyTarballManifest(file, pkg, version);
      if (await alreadyPublished(pkg, version, channel)) {
        console.log(`Skipping ${pkg}@${version} (already published on npm)`);
        continue;
      }
      console.log(`Publishing ${pkg}@${version} to npm (--tag ${channel}, OIDC provenance)...`);
      publishTarball(pkg, version, file, channel);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
