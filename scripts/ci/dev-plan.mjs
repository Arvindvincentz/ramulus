import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { changes, plan, workspaceAffected } from "./plan.mjs";

export const scopes = ["auto", "host", "ui", "rust", "acceptance", "visual", "desktop", "mobile", "platform"];
export const scenarios = ["all", "shell", "library"];
export const shaPattern = /^[a-f0-9]{40}$/;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trimEnd();
export function checkout(target = "origin/main") {
  const head = git("rev-parse", "HEAD");
  const branch = git("branch", "--show-current");
  const baseTip = git("rev-parse", "--verify", `${target}^{commit}`);
  const diff = changes(baseTip);
  if (!diff) throw new Error("Cannot identify the comparison base. Fetch main and its history first.");
  return { head, branch, baseTip, base: diff.commit, files: diff.files, dirty: workingChanges() };
}
export function workingChanges() {
  return [
    ...new Set(
      [
        git("diff", "--name-only", "--no-renames", "-z", "HEAD", "--"),
        git("ls-files", "--others", "--exclude-standard", "-z"),
      ].flatMap((s) => s.split("\0").filter(Boolean)),
    ),
  ];
}
export function validate(scope, scenario) {
  if (!scopes.includes(scope) || !scenarios.includes(scenario) || (scope !== "visual" && scenario !== "all"))
    throw new Error("Unknown verification scope or scenario");
}
export function devPlan(tree, scope, scenario) {
  validate(scope, scenario);
  const files = [...new Set([...tree.files, ...tree.dirty])];
  const impact = plan("pull_request", { commit: tree.base, files });
  const auto = scope === "auto";
  const tasks = [];
  if (auto) tasks.push("policy");
  if (auto && impact.verify) tasks.push("types");
  if (auto || scope === "host" || scope === "ui") {
    const shards = auto
      ? impact.testShards
      : plan("workflow_dispatch", null).testShards.filter(
          (t) => t.package === (scope === "ui" ? "workbench-ui" : "host"),
        );
    for (const t of shards) tasks.push(`${t.package}-${t.shard}-${t.total}`);
    if (!auto) tasks.push(scope === "ui" ? "types-ui" : "types-host");
  }
  const builds = auto ? impact.builds : [scope].filter((s) => s === "desktop" || s === "mobile");
  for (const client of builds) tasks.push(`build-${client}`);
  if (scope === "acceptance" || (auto && impact.smoke)) tasks.push("acceptance");
  if (scope === "visual" || (auto && impact.tabletAudit)) tasks.push("visual");
  const windows = scope === "platform" || (auto && impact.platformWindows);
  const macos = scope === "platform" || (auto && impact.platformMacos);
  return {
    head: tree.head,
    base: tree.base,
    baseTip: tree.baseTip,
    scope,
    scenario,
    tasks,
    affected: workspaceAffected(files.filter((f) => !/(?:^|\/)README(?:\.zh-CN)?\.md$/.test(f))),
    visualReview: impact.visualReview,
    nativeReview: files.some((f) => !f.endsWith(".md") && /^(native\/computer|apps\/(mobile|desktop))\//.test(f)),
    liveReview: files.some((f) =>
      /^(packages\/(agents|engine)|apps\/host\/src\/application\/(agents|library))\//.test(f),
    ),
    changed: files.length,
    selection: auto ? impact.scope : "explicit",
    full: auto && impact.scope === "full",
    prodH5: scope === "acceptance" || (auto && impact.prodH5),
    multiHost: scope === "acceptance" || (auto && impact.multiHostSmoke),
    rust: scope === "rust" || (auto && impact.rust),
    rustWindows: scope === "rust" || (auto && impact.rustWindows),
    rustMacos: scope === "rust" || (auto && impact.rustMacos),
    windows,
    macos,
    platform: windows || macos,
    ios: scope === "mobile" || (auto && impact.ios),
    android: scope === "mobile" || (auto && impact.android),
  };
}

if (import.meta.main) {
  const { EXPECT_HEAD, EXPECT_BASE, SCOPE, SCENARIO, GITHUB_OUTPUT, GITHUB_REF, GITHUB_SHA } = process.env;
  if (
    !shaPattern.test(EXPECT_HEAD) ||
    !shaPattern.test(EXPECT_BASE) ||
    !/^refs\/heads\//.test(GITHUB_REF) ||
    /^refs\/heads\/(main$|release\/)/.test(GITHUB_REF)
  )
    throw new Error("Use a task branch and exact revisions");
  const tree = checkout();
  if (tree.head !== EXPECT_HEAD || GITHUB_SHA !== tree.head || tree.baseTip !== EXPECT_BASE || tree.dirty.length)
    throw new Error("Source changed. Replan against the current revision.");
  const result = devPlan(tree, SCOPE, SCENARIO);
  console.log(JSON.stringify(result, null, 2));
  appendFileSync(GITHUB_OUTPUT, `plan=${JSON.stringify(result)}\n`);
}
