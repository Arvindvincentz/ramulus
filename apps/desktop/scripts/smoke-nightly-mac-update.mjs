import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import electron from "electron";
import { buildSync } from "esbuild";

const [reference, manifest, archive] = process.argv.slice(2);
if (process.platform !== "darwin" || !reference || !manifest || !archive) {
  throw new Error("Usage on macOS: node smoke-nightly-mac-update.mjs <reference.app> <manifest.json> <update.zip>");
}
const root = mkdtempSync(join(tmpdir(), "ramulus-mac-update-"));
try {
  const entry = join(root, "smoke.cjs");
  buildSync({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import { app } from "electron";
        import { readFileSync } from "node:fs";
        import { basename, join } from "node:path";
        import { parseNightlyManifest } from "../src/main/nightly-updates.ts";
        import { resolveDesktopUpdateTarget, selectDesktopAsset, verifyDesktopUpdateFile } from "../src/main/update-package.ts";
        app.disableHardwareAcceleration();
        app.dock?.hide();
        app.whenReady().then(async () => {
          process.env.TMPDIR = __dirname;
          const { REFERENCE, MANIFEST, ARCHIVE } = process.env;
          const manifest = parseNightlyManifest(JSON.parse(readFileSync(MANIFEST, "utf8")));
          const target = resolveDesktopUpdateTarget("darwin", process.arch, true, app.runningUnderARM64Translation);
          const asset = selectDesktopAsset(manifest, target);
          if (basename(ARCHIVE) !== asset.name) throw new Error("Unexpected archive for this Mac");
          const currentExecutable = join(REFERENCE, "Contents", "MacOS", "Ramulus Nightly");
          await verifyDesktopUpdateFile(ARCHIVE, asset, "darwin", { currentExecutable });
          console.log("Verified", asset.name, "in Electron", process.versions.electron);
          app.exit(0);
        }).catch((error) => {
          console.error(error);
          app.exit(1);
        });
      `,
    },
    platform: "node",
    bundle: true,
    external: ["electron"],
    outfile: entry,
  });
  execFileSync(realpathSync(electron), [entry, `--user-data-dir=${join(root, "profile")}`], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: tmpdir(),
      REFERENCE: resolve(reference),
      MANIFEST: resolve(manifest),
      ARCHIVE: resolve(archive),
    },
    timeout: 180_000,
    stdio: "inherit",
  });
  if (readdirSync(root).some((name) => name.startsWith("ramulus-nightly-signature-"))) {
    throw new Error("The updater left an extracted application behind");
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
