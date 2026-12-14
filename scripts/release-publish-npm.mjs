import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLIC_NPM_PACKAGES, REPOSITORY, sha256File } from "./release-channels.mjs";
import { releaseVersion } from "./release-version.mjs";

function parseSums(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line.trim());
    if (match) map.set(match[2], match[1]);
  }
  return map;
}

function alreadyPublished(pkg, version) {
  try {
    const out = execFileSync(
      "npm",
      ["view", `${pkg}@${version}`, "version", "--registry=https://registry.npmjs.org/"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      },
    ).trim();
    return out === version;
  } catch {
    return false;
  }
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

async function main() {
  const tag = process.env.RELEASE_TAG || process.argv[2];
  if (!tag) throw new Error("Missing RELEASE_TAG");
  const version = releaseVersion(tag);
  const channel = version.includes("-beta.") ? "beta" : "latest";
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
      if (alreadyPublished(pkg, version)) {
        console.log(`Skipping ${pkg}@${version} (already published on npm)`);
        continue;
      }
      console.log(`Publishing ${pkg}@${version} to npm (--tag ${channel}, OIDC provenance)...`);
      execFileSync(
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
          "--registry=https://registry.npmjs.org/",
        ],
        { stdio: "inherit", timeout: 120_000 },
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
