import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

let checked = false;

/** The node-pty 1.1.0 macOS prebuild can ship without its helper's execute bit. */
export function ensureSpawnHelper(): void {
  if (checked || process.platform !== "darwin") return;
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  const helper = join(root, "prebuilds", `darwin-${process.arch}`, "spawn-helper");
  if (existsSync(helper)) {
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, 0o755);
    }
  }
  checked = true;
}
