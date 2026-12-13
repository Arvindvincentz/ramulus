import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDownloads, openCandidate, seal } from "./release-assets.mjs";
import { api, changeNotes, git, repository, verifySource } from "./release-candidate.mjs";
import { isPublishable } from "./release-signing.mjs";
import { releaseVersion, selectVersion } from "./release-version.mjs";

export function approved(reviews, name) {
  return reviews.some(
    (r) => r.state === "approved" && r.user?.type === "User" && r.environments?.some((e) => e.name === name),
  );
}

export function requireApproval(name, env = process.env, request = api) {
  if (
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    !/^\d+$/.test(env.GITHUB_RUN_ID) ||
    !approved(request(`actions/runs/${env.GITHUB_RUN_ID}/approvals`), name)
  )
    throw new Error(`Missing human approval for ${name} on main`);
}

export function ensureTag(info, digest, request = api, create = false) {
  const { tag, revision, runId, summary } = info;
  releaseVersion(tag);
  const ref = `refs/tags/${tag}`;
  const message = `${summary}\n\nActions run ${runId}\nCandidate SHA256 ${digest}`;
  const current = request(`git/matching-refs/tags/${tag}`).find((r) => r.ref === ref);
  if (!current && create) {
    const object = request("git/tags", { tag, message, object: revision, type: "commit" });
    request("git/refs", { ref, sha: object.sha });
    return ensureTag(info, digest, request);
  }
  if (current?.object.type !== "tag") throw new Error("Missing annotated tag or conflicting tag");
  const object = request(`git/tags/${current.object.sha}`);
  if (
    object.tag !== tag ||
    object.object.type !== "commit" ||
    object.object.sha !== revision ||
    object.message.trimEnd() !== message
  )
    throw new Error("Tag belongs to another candidate");
}

export function checkRelease(release, info, digest, draft, partial = false) {
  const beta = info.channel === "beta";
  if (
    release.tag_name !== info.tag ||
    release.draft !== draft ||
    release.prerelease !== beta ||
    release.body?.trimEnd() !== info.notes.trimEnd()
  )
    throw new Error("Release metadata mismatch");
  const assets = new Map([...info.files.map((f) => [f.name, f.sha256]), ["candidate.json", digest]]);
  for (const file of release.assets) {
    if (!assets.has(file.name) || file.state !== "uploaded" || file.digest !== `sha256:${assets.get(file.name)}`)
      throw new Error(`Unexpected or corrupt asset ${file.name}`);
    assets.delete(file.name);
  }
  if (!partial && assets.size) throw new Error("Incomplete release");
  return assets;
}

export function publish(
  info,
  digest,
  root,
  {
    request = api,
    env = process.env,
    tags = () => git("tag", "--list", "v*").split("\n"),
    upload = (tag, paths) =>
      execFileSync("gh", ["release", "upload", tag, "--repo", repository, ...paths], { stdio: "inherit" }),
  } = {},
) {
  const { revision, tag, channel, notes, summary } = info;
  if (!isPublishable(info)) throw new Error("Expected a publishable release candidate");
  requireApproval("desktop-release", env, request);
  const releases = request("releases?per_page=100");
  let draft = releases.find((r) => r.tag_name === tag);
  // The final PATCH may have succeeded before a connection loss. Resume verification without writing again.
  if (draft && !draft.draft) {
    if (!draft.immutable) throw new Error("Already public without release immutability");
    ensureTag(info, digest, request);
    checkRelease(draft, info, digest, false);
    return;
  }
  verifySource(revision, request);
  // A retry may see its own immutable tag. Never move, delete or reuse another run's tag.
  selectVersion(
    tags().filter((item) => item !== tag),
    channel,
    tag,
  );
  if (draft) checkRelease(draft, info, digest, true, true);
  ensureTag(info, digest, request, !draft);
  const prerelease = channel === "beta";
  if (!draft)
    draft = request("releases", {
      tag_name: tag,
      target_commitish: revision,
      name: `${summary.startsWith("[important] ") ? "[important] " : ""}${tag}`,
      body: notes,
      draft: true,
      prerelease,
    });
  const pending = checkRelease(draft, info, digest, true, true);
  const paths = [...info.files, { name: "candidate.json", path: "ramulus-manifests/candidate.json" }]
    .filter((file) => pending.has(file.name))
    .map((file) => join(root, file.path));
  if (paths.length) upload(tag, paths);
  const endpoint = `releases/${draft.id}`;
  checkRelease(request(endpoint), info, digest, true);
  ensureTag(info, digest, request);
  verifySource(revision, request);
  request(endpoint, { draft: false, prerelease, make_latest: prerelease ? "false" : "true" }, "PATCH");
}

async function verify(tag, digest, dir) {
  const release = api(`releases/tags/${tag}`);
  if (!release.immutable) throw new Error("Expected an immutable public release");
  mkdirSync(dir);
  for (const asset of release.assets) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(asset.name)) throw new Error("Invalid asset name");
    const url = `https://github.com/${repository}/releases/download/${tag}/${asset.name}`;
    execFileSync("curl", [
      "-fsSL",
      "--proto",
      "=https",
      "--retry",
      "4",
      "--retry-all-errors",
      "--max-time",
      "360",
      "--output",
      join(dir, asset.name),
      url,
    ]);
  }
  const info = await checkDownloads(dir, digest);
  if (info.tag !== tag || !isPublishable(info)) throw new Error("Wrong published candidate");
  ensureTag(info, digest);
  checkRelease(release, info, digest, false);
  if (info.channel === "stable" && api("releases/latest").tag_name !== tag)
    throw new Error("Unexpected Latest release");
  const report = {
    tag,
    revision: info.revision,
    channel: info.channel,
    digest,
    url: release.html_url,
    downloads: release.assets.length,
    verified: new Date().toISOString(),
  };
  writeFileSync(join(dir, "verification.json"), `${JSON.stringify(report, null, 2)}\n`);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Verified [${tag}](${release.html_url}) at \`${info.revision}\` including ${report.downloads} public downloads and all updater manifests.\n`,
  );
}

if (import.meta.main) {
  const [command, root, directory] = process.argv.slice(2);
  const {
    GITHUB_SHA: revision,
    GITHUB_RUN_ID: runId,
    GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY,
    CANDIDATE_DIGEST: digest,
    CANDIDATE_SUMMARY: summary,
    RAMULUS_CANDIDATE_TAG: tag,
    INPUT_CHANNEL: channel,
    PREVIOUS_TAG: previous,
  } = process.env;
  if (command === "approval") {
    requireApproval(root);
  } else if (command === "seal") {
    const publishable = process.env.OPERATION === "candidate";
    const signing = JSON.parse(process.env.SIGNING);
    if (typeof signing?.mac !== "boolean" || typeof signing.win !== "boolean") throw new Error("Invalid signing plan");
    const info = {
      revision,
      tag: tag || (channel === "beta" ? "v0.0.0-beta.0" : "v0.0.0"),
      channel,
      runId,
      previous,
      summary: summary || "",
      signing,
      signed: signing.mac && signing.win,
      publishable,
    };
    if (publishable && (!tag || !isPublishable(info))) throw new Error("Missing Mac signing or candidate version");
    const signatures = [
      `- macOS apps ${signing.mac ? "signed and notarized" : "unsigned"}`,
      signing.win
        ? "- Windows installer signed"
        : "- Windows installer unsigned. Windows may show a SmartScreen warning.",
    ].join("\n");
    const notes = publishable ? `${changeNotes(info)}\n\n## Code signing\n\n${signatures}` : "Packaging rehearsal";
    const hash = await seal(root, directory, info, notes);
    appendFileSync(GITHUB_OUTPUT, `digest=${hash}\n`);
    appendFileSync(
      GITHUB_STEP_SUMMARY,
      `## ${info.tag} · ${info.channel}\n\nCommit \`${revision}\`\n\n` +
        `Candidate SHA-256 \`${hash}\`\n\n${publishable ? notes : `${notes}\n\n${signatures}`}\n`,
    );
  } else if (command === "publish") {
    if (git("rev-parse", "HEAD") !== revision) throw new Error("Unexpected source checkout");
    const info = await openCandidate(root, { revision, tag, channel, runId, digest });
    publish(info, digest, root);
  } else if (command === "verify") {
    releaseVersion(tag);
    await verify(tag, digest, root);
  } else throw new Error("Expected seal, publish, verify or approval");
}
