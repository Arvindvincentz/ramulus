import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { distributionNotices } from "./distribution-notices.mjs";
import { plan, repository } from "./release-candidate.mjs";
import { releaseVersion } from "./release-version.mjs";

const archive = "Ramulus-web.tar.gz";
const receipt = "ramulus-release.json";
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 120_000 }).trim();
const git = (...args) => run("git", ...args);
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

// Portable directory digest. Include every relative POSIX path and frame each file separately.
export function webDigest(root) {
  const hash = createHash("sha256");
  const names = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((item) => !item.isDirectory())
    .map((item) => {
      if (!item.isFile()) throw new Error("Unexpected link or special file in Web build");
      return relative(root, join(item.parentPath, item.name)).split(sep).join("/");
    });
  for (const name of names.sort()) hash.update(`${JSON.stringify([name, sha(join(root, name))])}\n`);
  return hash.digest("hex");
}

export function checkWeb(root, version) {
  const html = readFileSync(join(root, "index.html"), "utf8");
  const worker = readFileSync(join(root, "sw.js"), "utf8");
  const build = JSON.parse(/^const build = (\{.*\});$/m.exec(worker)?.[1] ?? "null");
  if (
    typeof version !== "string" ||
    !build?.id ||
    !build.assets?.length ||
    !html.includes(`name="ramulus-shell" content="${build.id}"`) ||
    build.release?.version !== version
  ) {
    throw new Error("Web entry, service worker and release version must match");
  }
  for (const path of build.assets) {
    if (!path.startsWith("/assets/") || path.includes("..") || !readFileSync(join(root, path)).length) {
      throw new Error(`Invalid Web asset ${path}`);
    }
  }
  return build.id;
}

function bundle(dir) {
  const version = process.env.RAMULUS_RELEASE_VERSION;
  if (!version) throw new Error("Missing release version");
  const root = resolve("apps/web/dist");
  const build = checkWeb(root, version);
  distributionNotices("web", root, true);
  const revision = git("rev-parse", "HEAD");
  const proposed = process.env.RAMULUS_CANDIDATE_TAG;
  const tag = proposed || (process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : null);
  if (
    tag &&
    (releaseVersion(tag) !== version || (!proposed && git("rev-parse", `refs/tags/${tag}^{commit}`) !== revision))
  ) {
    throw new Error("Checkout does not match the release tag");
  }
  mkdirSync(dir);
  const digest = webDigest(root);
  run("tar", "-czf", join(dir, archive), "-C", root, ".");
  const record = { tag, revision, version, build, digest, archiveSha256: sha(join(dir, archive)) };
  writeFileSync(join(dir, receipt), `${JSON.stringify(record, null, 2)}\n`);
  console.log(record);
}

export function verifyBundle(dir, tag, revision) {
  return verifyContents(dir, tag, revision, releaseVersion(tag));
}

function verifyContents(dir, tag, revision, version) {
  const record = JSON.parse(readFileSync(join(dir, receipt), "utf8"));
  if (record.tag !== tag || record.revision !== revision || record.version !== version) {
    throw new Error("Release receipt does not match the requested tag and source revision");
  }
  const file = join(dir, archive);
  if (sha(file) !== record.archiveSha256) throw new Error("Web archive checksum mismatch");
  const root = join(dir, "web");
  mkdirSync(root);
  run("tar", "-xzf", file, "-C", root);
  if (webDigest(root) !== record.digest || checkWeb(root, version) !== record.build) {
    throw new Error("Extracted Web build does not match the release receipt");
  }
  return record.digest;
}

export function stage(tag, dir) {
  releaseVersion(tag);
  mkdirSync(dir, { mode: 0o700 });
  const source = join(dir, "source");
  run("gh", "release", "download", tag, "--repo", repository, "--dir", dir, "-p", archive, "-p", receipt);
  git("clone", "--quiet", "--depth=1", "--branch", tag, `https://github.com/${repository}.git`, source);
  const revision = git("-C", source, "rev-parse", `refs/tags/${tag}^{commit}`);
  if (git("-C", source, "rev-parse", "HEAD") !== revision) throw new Error("Checkout differs from tag");
  const digest = verifyBundle(dir, tag, revision);
  const values = {
    RAMULUS_SOURCE_DIR: source,
    RAMULUS_CORE_DIR: source,
    RAMULUS_WEB_DIST: join(dir, "web"),
    RAMULUS_WEB_REVISION: revision,
    RAMULUS_WEB_SHA256: digest,
  };
  const env = join(dir, "release.env");
  writeFileSync(
    env,
    Object.entries(values)
      .map(([key, value]) => `export ${key}=${quote(value)}\n`)
      .join(""),
    { flag: "wx" },
  );
  console.log(`Verified ${tag} at ${revision}. No deployment performed.\n. ${quote(env)}`);
  return revision;
}

if (import.meta.main) {
  const [command, arg, dest, ...extra] = process.argv.slice(2);
  try {
    if (command === "bundle" && arg && !dest) bundle(resolve(arg));
    else if (command === "verify" && arg && dest && !extra.length)
      verifyBundle(resolve(dest), arg, git("rev-parse", "HEAD"));
    else if (command === "verify-preview" && ["beta", "stable"].includes(arg) && dest && !extra.length)
      verifyContents(resolve(dest), null, git("rev-parse", "HEAD"), arg === "beta" ? "0.0.0-beta.0" : "0.0.0");
    else if (command === "stage" && arg && dest && !extra.length) stage(arg, resolve(dest));
    else if (["plan", "prepare"].includes(command) && arg && !extra.length) plan(arg, dest, command === "prepare");
    else {
      console.log(
        "pnpm release plan <beta|stable|tag> [summary]\npnpm release prepare <beta|stable|tag> [summary]\npnpm release stage <tag> <new-directory>",
      );
      if (command && command !== "--help") process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
