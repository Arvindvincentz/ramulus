import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export function inspectMacArchives(
  zip,
  dmg,
  inspect,
  execute = execFileSync,
  mountRoot = "/Volumes",
  appName = "Ramulus",
) {
  function inspectApp(directory) {
    const app = join(directory, `${appName}.app`);
    if (!lstatSync(app).isDirectory()) throw new Error(`Expected application bundle at ${app}`);
    inspect(app);
  }

  const root = mkdtempSync(join(tmpdir(), "ramulus-archives-"));
  const extracted = join(root, "zip");
  // macOS can refuse mount points on external volumes, including a relocated TMPDIR.
  // Let hdiutil create and remove its own unique mount point under /Volumes.
  const image = join(mountRoot, basename(root));
  try {
    execute("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
    inspectApp(extracted);
    execute("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", image, dmg]);
    try {
      if (readlinkSync(join(image, "Applications")) !== "/Applications") {
        throw new Error("Invalid Applications link in DMG");
      }
      const background = lstatSync(join(image, ".background.tiff"));
      if (!background.isFile() || !background.size) throw new Error("Invalid Finder background in DMG");
      inspectApp(image);
    } finally {
      execute("/usr/bin/hdiutil", ["detach", image]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Unsigned rehearsals have no tickets to verify. Exercise the two downloads
// using their own Electron runtime, with no signing credentials in this step.
if (import.meta.main) {
  const [zip, dmg] = process.argv.slice(2);
  if (process.argv.length !== 4 || !zip.endsWith(".zip") || !dmg.endsWith(".dmg")) {
    throw new Error("Expected one Mac ZIP and one DMG");
  }
  const appName = process.env.RAMULUS_DISTRIBUTION === "nightly" ? "Ramulus Nightly" : "Ramulus";
  inspectMacArchives(
    zip,
    dmg,
    (app) => {
      const contents = join(app, "Contents");
      const args = [join(import.meta.dirname, "smoke-native.mjs"), join(contents, "Resources")];
      execFileSync(join(contents, `MacOS/${appName}`), args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "inherit",
        timeout: 120_000,
      });
    },
    execFileSync,
    "/Volumes",
    appName,
  );
}
