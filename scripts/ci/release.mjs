import { execFileSync } from "node:child_process";

// Filter by workflow identity as well as revision. A successful branch run, PR head,
// manual rehearsal, or check bearing the same display name cannot authorize publication.
export function requireMainCI(sha, api) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid release commit");
  const { workflow_runs: runs } = api(
    `actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`,
  );
  const run = runs[0];
  if (
    !run ||
    run.head_sha !== sha ||
    run.head_branch !== "main" ||
    run.event !== "push" ||
    run.path !== ".github/workflows/ci.yml" ||
    run.status !== "completed" ||
    run.conclusion !== "success"
  ) {
    throw new Error(
      `No successful main push CI for ${sha}. Check ${run?.html_url ?? "the main CI history"} and retry after it passes.`,
    );
  }
  const { jobs } = api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  const gates = jobs.filter((job) => job.name === "CI gate");
  if (gates.length !== 1 || gates[0].conclusion !== "success" || gates[0].head_sha !== sha) {
    throw new Error(`Missing successful CI gate for ${sha} in ${run.html_url}`);
  }
  return run.html_url;
}

export function npmRevision(version, api) {
  if (!/^\d+\.\d+\.\d+(-beta\.\d+)?$/.test(version)) throw new Error("Invalid npm version");
  const { object } = api(`git/ref/tags/npm-v${version}`);
  if (object.type !== "tag") throw new Error("Expected an annotated npm release tag");
  const tag = api(`git/tags/${object.sha}`);
  if (tag.tag !== `npm-v${version}` || tag.object.type !== "commit") throw new Error("Unexpected npm tag target");
  return tag.object.sha;
}

if (import.meta.main) {
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
        encoding: "utf8",
        timeout: 30_000,
      }),
    );
  const sha = process.env.NPM_VERSION
    ? npmRevision(process.env.NPM_VERSION, api)
    : execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  console.log(`Verified main CI for ${sha}: ${requireMainCI(sha, api)}`);
}
