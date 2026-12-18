import assert from "node:assert/strict";
import test from "node:test";
import { buildCargoCommands, normalizeHostOs, selectChangedCrates, selectHostCrates } from "../computer-test.mjs";
import { planLocalVerification } from "./verify-plan.mjs";

const MOCK_RUST_WORKSPACE = {
  packages: [
    {
      name: "ramulus-computer",
      dir: "native/computer/crates/ramulus-computer",
      internalDeps: [
        "ramulus-computer-contract",
        "ramulus-computer-core",
        "ramulus-computer-linux",
        "ramulus-computer-macos",
        "ramulus-computer-overlay",
        "ramulus-computer-runtime",
        "ramulus-computer-windows",
        "ramulus-media-browser",
        "ramulus-media-core",
        "ramulus-media-rtc",
        "ramulus-media-transport",
        "ramulus-relay-core",
      ],
    },
    { name: "ramulus-computer-contract", dir: "native/computer/crates/ramulus-computer-contract", internalDeps: [] },
    {
      name: "ramulus-computer-core",
      dir: "native/computer/crates/ramulus-computer-core",
      internalDeps: ["ramulus-computer-contract", "ramulus-media-core"],
    },
    {
      name: "ramulus-computer-linux",
      dir: "native/computer/crates/ramulus-computer-linux",
      internalDeps: [
        "ramulus-computer-contract",
        "ramulus-computer-core",
        "ramulus-computer-overlay",
        "ramulus-media-core",
      ],
    },
    {
      name: "ramulus-computer-macos",
      dir: "native/computer/crates/ramulus-computer-macos",
      internalDeps: [
        "ramulus-computer-contract",
        "ramulus-computer-core",
        "ramulus-computer-overlay",
        "ramulus-media-core",
        "ramulus-computer-motion",
      ],
    },
    { name: "ramulus-computer-motion", dir: "native/computer/crates/ramulus-computer-motion", internalDeps: [] },
    {
      name: "ramulus-computer-overlay",
      dir: "native/computer/crates/ramulus-computer-overlay",
      internalDeps: ["ramulus-computer-contract", "ramulus-computer-core", "ramulus-computer-motion"],
    },
    {
      name: "ramulus-computer-runtime",
      dir: "native/computer/crates/ramulus-computer-runtime",
      internalDeps: [
        "ramulus-computer-contract",
        "ramulus-computer-core",
        "ramulus-computer-linux",
        "ramulus-computer-macos",
        "ramulus-computer-windows",
      ],
    },
    {
      name: "ramulus-computer-uia",
      dir: "native/computer/crates/ramulus-computer-uia",
      internalDeps: ["ramulus-computer-core", "ramulus-computer-windows"],
    },
    {
      name: "ramulus-computer-windows",
      dir: "native/computer/crates/ramulus-computer-windows",
      internalDeps: ["ramulus-computer-contract", "ramulus-computer-core"],
    },
    {
      name: "ramulus-media-browser",
      dir: "native/computer/crates/ramulus-media-browser",
      internalDeps: ["ramulus-media-core"],
    },
    { name: "ramulus-media-core", dir: "native/computer/crates/ramulus-media-core", internalDeps: [] },
    {
      name: "ramulus-media-rtc",
      dir: "native/computer/crates/ramulus-media-rtc",
      internalDeps: ["ramulus-media-core"],
    },
    {
      name: "ramulus-media-transport",
      dir: "native/computer/crates/ramulus-media-transport",
      internalDeps: ["ramulus-media-core"],
    },
    {
      name: "ramulus-relay-core",
      dir: "native/computer/crates/ramulus-relay-core",
      internalDeps: ["ramulus-media-core"],
    },
  ],
};

const MOCK_TS_PACKAGES = new Map([
  ["packages/core", { dir: "packages/core", name: "@ramulus/core", hasTypecheck: true, hasTest: true }],
  [
    "packages/workbench-ui",
    { dir: "packages/workbench-ui", name: "@ramulus/workbench-ui", hasTypecheck: true, hasTest: true },
  ],
  ["apps/host", { dir: "apps/host", name: "@ramulus/host", hasTypecheck: true, hasTest: true }],
  [
    "packages/relay-transport",
    { dir: "packages/relay-transport", name: "@ramulus/relay-transport", hasTypecheck: true, hasTest: true },
  ],
]);

test("computer-test auto-discovers all host-OS-compatible crates including media, relay, and newly added crates", () => {
  assert.equal(normalizeHostOs("darwin"), "macos");
  assert.equal(normalizeHostOs("win32"), "windows");
  assert.equal(normalizeHostOs("linux"), "linux");

  const linux = selectHostCrates(MOCK_RUST_WORKSPACE, "linux");
  assert.equal(linux.all.length, 12);
  assert.ok(linux.standard.includes("ramulus-computer-linux"));
  assert.ok(linux.standard.includes("ramulus-computer"));
  assert.ok(linux.standard.includes("ramulus-computer-runtime"));
  assert.ok(linux.standard.includes("ramulus-media-core"));
  assert.ok(linux.standard.includes("ramulus-relay-core"));
  assert.deepEqual(linux.excluded, ["ramulus-computer-macos", "ramulus-computer-uia", "ramulus-computer-windows"]);
  assert.deepEqual(linux.libOnly, []);

  const windows = selectHostCrates(MOCK_RUST_WORKSPACE, "windows");
  assert.equal(windows.all.length, 13);
  assert.deepEqual(windows.libOnly, ["ramulus-computer-uia"]);
  assert.ok(!windows.standard.includes("ramulus-computer-uia"));
  assert.deepEqual(windows.excluded, ["ramulus-computer-linux", "ramulus-computer-macos"]);

  const withFutureCrate = {
    packages: [
      ...MOCK_RUST_WORKSPACE.packages,
      { name: "ramulus-future-codec", dir: "native/computer/crates/ramulus-future-codec", internalDeps: [] },
    ],
  };
  assert.ok(selectHostCrates(withFutureCrate, "linux").standard.includes("ramulus-future-codec"));
  assert.ok(selectHostCrates(withFutureCrate, "macos").standard.includes("ramulus-future-codec"));
});

test("computer-test --changed scopes strictly to touched crates (and optional transitive host consumers)", () => {
  const directOnly = selectChangedCrates(
    MOCK_RUST_WORKSPACE,
    ["native/computer/crates/ramulus-relay-core/src/noise.rs"],
    "macos",
    { transitive: false },
  );
  assert.deepEqual(directOnly.all, ["ramulus-relay-core"]);

  const transitive = selectChangedCrates(
    MOCK_RUST_WORKSPACE,
    ["native/computer/crates/ramulus-relay-core/src/noise.rs"],
    "macos",
    { transitive: true },
  );
  assert.deepEqual(transitive.all, ["ramulus-computer", "ramulus-relay-core"]);

  const otherOsOnly = selectChangedCrates(
    MOCK_RUST_WORKSPACE,
    ["native/computer/crates/ramulus-computer-linux/src/x11.rs"],
    "macos",
    { transitive: true },
  );
  assert.deepEqual(otherOsOnly.all, []);

  const manifestChange = selectChangedCrates(MOCK_RUST_WORKSPACE, ["native/computer/Cargo.lock"], "linux");
  assert.equal(manifestChange.fullHost, true);
  assert.equal(manifestChange.all.length, 12);

  const winCmds = buildCargoCommands({
    mode: "ci",
    selection: selectHostCrates(MOCK_RUST_WORKSPACE, "windows"),
    runner: "nextest",
    locked: true,
    profile: "ci",
  });
  assert.equal(winCmds.length, 2);
  assert.equal(winCmds[0].label, "nextest");
  assert.equal(winCmds[1].label, "nextest-lib");
  assert.ok(winCmds[1].args.includes("--lib"));
  assert.ok(winCmds[1].args.includes("ramulus-computer-uia"));

  const localCmds = buildCargoCommands({
    mode: "changed",
    selection: directOnly,
    runner: "cargo",
    checkDaemon: true,
  });
  assert.deepEqual(
    localCmds.map((c) => c.label),
    ["cargo-test", "check-daemon"],
  );
});

test("verify-plan separates fast reproduction from affected package checks and auto-selects matching side-checks", () => {
  const uiFast = planLocalVerification({
    mode: "fast",
    changedFiles: ["packages/workbench-ui/src/ui/Dialog.tsx", "packages/workbench-ui/src/ui/Dialog.test.tsx"],
    baseCommit: "HEAD",
    packagesByDir: MOCK_TS_PACKAGES,
    root: "/nonexistent-root",
  });
  assert.equal(uiFast.checks.fullRootCheck, false);
  assert.equal(uiFast.checks.fastBiome, true);
  assert.equal(uiFast.checks.arch, false);
  assert.equal(uiFast.checks.deadcode, false);
  assert.equal(uiFast.checks.docsI18n, false);
  assert.equal(uiFast.checks.ciContracts, false);
  assert.equal(uiFast.checks.licenses, false);
  assert.equal(uiFast.checks.rust, false);
  assert.equal(uiFast.packages.length, 1);
  assert.deepEqual(uiFast.packages[0].relatedInputs, ["src/ui/Dialog.tsx"]);
  assert.deepEqual(uiFast.packages[0].testFiles, ["src/ui/Dialog.test.tsx"]);
  assert.ok(uiFast.deferredToCi.length > 0);

  const siblingFast = planLocalVerification({
    mode: "fast",
    changedFiles: ["packages/workbench-ui/src/ui/Disclosure.tsx"],
    baseCommit: "HEAD",
    packagesByDir: MOCK_TS_PACKAGES,
  });
  assert.deepEqual(siblingFast.packages[0].testFiles, ["src/ui/Disclosure.test.tsx"]);
  assert.deepEqual(siblingFast.packages[0].relatedInputs, []);

  const docsAndScripts = planLocalVerification({
    mode: "changed",
    changedFiles: ["docs/en/engineering/verification.md", "scripts/ci/plan.mjs"],
    baseCommit: "a".repeat(40),
    packagesByDir: MOCK_TS_PACKAGES,
  });
  assert.equal(docsAndScripts.checks.fullRootCheck, false);
  assert.equal(docsAndScripts.checks.arch, true);
  assert.equal(docsAndScripts.checks.deadcode, false);
  assert.equal(docsAndScripts.checks.docsI18n, true);
  assert.equal(docsAndScripts.checks.ciContracts, true);
  assert.equal(docsAndScripts.checks.licenses, false);

  const manifestEdit = planLocalVerification({
    mode: "changed",
    changedFiles: ["packages/relay-transport/package.json"],
    baseCommit: "a".repeat(40),
    packagesByDir: MOCK_TS_PACKAGES,
  });
  assert.equal(manifestEdit.checks.licenses, true);
  assert.equal(manifestEdit.checks.deadcode, true);

  const biomeConfigEdit = planLocalVerification({
    mode: "changed",
    changedFiles: ["biome.json"],
    baseCommit: "a".repeat(40),
    packagesByDir: MOCK_TS_PACKAGES,
  });
  assert.equal(biomeConfigEdit.checks.fullRootCheck, true);
  assert.deepEqual(biomeConfigEdit.deferredToCi, []);

  const rustEdit = planLocalVerification({
    mode: "fast",
    changedFiles: ["native/computer/crates/ramulus-media-core/src/lib.rs"],
    baseCommit: "HEAD",
    packagesByDir: MOCK_TS_PACKAGES,
  });
  assert.equal(rustEdit.checks.rust, true);
  assert.equal(rustEdit.checks.fastBiome, false);
});

test("documentation changes avoid package and native test fan-out", () => {
  const docs = planLocalVerification({
    mode: "fast",
    changedFiles: ["native/computer/README.md", "apps/web/README.zh-CN.md", "scripts/README.md"],
    packagesByDir: MOCK_TS_PACKAGES,
  });
  assert.equal(docs.checks.rust, false);
  assert.equal(docs.checks.docsI18n, true);
  assert.equal(docs.packages.length, 0);
  for (const input of ["scripts/verify-remote.mjs", ".github/actions/verification-report/action.yml"]) {
    assert.equal(planLocalVerification({ mode: "fast", changedFiles: [input] }).checks.ciContracts, true);
  }
});
