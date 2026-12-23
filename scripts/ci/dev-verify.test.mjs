import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hasChineseGlyphs } from "../accept-visual.mjs";
import { assertReceipt, evidenceNames, selectRun } from "../verify-remote.mjs";
import { devPlan, scopes, validate } from "./dev-plan.mjs";
import { commands } from "./dev-task.mjs";
import { plan as planForIntegration } from "./plan.mjs";
import { checkDevelopment } from "./receipt.mjs";
import { compareVisuals, indexVisuals, sizes, themes } from "./visual-review.mjs";

const tree = {
  head: "a".repeat(40),
  base: "b".repeat(40),
  baseTip: "c".repeat(40),
  branch: "feature/example",
  files: ["README.md"],
  dirty: [],
};
const file = (path) => readFileSync(path, "utf8");
const plan = (scope = "auto", dirty = []) => devPlan({ ...tree, dirty }, scope, "all");
test("development scopes use the integration selection and a finite command vocabulary", () => {
  assert.deepEqual(plan().tasks, ["policy"]);
  const docs = plan("auto", [
    ".agents/skills/ramulus-ci/SKILL.md",
    "native/computer/README.md",
    "scripts/README.zh-CN.md",
  ]);
  assert.deepEqual(docs.tasks, ["policy"]);
  assert.equal(docs.rust, false);
  const ui = plan("auto", ["packages/workbench-ui/src/App.tsx"]);
  assert.ok(ui.tasks.includes("visual") && ui.tasks.includes("workbench-ui-4-4"));
  assert.ok(plan("auto", ["packages/core/src/a.ts"]).full);
  assert.ok(plan("auto", ["native/computer/Cargo.lock"]).rust);
  assert.ok(plan("auto", ["apps/relay/src/server.ts"]).multiHost);
  const workflow = file(".github/workflows/dev-verify.yml");
  for (const scope of scopes) {
    assert.ok(workflow.includes(scope));
    const p = plan(scope);
    assert.ok(p.tasks.length || p.platform || p.rust);
    for (const task of p.tasks) assert.ok(commands(task, p, "output").length);
  }
  assert.throws(() => validate("visual", "unknown"));
  assert.throws(() => validate("host", "library"));
  assert.throws(() => commands("unexpected", { ...plan(), tasks: ["unexpected"] }, "output"));
  assert.throws(() => commands("policy", { ...plan(), base: "bad" }, "output"));
});
test("development reporting rejects unexpected skips, cancellations and missing jobs, including native-only runs", () => {
  for (const scope of scopes) {
    const p = plan(scope);
    const results = { plan: "success", tasks: p.tasks.length ? "success" : "skipped" };
    for (const key of ["platform", "ios", "android", "rust"]) results[key] = p[key] ? "success" : "skipped";
    checkDevelopment(p, results);
    for (const key of Object.keys(results)) {
      for (const value of [undefined, "skipped", "cancelled", "failure", "success"]) {
        if (value !== results[key]) assert.throws(() => checkDevelopment(p, { ...results, [key]: value }));
      }
    }
  }
  assert.throws(() => checkDevelopment({}, {}));
});
const repo = "ramulus-ai/ramulus";
const run = {
  id: 42,
  run_attempt: 2,
  path: ".github/workflows/dev-verify.yml",
  head_sha: tree.head,
  head_branch: tree.branch,
  event: "workflow_dispatch",
  head_repository: { full_name: repo },
  display_title: ["Verify", "host", "all", tree.head, tree.baseTip].join(" "),
  conclusion: "success",
};
test("reuse is scoped by repository, event, branch, head, base, scope and scenario", () => {
  assert.equal(selectRun([run], tree, plan("host")), run);
  for (const changes of [
    { path: "release.yml" },
    { head_repository: { full_name: "other/repo" } },
    { head_sha: tree.base },
    { head_branch: "other" },
    { event: "push" },
    { display_title: "other" },
  ]) {
    assert.equal(selectRun([{ ...run, ...changes }], tree, plan("host")), undefined);
  }
  assert.equal(selectRun([run], tree, plan("ui")), undefined);
  const pr = { number: 7, base: { sha: tree.baseTip }, head: { sha: tree.head } };
  const ci = { ...run, path: ".github/workflows/ci.yml", event: "pull_request", pull_requests: [pr] };
  assert.equal(selectRun([run, ci], tree, plan(), pr), ci);
  assert.equal(selectRun([ci], tree, plan(), { ...pr, base: { sha: tree.base } }), undefined);
});
test("receipts never promote incomplete or stale attempts", () => {
  const receipt = {
    version: 1,
    repo,
    head: tree.head,
    tested: tree.head,
    event: run.event,
    run: "42",
    attempt: "2",
    ok: true,
    plan: plan("host"),
    jobs: Object.entries({
      plan: "success",
      tasks: "success",
      ios: "skipped",
      android: "skipped",
      platform: "skipped",
      rust: "skipped",
    }).map(([name, result]) => ({ name, result })),
  };
  assertReceipt(run, receipt);
  for (const change of [
    { attempt: "1" },
    { ok: false },
    { run: "41" },
    { head: tree.base },
    { tested: tree.base },
    { jobs: [] },
    { jobs: [{ name: "plan", result: "success" }] },
    { plan: plan("ui") },
    { repo: "other/repo" },
  ])
    assert.throws(() => assertReceipt(run, { ...receipt, ...change }));
  assert.throws(() => assertReceipt({ ...run, conclusion: "cancelled" }, receipt));
});
test("workflow and contributor instructions stay aligned without expanding release authority", () => {
  const workflow = file(".github/workflows/dev-verify.yml");
  assert.doesNotMatch(workflow, /pull_request_target|secrets\.|write-all|: write|CI gate|release\.yml|push:/);
  assert.match(workflow, /workflow_dispatch:/);
  const rust = file(".github/workflows/ci-rust.yml");
  assert.doesNotMatch(rust, /workflow_dispatch' \|\| inputs/);
  assert.equal((rust.match(/default: true/g) ?? []).length, 4);
  assert.match(workflow, /if: fromJSON\(needs.plan.outputs.plan\).tasks\[0\] != null/);
  assert.match(workflow, /group: dev-verify-.*github.ref.*inputs.scope.*inputs.scenario/);
  const root = ".agents/skills/ramulus-";
  for (const name of ["dev", "ci", "acceptance", "release"]) {
    const src = root + name;
    if (process.platform !== "win32") assert.equal(realpathSync(src), realpathSync(`.claude/skills/ramulus-${name}`));
    if (name !== "release") assert.match(file(`${src}/SKILL.md`), /verify:remote/);
  }
  for (const path of [
    "AGENTS.md",
    "CONTRIBUTING.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "README.md",
    "README.zh-CN.md",
    "scripts/doctor-dev.mjs",
    "docs/en/engineering/verification.md",
    "docs/zh-CN/engineering/verification.md",
  ]) {
    const content = file(path);
    assert.match(content, /verify:local/, path);
    assert.doesNotMatch(content, /L1\.5|verify:changed.{1,30}before push/, path);
  }
});
test("acceptance harnesses run outside the shared verification slot coordinator", () => {
  for (const path of ["scripts/accept-env.ts", "scripts/accept-mobile.ts"]) {
    const source = file(path);
    assert.doesNotMatch(source, /local-budget|reserve\(|releaseBudget|budgetId/, path);
  }
});
function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), "verification-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    RAMULUS_VERIFY_DIR: dir,
    RAMULUS_VERIFY_PARENT: "",
    RAMULUS_VERIFY_SLOTS: "1",
    RAMULUS_VERIFY_WAIT_MS: "0",
  };
  const args = (body) => [
    "--input-type=module",
    "-e",
    `import {reserve,budgetStatus,releaseBudget} from "./scripts/ci/local-budget.mjs";${body}`,
  ];
  const run = (body) => spawnSync(process.execPath, args(body), { env, encoding: "utf8", timeout: 15000 });
  return { dir, env, args, run };
}
test("three concurrent workers share one slot and recover an interrupted owner", { timeout: 30000 }, async (t) => {
  const { env, args, run } = isolated(t);
  const worker = spawn(
    process.execPath,
    args('await reserve("owner");await reserve("nested");console.log("ready");setInterval(()=>{},1000)'),
    { env },
  );
  t.after(() => worker.kill());
  await Promise.race([
    once(worker.stdout, "data"),
    once(worker, "exit").then(() => {
      throw new Error("Worker exited before admission");
    }),
  ]);
  const denied = await Promise.all(
    [1, 2].map(async () => {
      const child = spawn(process.execPath, args('await reserve("other")'), { env });
      const [status] = await once(child, "exit");
      return status;
    }),
  );
  assert.deepEqual(denied, [1, 1]);
  const exited = once(worker, "exit");
  worker.kill("SIGKILL");
  await exited;
  assert.equal(run('await reserve("new")').status, 0);
  assert.equal(run("console.log(JSON.stringify(budgetStatus()))").stdout.trim(), "[]");
});
test("detached acceptance lifetime survives command exit until teardown", (t) => {
  const { dir, run } = isolated(t);
  const path = join(dir, "state.json");
  const lease = run(`console.log(await reserve("test environment",{state:${JSON.stringify(path)}}))`);
  assert.equal(lease.status, 0, lease.stderr);
  writeFileSync(path, JSON.stringify({ budgetId: lease.stdout.trim(), pids: { host: process.pid }, peers: [] }));
  assert.match(run('await reserve("other")').stderr, /occupied by test environment/);
  rmSync(path);
  assert.equal(run('await reserve("other")').status, 0);
});

test("review requires complete, matching captures and reports changes without updating the baseline", (t) => {
  const baseline = isolated(t).dir;
  const current = isolated(t).dir;
  function seed(dir, mutate = false) {
    const shots = [];
    for (const [width, height, tier] of sizes)
      for (const [appearance, locale] of themes) {
        const file = `${["library", `${width}x${height}`, appearance, locale].join("-")}.png`;
        const bytes = Buffer.alloc(1100);
        bytes.write("PNG", 1);
        if (mutate && !shots.length) bytes[100] = 2;
        writeFileSync(join(dir, file), bytes);
        shots.push({ file, valid: true, state: { tier }, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    writeFileSync(join(dir, "visual.json"), JSON.stringify({ ok: true, version: 1, scenario: "library", shots }));
    return shots[0].file;
  }
  seed(baseline);
  const first = seed(current, true);
  const before = file(join(baseline, "visual.json"));
  assert.deepEqual(compareVisuals(current, baseline, "library", current).changed, [first]);
  assert.equal(file(join(baseline, "visual.json")), before);
  assert.throws(() => indexVisuals(current, "shell"));
  writeFileSync(join(current, first), "invalid");
  assert.throws(() => indexVisuals(current, "library"), /Damaged/);
  rmSync(join(current, first));
  assert.throws(() => indexVisuals(current, "library"));
});

test("CLI refuses dirty uploads, deduplicates an uncertain dispatch and attaches after reconciliation", {
  skip: process.platform === "win32",
  timeout: 120000,
}, (t) => {
  const { dir, env } = isolated(t);
  const childEnv = {
    ...env,
    PATH: `${dir}:${process.env.PATH}`,
    GH_CONFIG_DIR: join(dir, ".git", "gh-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GITHUB_TOKEN", "GH_TOKEN"])
    delete childEnv[key];
  const exec = (cmd, args) => spawnSync(cmd, args, { cwd: dir, env: childEnv, encoding: "utf8", timeout: 45000 });
  const git = (...args) => {
    const result = exec("git", args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "feat/check");
  git("remote", "add", "origin", "https://github.com/ramulus-ai/ramulus.git");
  writeFileSync(join(dir, ".gitignore"), "gh\nrequests\nvisible\n");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$1 $2" in
 'api repos/ramulus-ai/ramulus/git/ref/heads/main') echo "{\\"object\\":{\\"sha\\":\\"$BASE\\"}}" ;;
 'api repos/ramulus-ai/ramulus/git/ref/heads/'*) echo "{\\"object\\":{\\"sha\\":\\"$HEAD_SHA\\"}}" ;;
 'api repos/ramulus-ai/ramulus/actions/runs?'*) if test -f visible; then cat visible; else echo '{"workflow_runs":[]}'; fi ;;
 'api repos/ramulus-ai/ramulus/actions/workflows/dev-verify.yml') echo '{"state":"active"}' ;;
 'workflow run') cat >> requests; exit 1 ;;
 *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  git("add", ".gitignore");
  git("commit", "-m", "base");
  childEnv.BASE = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", childEnv.BASE);
  const call = () =>
    exec(process.execPath, [join(process.cwd(), "scripts/verify-remote.mjs"), "run", "--scope", "host"]);
  writeFileSync(join(dir, "README.md"), "pending");
  assert.match(call().stderr, /clean, pushed/);
  git("add", "README.md");
  git("commit", "-m", "task");
  childEnv.HEAD_SHA = git("rev-parse", "HEAD");
  assert.match(call().stderr, /outcome unknown/);
  assert.match(call().stderr, /Pending dispatch/);
  const sent = JSON.parse(file(join(dir, "requests")));
  assert.deepEqual(sent, { head: childEnv.HEAD_SHA, base: childEnv.BASE, scope: "host", scenario: "all" });
  writeFileSync(
    join(dir, "visible"),
    JSON.stringify({
      workflow_runs: [
        {
          ...run,
          head_branch: "feat/check",
          head_sha: sent.head,
          status: "queued",
          conclusion: null,
          display_title: ["Verify", "host", "all", sent.head, sent.base].join(" "),
        },
      ],
    }),
  );
  const attached = call();
  assert.equal(attached.status, 0, attached.stderr);
  assert.equal(JSON.parse(attached.stdout).attached, true);
});

test("report records the tested merge tree separately from the PR head and retains failed results", (t) => {
  const { dir, env } = isolated(t);
  const tested = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify({ pull_request: { head: { sha: tree.head }, base: { sha: tree.baseTip } } }));
  const ciPlan = planForIntegration("pull_request", { commit: tree.base, files: ["README.md"] });
  const results = {
    plan: { result: "success", outputs: { plan: JSON.stringify(ciPlan) } },
    check: { result: "success" },
  };
  for (const name of [
    "verify",
    "build",
    "tests",
    "smoke",
    "rust",
    "platform_windows",
    "platform_macos",
    "ios",
    "android",
  ])
    results[name] = { result: "skipped" };
  const report = () =>
    spawnSync(process.execPath, ["scripts/ci/receipt.mjs"], {
      encoding: "utf8",
      env: {
        ...env,
        GITHUB_WORKFLOW: "CI",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REPOSITORY: repo,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: tested,
        GITHUB_STEP_SUMMARY: join(dir, "report.md"),
        RUNNER_TEMP: dir,
        CI_NEEDS: JSON.stringify(results),
      },
    });
  const ok = report();
  assert.equal(ok.status, 0, ok.stderr);
  const receipt = () => JSON.parse(file(join(dir, "summary.json")));
  assert.equal(receipt().tested, tested);
  assert.equal(receipt().baseTip, tree.baseTip);
  assertReceipt({ ...run, event: "pull_request", path: ".github/workflows/ci.yml" }, receipt());
  results.check.result = "cancelled";
  assert.equal(report().status, 1);
  assert.equal(receipt().ok, false);
});

test("visual verification rejects a missing-glyph fallback even when fonts finished loading", () => {
  let shape;
  const doc = {
    defaultView: { getComputedStyle: () => ({ fontFamily: "sans-serif" }) },
    createElement: () => ({
      getContext: () => ({
        clearRect() {},
        fillText(ch) {
          shape = ch;
        },
      }),
      toDataURL: () => "missing",
    }),
  };
  assert.equal(hasChineseGlyphs(doc), false);
  const canvas = doc.createElement();
  doc.createElement = () => ({ ...canvas, toDataURL: () => shape });
  assert.equal(hasChineseGlyphs(doc), true);
  for (const name of ["ci", "nightly", "dev-verify"]) {
    assert.match(file(`.github/workflows/${name}.yml`), /bash scripts\/ci\/prepare-browser\.sh/);
  }
});

test("partial reruns keep the current gate receipt and only inherit evidence for unchanged successful jobs", () => {
  const selected = { smoke: true, tabletAudit: true };
  const list = ["visual", "acceptance"].map((kind) => ({
    name: `${kind}-42-1`,
    workflow_run: { id: 42, head_sha: tree.head },
  }));
  const producer = {
    name: "Host, H5, tablet and multi-Host smoke",
    run_id: 42,
    head_sha: tree.head,
    runner_name: "runner",
    started_at: "2026-01-01T01:00:00Z",
    completed_at: "2026-01-01T01:02:00Z",
    conclusion: "success",
  };
  const jobs = (attempt, change = {}) => [
    { ...producer, id: attempt * 10, run_attempt: attempt, ...(attempt === 2 ? change : {}) },
  ];
  assert.deepEqual(evidenceNames(run, selected, list, jobs), { visual: "visual-42-1", acceptance: "acceptance-42-1" });
  const split = (attempt, change) => [
    ...jobs(attempt),
    ...jobs(attempt, change).map((j) => ({ ...j, name: "PR advisory", runner_name: "visual" })),
  ];
  assert.deepEqual(evidenceNames(run, selected, list, split), { visual: "visual-42-1", acceptance: "acceptance-42-1" });
  for (const change of [{ conclusion: "failure" }, { started_at: "2026-01-01T02:00:00Z" }]) {
    assert.throws(() => evidenceNames(run, selected, list, (n) => split(n, change)), /Missing visual/);
  }
  assert.throws(() => evidenceNames(run, selected, list, (n) => (n === 1 ? split(n) : jobs(n))), /Missing visual/);
  for (const change of [
    { runner_name: "other" },
    { head_sha: tree.base },
    { run_id: 43 },
    { completed_at: null },
    { started_at: "2026-01-01T03:00:00Z" },
    { conclusion: "failure" },
  ])
    assert.throws(() => evidenceNames(run, selected, list, (n) => jobs(n, change)), /Missing visual/);
  assert.throws(
    () => evidenceNames(run, selected, [list[0], { ...list[1], expired: true }], jobs),
    /Missing acceptance/,
  );
  const current = { ...list[0], name: "visual-42-2" };
  assert.deepEqual(
    evidenceNames(run, { tasks: ["visual", "acceptance"] }, [...list, current], (n) =>
      jobs(n).map((j) => ({ ...j, name: "tasks (acceptance)" })),
    ),
    { visual: "visual-42-2", acceptance: "acceptance-42-1" },
  );
});
