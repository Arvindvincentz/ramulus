import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

function createArchiveRoot() {
  return mkdtempSync(join(tmpdir(), "ramulus-archives-"));
}

function inspectApp(directory, inspect, appName) {
  const app = join(directory, `${appName}.app`);
  if (!lstatSync(app).isDirectory()) throw new Error(`Expected application bundle at ${app}`);
  inspect(app);
}

function executeAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });
}

async function inspectAppAsync(directory, inspect, appName) {
  const app = join(directory, `${appName}.app`);
  if (!lstatSync(app).isDirectory()) throw new Error(`Expected application bundle at ${app}`);
  await inspect(app);
}

export function inspectMacZip(zip, inspect, execute = execFileSync, appName = "Ramulus") {
  const root = createArchiveRoot();
  const extracted = join(root, "zip");
  try {
    execute("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
    inspectApp(extracted, inspect, appName);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function inspectMacZipAsync(zip, inspect, execute = executeAsync, appName = "Ramulus") {
  const root = createArchiveRoot();
  const extracted = join(root, "zip");
  try {
    await execute("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
    await inspectAppAsync(extracted, inspect, appName);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function inspectMacDmg(dmg, inspect, execute = execFileSync, mountRoot = "/Volumes", appName = "Ramulus") {
  const root = createArchiveRoot();
  // macOS can refuse mount points on external volumes, including a relocated TMPDIR.
  // Let hdiutil create and remove its own unique mount point under /Volumes.
  const image = join(mountRoot, basename(root));
  try {
    execute("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", image, dmg]);
    try {
      if (readlinkSync(join(image, "Applications")) !== "/Applications") {
        throw new Error("Invalid Applications link in DMG");
      }
      const background = lstatSync(join(image, ".background.tiff"));
      if (!background.isFile() || !background.size) throw new Error("Invalid Finder background in DMG");
      inspectApp(image, inspect, appName);
    } finally {
      execute("/usr/bin/hdiutil", ["detach", image]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function inspectMacDmgAsync(
  dmg,
  inspect,
  execute = executeAsync,
  mountRoot = "/Volumes",
  appName = "Ramulus",
) {
  const root = createArchiveRoot();
  // macOS can refuse mount points on external volumes, including a relocated TMPDIR.
  // Let hdiutil create and remove its own unique mount point under /Volumes.
  const image = join(mountRoot, basename(root));
  try {
    await execute("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", image, dmg]);
    try {
      if (readlinkSync(join(image, "Applications")) !== "/Applications") {
        throw new Error("Invalid Applications link in DMG");
      }
      const background = lstatSync(join(image, ".background.tiff"));
      if (!background.isFile() || !background.size) throw new Error("Invalid Finder background in DMG");
      await inspectAppAsync(image, inspect, appName);
    } finally {
      await execute("/usr/bin/hdiutil", ["detach", image]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function inspectMacArchives(
  zip,
  dmg,
  inspect,
  execute = execFileSync,
  mountRoot = "/Volumes",
  appName = "Ramulus",
) {
  inspectMacZip(zip, inspect, execute, appName);
  inspectMacDmg(dmg, inspect, execute, mountRoot, appName);
}

export async function inspectMacArchivesAsync(
  zip,
  dmg,
  inspect,
  execute = executeAsync,
  mountRoot = "/Volumes",
  appName = "Ramulus",
) {
  await Promise.all([
    inspectMacZipAsync(zip, inspect, execute, appName),
    inspectMacDmgAsync(dmg, inspect, execute, mountRoot, appName),
  ]);
}

// Unsigned rehearsals have no tickets to verify. Exercise the two downloads
// using their own Electron runtime, with no signing credentials in this step.
if (import.meta.main) {
  const [zip, dmg] = process.argv.slice(2);
  if (process.argv.length !== 4 || !zip.endsWith(".zip") || !dmg.endsWith(".dmg")) {
    throw new Error("Expected one Mac ZIP and one DMG");
  }
  const appName = process.env.RAMULUS_DISTRIBUTION === "nightly" ? "Ramulus Nightly" : "Ramulus";
  await inspectMacArchivesAsync(
    zip,
    dmg,
    (app) => {
      const contents = join(app, "Contents");
      const args = [join(import.meta.dirname, "smoke-native.mjs"), join(contents, "Resources")];
      return executeAsync(join(contents, `MacOS/${appName}`), args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "inherit",
        timeout: 120_000,
      });
    },
    executeAsync,
    "/Volumes",
    appName,
  );
}
