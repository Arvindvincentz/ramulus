import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { verifyGate } from "./gate.mjs";
import { changes, eventScope, plan } from "./plan.mjs";
import { npmRevision, requireMainCI } from "./release.mjs";

const sha = "a".repeat(40);
const diff = (...files) => ({ commit: sha, files });
const scope = (file, ...affected) => plan("pull_request", diff(file), () => affected.map((s) => `@ramulus/${s}`));

test("selects the event's real comparison, never the last commit of a multi-commit PR", () => {
  assert.deepEqual(eventScope("push", "refs/heads/main", { before: sha }), ["main", sha]);
  assert.throws(() => eventScope("push", "refs/heads/feat/foo", {}));
  assert.deepEqual(eventScope("pull_request", "", { pull_request: { base: { sha } } }), ["pull_request", sha]);
  assert.deepEqual(eventScope("schedule", "", {}), ["schedule", null]);
  assert.deepEqual(eventScope("workflow_dispatch", "", {}), ["workflow_dispatch", null]);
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
  assert.equal(p.rust || p.smoke || p.ios || p.android, false);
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
  assert.equal(shared.ios || shared.android, false);
  assert.equal(scope("native/computer/crates/a/Cargo.toml").rust, true);
  assert.equal(scope("scripts/license-policy.mjs").rust, true);
});

test("policy and platform checks do not force unrelated workspace or Rust jobs", () => {
  const policy = diff("scripts/ci/ci.test.mjs", ".github/rulesets/main-ci.json", "scripts/ci/protect-main.mjs");
  assert.deepEqual(plan("pull_request", policy), scope("README.md"));
  const driver = scope(".github/workflows/ci-rust.yml");
  assert.ok(driver.rust && !driver.verify && !driver.ios && !driver.android);
  const mixed = plan(
    "pull_request",
    diff(...policy.files, "apps/web/src/main.ts", ".github/workflows/ci-ios.yml"),
    () => ["@ramulus/web"],
  );
  assert.deepEqual(mixed.builds, ["web", "mobile"]);
  assert.ok(mixed.verify && mixed.smoke && mixed.ios && !mixed.android && !mixed.rust);
  assert.equal(scope("scripts/ci/plan.mjs").scope, "full");
});

test("platform inputs select independent native jobs and always produce their bundle", () => {
  for (const [input, ios, android] of [
    ["apps/mobile/ios/App/Info.plist", true, false],
    [".github/workflows/ci-ios.yml", true, false],
    ["apps/mobile/android/gradle.properties", false, true],
    ["apps/mobile/scripts/build-android.ts", false, true],
    [".github/workflows/ci-android.yml", false, true],
    ["apps/mobile/scripts/verify-package.mjs", true, true],
    ["apps/mobile/capacitor.config.ts", true, true],
    ["scripts/accept-mobile.ts", true, true],
  ]) {
    const p = scope(input, "mobile");
    assert.deepEqual([p.ios, p.android, p.rust], [ios, android, false], input);
    assert.deepEqual(p.builds, ["mobile"], input);
  }
  for (const change of [
    null,
    diff(),
    diff("apps/mobile/package.json"),
    diff("apps/mobile/ios/a", "apps/mobile/android/b"),
  ]) {
    const p = plan("pull_request", change, () => ["@ramulus/mobile"]);
    assert.ok(p.ios && p.android && p.builds.includes("mobile"));
  }
});

test("main keeps full workspace coverage, nightly and manual are cold and native", () => {
  for (const event of ["main", "schedule", "workflow_dispatch"]) {
    const p = plan(event, diff("README.md"));
    assert.equal(p.scope, "full");
    assert.equal(p.cold, ["schedule", "workflow_dispatch"].includes(event));
    assert.equal(p.ios, p.cold);
    assert.equal(p.android, p.cold);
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
  ios: "success",
  android: "success",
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
  assert.throws(() => verifyGate({ ...all, event: "branch" }, passed));
  const iosOnly = scope(".github/workflows/ci-ios.yml");
  const selected = { ...skipped, build: "success", ios: "success" };
  verifyGate(iosOnly, selected);
  assert.throws(() => verifyGate(iosOnly, { ...selected, ios: "skipped" }));
  assert.throws(() => verifyGate(iosOnly, { ...selected, android: "success" }));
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

test("main requires an up-to-date PR, resolved reviews and the GitHub Actions gate", () => {
  const ruleset = JSON.parse(readFileSync(new URL("../../.github/rulesets/main-ci.json", import.meta.url), "utf8"));
  assert.deepEqual(ruleset.conditions.ref_name, { include: ["refs/heads/main"], exclude: [] });
  assert.deepEqual(ruleset.bypass_actors, []);
  const rules = Object.fromEntries(ruleset.rules.map((r) => [r.type, r.parameters]));
  assert.deepEqual(rules.required_status_checks.required_status_checks, [
    { context: "CI gate", integration_id: 15368 },
  ]);
  assert.equal(rules.pull_request.required_review_thread_resolution, true);
  assert.equal(rules.required_status_checks.strict_required_status_checks_policy, true);
  assert.deepEqual(Object.keys(rules).sort(), ["pull_request", "required_status_checks"]);
});

test("native jobs consume one shared mobile build and have no release credentials", () => {
  const ios = readFileSync(new URL("../../.github/workflows/ci-ios.yml", import.meta.url), "utf8");
  assert.match(ios, /boot --platform ios --headless --timeout 6m --json/);
  for (const command of ["install", "launch", "shutdown"]) {
    assert.ok(ios.includes(`accept:mobile ${command} --platform ios --device "$SIMULATOR_UDID"`));
  }
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  for (const platform of ["ios", "android"]) {
    const native = readFileSync(new URL(`../../.github/workflows/ci-${platform}.yml`, import.meta.url), "utf8");
    assert.match(native, /--skip-web-build/);
    assert.match(native, /name: ci-mobile-bundle/);
    assert.ok(
      ci.includes(
        `  ${platform}:\n    needs: [check, build]\n    if: fromJSON(needs.check.outputs.plan).${platform}\n    uses: ./.github/workflows/ci-${platform}.yml`,
      ),
    );
  }
});

test("the required check has no paths filter, and release jobs depend on verified evidence", () => {
  const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const ci = read("ci");
  assert.match(ci, /pull_request:\s+branches: \[main\]/);
  assert.match(ci, /push:\s+branches: \[main\]/);
  assert.doesNotMatch(ci, /merge_group:/);
  assert.doesNotMatch(ci, /paths(-ignore)?:/);
  assert.match(
    ci,
    /name: CI gate\s+needs: \[check, verify, build, tests, smoke, rust, ios, android\]\s+if: always\(\)/,
  );
  assert.equal(existsSync(new URL("../../.github/workflows/branch.yml", import.meta.url)), false);
  for (const [file, job] of [
    ["release-desktop", "preflight"],
    ["release-mobile", "web-bundle"],
    ["npm-stage", "stage"],
  ]) {
    assert.ok(read(file).includes(`  ${job}:\n    needs: revision`));
    assert.ok(read(file).includes("uses: ./.github/workflows/require-ci.yml"));
  }
});
