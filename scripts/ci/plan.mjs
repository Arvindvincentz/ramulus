import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const clients = ["desktop", "web", "mobile"];
const large = ["host", "workbench-ui"];
const shardCounts = { host: 3, "workbench-ui": 4 };
const rustInputs =
  /^(native\/computer\/|scripts\/(license-policy\.mjs|linux-driver-source\.sh|licenses\/linux-driver-rebuild\.txt)$|\.github\/workflows\/ci(-rust)?\.yml$)/;
const rustLinuxOnly =
  /^(native\/computer\/crates\/ramulus-computer-linux\/|scripts\/(linux-driver-source\.sh|licenses\/linux-driver-rebuild\.txt)$)/;
const rustMacosOnly = /^native\/computer\/crates\/ramulus-computer-macos\//;
const rustWindowsOnly = /^native\/computer\/crates\/(ramulus-computer-windows|ramulus-computer-uia)\//;
// These inputs have dedicated checks. Shared workflow and planner changes still exercise the workspace.
const supporting =
  /^(\.github\/rulesets\/|\.github\/workflows\/(ci-(ios|android|rust|nightly-alert)|release|post-release|release-mobile)\.yml$|scripts\/accept-mobile\.ts$|scripts\/ci\/(.+\.test|protect-main|release|timings|audit-cargo)\.mjs$|infra\/releases-worker\/)/;
const sharedMobile =
  /^(apps\/mobile\/(scripts\/(?!build-android\.ts$)|capacitor\.config\.|package\.json$)|scripts\/accept-mobile\.ts$)/;
const docs =
  /^(docs\/|[^/]+\.md$|(?:apps|packages)\/[^/]+\/README(?:\.zh-CN)?\.md$|\.github\/(?:ISSUE_TEMPLATE\/|PULL_REQUEST_TEMPLATE\.md$))/;
const workspace = /^(apps|packages)\/[^/]+\//;
const nonTransitiveWorkspaceFile = /(?:^|\/)[^/]+\.test\.[^/]+$|(?:^|\/)README(?:\.zh-CN)?\.md$/;

/**
 * Compute affected workspace package names directly from package manifests without `pnpm install`.
 * Mirrors `turbo.json`'s `transit` boundary: test-only and README edits stay local to the package,
 * while runtime source edits propagate to all transitive `@ramulus/*` consumers.
 * Returns `null` if any changed workspace directory has no manifest (e.g. a deleted package),
 * signaling the planner to fall back to full coverage.
 */
export function workspaceAffected(files, root = process.cwd()) {
  const dirToName = new Map();
  const dependents = new Map();
  for (const group of ["apps", "packages"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = join(groupDir, entry.name, "package.json");
      if (!existsSync(pkgPath)) continue;
      const manifest = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof manifest.name !== "string" || !manifest.name.startsWith("@ramulus/")) continue;
      dirToName.set(`${group}/${entry.name}`, manifest.name);
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
        for (const dep of Object.keys(manifest[field] ?? {})) {
          if (!dep.startsWith("@ramulus/")) continue;
          let set = dependents.get(dep);
          if (!set) {
            set = new Set();
            dependents.set(dep, set);
          }
          set.add(manifest.name);
        }
      }
    }
  }

  const selected = new Set();
  const queue = [];
  for (const file of files) {
    if (!workspace.test(file)) continue;
    const [group, dir] = file.split("/");
    const name = dirToName.get(`${group}/${dir}`);
    if (!name) return null;
    selected.add(name);
    if (!nonTransitiveWorkspaceFile.test(file)) queue.push(name);
  }

  const expanded = new Set();
  while (queue.length > 0) {
    const current = queue.pop();
    if (expanded.has(current)) continue;
    expanded.add(current);
    for (const consumer of dependents.get(current) ?? []) {
      selected.add(consumer);
      if (!expanded.has(consumer)) queue.push(consumer);
    }
  }

  return [...selected].sort();
}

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

export function plan(event, diff, affected = (_commit, codeFiles) => workspaceAffected(codeFiles)) {
  const nightly = event === "schedule" || event === "workflow_dispatch";
  const files = diff?.files ?? [];
  const unknown = !files.length;
  const code = files.filter((file) => !docs.test(file) && !supporting.test(file));
  const rust = nightly || unknown || files.some((file) => rustInputs.test(file));
  const rustShared =
    nightly ||
    unknown ||
    files.some(
      (file) =>
        rustInputs.test(file) && !rustLinuxOnly.test(file) && !rustMacosOnly.test(file) && !rustWindowsOnly.test(file),
    );
  const rustMacos = rust && (rustShared || files.some((file) => rustMacosOnly.test(file)));
  const rustWindows = rust && (rustShared || files.some((file) => rustWindowsOnly.test(file)));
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
    event === "release" ||
    unknown ||
    code.some(
      (file) =>
        (!workspace.test(file) && !file.startsWith("native/computer/")) ||
        file.startsWith("packages/core/") ||
        file.endsWith("/package.json"),
    );
  const packages = new Set();
  if (!full && code.some((file) => workspace.test(file))) {
    const resolved = affected(diff.commit, code);
    if (!resolved) {
      full = true;
    } else {
      for (const name of resolved) {
        if (name.startsWith("@ramulus/")) packages.add(name.slice(9));
      }
      // A removed package or an unmapped directory must not suppress a check.
      if (code.some((file) => workspace.test(file) && !packages.has(file.split("/")[1]))) full = true;
    }
  }
  const includes = (name) => full || packages.has(name);
  const verify = full || packages.size > 0;
  const shards = large.filter(includes);
  const testShards = shards.flatMap((name) =>
    Array.from({ length: shardCounts[name] }, (_, index) => ({
      package: name,
      shard: index + 1,
      total: shardCounts[name],
    })),
  );
  return {
    event,
    base: full ? "" : diff.commit,
    scope: full ? "full" : verify ? "affected" : "supporting files",
    verify,
    builds: clients.filter((name) => includes(name) || (name === "mobile" && (ios || android))),
    shards,
    testShards,
    smoke: ["host", "cli", "web"].some(includes),
    rust,
    rustMacos,
    rustWindows,
    ios,
    android,
    security: nightly,
    cold: nightly,
  };
}

export function eventScope(event, ref, payload) {
  if (event === "push" && ref === "refs/heads/main") return ["main", payload.before];
  if (event === "push" && /^refs\/heads\/release\/[a-zA-Z0-9._-]+$/.test(ref)) return ["release", payload.before];
  if (event === "pull_request") return [event, payload.pull_request.base.sha];
  if (event === "workflow_dispatch" || event === "schedule") return [event, null];
  throw new Error(`Unexpected CI event: ${event}`);
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_EVENT_PATH, GITHUB_OUTPUT } = process.env;
  const [event, ref] = eventScope(GITHUB_EVENT_NAME, GITHUB_REF, JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")));
  const scope = plan(event, changes(ref));
  console.log(scope);
  appendFileSync(GITHUB_OUTPUT, `plan=${JSON.stringify(scope)}\n`);
}
