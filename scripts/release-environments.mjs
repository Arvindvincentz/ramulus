import { execFileSync } from "node:child_process";

const repo = "ramulus-ai/ramulus";
const names = ["desktop-release", "npm-staging", "testflight", "site-handoff", "cloud-handoff", "release-signing"];

function api(path, body, method = "POST") {
  const args = ["api", "--hostname", "github.com", path];
  if (body) args.push("--method", method, "--input", "-");
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", input: JSON.stringify(body), timeout: 30_000 }));
}

// Never replace existing reviewers, remove restrictions or touch credentials.
export function checkEnvironment(name, data, policies) {
  const approved = data.protection_rules?.some((r) => r.type === "required_reviewers" && r.reviewers?.length > 0);
  const [only] = policies.branch_policies;
  if (
    (name !== "release-signing" && !approved) ||
    !data.deployment_branch_policy?.custom_branch_policies ||
    policies.total_count !== 1 ||
    only?.name !== "main" ||
    only.type !== "branch"
  ) {
    throw new Error(`Review ${name} manually. Expected required reviewers and only the main branch.`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args[0] !== "--create" || args.length < 2 || args.length > 7))
    throw new Error("Usage: node scripts/release-environments.mjs [--create <login|team:slug> ...]");
  const reviewers = args.slice(1).map((name) => {
    if (!/^(team:)?[\w-]+$/.test(name)) throw new Error("Invalid reviewer");
    if (name.startsWith("team:")) {
      const team = api(`orgs/ramulus-ai/teams/${name.slice(5)}`);
      return { type: "Team", id: team.id };
    }
    const reviewer = api(`users/${name}`);
    if (reviewer.type !== "User") throw new Error("Expected a human reviewer");
    return { type: "User", id: reviewer.id };
  });
  const base = `repos/${repo}/environments`;
  const current = api(`${base}?per_page=100`);
  if (current.total_count !== current.environments.length) throw new Error("Incomplete environment list");
  for (const name of names) {
    const path = `${base}/${name}`;
    if (!current.environments.some((e) => e.name.toLowerCase() === name)) {
      if (!reviewers.length) {
        console.log(`${name} missing`);
        process.exitCode = 1;
        continue;
      }
      api(
        path,
        {
          ...(name === "release-signing"
            ? {}
            : { reviewers, prevent_self_review: reviewers.length > 1 || reviewers[0].type === "Team" }),
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        },
        "PUT",
      );
      api(`${path}/deployment-branch-policies`, { name: "main", type: "branch" });
    }
    const data = api(path);
    checkEnvironment(name, data, api(`${path}/deployment-branch-policies`));
    const rule = data.protection_rules?.find((r) => r.type === "required_reviewers");
    console.log(
      `${name}: main only, ${rule?.reviewers?.length ?? 0} required reviewer entries, self-review blocked: ${Boolean(rule?.prevent_self_review)}`,
    );
  }
}
