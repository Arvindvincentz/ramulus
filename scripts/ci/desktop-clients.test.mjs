import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { restoreClients, stageClients } from "./desktop-clients.mjs";

const env = { GITHUB_SHA: "a".repeat(40), RAMULUS_RELEASE_VERSION: "0.0.0-beta.0" };

function fixture(t, version = env.RAMULUS_RELEASE_VERSION, remote = false) {
  const root = mkdtempSync(join(tmpdir(), "desktop-clients-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const build = { id: "local", assets: ["/assets/app.js"], remote, release: { version } };
  for (const [path, data] of Object.entries({
    "web/dist/index.html": '<meta name="ramulus-shell" content="local">',
    "web/dist/sw.js": `const build = ${JSON.stringify(build)};`,
    "web/dist/assets/app.js": "same-origin",
    "desktop/out/main/index.js": "main",
    "desktop/out/preload/index.cjs": "preload",
    "desktop/out/renderer/index.html": "renderer",
    "desktop/resources/bin/ramulus-computer": "native",
  })) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), data);
  }
  return { source, dir: join(root, "clients"), target: join(root, "apps") };
}

test("packaging can start before Web finishes and shares only the two portable builds", (t) => {
  const { source, dir, target } = fixture(t);
  assert.equal(restoreClients(target, dir, env), false);
  assert.throws(() => stageClients(source, dir, { ...env, VITE_RAMULUS_WEB_MODE: "remote" }), /same-origin/);
  stageClients(source, dir, env);
  writeFileSync(join(source, "web/dist/assets/app.js"), "remote");
  assert.equal(restoreClients(target, dir, env), true);
  assert.equal(readFileSync(join(target, "web/dist/assets/app.js"), "utf8"), "same-origin");
  assert.equal(readFileSync(join(target, "desktop/out/preload/index.cjs"), "utf8"), "preload");
  assert.ok(!existsSync(join(target, "desktop/resources")));
});

test("regression clients require an unstamped same-origin build from this run's revision", (t) => {
  const options = { regression: true };
  const { source, dir, target } = fixture(t, "");
  const remote = fixture(t, "", true);
  const stamped = fixture(t);
  assert.throws(() => stageClients(remote.source, dir, env, options), /same-origin/);
  assert.throws(() => stageClients(stamped.source, dir, env, options), /version/);
  assert.equal(restoreClients(target, dir, env, options), false);
  stageClients(source, dir, env, options);
  assert.throws(() => restoreClients(target, dir, env), /version/);
  assert.throws(() => restoreClients(target, dir, { GITHUB_SHA: "c".repeat(40) }, options), /revision/);
  assert.equal(restoreClients(target, dir, env, options), true);
  assert.ok(!existsSync(join(target, "desktop/resources")));
});

test("a present but mismatched or incomplete artifact fails before packaging", (t) => {
  const { source, dir, target } = fixture(t);
  stageClients(source, dir, env);
  assert.throws(() => restoreClients(target, dir, { ...env, GITHUB_SHA: "b".repeat(40) }), /revision/);
  assert.throws(() => restoreClients(target, dir, { ...env, RAMULUS_RELEASE_VERSION: "1.2.3" }), /version/);
  writeFileSync(join(dir, "web/dist/assets/app.js"), "other");
  assert.throws(() => restoreClients(target, dir, env), /digest/);
  writeFileSync(join(dir, "web/dist/assets/app.js"), "same-origin");
  writeFileSync(join(dir, "desktop/out/main/index.js"), "other");
  assert.throws(() => restoreClients(target, dir, env), /digest/);
  rmSync(join(dir, "desktop/out/preload/index.cjs"));
  assert.throws(() => restoreClients(target, dir, env), /index.cjs/);
  assert.ok(!existsSync(target));
});
