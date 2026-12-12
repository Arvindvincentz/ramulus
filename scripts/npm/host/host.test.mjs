import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildHost, verifyHostStamp } from "./build.mjs";
import { verifyInputs } from "./portable.mjs";
import { connectionHint, headless, pairingLink, parseCommand, resolveProfile, runtimeEnv, target } from "./start.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "npm-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("Host targets include only matching native platforms, with Linux libc metadata", () => {
  const linux = (glibcVersionRuntime) =>
    target({
      platform: "linux",
      arch: "x64",
      report: { getReport: () => ({ header: { glibcVersionRuntime } }) },
    });
  assert.deepEqual(linux("2.39"), {
    name: "@ramulus-ai/host-linux-x64-gnu",
    os: ["linux"],
    cpu: ["x64"],
    libc: ["glibc"],
  });
  assert.equal(
    target({
      platform: "linux",
      arch: "arm64",
      report: { getReport: () => ({ header: { glibcVersionRuntime: "2.41" } }) },
    }).name,
    "@ramulus-ai/host-linux-arm64-gnu",
  );
  assert.equal(linux().name, "@ramulus-ai/host-linux-x64-musl");
  assert.equal(target({ platform: "win32", arch: "arm64" }).name, "@ramulus-ai/host-win32-arm64");
  assert.equal(target({ platform: "darwin", arch: "arm64" }).name, "@ramulus-ai/host-darwin-arm64");
  assert.equal(target({ platform: "darwin", arch: "ia32" }), null);
});

test("the standalone entry never forwards arbitrary Host flags", () => {
  assert.deepEqual(parseCommand([], {}), { mode: "serve", port: "14317", rest: [] });
  assert.deepEqual(parseCommand(["serve", "--port", "15321"], {}), { mode: "serve", port: "15321", rest: [] });
  assert.deepEqual(parseCommand(["--port", "15321", "cli", "host", "pair"], { RAMULUS_NPM_PORT: "15322" }), {
    mode: "cli",
    port: "15321",
    rest: ["host", "pair"],
  });
  assert.equal(parseCommand(["pair"], { RAMULUS_NPM_PORT: "15322" }).port, "15322");
  for (const port of ["80", "1023", "00001", "12345abc", "65536", "4317"]) {
    assert.equal(parseCommand(["--port", port], {}), null);
    assert.equal(parseCommand([], { RAMULUS_NPM_PORT: port }), null);
  }
  for (const args of [
    ["--port"],
    ["--port", "4317", "serve", "--port", "14317"],
    ["serve", "--listen", "0.0.0.0"],
    ["--compact-db"],
    ["pair", "extra"],
    ["cli"],
  ]) {
    assert.equal(parseCommand(args, {}), null);
  }
});

test("user profiles are separate from Desktop, private, and persist across launches", (t) => {
  const user = fixture(t);
  const base = join(user, ".ramulus-host-preview");
  assert.throws(() => resolveProfile(user, undefined, "14317", false));
  assert.equal(existsSync(base), false);
  const home = resolveProfile(user, undefined, "14317", true);
  assert.equal(home, join(base, "14317"));
  assert.equal(resolveProfile(user, undefined, "14317", false), home);
  for (const dir of [user, join(user, ".ramulus"), join(user, ".ramulus", "host"), "relative"])
    assert.throws(() => resolveProfile(user, dir, "14317", true));
  assert.equal(existsSync(join(user, ".ramulus")), false);
  const custom = join(user, "private");
  assert.equal(resolveProfile(user, custom, "15321", true), custom);
  if (process.getuid) {
    symlinkSync(custom, join(user, "link"));
    assert.throws(() => resolveProfile(user, join(user, "link"), "15321", true));
    chmodSync(custom, 0o755);
    assert.throws(() => resolveProfile(user, custom, "15321", true));
  }
});

test("only locale survives inherited Ramulus environment overrides", (t) => {
  const root = fixture(t);
  const env = runtimeEnv(root, join(root, "profile"), "14222", {
    PATH: "user-tools",
    RAMULUS_LOCALE: "zh-CN",
    RAMULUS_HOST_LISTEN: "0.0.0.0",
    RAMULUS_HOST_URL: "http://example.invalid",
    RAMULUS_RELAY_URL: "wss://example.invalid",
    RAMULUS_CLI_ENTRY: "other",
    RAMULUS_AGENT_TOKEN: "secret",
    RAMULUS_HOST_SOCKET: "other",
    RAMULUS_PERSONAL_DIR: "outer",
    RAMULUS_SPACES_DIR: "outer",
    RAMULUS_HOST_DEV: "1",
  });
  assert.equal(env.RAMULUS_HOST_URL, "http://127.0.0.1:14222");
  assert.equal(env.RAMULUS_HOST_LISTEN, "127.0.0.1");
  assert.equal(env.RAMULUS_SPACES_DIR, join(root, "profile", "spaces"));
  assert.equal(env.RAMULUS_WEB_DIST, join(root, "host/web"));
  assert.equal(env.RAMULUS_LOCALE, "zh-CN");
  assert.equal(env.PATH, "user-tools");
  for (const key of [
    "RAMULUS_RELAY_URL",
    "RAMULUS_CLI_ENTRY",
    "RAMULUS_AGENT_TOKEN",
    "RAMULUS_HOST_SOCKET",
    "RAMULUS_PERSONAL_DIR",
    "RAMULUS_HOST_DEV",
  ]) {
    assert.equal(Object.hasOwn(env, key), false);
  }
});

test("the Host refuses Agent context before touching a profile and localizes guidance", (t) => {
  const root = fixture(t);
  const profile = join(root, "forbidden");
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "start.mjs"), "serve"], {
    env: { RAMULUS_LOCALE: "zh-CN", RAMULUS_HOME: profile, RAMULUS_AGENT_TOKEN: "invalid" },
    encoding: "utf8",
  });
  assert.equal(result.status, 3);
  assert.match(result.stderr, /个人终端/);
  assert.doesNotMatch(result.stderr, /invalid/);
  assert.equal(existsSync(profile), false);
});

test("requires same-origin Web and one release version across CLI, Host and Web", (t) => {
  const dir = fixture(t);
  mkdirSync(join(dir, "host/web"), { recursive: true });
  mkdirSync(join(dir, "cli/chunks"), { recursive: true });
  writeFileSync(join(dir, "host/main.mjs"), 'var HOST_VERSION = "1.2.3";');
  writeFileSync(join(dir, "cli/chunks/introspection-A.mjs"), 'var CLI_VERSION = "1.2.3";');
  writeFileSync(join(dir, "host/web/sw.js"), 'const build = {"release":{"version":"1.2.3"}};');
  const page = join(dir, "host/web/index.html");
  writeFileSync(page, "{remote:!1,remoteModules:[]}");
  verifyHostStamp(dir, "1.2.3");
  assert.throws(() => verifyHostStamp(dir, "1.2.4"), /Host and CLI/);
  writeFileSync(page, "{remote:!0,remoteModules:[]}");
  assert.throws(() => verifyHostStamp(dir, "1.2.3"), /same-origin/);
  writeFileSync(page, "{remote:!1,remoteModules:[]}");
  writeFileSync(join(dir, "host/web/sw.js"), 'const build = {"release":{"version":"1.2.4"}};');
  assert.throws(() => verifyHostStamp(dir, "1.2.3"), /same-origin/);
});

test("staging refuses to mix old files into a new package", async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "old"), "untouched");
  await assert.rejects(buildHost({ root: dir, dir, version: "1.0.0" }), /empty Host package/);
  assert.equal(existsSync(join(dir, "old")), true);
});

test("SSH and displayless Linux default to serving without a browser", () => {
  assert.equal(headless({}, "linux"), true);
  for (const key of ["SSH_CLIENT", "SSH_TTY", "SSH_CONNECTION"])
    assert.equal(headless({ [key]: "session", DISPLAY: ":0" }, "linux"), true);
  assert.equal(headless({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), false);
  assert.equal(headless({ DISPLAY: ":0" }, "linux"), false);
  for (const platform of ["darwin", "win32"]) assert.equal(headless({}, platform), false);
  const hint = connectionHint("ramulus-host", "15233", { SSH_CONNECTION: "sensitive" }, (en) => en);
  assert.match(hint, /127\.0\.0\.1:15233:127\.0\.0\.1:15233 user@server/);
  assert.match(hint, /ramulus-host --port 15233 pair/);
  assert.doesNotMatch(hint, /sensitive|pair#|0\.0\.0\.0|14317/);
  assert.match(
    connectionHint("ramulus-host", "14317", { SSH_TTY: "tty" }, (_, cn) => cn),
    /首次连接/,
  );
});

test("pairing uses only a single private link for the verified origin", () => {
  const origin = "http://127.0.0.1:14317";
  const urls = [
    "http://10.0.0.5:14317/pair#private",
    `${origin}/pair#bad#again`,
    `${origin}/pair#bad\nlog`,
    `${origin}/pair#`,
  ];
  assert.equal(pairingLink({ data: { urls } }, origin), undefined);
  const link = `${origin}/pair#example_-`;
  assert.equal(pairingLink({ data: { urls: [...urls, link] } }, origin), link);
});

test("portable status and doctor delegate only read-only inspection arguments", () => {
  for (const mode of ["status", "doctor"]) {
    assert.deepEqual(parseCommand([mode, "--json"], {}), {
      mode: "cli",
      port: "14317",
      rest: ["host", mode, "--json"],
    });
    assert.equal(parseCommand([mode, "--apply"], {}), null);
  }
});

test("portable builds reject an unpinned runtime before reading any Host input", (t) => {
  const dir = fixture(t);
  const fakeNode = join(dir, "node.tar.xz");
  writeFileSync(fakeNode, "bad archive");
  for (const arch of ["x64", "arm64", "ia32"]) {
    assert.throws(() => verifyInputs(join(dir, "absent.tgz"), fakeNode, arch), /Unexpected Node archive/);
  }
});
