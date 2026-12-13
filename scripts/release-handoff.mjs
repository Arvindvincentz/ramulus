import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireMainCI } from "./ci/release.mjs";
import { approved, checkRelease, ensureTag, requireApproval } from "./promote.mjs";
import { stage } from "./release.mjs";
import { hash } from "./release-assets.mjs";
import { api, repository } from "./release-candidate.mjs";
import { isPublishable } from "./release-signing.mjs";
import { releaseVersion } from "./release-version.mjs";

export function checkOrigin(tag, info, digest, request = api) {
  releaseVersion(tag);
  if (info.tag !== tag || !isPublishable(info) || !/^\d+$/.test(info.runId))
    throw new Error("Expected a publishable release candidate");
  const run = request(`actions/runs/${info.runId}`);
  if (
    run.path !== ".github/workflows/release-desktop.yml" ||
    run.event !== "workflow_dispatch" ||
    run.head_branch !== "main" ||
    run.head_sha !== info.revision ||
    run.conclusion !== "success" ||
    !approved(request(`actions/runs/${info.runId}/approvals`), "desktop-release")
  )
    throw new Error("Expected a successful approved Desktop release");
  ensureTag(info, digest, request);
  const release = request(`releases/tags/${tag}`);
  if (!release.immutable) throw new Error("Expected an immutable release");
  checkRelease(release, info, digest, false);
  requireMainCI(info.revision, request);
}

if (import.meta.main) {
  const { TARGET: target, VERSION_TAG: tag, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY } = process.env;
  if (!["site", "cloud"].includes(target)) throw new Error("Invalid target");
  releaseVersion(tag);
  requireApproval(`${target}-handoff`);
  const dir = join(root, "handoff");
  const staging = join(root, "staging");
  mkdirSync(dir);
  execFileSync("gh", ["release", "download", tag, "--repo", repository, "--dir", dir, "-p", "candidate.json"]);
  const path = join(dir, "candidate.json");
  const digest = hash(path);
  const info = JSON.parse(readFileSync(path, "utf8"));
  checkOrigin(tag, info, digest);
  const revision = stage(tag, staging);
  if (revision !== info.revision) throw new Error("Wrong staged revision");
  for (const name of ["Ramulus-web.tar.gz", "ramulus-release.json"]) {
    const file = join(staging, name);
    if (hash(file) !== info.files.find((f) => f.name === name)?.sha256) throw new Error(`Wrong ${name}`);
    if (name === "ramulus-release.json" || target === "cloud") copyFileSync(file, join(dir, name));
  }
  const payload = target === "site" ? "source.tar.gz" : "Ramulus-web.tar.gz";
  if (target === "site")
    execFileSync("git", [
      "-C",
      join(staging, "source"),
      "archive",
      "--format=tar.gz",
      "--output",
      join(dir, payload),
      revision,
    ]);
  const files = ["candidate.json", "ramulus-release.json", payload];
  writeFileSync(join(dir, "SHA256SUMS"), files.map((f) => `${hash(join(dir, f))}  ${f}\n`).join(""));
  const scope = info.channel === "beta" ? "Preview only" : "Stable";
  appendFileSync(
    GITHUB_STEP_SUMMARY,
    `## ${target} · ${tag} · ${scope}\n\nCommit \`${revision}\` · candidate \`${digest}\`\n\nHandoff only. No deployment performed.\n`,
  );
}
