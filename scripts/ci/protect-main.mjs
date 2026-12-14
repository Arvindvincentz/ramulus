// Run from a reviewed main checkout with a repository administrator's gh session.
// A distinct, create-only ruleset leaves history, tag and organization policies intact.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { requireMainCI } from "./release.mjs";

const repo = "ramulus-ai/ramulus";
const rule = readFileSync(new URL("../../.github/rulesets/main-ci.json", import.meta.url), "utf8");
const desired = JSON.parse(rule);
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--apply"))
  throw new Error("Usage: node scripts/ci/protect-main.mjs [--apply]");
const gh = (path, input) =>
  JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        `repos/${repo}/${path}`,
        ...(input ? ["--method", "POST", "--input", "-"] : []),
      ],
      { encoding: "utf8", input, timeout: 30_000 },
    ),
  );
const previous = gh("rulesets?includes_parents=true&per_page=100").find((item) => item.name === desired.name);
if (previous) {
  console.log(`Existing rule ${previous.id} (${previous.enforcement}). Review it before making changes.`);
  console.log(JSON.stringify(gh(`rulesets/${previous.id}`).rules, null, 2));
} else {
  if (execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()) {
    throw new Error("Use a clean checkout before enforcing CI.");
  }
  const sha = gh("branches/main").commit.sha;
  const local = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (sha !== local) throw new Error(`Use the deployed main revision ${sha} before enforcing CI.`);
  const workflow = Buffer.from(gh(`contents/.github/workflows/ci.yml?ref=${sha}`).content, "base64").toString();
  if (!/pull_request:\s+branches: \[main\b/.test(workflow) || !workflow.includes("name: CI gate"))
    throw new Error("main has no pull request gate");
  console.log(requireMainCI(sha, gh));
  console.log(rule);
  if (args[0] === "--apply") {
    if (gh("branches/main").commit.sha !== sha) throw new Error("main advanced during verification");
    const created = gh("rulesets", rule);
    console.log(`Created rule ${created.id} (${created.enforcement})`);
    console.log(JSON.stringify(gh("rules/branches/main"), null, 2));
  }
}
