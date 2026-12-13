import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { artifactBuildCompleted, artifactBuildStarted } from "../apps/desktop/scripts/dmg.mjs";
import { verifyReleaseSignatures } from "../apps/desktop/scripts/verify-release-signatures.mjs";
import { distributionNotices } from "./distribution-notices.mjs";
import { verifyBundle, webDigest } from "./release.mjs";
import { releaseVersion } from "./release-version.mjs";

test("only stable and numbered beta releases share the Desktop version grammar", () => {
  assert.equal(releaseVersion("v1.20.0"), "1.20.0");
  assert.equal(releaseVersion("v0.0.1-beta.0"), "0.0.1-beta.0");
  for (const tag of ["v01.0.0", "v1.0.0-beta.01", "v1.0", "mobile-v1.0.0", "../v1.0.0"]) {
    assert.throws(() => releaseVersion(tag));
  }
});

test("Desktop stamping resolves the installed Electron versions in the disposable build copy", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-stamp-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const desktop = join(cwd, "apps/desktop");
  mkdirSync(join(desktop, "scripts"), { recursive: true });
  mkdirSync(join(cwd, "scripts"));
  for (const path of [
    "apps/desktop/scripts/release-metadata.mjs",
    "scripts/release-version.mjs",
    "apps/desktop/package.json",
  ]) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(cwd, path));
  }
  for (const [name, version] of [
    ["electron", "40.1.2"],
    ["electron-updater", "6.1.2"],
  ]) {
    const dir = join(desktop, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
  }
  const githubEnv = join(cwd, "env");
  execFileSync(process.execPath, ["apps/desktop/scripts/release-metadata.mjs", "stamp"], {
    cwd,
    env: { ...process.env, GITHUB_ENV: githubEnv, GITHUB_REF_TYPE: "branch", INPUT_CHANNEL: "beta" },
  });
  const pkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.0.0-beta.0");
  assert.equal(pkg.devDependencies.electron, "40.1.2");
  assert.equal(pkg.dependencies["electron-updater"], "6.1.2");
  assert.match(readFileSync(githubEnv, "utf8"), /^RELEASE_CHANNEL=beta$/m);
});

test("Manual and tagged builds assemble all platforms and reject missing Linux packages", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../apps/desktop/scripts/release-metadata.mjs", import.meta.url));
  const tag = "v1.2.3";
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args], { cwd });
  git("init", "--quiet");
  git("commit", "--allow-empty", "-m", "fixture");
  git("tag", "-a", tag, "-m", "[important] Fix startup");
  for (const preview of [true, false]) {
    const channel = preview ? "beta" : "stable";
    const version = preview ? "0.0.0-beta.0" : "1.2.3";
    const out = join(cwd, channel);
    const env = {
      ...process.env,
      INPUT_CHANNEL: channel,
      GITHUB_REF_NAME: preview ? "main" : tag,
      GITHUB_REF_TYPE: preview ? "branch" : "tag",
      GITHUB_EVENT_NAME: preview ? "workflow_dispatch" : "push",
    };
    const assemble = () => execFileSync(process.execPath, [script, "assemble", cwd, out], { cwd, env, stdio: "pipe" });
    const add = (target, suffix) => {
      const dir = join(cwd, `ramulus-desktop-${target}-${channel}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `Ramulus-${version}-${target}.${suffix}`), "fixture");
    };
    for (const target of ["mac-arm64", "mac-x64"]) {
      add(target, "dmg");
      add(target, "zip");
    }
    add("win-x64", "exe");
    add("linux-x64", "AppImage");
    assert.throws(assemble, /Expected one .deb/);
    add("linux-x64", "deb");
    assert.throws(assemble, /Expected one .rpm/);
    add("linux-x64", "rpm");
    assemble();
    for (const suffix of ["", "-mac", "-linux"]) {
      const file = join(out, `${preview ? "beta" : "latest"}${suffix}.yml`);
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(manifest.version, version);
      assert.equal(manifest.releaseName, preview ? "v0.0.0-beta.0" : "[important] v1.2.3");
      assert.equal(manifest.ramulusSummary, preview ? "" : "Fix startup");
      assert.equal(manifest.files.length, suffix === "-mac" ? 2 : 1);
      for (const entry of manifest.files) {
        assert.equal(entry.size, 7);
        assert.equal(entry.sha512, createHash("sha512").update("fixture").digest("base64"));
      }
    }
  }
});

function desktopArtifacts(t, platform, arch, extensions) {
  const dir = mkdtempSync(join(tmpdir(), "release-desktop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = "1.2.3-beta.4";
  for (const ext of extensions) writeFileSync(join(dir, `Ramulus-${version}-${platform}-${arch}.${ext}`), "fixture");
  return { dir, version, platform, arch };
}

test("only signed DMGs go through the extra notarization step", async () => {
  const submitted = [];
  const packager = {
    config: { dmg: {} },
    helper: { notarizeIfProvided: async (file) => submitted.push(file) },
  };
  const checked = [];
  const verify = (file) => checked.push(file);
  const file = "Ramulus.dmg";
  await artifactBuildCompleted({ file, packager }, verify);
  packager.config.dmg.sign = true;
  for (const other of ["Ramulus.zip", "Ramulus.dmg.blockmap", "Ramulus.exe", "Ramulus.AppImage"]) {
    artifactBuildStarted({ file: other });
    await artifactBuildCompleted({ file: other, packager }, verify);
  }
  assert.deepEqual(checked, []);
  assert.deepEqual(submitted, []);
  await assert.rejects(
    artifactBuildCompleted({ file, packager }, () => {
      throw new Error("Wrong team");
    }),
    /Wrong team/,
  );
  assert.deepEqual(submitted, []);
  await artifactBuildCompleted({ file, packager }, verify);
  assert.deepEqual(checked, [file]);
  assert.deepEqual(submitted, [file]);
  packager.helper.notarizeIfProvided = async () => {
    throw new Error("Apple rejected DMG");
  };
  await assert.rejects(artifactBuildCompleted({ file, packager }, verify), /Apple rejected DMG/);
});

test("macOS ignores the artwork directory but rejects missing, duplicate or linked archives", (t) => {
  for (const arch of ["arm64", "x64"]) {
    const target = { ...desktopArtifacts(t, "mac", arch, ["zip", "dmg"]), teamId: "ABCDE12345" };
    mkdirSync(join(target.dir, ".dmg"));
    const base = join(target.dir, `Ramulus-${target.version}-mac-${arch}`);
    const verify = () =>
      verifyReleaseSignatures(target, (command, args) => {
        assert.equal(command, "/usr/bin/codesign");
        assert.equal(args.at(-1), `${base}.dmg`);
        throw new Error("Reached signature check");
      });
    assert.throws(verify, /Reached signature check/);
    for (const ext of ["dmg", "zip"]) {
      const archive = `${base}.${ext}`;
      const extra = join(target.dir, `extra.${ext}`);
      writeFileSync(extra, "duplicate");
      assert.throws(verify, /Expected one/);
      rmSync(extra);
      rmSync(archive);
      assert.throws(verify, /Expected one/);
      symlinkSync("missing", archive);
      assert.throws(verify, /Invalid release artifact/);
      rmSync(archive);
      writeFileSync(archive, "fixture");
    }
  }
});

test("macOS checks the DMG signature, ticket and Gatekeeper before mounting, then both enclosed apps", (t) => {
  const target = { ...desktopArtifacts(t, "mac", "arm64", ["zip", "dmg"]), teamId: "ABCDE12345" };
  const dmg = join(target.dir, "Ramulus-1.2.3-beta.4-mac-arm64.dmg");
  const checks = [];
  let applications = "/Applications";
  let background = "TIFF";
  let failAt;
  let mount;
  let zip;
  const verify = () =>
    verifyReleaseSignatures({ ...target, mountRoot: target.dir }, (command, args) => {
      if (process.platform === "darwin") accessSync(command, constants.X_OK);
      if (command === "/usr/bin/ditto") {
        zip = args.at(-1);
        mkdirSync(join(zip, "Ramulus.app"), { recursive: true });
      } else if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
        assert.ok(args.includes("-readonly"));
        assert.ok(args.includes("-noautoopen"));
        assert.equal(args.at(-1), dmg);
        mount = args.at(-2);
        mkdirSync(join(mount, "Ramulus.app"), { recursive: true });
        symlinkSync(applications, join(mount, "Applications"));
        writeFileSync(join(mount, ".background.tiff"), background);
      } else {
        checks.push([command, ...args]);
        if (command === "/usr/bin/hdiutil" && args[0] === "detach") rmSync(mount, { recursive: true });
        if (checks.length === failAt) throw new Error("Invalid ticket or signature");
      }
    });
  verify();
  assert.deepEqual(checks[0].slice(0, 3), ["/usr/bin/codesign", "--verify", "--strict"]);
  assert.match(checks[0][3], /-R=anchor apple generic.*100\.6\.2\.6.*100\.6\.1\.13.*"ABCDE12345"/);
  assert.equal(checks[0][4], dmg);
  assert.deepEqual(checks[1], ["/usr/bin/xcrun", "stapler", "validate", dmg]);
  assert.deepEqual(checks[2], [
    "/usr/sbin/spctl",
    "--assess",
    "--type",
    "open",
    "--context",
    "context:primary-signature",
    dmg,
  ]);
  for (const [index, dir] of [
    [3, zip],
    [7, mount],
  ]) {
    const app = join(dir, "Ramulus.app");
    assert.deepEqual(checks[index], ["/usr/bin/codesign", "--verify", "--deep", "--strict", app]);
    assert.match(checks[index + 1][2], /-R=identifier "dev\.ramulus\.desktop".*100\.6\.1\.13.*"ABCDE12345"/);
    assert.deepEqual(checks[index + 2], ["/usr/bin/xcrun", "stapler", "validate", app]);
    assert.deepEqual(checks[index + 3], ["/usr/bin/syspolicy_check", "distribution", app]);
  }
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  assert.equal(existsSync(mount), false);
  for (failAt of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    checks.length = 0;
    mount = undefined;
    assert.throws(verify, /Invalid ticket or signature/);
    if (failAt > 7) assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
    else assert.equal(mount, undefined);
    assert.equal(existsSync(zip), false);
  }
  failAt = undefined;
  applications = "/tmp";
  assert.throws(verify, /Invalid Applications link/);
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  applications = "/Applications";
  background = "";
  assert.throws(verify, /Invalid Finder background/);
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  target.teamId = "";
  assert.throws(verify, /APPLE_TEAM_ID/);
});

test("signed Windows builds require the approved Authenticode certificate on both installer and app", (t) => {
  const target = { ...desktopArtifacts(t, "win", "x64", ["exe"]), winSignerSha256: "ab".repeat(32) };
  const valid = { status: "Valid", type: "Authenticode", sha256: "AB".repeat(32) };
  const other = { ...valid, sha256: "CD".repeat(32) };
  const verify = (installer, app) =>
    verifyReleaseSignatures(target, (command, args, env) => {
      assert.equal(command, "pwsh");
      assert.match(args.at(-1), /Get-AuthenticodeSignature -LiteralPath/);
      assert.match(args.at(-1), /GetCertHashString\(.*::SHA256\)/);
      return JSON.stringify(env.RAMULUS_SIGNATURE_PATH.endsWith(join("win-unpacked", "Ramulus.exe")) ? app : installer);
    });
  verify(valid, valid);
  assert.throws(() => verify({ ...valid, status: "HashMismatch" }, valid), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, status: "NotSigned" }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, type: "Catalog" }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, sha256: null }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, other), /different signing certificates/);
  assert.throws(() => verify(other, other), /Unexpected Windows signing certificate/);
  for (const winSignerSha256 of [undefined, "", "ab".repeat(20), "xy".repeat(32)]) {
    assert.throws(() => verifyReleaseSignatures({ ...target, winSignerSha256 }), /WIN_SIGNER_SHA256/);
  }
  writeFileSync(join(target.dir, "unverified.exe"), "fixture");
  assert.throws(() => verify(valid, valid), /Expected one/);
});

test("Web delivery binds the archive, directory, shell and annotated source tag", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = join(cwd, "apps/web/dist");
  mkdirSync(join(source, "assets"), { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet");
  git("commit", "--allow-empty", "-m", "fixture");
  const revision = git("rev-parse", "HEAD");
  const tag = "v1.2.3-beta.4";
  git("tag", "-a", tag, "-m", "Fixture");
  const version = releaseVersion(tag);
  const build = { id: "one", assets: ["/assets/app.js"], release: { version } };
  writeFileSync(join(source, "sw.js"), `const build = ${JSON.stringify(build)};`);
  writeFileSync(join(source, "assets/app.js"), "fixture");
  const dir = join(cwd, "handoff");
  const bundle = () =>
    execFileSync(process.execPath, [fileURLToPath(new URL("./release.mjs", import.meta.url)), "bundle", dir], {
      cwd,
      stdio: "pipe",
      env: { ...process.env, GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: tag, RAMULUS_RELEASE_VERSION: version },
    });
  writeFileSync(join(source, "index.html"), '<meta name="ramulus-shell" content="old">');
  assert.throws(bundle, /must match/);
  writeFileSync(join(source, "index.html"), '<meta name="ramulus-shell" content="one">');
  assert.throws(bundle, /ENOENT.*legal/);
  distributionNotices("web", source);
  bundle();
  assert.throws(() => verifyBundle(dir, tag, "wrong"), /source revision/);
  assert.throws(() => verifyBundle(dir, "v1.2.3", revision), /source revision/);
  assert.equal(verifyBundle(dir, tag, revision), webDigest(source));
  const receipt = join(dir, "ramulus-release.json");
  const record = JSON.parse(readFileSync(receipt, "utf8"));
  rmSync(join(dir, "web"), { recursive: true });
  writeFileSync(receipt, JSON.stringify({ ...record, digest: "wrong" }));
  assert.throws(() => verifyBundle(dir, tag, revision), /Extracted/);
  writeFileSync(join(dir, "Ramulus-web.tar.gz"), "wrong");
  assert.throws(() => verifyBundle(dir, tag, revision), /checksum/);

  // Branch rehearsals have no tag, even if a release has the same numeric version.
  const preview = join(cwd, "preview");
  const command = (...args) =>
    execFileSync(process.execPath, [fileURLToPath(new URL("./release.mjs", import.meta.url)), ...args], {
      cwd,
      stdio: "pipe",
      env: { ...process.env, GITHUB_REF_TYPE: "branch", RAMULUS_RELEASE_VERSION: "0.0.0-beta.0" },
    });
  const planned = join(cwd, "planned");
  git("tag", "-d", tag);
  execFileSync(process.execPath, [fileURLToPath(new URL("./release.mjs", import.meta.url)), "bundle", planned], {
    cwd,
    env: { ...process.env, GITHUB_REF_TYPE: "branch", RAMULUS_CANDIDATE_TAG: tag, RAMULUS_RELEASE_VERSION: version },
  });
  assert.equal(verifyBundle(planned, tag, revision), webDigest(source));

  build.release.version = "0.0.0-beta.0";
  writeFileSync(join(source, "sw.js"), `const build = ${JSON.stringify(build)};`);
  command("bundle", preview);
  assert.throws(() => command("verify-preview", "stable", preview), /source revision/);
  assert.throws(() => verifyBundle(preview, "v0.0.0-beta.0", revision), /source revision/);
  command("verify-preview", "beta", preview);
  assert.equal(webDigest(join(preview, "web")), webDigest(source));
});
