import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyDesktopBuild } from "../../apps/desktop/scripts/verify-packaged-host.mjs";
import { checkWeb, webDigest } from "../release.mjs";

// Only these two Vite outputs can cross runner boundaries. Native modules, the
// Computer driver, Host, CLI and managed runtimes are staged on the target.
const outputs = ["web/dist", "desktop/out"];

function receipt(root, env) {
  const revision = env.RAMULUS_BUILD_SHA || env.GITHUB_SHA;
  const version = env.RAMULUS_RELEASE_VERSION;
  if (!revision || !/^[a-f0-9]{40}$/.test(revision) || !version) {
    throw new Error("Missing full Desktop build SHA or release version");
  }
  const [web, desktop] = outputs.map((path) => join(root, path));
  checkWeb(web, version);
  verifyDesktopBuild(desktop);
  return { revision, version, web: webDigest(web), desktop: webDigest(desktop) };
}

export function stageClients(apps, dir, env) {
  if (env.VITE_RAMULUS_WEB_MODE) throw new Error("Desktop requires the same-origin Web build");
  const record = receipt(apps, env);
  mkdirSync(dir);
  for (const path of outputs) cpSync(join(apps, path), join(dir, path), { recursive: true });
  writeFileSync(join(dir, "clients.json"), JSON.stringify(record));
}

export function restoreClients(apps, dir, env) {
  if (!existsSync(dir)) return false;
  const record = readFileSync(join(dir, "clients.json"), "utf8");
  if (record !== JSON.stringify(receipt(dir, env)))
    throw new Error("Desktop client revision, version or digest mismatch");
  for (const path of outputs) {
    const dest = join(apps, path);
    if (existsSync(dest)) throw new Error(`Unexpected existing build at ${dest}`);
    cpSync(join(dir, path), dest, { recursive: true });
  }
  return true;
}

if (import.meta.main) {
  const dir = join(process.env.RUNNER_TEMP, "desktop-clients");
  if (process.argv[2] === "stage") {
    stageClients("apps", dir, process.env);
  } else if (process.argv[2] === "prepare") {
    const { prepareDesktopBundle } = await import("../../apps/desktop/scripts/prepare-bundle.ts");
    const skipBuild = restoreClients("apps", dir, process.env);
    console.log(skipBuild ? "Verified shared Desktop clients." : "No shared clients yet. Building on this runner.");
    prepareDesktopBundle({ skipBuild, skipCargo: true });
  } else {
    throw new Error("Expected stage or prepare");
  }
}
