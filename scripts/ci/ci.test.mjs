import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyGate } from "./gate.mjs";
import { changes, eventScope, plan } from "./plan.mjs";
import { npmRevision, requireMainCI } from "./release.mjs";

const sha = "a".repeat(40);
const diff = (...files) => ({ commit: sha, files });
const scope = (file, ...affected) => plan("pull_request", diff(file), () => affected.map((s) => `@ramulus/${s}`));

test("selects the event's real comparison, never the last commit of a multi-commit PR", () => {
  assert.deepEqual(eventScope("push", "refs/heads/main", { before: sha }), ["main", sha]);
  assert.deepEqual(eventScope("push", "refs/heads/feat/foo", {}), ["branch", "origin/main"]);
  assert.deepEqual(eventScope("pull_request", "", { pull_request: { base: { sha } } }), ["pull_request", sha]);
  assert.deepEqual(eventScope("merge_group", "", { merge_group: { base_sha: sha } }), ["merge_group", sha]);
  assert.throws(() => eventScope("pull_request_target", "", {}));
});

test("counts both sides of renames and preserves embedded newlines", () => {
  const files = changes("main", (command, ...args) => {
    if (command === "merge-base") return sha;
    assert.deepEqual(args, ["--name-only", "--no-renames", "-z", sha, "HEAD", "--"]);
    return "apps/web/old.ts\0docs/en/new\nfile.md\0";
  });
  assert.deepEqual(files, diff("apps/web/old.ts", "docs/en/new\nfile.md"));
  assert.equal(
    changes("missing", () => {
      throw new Error("not fetched");
    }),
    null,
  );
  assert.equal(changes("0".repeat(40)), null);
});

test("unresolved diffs and global/shared files fail over to broad checks", () => {
  for (const change of [
    null,
    diff(),
    diff("pnpm-lock.yaml"),
    diff("builtins/skills/a.md"),
    diff("packages/core/src/a.ts"),
    diff("scripts/release.mjs"),
    diff("packages/deleted/a"),
  ]) {
    const p = plan("pull_request", change, () => []);
    assert.equal(p.scope, "full");
    assert.deepEqual(p.shards, ["host", "workbench-ui"]);
    assert.deepEqual(p.builds, ["desktop", "web", "mobile"]);
    assert.equal(p.smoke, true);
  }
});

test("a documentation PR still runs policy checks but schedules no client or native job", () => {
  const p = scope("docs/en/engineering/releases.md");
  assert.equal(p.verify, false);
  assert.deepEqual(p.builds, []);
  assert.deepEqual(p.shards, []);
  assert.equal(p.rust || p.smoke || p.native, false);
});

test("affected consumers drive the build, sharding and smoke selections", () => {
  const web = scope("apps/web/src/install.test.ts", "web");
  assert.deepEqual(web.builds, ["web"]);
  assert.equal(web.base, sha);
  assert.equal(web.smoke, true);
  assert.deepEqual(web.shards, []);
  const shared = scope("packages/workbench-ui/src/x.css", "workbench-ui", "mobile", "desktop", "web");
  assert.deepEqual(shared.shards, ["workbench-ui"]);
  assert.deepEqual(shared.builds, ["desktop", "web", "mobile"]);
  assert.equal(shared.native, false);
  assert.equal(scope("apps/mobile/ios/App/Info.plist", "mobile").native, true);
  assert.equal(scope("native/computer/crates/a/Cargo.toml").rust, true);
  assert.equal(scope("scripts/license-policy.mjs").rust, true);
  const quick = plan("branch", diff("packages/core/x.ts"));
  assert.equal(quick.verify, true);
  assert.deepEqual(quick.shards, []);
  assert.deepEqual(quick.builds, []);
  assert.equal(quick.smoke, false);
});

test("merge group and main always run workspace regression, nightly and manual are cold and native", () => {
  for (const event of ["merge_group", "main", "schedule", "workflow_dispatch"]) {
    const p = plan(event, diff("README.md"));
    assert.equal(p.scope, "full");
    assert.equal(p.cold, ["schedule", "workflow_dispatch"].includes(event));
    assert.equal(p.native, p.cold);
    assert.equal(p.rust, p.cold);
  }
});

const passed = {
  check: "success",
  verify: "success",
  build: "success",
  tests: "success",
  smoke: "success",
  rust: "success",
  native: "success",
};
test("gate rejects missing, failed, cancelled or unexpectedly skipped work", () => {
  const all = plan("schedule", null);
  verifyGate(all, passed);
  for (const name of Object.keys(passed)) {
    for (const result of [undefined, "failure", "cancelled", "skipped"]) {
      assert.throws(() => verifyGate(all, { ...passed, [name]: result }));
    }
  }
  const skipped = Object.fromEntries(
    Object.keys(passed).map((name) => [name, name === "check" ? "success" : "skipped"]),
  );
  verifyGate(scope("README.md"), skipped);
  assert.throws(() => verifyGate(plan("branch", diff("README.md")), skipped));
  assert.throws(() => verifyGate(null, passed));
});

const run = {
  id: 42,
  head_sha: sha,
  head_branch: "main",
  path: ".github/workflows/ci.yml",
  event: "push",
  status: "completed",
  conclusion: "success",
  html_url: "run/42",
};
const gate = { name: "CI gate", conclusion: "success", head_sha: sha };
function evidence(runs, jobs) {
  return requireMainCI(sha, (path) => {
    if (path === "actions/runs/42/jobs?filter=latest&per_page=100") return { jobs };
    assert.equal(path, `actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`);
    return { workflow_runs: runs };
  });
}
test("release requires the latest matching main run and its unique successful gate", () => {
  assert.equal(evidence([run], [gate]), run.html_url);
  assert.throws(() => evidence([], []));
  for (const change of [
    { path: "other" },
    { head_sha: "other" },
    { event: "workflow_dispatch" },
    { head_branch: "topic" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
  ]) {
    assert.throws(() => evidence([{ ...run, ...change }, run], [gate]));
  }
  for (const jobs of [[], [gate, gate], [{ ...gate, head_sha: "wrong" }], [{ ...gate, conclusion: "skipped" }]])
    assert.throws(() => evidence([run], jobs));
  assert.throws(
    () =>
      requireMainCI(sha, () => {
        throw new Error("API offline");
      }),
    /API offline/,
  );
});

test("npm staging verifies the annotated tag's commit independently of dispatch HEAD", () => {
  assert.equal(
    npmRevision("1.2.3", (path) =>
      path === "git/ref/tags/npm-v1.2.3"
        ? { object: { type: "tag", sha } }
        : { tag: "npm-v1.2.3", object: { type: "commit", sha } },
    ),
    sha,
  );
  assert.throws(() => npmRevision("1.2.3", () => ({ object: { type: "commit", sha } })));
  assert.throws(() => npmRevision("../main", () => null));
});

test("the main ruleset pins the single gate to GitHub Actions and requires the queue", () => {
  const ruleset = JSON.parse(readFileSync(new URL("../../.github/rulesets/main-ci.json", import.meta.url), "utf8"));
  assert.deepEqual(ruleset.conditions.ref_name, { include: ["refs/heads/main"], exclude: [] });
  assert.deepEqual(ruleset.bypass_actors, []);
  const rules = Object.fromEntries(ruleset.rules.map((r) => [r.type, r.parameters]));
  assert.deepEqual(rules.required_status_checks.required_status_checks, [
    { context: "CI gate", integration_id: 15368 },
  ]);
  assert.equal(rules.pull_request.required_review_thread_resolution, true);
  assert.equal(rules.merge_queue.grouping_strategy, "ALLGREEN");
});

test("native jobs consume one shared mobile build and have no release credentials", () => {
  const native = readFileSync(new URL("../../.github/workflows/ci-native.yml", import.meta.url), "utf8");
  assert.match(native, /boot --platform ios --headless --timeout 6m --json/);
  for (const command of ["install", "launch", "shutdown"]) {
    assert.ok(native.includes(`accept:mobile ${command} --platform ios --device "$SIMULATOR_UDID"`));
  }
  assert.equal(native.match(/--skip-web-build/g).length, 2);
  assert.equal(native.match(/name: ci-mobile-bundle/g).length, 2);
  assert.doesNotMatch(native, /secrets\.|id-token:\s*write/);
  for (const input of [
    "apps/mobile/ios/App/Info.plist",
    "apps/mobile/android/gradle.properties",
    "scripts/accept-mobile.ts",
  ]) {
    const p = scope(input, "mobile");
    assert.ok(p.native && p.builds.includes("mobile"));
  }
});

test("the required check has no paths filter, and release jobs depend on verified evidence", () => {
  const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const ci = read("ci");
  assert.match(ci, /merge_group:\s+types: \[checks_requested\]/);
  assert.doesNotMatch(ci, /paths(-ignore)?:/);
  assert.match(ci, /name: CI gate\s+needs: \[check, verify, build, tests, smoke, rust, native\]\s+if: always\(\)/);
  assert.doesNotMatch(read("branch"), /name: CI gate/);
  for (const [file, job] of [
    ["release-desktop", "preflight"],
    ["release-mobile", "web-bundle"],
    ["npm-stage", "stage"],
  ]) {
    assert.ok(read(file).includes(`  ${job}:\n    needs: revision`));
    assert.ok(read(file).includes("uses: ./.github/workflows/require-ci.yml"));
  }
});
