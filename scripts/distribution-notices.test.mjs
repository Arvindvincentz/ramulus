import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { distributionNotices, npmNotices, toolVersions } from "./distribution-notices.mjs";

import { isExpressionAllowed, reviewedException } from "./license-policy.mjs";

function checkProjectLinks(dir, license = "computer-LICENSE.md") {
  const driver = readFileSync(join(dir, license));
  assert.deepEqual(driver, readFileSync(join(import.meta.dirname, "../native/computer/LICENSE.md")));
  for (const file of ["THIRD_PARTY_NOTICES.md", "TRADEMARKS.md"]) {
    const markdown = readFileSync(join(dir, file), "utf8");
    assert.ok(markdown.includes(`](${license})`));
    for (const [, href] of markdown.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^(https:|mailto:)/.test(href)) continue;
      assert.ok(existsSync(join(dir, href)), `Broken link in ${file}: ${href}`);
    }
  }
  const policy = readFileSync(join(dir, "TRADEMARKS.md"), "utf8");
  const repo = "https://github.com/ramulus-ai/ramulus";
  const revision = policy.match(/\/tree\/(main|[a-f0-9]{40})\/design\/assets\/brand\)/)?.[1];
  assert.ok(revision);
  assert.ok(policy.includes(`](${repo}/tree/${revision}/design/assets/brand)`));
  assert.ok(policy.includes(`](${repo}/blob/${revision}/docs/en/engineering/publication.md)`));
}

test("npm bundles include only the chosen workspaces' closure and verify both license copies", (t) => {
  const output = mkdtempSync(join(tmpdir(), "npm-notices-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const sources = ["../packages/agents", "cli"];
  npmNotices(output, sources);
  npmNotices(output, sources, true);
  checkProjectLinks(join(output, "legal"));
  assert.deepEqual(readFileSync(join(output, "LICENSE")), readFileSync(join(output, "legal/LICENSE")));
  const deps = readFileSync(join(output, "legal/dependencies.txt"), "utf8");
  assert.match(deps, /npm @agentclientprotocol\/sdk@/);
  assert.match(deps, /npm zod@/);
  assert.doesNotMatch(deps, /npm (electron|better-sqlite3)@/);
  assert.throws(() => npmNotices(output, ["../.."]), /Invalid npm notice source/);
  writeFileSync(join(output, "LICENSE"), "stale");
  assert.throws(() => npmNotices(output, sources, true), /stale distribution notice/);
});

test("Linux source archive retains its native license path and has no dangling links", (t) => {
  const root = mkdtempSync(join(tmpdir(), "driver-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  distributionNotices("linux-source", root);
  checkProjectLinks(root, "native/computer/LICENSE.md");
  assert.equal(existsSync(join(root, "legal")), false);
  distributionNotices("linux-source", root, true);
});

for (const target of ["web", "mobile"]) {
  test(`${target} ships current project, transitive and font notices and rejects stale or missing files`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "distribution-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    distributionNotices(target, root);
    checkProjectLinks(join(root, "legal"));
    const read = (name) => readFileSync(join(root, "legal", name), "utf8");
    assert.match(read("LICENSE"), /Apache License/);
    assert.match(read("TRADEMARKS.md"), /Ramulus/);
    assert.match(read("THIRD_PARTY_NOTICES.md"), /Permission is hereby granted/);
    assert.ok(read("THIRD_PARTY_NOTICES.md").includes("kieler/elkjs/tree/4ef2a1def157aab8a5ba6ae0807f888c982f8f7d"));
    const deps = read("dependencies.txt");
    for (const font of ["fira-code", "inter", "jetbrains-mono", "newsreader"]) {
      assert.ok(deps.includes(`@fontsource-variable/${font}@`));
    }
    assert.match(deps, /SIL OPEN FONT LICENSE/);
    assert.match(deps, /npm elkjs@/);
    assert.match(deps, /standard_fonts\/LICENSE_FOXIT/);
    assert.match(deps, /Eclipse Public License/);
    assert.equal(deps.includes("npm @capacitor/core@"), target === "mobile");
    assert.doesNotMatch(deps, /LICENSES\.chromium|Cargo rquickjs/);
    distributionNotices(target, root, true);
    writeFileSync(join(root, "legal/computer-LICENSE.md"), "old");
    assert.throws(() => distributionNotices(target, root, true), /stale distribution notice.*computer-LICENSE/);
    distributionNotices(target, root);
    writeFileSync(join(root, "legal/dependencies.txt"), "old");
    assert.throws(() => distributionNotices(target, root, true), /stale distribution notice/);
    rmSync(join(root, "legal/LICENSE"));
    assert.throws(() => distributionNotices(target, root, true), /ENOENT/);
  });
}

test("Desktop rejects runtimes without a reviewed version and carries the accompanying tools' grants", (t) => {
  const root = mkdtempSync(join(tmpdir(), "distribution-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "runtimes"));
  const manifest = (runtimes) => writeFileSync(join(root, "runtimes/manifest.json"), JSON.stringify({ runtimes }));
  manifest({ bun: { version: "1.3.13" } });
  assert.throws(() => distributionNotices("desktop", root), /Unreviewed runtime bun/);
  manifest({ uv: { version: "uv 7.0.0" } });
  assert.throws(() => distributionNotices("desktop", root), /Unreviewed runtime uv/);
  manifest({ uv: { version: "uv 0.8.3 (build)" }, rg: { version: "ripgrep 14.1.1" } });
  // The lint job has a frozen install but no Electron binaries. Packaging resolves them.
  if (!existsSync(join(import.meta.dirname, "../apps/desktop/node_modules/electron/dist/version"))) {
    assert.throws(() => distributionNotices("desktop", root), /Install Electron/);
    return;
  }
  distributionNotices("desktop", root);
  checkProjectLinks(join(root, "legal"));
  const deps = readFileSync(join(root, "legal/dependencies.txt"), "utf8");
  assert.match(deps, /Copyright \(c\) 2025 Astral Software Inc/);
  assert.match(deps, /Copyright \(c\) 2015 Andrew Gallant/);
  assert.match(deps, /Copyright \(c\) 1997-2024 University of Cambridge/);
  assert.match(deps, /https:\/\/registry\.npmjs\.org\/mediabunny\/-\/mediabunny-\d+\.\d+\.\d+\.tgz/);
  assert.match(deps, /npm node-pty@/);
  assert.match(deps, /Ryan Prichard/);
  assert.match(deps, /npm better-sqlite3@/);
  assert.match(deps, /Electron \d+/);
  assert.ok(readFileSync(join(root, "legal/LICENSES.chromium.html")).length > 0);
});

test("SPDX choices preserve grouping, mandatory terms, exact exceptions and syntax", () => {
  const evaluate = (expression) => isExpressionAllowed(expression, new Set(["MIT", "Apache-2.0 WITH LLVM-exception"]));
  for (const ok of [
    "MIT",
    "(MIT OR GPL-3.0) AND MIT",
    "GPL-3.0 AND MIT OR MIT",
    "Apache-2.0 WITH LLVM-exception",
    "Apache-2.0/MIT",
  ])
    assert.equal(evaluate(ok), true, ok);
  for (const invalid of [
    "(MIT OR GPL-3.0) AND GPL-3.0",
    "GPL-3.0 AND (MIT OR MIT)",
    "MIT WITH Other",
    "MIT OR",
    "(MIT",
    "MIT)",
    "MIT OR ()",
    "MIT AND GPL-3.0 OR (MIT AND GPL-3.0)",
    "GPL/MIT",
    "MIT OR GPL-3.0 AND",
  ])
    assert.equal(evaluate(invalid), false, invalid);
  assert.ok(reviewedException("khroma@2.1.0", null));
  assert.ok(reviewedException("elkjs@0.12.2", "EPL-2.0 OR GPL-3.0-or-later"));
  assert.equal(reviewedException("khroma@2.1.0", "GPL-3.0"), null);
  assert.equal(reviewedException("elkjs@0.12.3", "EPL-2.0 OR GPL-3.0-or-later"), null);
});

test("runtime-pins.json stays aligned with distribution notices and license supplements", () => {
  const pins = JSON.parse(readFileSync(new URL("./runtime-pins.json", import.meta.url), "utf8"));
  assert.equal(pins.uv.version, toolVersions.uv);
  assert.equal(pins.rg.version, toolVersions.rg);
  assert.ok(existsSync(new URL(`./licenses/uv-${pins.uv.version}.txt`, import.meta.url)));
  assert.ok(existsSync(new URL(`./licenses/ripgrep-${pins.rg.version}.txt`, import.meta.url)));
  const expectedTargets = ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu", "win32-x64"];
  for (const tool of ["uv", "rg"]) {
    assert.deepEqual(Object.keys(pins[tool].targets).sort(), expectedTargets);
    for (const target of expectedTargets) {
      const entry = pins[tool].targets[target];
      assert.ok(typeof entry.target === "string" && entry.target.length > 0);
      assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    }
  }
});
