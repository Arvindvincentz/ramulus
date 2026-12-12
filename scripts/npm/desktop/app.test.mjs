import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { desktopCommand, findDesktop, openDesktop, selectInstaller } from "./app.mjs";

const asset = (suffix) => ({
  name: `Ramulus-0.1.0-beta.1-${suffix}`,
  sha256: "a".repeat(64),
  size: 4,
});
const beta = [
  "mac-arm64.dmg",
  "mac-arm64.zip",
  "mac-x64.dmg",
  "win-x64.exe",
  "linux-x86_64.AppImage",
  "linux-amd64.deb",
  "linux-x86_64.rpm",
  "android.apk",
].map(asset);

async function temporaryDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), "desktop-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("selects the native installer and distribution from Beta 1, even when an alternate CPU exists", () => {
  assert.deepEqual(selectInstaller(beta, "darwin", "arm64"), asset("mac-arm64.dmg"));
  assert.deepEqual(selectInstaller(beta, "darwin", "x64"), asset("mac-x64.dmg"));
  assert.deepEqual(selectInstaller(beta, "win32", "x64"), asset("win-x64.exe"));
  assert.deepEqual(selectInstaller(beta, "linux", "x64", 'ID="ubuntu"'), asset("linux-amd64.deb"));
  assert.deepEqual(selectInstaller(beta, "linux", "x64", 'ID_LIKE="rhel fedora"'), asset("linux-x86_64.rpm"));
  assert.deepEqual(selectInstaller(beta, "linux", "x64", "ID=arch"), asset("linux-x86_64.AppImage"));
  assert.equal(selectInstaller(beta, "win32", "arm64"), null);
  assert.equal(selectInstaller(beta, "linux", "arm64"), null);
  assert.equal(selectInstaller(beta, "android", "arm64"), null);
  assert.equal(selectInstaller(beta, "linux", "ia32"), null);
});

test("rejects ambiguous, path-like and similarly named binaries", () => {
  const dmg = asset("mac-x64.dmg");
  assert.equal(selectInstaller([...beta, dmg], "darwin", "x64"), null);
  for (const name of [`../${dmg.name}`, `${dmg.name}.sha256`, asset("other-mac-x64.dmg").name, `${dmg.name}\n`]) {
    assert.equal(selectInstaller([{ name }], "darwin", "x64"), null);
  }
});

test("passes one literal folder to Desktop while keeping installers free of folder arguments", () => {
  const folders = ["/Users/me/A & B; Example"];
  const mac = "/Applications/Ramulus.app";
  const windows = "C:\\Program Files\\Ramulus\\Ramulus.exe";
  assert.deepEqual(desktopCommand("darwin", mac, folders, true), ["/usr/bin/open", ["-a", mac, ...folders]]);
  assert.deepEqual(desktopCommand("win32", windows, folders, true), [windows, folders]);
  assert.deepEqual(desktopCommand("linux", "/tmp/R.AppImage", folders, false), ["/tmp/R.AppImage", folders]);
  assert.deepEqual(desktopCommand("darwin", "/tmp/R.dmg", folders, false), ["/usr/bin/open", ["/tmp/R.dmg"]]);
  assert.deepEqual(desktopCommand("win32", "R.exe", folders, false), ["R.exe", []]);
  for (const file of ["/tmp/R.deb", "/tmp/R.rpm"]) {
    assert.deepEqual(desktopCommand("linux", file, folders, false), ["/usr/bin/xdg-open", [file]]);
  }
});

test("ignores unrelated executables without both the packaged CLI and Host", async (t) => {
  const dir = await temporaryDirectory(t);
  const exe = join(dir, "ramulus");
  await writeFile(exe, "");
  await mkdir(join(dir, "resources/cli"), { recursive: true });
  await writeFile(join(dir, "resources/app.asar"), "");
  await writeFile(join(dir, "resources/cli/main.mjs"), "");
  assert.equal(await findDesktop("linux", "x64", [dir]), null);
  await mkdir(join(dir, "resources/host"));
  await writeFile(join(dir, "resources/host/main.mjs"), "");
  assert.equal(await findDesktop("linux", "x64", [dir]), exe);
});

test("invalid options and unusable directories fail before discovery or downloads", async (t) => {
  const dir = await temporaryDirectory(t);
  const file = join(dir, "file");
  await writeFile(file, "data");
  const fetchAsset = t.mock.fn();
  for (const args of [["--shell"], ["a", "b"], ["--download", "."]]) {
    await assert.rejects(openDesktop({ args, assets: beta, fetchAsset }), /Usage/);
  }
  await assert.rejects(openDesktop({ args: [file], assets: beta, fetchAsset, zh: true }), /目录/);
  await assert.rejects(openDesktop({ args: ["--download"], assets: [], fetchAsset }), /No verifiable/);
  assert.equal(fetchAsset.mock.callCount(), 0);
});

test("dry-run is offline and --download stops after a verified file without opening a GUI", async (t) => {
  const dir = await temporaryDirectory(t);
  const assets = [...beta, asset("win-arm64.exe"), asset("linux-arm64.AppImage")];
  const print = t.mock.method(console, "log", () => {});
  const fetchAsset = t.mock.fn(async ({ name }) => {
    const path = join(dir, name);
    await writeFile(path, "data");
    return path;
  });
  if (!["darwin", "linux", "win32"].includes(process.platform) || !["x64", "arm64"].includes(process.arch)) {
    await assert.rejects(openDesktop({ args: ["--download"], assets, fetchAsset }), /No verifiable/);
    return;
  }
  await openDesktop({ args: ["--download", "--dry-run"], assets, fetchAsset });
  assert.equal(fetchAsset.mock.callCount(), 0);
  const [name] = print.mock.calls[0].arguments;
  await openDesktop({ args: ["--download"], assets, fetchAsset });
  assert.equal(fetchAsset.mock.callCount(), 1);
  assert.deepEqual(print.mock.calls[1].arguments, [join(dir, name)]);
  await assert.rejects(
    openDesktop({ args: ["--download"], assets, fetchAsset: () => join(dir, "different.exe") }),
    /installer path or size/,
  );
  const bad = assets.map((item) => ({ ...item, sha256: "" }));
  await assert.rejects(openDesktop({ args: ["--download"], assets: bad, fetchAsset }), /No verifiable/);
  assert.equal(fetchAsset.mock.callCount(), 1);
});
