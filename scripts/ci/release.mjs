import { execFileSync } from "node:child_process";

const RELEASE_BRANCH_RE = /^(?:main|release\/[a-zA-Z0-9._-]+)$/;

export function isReleaseBranch(branch) {
  return typeof branch === "string" && RELEASE_BRANCH_RE.test(branch);
}

/**
 * Verify that `sha` passed `.github/workflows/ci.yml`'s `CI gate` on a protected release branch
 * (`main` or `release/*`). Unlike the legacy check, advancing `main` while a signed candidate is
 * building does NOT invalidate a commit that already passed CI on that branch.
 */
export function verifyReleaseCI(sha, api, branch = "main") {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid release commit");
  if (!isReleaseBranch(branch)) throw new Error(`Unsupported release branch: ${branch}`);
  const { workflow_runs: runs = [] } = api(
    `actions/workflows/ci.yml/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&per_page=10`,
  );
  const matching = runs.find(
    (run) =>
      run &&
      run.head_sha === sha &&
      run.head_branch === branch &&
      run.path === ".github/workflows/ci.yml" &&
      ["push", "workflow_dispatch", "schedule"].includes(run.event) &&
      run.status === "completed" &&
      run.conclusion === "success",
  );
  if (!matching) {
    const latest = runs[0]?.html_url ?? "the CI history";
    throw new Error(`No successful CI run for ${sha} on ${branch}. Check ${latest} and retry after CI gate passes.`);
  }
  const { jobs = [] } = api(`actions/runs/${matching.id}/jobs?filter=latest&per_page=100`);
  const gates = jobs.filter((job) => job.name === "CI gate");
  if (gates.length !== 1 || gates[0].conclusion !== "success" || gates[0].head_sha !== sha) {
    throw new Error(`Missing successful CI gate for ${sha} in ${matching.html_url}`);
  }
  return matching.html_url;
}

// Backwards-compatible alias kept for scripts/ci/protect-main.mjs.
export const requireMainCI = (sha, api) => verifyReleaseCI(sha, api, "main");

if (import.meta.main) {
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
        encoding: "utf8",
        timeout: 30_000,
      }),
    );
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const branch = (process.env.RELEASE_BRANCH || process.env.GITHUB_REF_NAME || "main").replace(/^refs\/heads\//, "");
  console.log(`Verified CI on ${branch} for ${sha}: ${verifyReleaseCI(sha, api, branch)}`);
}
