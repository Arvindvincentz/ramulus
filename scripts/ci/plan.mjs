import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { visualSurfaces } from "./pr-visual.mjs";

const clients = ["desktop", "web", "mobile"];
const large = ["host", "workbench-ui"];
const shardCounts = { host: 3, "workbench-ui": 4 };
const rustInputs =
  /^(native\/computer\/|scripts\/(license-policy\.mjs|linux-driver-source\.sh|computer-test\.mjs|licenses\/linux-driver-rebuild\.txt)$|\.github\/workflows\/ci(-rust)?\.yml$)/;
const rustLinuxOnly =
  /^(native\/computer\/crates\/ramulus-computer-linux\/|scripts\/(linux-driver-source\.sh|licenses\/linux-driver-rebuild\.txt)$)/;
const rustMacosOnly = /^native\/computer\/crates\/ramulus-computer-macos\//;
const rustWindowsOnly = /^native\/computer\/crates\/(ramulus-computer-windows|ramulus-computer-uia)\//;
const macosRunnerInputs = new Set([".github/workflows/ci-macos-runner.yml", "scripts/ci/macos-runner.mjs"]);
const platformWorkflowInputs = /^(\.github\/workflows\/ci-platform\.yml|scripts\/ci\/smoke-platform\.mjs)$/;
const windowsRuntimeInputs = [
  /^(?:packages\/(?:host-service|agents|mcp-client)\/|apps\/cli\/|apps\/desktop\/(?:src\/main\/|scripts\/)|scripts\/npm\/|pnpm-lock\.yaml$)/,
  /^packages\/core\/src\/(?:worktree(?:-discovery)?|git-clone)\./,
  /^apps\/host\/src\/(?:agents\/|(?:agent-auth-vault-profiles|agent-software)\.test\.ts$|storage\/|terminal|(?:config|main|maintenance|agent-software)\.ts$)/,
  /^apps\/host\/src\/(?:application\/library\/native-sync\/|util\/cli-shim\.|runtime\/(?:cli-install|doctor)\.)/,
  /^apps\/host\/src\/application\/(?:agents\/|library\/mcp-(?:health|market|npx|router)\.|worktree(?:-links)?\.|usage\.ts$)/,
  /^apps\/host\/src\/(?:workspace\/(?:changes|files|worktree|windows-paths|terminal-osc|terminals|pty-holder-daemon)\.|util\/paths\.|runtime\/(?:runtime\.test|manager)\.ts$)/,
];
const crossPlatformRiskInputs = /^(apps\/host\/src\/storage\/|pnpm-lock\.yaml$)/;
const dependencyLockfiles = /^(pnpm-lock\.yaml|native\/computer\/Cargo\.lock)$/;
const prodH5Inputs =
  /^(apps\/web\/|apps\/host\/src\/(server|auth)\.ts$|packages\/client\/src\/host-client\.ts$|scripts\/accept-env\.ts$)/;
const crossPlatformLabels = new Set(["test-cross-platform", "run-full-ci"]);
const multiHostRuntimeInputs =
  /^(apps\/relay\/|packages\/relay-transport\/|apps\/host\/src\/(connections\/|relay)|packages\/client\/src\/relay)/;
// These inputs have dedicated checks. Shared workflow and planner changes still exercise the workspace.
export const developerDocs =
  /^(?:\.agents\/skills\/ramulus-[\w-]+\/(?:SKILL|references\/[\w-]+)\.md|\.claude\/skills\/ramulus-[\w-]+|(?:scripts|native\/computer)\/README(?:\.zh-CN)?\.md)$/;
const supporting =
  /^(\.github\/(dependabot\.yml$|codeql\/|rulesets\/|workflows\/(ci-(ios|android|rust|platform|nightly-alert)|nightly(-build|-maintenance|-android|-ios)?|codeql|release|package|post-release|release-mobile)\.yml$)|scripts\/(accept-mobile\.ts$|verify\.ts$|doctor-dev\.mjs$)|scripts\/ci\/(.+\.test|protect-main|release|timings|audit-cargo|audit-npm|bundle-sizes|nightly-(plan|gate|qualify|status|alert)|smoke-platform|smoke-electron|verify-plan)\.mjs$|infra\/releases-worker\/)/;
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

export function plan(event, diff, affected = (_commit, codeFiles) => workspaceAffected(codeFiles), options = {}) {
  const manual = event === "workflow_dispatch";
  const labels = Array.isArray(options.labels) ? options.labels : [];
  const crossPlatformOptIn = event === "pull_request" && labels.some((label) => crossPlatformLabels.has(label));
  const files = diff?.files ?? [];
  const unknown = !files.length;
  const macosRunner = files.some((file) => macosRunnerInputs.has(file));
  const code = files.filter(
    (file) => !docs.test(file) && !developerDocs.test(file) && !supporting.test(file) && !macosRunnerInputs.has(file),
  );
  const rust =
    manual || unknown || macosRunner || files.some((file) => !developerDocs.test(file) && rustInputs.test(file));
  const rustShared =
    manual ||
    unknown ||
    files.some(
      (file) =>
        !developerDocs.test(file) &&
        rustInputs.test(file) &&
        !rustLinuxOnly.test(file) &&
        !rustMacosOnly.test(file) &&
        !rustWindowsOnly.test(file),
    );
  const rustMacos = rust && (macosRunner || rustShared || files.some((file) => rustMacosOnly.test(file)));
  const rustWindows = rust && (rustShared || files.some((file) => rustWindowsOnly.test(file)));
  const both = manual || unknown || files.some((file) => sharedMobile.test(file));
  const ios =
    both ||
    macosRunner ||
    files.some(
      (file) => file.startsWith("apps/mobile/ios/") || /^\.github\/workflows\/(ci|nightly)-ios\.yml$/.test(file),
    );
  const android =
    both ||
    files.some(
      (file) =>
        file.startsWith("apps/mobile/android/") ||
        file === "apps/mobile/scripts/build-android.ts" ||
        file === ".github/workflows/ci-android.yml",
    );
  const platformWorkflow = files.some((file) => platformWorkflowInputs.test(file));
  const platformRisk = files.some((file) => crossPlatformRiskInputs.test(file));
  const platformWindows =
    manual ||
    crossPlatformOptIn ||
    platformWorkflow ||
    platformRisk ||
    (event === "pull_request" &&
      (unknown || files.some((file) => windowsRuntimeInputs.some((pattern) => pattern.test(file)))));
  const platformMacos = manual || crossPlatformOptIn || platformWorkflow || platformRisk || macosRunner;
  const lockfileAudit = files.some((file) => dependencyLockfiles.test(file));
  const npmAudit = files.includes("pnpm-lock.yaml");
  const cargoAudit = files.includes("native/computer/Cargo.lock");
  const prodH5 = files.some((file) => prodH5Inputs.test(file));
  let full =
    manual ||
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
  const electronSmoke = includes("desktop") || files.some((file) => file === "scripts/ci/smoke-electron.mjs");
  return {
    event,
    base: full ? "" : diff.commit,
    scope: full ? "full" : verify ? "affected" : "supporting files",
    verify,
    builds: clients.filter(
      (name) =>
        includes(name) ||
        (name === "web" && prodH5) ||
        (name === "mobile" && (ios || android)) ||
        (name === "desktop" && electronSmoke),
    ),
    shards,
    testShards,
    smoke: ["host", "cli", "web", "relay", "relay-transport"].some(includes),
    tabletAudit: includes("workbench-ui") || includes("web"),
    visualReview: visualSurfaces(files),
    multiHostSmoke:
      full ||
      includes("relay") ||
      includes("relay-transport") ||
      files.some((file) => multiHostRuntimeInputs.test(file)),
    electronSmoke,
    rust,
    rustMacos,
    rustWindows,
    platformWindows,
    platformMacos,
    lockfileAudit,
    npmAudit,
    cargoAudit,
    prodH5,
    ios,
    android,
    cold: manual,
  };
}

export function eventScope(event, ref, payload) {
  if (event === "push" && ref === "refs/heads/main") return ["main", payload.before, []];
  if (event === "push" && /^refs\/heads\/release\/[a-zA-Z0-9._-]+$/.test(ref)) return ["release", payload.before, []];
  if (event === "pull_request") {
    const labels = Array.isArray(payload.pull_request?.labels)
      ? payload.pull_request.labels.map((item) => item?.name).filter((name) => typeof name === "string")
      : [];
    return [event, payload.pull_request.base.sha, labels];
  }
  if (event === "workflow_dispatch") return [event, null, []];
  throw new Error(`Unexpected CI event: ${event}`);
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_EVENT_PATH, GITHUB_OUTPUT } = process.env;
  const [event, ref, labels] = eventScope(
    GITHUB_EVENT_NAME,
    GITHUB_REF,
    JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")),
  );
  const scope = plan(event, changes(ref), undefined, { labels });
  console.log(scope);
  appendFileSync(GITHUB_OUTPUT, `plan=${JSON.stringify(scope)}\n`);
}
