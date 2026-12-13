import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const clients = ["desktop", "web", "mobile"];
const large = ["host", "workbench-ui"];
const rustInputs =
  /^(native\/computer\/|scripts\/(license-policy\.mjs|linux-driver-source\.sh|licenses\/linux-driver-rebuild\.txt)$|\.github\/workflows\/ci(-rust)?\.yml$)/;
// These inputs have dedicated checks. Shared workflow and planner changes still exercise the workspace.
const supporting =
  /^(\.github\/rulesets\/|\.github\/workflows\/ci-(ios|android|rust)\.yml$|scripts\/accept-mobile\.ts$|scripts\/ci\/(.+\.test|protect-main|release|timings)\.mjs$)/;
const sharedMobile =
  /^(apps\/mobile\/(scripts\/(?!build-android\.ts$)|capacitor\.config\.|package\.json$)|scripts\/accept-mobile\.ts$)/;
const docs =
  /^(docs\/|[^/]+\.md$|(?:apps|packages)\/[^/]+\/README(?:\.zh-CN)?\.md$|\.github\/(?:ISSUE_TEMPLATE\/|PULL_REQUEST_TEMPLATE\.md$))/;
const workspace = /^(apps|packages)\/[^/]+\//;

// Both ends of a rename count. Never let a missing comparison turn into an empty test set.
export function changes(
  base,
  git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
) {
  if (!base || /^0+$/.test(base)) return null;
  try {
    const commit = git("merge-base", "--", "HEAD", base).trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) return null;
    const files = git("diff", "--name-only", "--no-renames", "-z", commit, "HEAD", "--").split("\0").filter(Boolean);
    return { commit, files };
  } catch {
    return null;
  }
}

export function plan(event, diff, affected) {
  const nightly = event === "schedule" || event === "workflow_dispatch";
  const files = diff?.files ?? [];
  const unknown = !files.length;
  const code = files.filter((file) => !docs.test(file) && !supporting.test(file));
  const rust = nightly || unknown || files.some((file) => rustInputs.test(file));
  const both = nightly || unknown || files.some((file) => sharedMobile.test(file));
  const ios =
    both || files.some((file) => file.startsWith("apps/mobile/ios/") || file === ".github/workflows/ci-ios.yml");
  const android =
    both ||
    files.some(
      (file) =>
        file.startsWith("apps/mobile/android/") ||
        file === "apps/mobile/scripts/build-android.ts" ||
        file === ".github/workflows/ci-android.yml",
    );
  let full =
    nightly ||
    event === "main" ||
    unknown ||
    code.some(
      (file) =>
        (!workspace.test(file) && !file.startsWith("native/computer/")) ||
        file.startsWith("packages/core/") ||
        file.endsWith("/package.json"),
    );
  const packages = new Set();
  if (!full && code.some((file) => workspace.test(file))) {
    for (const name of affected(diff.commit)) {
      if (name.startsWith("@ramulus/")) packages.add(name.slice(9));
    }
    // A removed package or a file ignored by Turbo must not suppress a check.
    if (code.some((file) => workspace.test(file) && !packages.has(file.split("/")[1]))) full = true;
  }
  const includes = (name) => full || packages.has(name);
  const verify = full || packages.size > 0;
  return {
    event,
    base: full ? "" : diff.commit,
    scope: full ? "full" : verify ? "affected" : "supporting files",
    verify,
    builds: clients.filter((name) => includes(name) || (name === "mobile" && (ios || android))),
    shards: large.filter(includes),
    smoke: ["host", "cli", "web"].some(includes),
    rust,
    ios,
    android,
    cold: nightly,
  };
}

export function eventScope(event, ref, payload) {
  if (event === "push" && ref === "refs/heads/main") return ["main", payload.before];
  if (event === "pull_request") return [event, payload.pull_request.base.sha];
  if (event === "workflow_dispatch" || event === "schedule") return [event, null];
  throw new Error(`Unexpected CI event: ${event}`);
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_EVENT_PATH, GITHUB_OUTPUT } = process.env;
  const [event, ref] = eventScope(GITHUB_EVENT_NAME, GITHUB_REF, JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")));
  const scope = plan(event, changes(ref), (commit) => {
    const raw = execFileSync("pnpm", ["exec", "turbo", "run", "typecheck", `--filter=...[${commit}]`, "--dry=json"], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(raw).packages;
  });
  console.log(scope);
  appendFileSync(GITHUB_OUTPUT, `plan=${JSON.stringify(scope)}\n`);
}
