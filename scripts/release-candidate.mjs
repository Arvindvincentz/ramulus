import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { requireMainCI } from "./ci/release.mjs";
import { releaseSummary, releaseVersion, selectVersion } from "./release-version.mjs";

export const repository = "ramulus-ai/ramulus";
export const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 60_000 }).trim();
export function api(path, body, method = "POST") {
  const args = ["api", "--hostname", "github.com", `repos/${repository}/${path}`];
  if (body) args.push("--method", method, "--input", "-");
  return JSON.parse(
    execFileSync("gh", args, {
      input: JSON.stringify(body),
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      timeout: 60_000,
    }),
  );
}

export function verifySource(sha, request = api) {
  if (request("branches/main").commit.sha !== sha) throw new Error("main moved. Review a new candidate.");
  return requireMainCI(sha, request);
}

export function candidate(tags, channel, requested, summary, revision) {
  const selected = selectVersion(tags, channel, requested);
  return { ...selected, revision, summary: releaseSummary(summary) || `Ramulus ${selected.tag}` };
}

export function changeNotes({ revision, previous, summary }) {
  if (previous) releaseVersion(previous);
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid candidate SHA");
  const range = previous ? `${previous}..${revision}` : revision;
  const log = git("log", "--no-merges", "-50", "--format=%h %s", range, "--");
  const link = previous ? `compare/${previous}...${revision}` : `commits/${revision}`;
  // Render commit subjects as text, without mentions, HTML or workflow commands.
  const lines = log.split("\n").map((line) => `    ${line.slice(0, 220)}`);
  return [
    "## Summary",
    "",
    `    ${summary}`,
    "",
    "## Changes",
    "",
    ...lines,
    "",
    `[Full history](https://github.com/${repository}/${link})`,
    "",
    `Source commit \`${revision}\``,
  ].join("\n");
}

export function plan(input, summary = "", dispatch = false) {
  const revision = git("rev-parse", "HEAD");
  const urls = git("remote", "get-url", "--push", "--all", "origin").split("\n");
  if (
    urls.length !== 1 ||
    !["https://github.com/", "git@github.com:"].some((prefix) => urls[0].replace(/\.git$/, "") === prefix + repository)
  )
    throw new Error(`Expected one origin push URL for ${repository}`);
  if (git("status", "--porcelain")) throw new Error("Commit or isolate pending changes first");
  const refs = git("ls-remote", "--refs", urls[0], "refs/heads/main", "refs/tags/v*").split("\n");
  if (!refs.includes(`${revision}\trefs/heads/main`)) throw new Error("HEAD must match origin/main");
  const tags = refs.flatMap((line) => line.split("\trefs/tags/").slice(1));
  const auto = ["beta", "stable"].includes(input);
  const channel = auto ? input : releaseVersion(input).includes("-beta.") ? "beta" : "stable";
  const selected = candidate(tags, channel, auto ? "" : input, summary, revision);
  if (git("tag", "--list", selected.tag)) throw new Error("Tag already exists locally");
  const ci = verifySource(revision);
  console.log(`${selected.tag} · ${channel} · ${ci}\n${changeNotes(selected)}`);
  if (!dispatch) return;
  execFileSync(
    "gh",
    [
      "workflow",
      "run",
      "release-desktop.yml",
      "--repo",
      repository,
      "--ref",
      "main",
      "-f",
      "operation=candidate",
      "-f",
      `channel=${channel}`,
      "-f",
      `version_tag=${selected.tag}`,
      "-f",
      `revision=${revision}`,
      "-f",
      `summary=${selected.summary}`,
    ],
    { stdio: "inherit", timeout: 60_000 },
  );
}

if (import.meta.main) {
  const {
    GITHUB_SHA,
    GITHUB_REF,
    GITHUB_REPOSITORY,
    GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY,
    INPUT_CHANNEL,
    VERSION_TAG,
    EXPECTED_REVISION,
    INPUT_SUMMARY,
  } = process.env;
  if (
    GITHUB_REPOSITORY !== repository ||
    GITHUB_REF !== "refs/heads/main" ||
    git("rev-parse", "HEAD") !== GITHUB_SHA ||
    (EXPECTED_REVISION && EXPECTED_REVISION !== GITHUB_SHA)
  )
    throw new Error("Expected the reviewed main revision");
  const ci = verifySource(GITHUB_SHA);
  const selected = candidate(
    git("tag", "--list", "v*").split("\n"),
    INPUT_CHANNEL,
    VERSION_TAG,
    INPUT_SUMMARY,
    GITHUB_SHA,
  );
  const { tag, previous, summary } = selected;
  appendFileSync(GITHUB_OUTPUT, `tag=${tag}\nprevious=${previous}\nsummary=${summary}\n`);
  appendFileSync(GITHUB_STEP_SUMMARY, `## ${tag} · ${INPUT_CHANNEL}\n\n[Main CI](${ci})\n\n${changeNotes(selected)}\n`);
}
