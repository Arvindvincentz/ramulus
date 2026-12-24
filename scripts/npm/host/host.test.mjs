import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { buildHost, bundleLinuxSetup, stageComputerBinary, verifyHostStamp } from "./build.mjs";
import { checkLinux, installPlan } from "./linux-setup.mjs";
import { portable, verifyInputs } from "./portable.mjs";
import {
  computerEnv,
  connectionHint,
  headless,
  pairingLink,
  parseCommand,
  resolveBuildSha,
  resolveProfile,
  runtimeEnv,
  servicePatches,
  target,
} from "./start.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "npm-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("standalone service patches are local, opt-out persists and existing installations are untouched", (t) => {
  const dir = fixture(t);
  assert.equal(servicePatches(dir, "status"), false);
  servicePatches(dir, "seed");
  assert.equal(servicePatches(dir, "status"), true);
  servicePatches(dir, "off");
  servicePatches(dir, "seed");
  assert.equal(servicePatches(dir, "status"), false);
  const old = fixture(t);
  mkdirSync(join(old, "host"));
  writeFileSync(join(old, "host/host.db"), "");
  servicePatches(old, "seed");
  assert.equal(servicePatches(old, "status"), false);
  assert.equal(servicePatches(old, "on"), true);
  assert.equal(parseCommand(["patches", "off"], {}).mode, "patches");
  assert.equal(parseCommand(["patches", "seed"], {}), null);
});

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
  for (const port of ["80", "1023", "00001", "12345abc", "65536", "4317", "24784"]) {
    assert.equal(parseCommand(["--port", port], {}), null);
    assert.equal(parseCommand([], { RAMULUS_NPM_PORT: port }), null);
  }
  assert.deepEqual(parseCommand(["serve", "--port", "15321", "--virtual-desktop"], {}), {
    mode: "serve",
    port: "15321",
    rest: ["--virtual-desktop"],
  });
  for (const args of [
    ["serve", "--virtual-desktop", "--listen"],
    ["pair", "--virtual-desktop"],
    ["--virtual-desktop"],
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

test("setup keeps package installation explicit and separate from JSON diagnostics", () => {
  assert.deepEqual(parseCommand(["setup", "--browser", "--json"], {}), {
    mode: "setup",
    port: "14317",
    rest: ["--browser", "--json"],
  });
  assert.equal(parseCommand(["setup", "--install", "--browser"], {}).mode, "setup");
  assert.equal(parseCommand(["setup", "--wlroots", "--install"], {}).mode, "setup");
  for (const args of [
    ["--json", "--install"],
    ["--install", "--install"],
    ["--force"],
    ["chrome"],
    ["--install", "-y"],
  ]) {
    assert.equal(parseCommand(["setup", ...args], {}), null);
  }
});

test("Linux setup plans only requested dependencies and does not assume Ubuntu has snap support", () => {
  const state = { distro: "debian", git: true, driver: "ready", missing: [], browser: false };
  assert.deepEqual(installPlan(state, false), []);
  assert.deepEqual(installPlan({ ...state, target: "server", missing: ["xterm"], git: false }, true), ["git"]);
  assert.deepEqual(installPlan({ ...state, target: "workstation", ffmpeg: false }, true), [
    "ffmpeg",
    "fontconfig",
    "fonts-noto-cjk",
    "chromium",
    "chromium-sandbox",
  ]);
  assert.deepEqual(installPlan(state, true), ["chromium", "chromium-sandbox"]);
  assert.deepEqual(installPlan({ ...state, browser: true }, true), []);
  assert.deepEqual(installPlan({ ...state, distro: "ubuntu" }, true), []);
  assert.deepEqual(
    installPlan({ ...state, distro: "unknown", git: false, driver: "cannot-start", missing: ["xauth"] }, true),
    [],
  );
  const plan = installPlan({ ...state, git: false, driver: "cannot-start", missing: ["xauth"] }, false);
  for (const name of ["git", "xvfb", "xauth", "libxkbcommon0"]) assert.ok(plan.includes(name));
  assert.equal(plan.includes("chromium"), false);
  assert.deepEqual(installPlan({ ...state, target: "wlroots", missing: ["wtype"] }, false), ["wtype", "grim"]);
});

test("only a workstation missing Chinese fonts requests the extra font packages", () => {
  const host = {
    distro: "ubuntu",
    git: true,
    missing: [],
    driver: "ready",
    browser: true,
    ffmpeg: true,
    chineseFonts: false,
  };
  assert.deepEqual(installPlan({ ...host, target: "server" }, false), []);
  assert.deepEqual(installPlan({ ...host, target: "workstation" }, true), ["fontconfig", "fonts-noto-cjk"]);
  assert.deepEqual(installPlan({ ...host, target: "workstation", chineseFonts: true }, true), []);
});

test("Linux diagnostics ship without repository dependencies and can run before a profile exists", async (t) => {
  const root = fixture(t);
  bundleLinuxSetup(resolve(import.meta.dirname, "../../.."), root);
  const bundled = await import(pathToFileURL(join(root, "linux-setup.mjs")).href);
  const env = { PATH: "", HOME: root, RAMULUS_BROWSER_BIN: process.execPath };
  const result = bundled.checkLinux(root, env, true);
  assert.deepEqual(result, checkLinux(root, env, true));
  assert.equal(result.driver, "missing");
  assert.equal(result.browser, true);
  assert.equal(result.ready, false);
  assert.equal(result.git, false);
  assert.ok(result.missing.includes("xvfb-run"));
  assert.equal(existsSync(join(root, ".ramulus-host-preview")), false);
});

test("standalone profiles are separate from Ramulus homes and workspaces, private, and persistent", (t) => {
  const user = fixture(t);
  const base = join(user, ".ramulus-host-preview");
  assert.throws(() => resolveProfile(user, undefined, "14317", false));
  assert.equal(existsSync(base), false);
  const home = resolveProfile(user, undefined, "14317", true);
  assert.equal(home, join(base, "14317"));
  assert.equal(resolveProfile(user, undefined, "14317", false), home);
  assert.equal(resolveProfile(user, undefined, "15321", true), join(base, "15321"));
  if (process.getuid) {
    assert.equal(statSync(base).mode & 0o077, 0);
    assert.equal(statSync(home).mode & 0o077, 0);
  }
  const version = "0.1.2-nightly.301";
  assert.equal(parseCommand([], {}, version).port, "24317");
  const isolated = resolveProfile(user, undefined, "14317", true, version);
  assert.equal(isolated, join(user, ".ramulus-host-nightly", "14317"));
  assert.throws(() => resolveProfile(user, home, "14317", true, version));
  assert.throws(() => resolveProfile(user, isolated, "14317", true));
  const nightly = join(user, ".ramulus-nightly");
  mkdirSync(nightly);
  const stableSpaces = join(user, "Ramulus");
  mkdirSync(stableSpaces);
  for (const dir of [
    join(user, ".ramulus"),
    join(user, ".ramulus", "host"),
    nightly,
    join(nightly, "host"),
    stableSpaces,
    user,
    dirname(user),
    "relative",
  ]) {
    assert.throws(() => resolveProfile(user, dir, "14317", true));
  }
  assert.equal(existsSync(join(user, ".ramulus", "host")), false);
  const custom = join(user, "private");
  assert.equal(resolveProfile(user, custom, "15321", true), custom);
  if (process.getuid) {
    const alias = join(user, "nightly-alias");
    symlinkSync(nightly, alias);
    assert.throws(() => resolveProfile(user, join(alias, "leaked"), "15321", true));
    assert.equal(existsSync(join(nightly, "leaked")), false);
    symlinkSync(custom, join(user, "link"));
    assert.throws(() => resolveProfile(user, join(user, "link"), "15321", true));
    chmodSync(custom, 0o755);
    assert.throws(() => resolveProfile(user, custom, "15321", true));
  }
});

test("only explicit launcher overrides survive inherited Ramulus environment keys", (t) => {
  const root = fixture(t);
  const env = runtimeEnv(root, join(root, "profile"), "14222", {
    PATH: "user-tools",
    RAMULUS_LOCALE: "zh-CN",
    RAMULUS_COMPUTER_SOCKET: "other",
    RAMULUS_COMPUTER_MEDIA_SOCKET: "other",
    RAMULUS_COMPUTER_AUTOSTART: "1",
    RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "other",
    RAMULUS_BUILD_SHA: "b".repeat(40),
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
  assert.equal(env.RAMULUS_COMPUTER_AUTOSTART, "0");
  assert.equal(env.PATH, "user-tools");
  for (const key of [
    "RAMULUS_COMPUTER_SOCKET",
    "RAMULUS_COMPUTER_MEDIA_SOCKET",
    "RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN",
    "RAMULUS_RELAY_URL",
    "RAMULUS_BUILD_SHA",
    "RAMULUS_CLI_ENTRY",
    "RAMULUS_AGENT_TOKEN",
    "RAMULUS_HOST_SOCKET",
    "RAMULUS_PERSONAL_DIR",
    "RAMULUS_HOST_DEV",
  ]) {
    assert.equal(Object.hasOwn(env, key), false);
  }
});

test("Linux Computer starts only for a local graphical session with a working executable", (t) => {
  const root = fixture(t);
  const config = (env) => computerEnv(root, env, "linux");
  const starts = (env) => config(env).RAMULUS_COMPUTER_AUTOSTART;
  const driver = join(root, "bin", "ramulus-computer");
  const display = { DISPLAY: ":0" };
  assert.equal(starts(display), "0");
  const overrides = { RAMULUS_COMPUTER_BIN: process.execPath, RAMULUS_BROWSER_BIN: process.execPath };
  assert.deepEqual(config({ ...display, ...overrides }), { ...overrides, RAMULUS_COMPUTER_AUTOSTART: "1" });
  mkdirSync(join(root, "bin"));
  writeFileSync(driver, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(starts(display), "1");
  assert.equal(starts({ DISPLAY: "unix:1.0", SSH_CONNECTION: "remote" }), "1");
  assert.equal(starts({ DISPLAY: "localhost:10.0" }), "0");
  assert.equal(starts({ DISPLAY: " " }), "0");
  assert.equal(starts({ RAMULUS_COMPUTER_AUTOSTART: "1" }), "0");
  assert.equal(starts({ ...display, RAMULUS_COMPUTER_AUTOSTART: "0" }), "0");
  assert.equal(starts({ ...display, RAMULUS_COMPUTER_BIN: "relative" }), "0");
  assert.equal(starts({ ...display, RAMULUS_COMPUTER_BIN: root }), "0");
  assert.equal(config({ RAMULUS_BROWSER_BIN: "relative" }).RAMULUS_BROWSER_BIN, undefined);
  const pendingBrowser = join(root, "not-installed-yet");
  assert.equal(config({ RAMULUS_BROWSER_BIN: pendingBrowser }).RAMULUS_BROWSER_BIN, pendingBrowser);
  const wayland = { WAYLAND_DISPLAY: "wayland-0" };
  assert.equal(starts(wayland), "0");
  assert.equal(starts({ ...display, ...wayland }), "1");
  assert.deepEqual(config({ ...wayland, RAMULUS_COMPUTER_ENABLE_WAYLAND: "1" }), {
    RAMULUS_COMPUTER_ENABLE_WAYLAND: "1",
    RAMULUS_COMPUTER_AUTOSTART: "1",
  });
  for (const platform of ["darwin", "win32"]) {
    assert.deepEqual(computerEnv(root, { ...display, ...overrides }, platform), { RAMULUS_COMPUTER_AUTOSTART: "0" });
  }
  if (process.platform !== "win32") {
    chmodSync(driver, 0o644);
    assert.equal(starts(display), "0");
  }
});

test("standalone runtime stamps the package version and commit before loading Host or CLI", () => {
  const buildSha = "a".repeat(40);
  const env = runtimeEnv(
    "/package",
    "/profile",
    "15233",
    { RAMULUS_BUILD_SHA: "b".repeat(40), RAMULUS_RELEASE_VERSION: "1.2.3" },
    "1.2.3-nightly.100000",
    buildSha,
  );
  assert.equal(env.RAMULUS_RELEASE_VERSION, "1.2.3-nightly.100000");
  assert.equal(env.RAMULUS_BUILD_SHA, buildSha);
});

test("Nightly Host packages require a full lower-case commit SHA", () => {
  assert.equal(resolveBuildSha(undefined, "1.2.3"), undefined);
  assert.equal(resolveBuildSha("f".repeat(64), "1.2.3-nightly.100000"), "f".repeat(64));
  assert.throws(() => resolveBuildSha(undefined, "1.2.3-nightly.100000"), /requires RAMULUS_BUILD_SHA/);
  for (const sha of ["short", "A".repeat(40), "a".repeat(39), "a".repeat(41)]) {
    assert.throws(() => resolveBuildSha(sha, "1.2.3"), /full lower-case Git SHA/);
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

test("stageComputerBinary stages a validated native binary into bin/ only when configured", (t) => {
  const dir = fixture(t);
  assert.equal(stageComputerBinary(dir, {}), null);
  assert.equal(existsSync(join(dir, "bin")), false);

  const relative = stageComputerBinary(dir, { RAMULUS_COMPUTER_BINARY: ` ${process.execPath} ` });
  const expected = process.platform === "win32" ? "bin/ramulus-computer.exe" : "bin/ramulus-computer";
  assert.equal(relative, expected);
  assert.equal(statSync(join(dir, relative)).isFile(), true);
  assert.equal(statSync(join(dir, relative)).size, statSync(process.execPath).size);

  const invalid = join(dir, "not-a-binary");
  writeFileSync(invalid, "plain text");
  assert.throws(() => stageComputerBinary(dir, { RAMULUS_COMPUTER_BINARY: invalid }), /Invalid Host native file/);
});

test("Host packaging accepts Nightly versions while keeping other pre-releases invalid", async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "existing"), "preserved");
  const buildSha = "a".repeat(40);
  await assert.rejects(
    buildHost({ root: dir, dir, version: "1.2.3-nightly.100000", buildSha: "" }),
    /requires RAMULUS_BUILD_SHA/,
  );
  await assert.rejects(
    buildHost({ root: dir, dir, version: "1.2.3-nightly.100000", buildSha }),
    /empty Host package directory/,
  );
  await assert.rejects(buildHost({ root: dir, dir, version: "1.2.3-beta.4" }), /empty Host package directory/);
  await assert.rejects(buildHost({ root: dir, dir, version: "1.2.3-alpha.1" }), /Invalid build version/);
  if (process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) {
    const runtime = join(dir, "runtime.tar.xz");
    writeFileSync(runtime, "invalid runtime");
    assert.throws(() => portable(dir, "1.2.3-nightly.100000", runtime), /Unexpected Node archive/);
    assert.throws(() => portable(dir, "1.2.3-alpha.1", runtime), /Invalid build version/);
  }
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
