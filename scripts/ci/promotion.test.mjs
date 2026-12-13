import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { approved, checkRelease, ensureTag, publish, requireApproval } from "../promote.mjs";
import { checkDownloads, checkManifests, openCandidate, seal } from "../release-assets.mjs";
import { candidate, repository, verifySource } from "../release-candidate.mjs";
import { checkEnvironment } from "../release-environments.mjs";
import { checkOrigin } from "../release-handoff.mjs";
import { selectVersion } from "../release-version.mjs";

const revision = "e".repeat(40);
const info = {
  ...candidate([], "beta", "v1.2.0-beta.10", "[important] Correct reconnect", revision),
  runId: "37",
  signed: true,
  publishable: true,
  notes: "Review changes",
};
const env = {
  GITHUB_REPOSITORY: repository,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_RUN_ID: "37",
};
const reviews = [{ state: "approved", user: { type: "User" }, environments: [{ name: "desktop-release" }] }];

test("version selection follows numeric beta order, closes an open beta and starts the next patch", () => {
  const tags = ["npm-v2.0.0", "host-v3.0.0", "mobile-v2.0.0", "v1.2.0-beta.10", "v1.2.0-beta.9", "v1.1.9"];
  assert.equal(selectVersion([], "stable").tag, "v0.1.0");
  assert.equal(selectVersion(tags, "beta").tag, "v1.2.0-beta.11");
  assert.equal(selectVersion(tags, "stable").previous, "v1.1.9");
  assert.equal(selectVersion(tags, "stable").tag, "v1.2.0");
  tags.push("v1.2.0");
  assert.equal(selectVersion(tags, "beta").tag, "v1.2.1-beta.1");
  assert.equal(selectVersion(tags, "stable").tag, "v1.2.1");
  assert.throws(() => selectVersion(tags, "beta", "v1.3.0"));
  assert.throws(() => selectVersion(tags, "stable", "v1.2.0"));
  assert.throws(() => selectVersion(tags, "stable", "v1.1.9"));
  for (const summary of ["bad\nKEY=value", "\rvalue", "a".repeat(161)])
    assert.throws(() => candidate([], "beta", "", summary, revision));
});

test("distribution requires human review in the right environment on the exact main run", () => {
  requireApproval("desktop-release", env, (path) => {
    assert.equal(path, "actions/runs/37/approvals");
    return reviews;
  });
  assert.ok(!approved(reviews, "testflight"));
  for (const patch of [{ state: "rejected" }, { user: { type: "Bot" } }, { environments: [] }])
    assert.throws(() => requireApproval("desktop-release", env, () => [{ ...reviews[0], ...patch }]));
  for (const patch of [
    { GITHUB_REPOSITORY: "fork/repo" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/tags/main" },
  ])
    assert.throws(() => requireApproval("desktop-release", { ...env, ...patch }, () => reviews));
  assert.throws(() => verifySource(revision, () => ({ commit: { sha: "f".repeat(40) } })), /main moved/);
  const data = {
    deployment_branch_policy: { custom_branch_policies: true },
    protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "Team" }] }],
  };
  const policies = { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] };
  checkEnvironment("desktop-release", data, policies);
  assert.throws(() => checkEnvironment("desktop-release", { ...data, protection_rules: [] }, policies));
  assert.throws(() => checkEnvironment("desktop-release", data, { ...policies, total_count: 2 }));
});

test("candidate assembly binds the planned version, summary, updater hashes and every public byte", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "candidate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [target, exts] of [
    ["mac-arm64", ["zip", "dmg"]],
    ["mac-x64", ["zip", "dmg"]],
    ["win-x64", ["exe", "exe.blockmap"]],
    ["linux-x64", ["deb", "rpm", "AppImage"]],
  ]) {
    const dir = join(root, `ramulus-desktop-${target}-beta`);
    mkdirSync(dir);
    for (const ext of exts)
      writeFileSync(
        join(
          dir,
          `Ramulus-${info.version}-${target === "linux-x64" ? (ext === "deb" ? "linux-amd64" : "linux-x86_64") : target}.${ext}`,
        ),
        target,
      );
  }
  writeFileSync(join(root, "ramulus-desktop-linux-x64-beta/Ramulus-computer-source.tar.gz"), "source");
  mkdirSync(join(root, "ramulus-web"));
  for (const name of ["Ramulus-web.tar.gz", "ramulus-release.json"])
    writeFileSync(join(root, "ramulus-web", name), name);
  const dir = join(root, "ramulus-manifests");
  const script = fileURLToPath(new URL("../../apps/desktop/scripts/release-metadata.mjs", import.meta.url));
  execFileSync(process.execPath, [script, "assemble", root, dir], {
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF_TYPE: "branch",
      RAMULUS_CANDIDATE_TAG: info.tag,
      CANDIDATE_SUMMARY: info.summary,
    },
  });
  const extra = join(root, "ramulus-desktop-linux-x64-beta", `Ramulus-${info.version}-extra.exe`);
  writeFileSync(extra, "unexpected");
  await assert.rejects(seal(root, dir, info, info.notes), /Unexpected installer/);
  rmSync(extra);
  const digest = await seal(root, dir, info, info.notes);
  const expected = { ...info, digest };
  const record = await openCandidate(root, expected);
  const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  assert.equal(read("beta.yml").ramulusSummary, "Correct reconnect");
  assert.throws(() => checkManifests(record.files, (name) => ({ ...read(name), ramulusSummary: "different" }), info));
  assert.throws(() =>
    checkManifests(
      record.files.map((f) => ({ ...f, sha512: "bad" })),
      read,
      info,
    ),
  );
  for (const patch of [{ digest: "drift" }, { revision: "new" }, { channel: "stable" }, { runId: "other" }])
    await assert.rejects(openCandidate(root, { ...expected, ...patch }));
  const downloads = join(root, "download");
  mkdirSync(downloads);
  copyFileSync(join(dir, "candidate.json"), join(downloads, "candidate.json"));
  for (const file of record.files) copyFileSync(join(root, file.path), join(downloads, file.name));
  assert.equal((await checkDownloads(downloads, digest)).revision, revision);
  writeFileSync(join(downloads, "beta.yml"), "changed");
  await assert.rejects(checkDownloads(downloads, digest), /Bad download/);
  writeFileSync(join(root, record.files[0].path), "changed");
  await assert.rejects(openCandidate(root, expected), /Changed candidate/);
  writeFileSync(join(dir, "candidate.json"), JSON.stringify({ ...record, publishable: false }));
  const { hash } = await import("../release-assets.mjs");
  await assert.rejects(openCandidate(root, { ...info, digest: hash(join(dir, "candidate.json")) }), /Rehearsal/);
});

test("a partial draft resumes only for the same approved tag and matching assets", () => {
  const digest = "d".repeat(64);
  const record = { ...info, files: [{ name: "app.zip", sha256: "abc", path: "ramulus-platform/app.zip" }] };
  let tag, ref, draft;
  const run = {
    path: ".github/workflows/ci.yml",
    head_sha: revision,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    id: 2,
  };
  let interrupted = true;
  const request = (path, body) => {
    if (path === "branches/main") return { commit: { sha: revision } };
    if (path.startsWith("actions/workflows/")) return { workflow_runs: [run] };
    if (path === "actions/runs/37")
      return { ...run, event: "workflow_dispatch", path: ".github/workflows/release-desktop.yml" };
    if (path === "actions/runs/37/approvals") return reviews;
    if (path.startsWith("actions/runs/2/jobs"))
      return { jobs: [{ name: "CI gate", head_sha: revision, conclusion: "success" }] };
    if (path === "releases?per_page=100") return draft ? [draft] : [];
    if (path.startsWith("git/matching-refs/")) return ref ? [ref] : [];
    if (path === "git/tags") {
      assert.ok(!tag);
      tag = { ...body, object: { type: "commit", sha: body.object } };
      return { sha: "refsha" };
    }
    if (path === "git/refs") {
      ref = { ref: body.ref, object: { type: "tag", sha: body.sha } };
      return ref;
    }
    if (path === "git/tags/refsha") return tag;
    if (path === "releases") {
      draft = { ...body, assets: [], id: 4 };
      return draft;
    }
    if (path === "releases/4" || path === `releases/tags/${info.tag}`) return Object.assign(draft, body);
    throw Error(path);
  };
  const upload = (tagName, paths) => {
    assert.equal(tagName, info.tag);
    if (interrupted) {
      draft.assets.push({ name: "app.zip", state: "uploaded", digest: "sha256:abc" });
      interrupted = false;
      throw Error("interrupted upload");
    }
    assert.deepEqual(paths, ["ramulus-manifests/candidate.json"]);
    draft.assets.push({ name: "candidate.json", state: "uploaded", digest: `sha256:${digest}` });
  };
  const retry = () => publish(record, digest, ".", { env, request, upload, tags: () => (ref ? [info.tag] : []) });
  assert.throws(retry, /interrupted upload/);
  assert.throws(() => ensureTag({ ...info, runId: "other" }, digest, request), /another candidate/);
  assert.throws(() => checkRelease(draft, record, digest, true), /Incomplete/);
  assert.throws(
    () => checkRelease({ ...draft, assets: [{ name: "unexpected" }] }, record, digest, true, true),
    /Unexpected/,
  );
  retry();
  assert.equal(draft.make_latest, "false");
  assert.equal(draft.draft, false);
  assert.throws(retry, /Already public/);
  assert.throws(() => checkOrigin(info.tag, record, digest, request), /immutable/);
  draft.immutable = true;
  const before = structuredClone(draft);
  publish(record, digest, ".", {
    env,
    request: (path, body) => {
      assert.equal(body, undefined, "A public retry must be read-only");
      return request(path);
    },
    upload: () => assert.fail("Unexpected upload"),
  });
  assert.deepEqual(draft, before);
  checkOrigin(info.tag, record, digest, request);
  assert.throws(() => checkOrigin(info.tag, { ...record, signed: false }, digest, request));
});

test("only unsigned Desktop rehearsals trade optimization for packaging speed", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/release-desktop.yml", import.meta.url), "utf8");
  for (const input of ["sign_macos", "require_signing"]) {
    const block = workflow.split(`      ${input}:\n`)[1].split("\n        default: ")[1];
    assert.ok(block.startsWith("false\n"));
  }
  assert.match(
    workflow,
    /FAST_REHEARSAL: \$\{\{ inputs\.operation == 'rehearsal' && !inputs\.sign_macos && !inputs\.require_signing \}\}/,
  );
  const fastPaths = workflow.split('if [[ "$FAST_REHEARSAL" == true ]]; then').slice(1);
  assert.equal(fastPaths.length, 2);
  assert.match(fastPaths[0].split("fi\n")[0], /CARGO_PROFILE_RELEASE_LTO=off/);
  assert.match(fastPaths[1].split("fi\n")[0], /ELECTRON_BUILDER_COMPRESSION_LEVEL=1/);
  assert.match(workflow, /REQUIRE_SIGNING: \$\{\{ inputs.operation == 'candidate' \|\|/);
  assert.match(workflow, /Verify release signatures in packaged artifacts\s+if: .*inputs.operation == 'candidate'/);
  assert.match(workflow, /desktop-clients\.mjs stage[\s\S]*VITE_RAMULUS_WEB_MODE: remote/);
  assert.match(workflow, /pattern: desktop-clients-\$\{\{ github\.run_attempt \}\}/);
});

test("release workflows keep fork CI, signing and individual publication destinations separate", () => {
  const read = (file) => readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), "utf8");
  const desktop = read("release-desktop");
  assert.doesNotMatch(desktop, /^ {2}push:/m);
  assert.match(desktop, /default: rehearsal/);
  assert.match(desktop, /if: inputs.operation == 'candidate'.*\n {4}environment: desktop-release/);
  assert.equal(desktop.match(/contents: write/g).length, 1);
  assert.doesNotMatch(desktop.split("  publish:\n")[1], /install|electron-builder|--clobber/);
  const mobile = read("release-mobile");
  assert.doesNotMatch(mobile, /- "v\*"/);
  assert.doesNotMatch(mobile.split("  testflight:\n")[0], /APP_STORE_CONNECT_API_KEY/);
  assert.match(mobile, /environment: testflight/);
  assert.match(read("npm-stage"), /environment: npm-staging/);
  assert.match(read("release-handoff"), /inputs.target }}-handoff/);
  for (const file of ["ci", "ci-ios", "ci-android", "ci-rust"])
    assert.doesNotMatch(read(file), /pull_request_target|secrets\.|id-token: write|contents: write/);
});
