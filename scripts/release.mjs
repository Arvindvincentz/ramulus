import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { plan } from "./release-candidate.mjs";

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// Portable directory digest. Include every relative POSIX path and frame each file separately.
export function webDigest(root) {
  const hash = createHash("sha256");
  const names = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((item) => !item.isDirectory())
    .map((item) => {
      if (!item.isFile()) throw new Error("Unexpected link or special file in Web build");
      return relative(root, join(item.parentPath, item.name)).split(sep).join("/");
    });
  for (const name of names.sort()) hash.update(`${JSON.stringify([name, sha(join(root, name))])}\n`);
  return hash.digest("hex");
}

export function checkWeb(root, version, { sameOrigin = false } = {}) {
  const html = readFileSync(join(root, "index.html"), "utf8");
  const worker = readFileSync(join(root, "sw.js"), "utf8");
  const build = JSON.parse(/^const build = (\{.*\});$/m.exec(worker)?.[1] ?? "null");
  if (
    typeof version !== "string" ||
    !build?.id ||
    !build.assets?.length ||
    !html.includes(`name="ramulus-shell" content="${build.id}"`) ||
    build.release?.version !== version
  ) {
    throw new Error("Web entry, service worker and release version must match");
  }
  if (sameOrigin && build.remote !== false) throw new Error("Desktop requires a same-origin Web bundle");
  for (const path of build.assets) {
    if (!path.startsWith("/assets/") || path.includes("..") || !readFileSync(join(root, path)).length) {
      throw new Error(`Invalid Web asset ${path}`);
    }
  }
  return build.id;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let scope = "full";
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--scope" && args[i + 1]) {
      scope = args[i + 1];
      i += 1;
    } else {
      positional.push(args[i]);
    }
  }
  const [command, arg, summary = ""] = positional;
  try {
    if (["plan", "prepare"].includes(command) && arg && positional.length <= 3) {
      plan(arg, summary, { dispatch: command === "prepare", scope });
    } else {
      console.log(
        [
          "pnpm release plan <beta|stable|vX.Y.Z> [summary] [--scope full|host-npm]",
          "pnpm release prepare <beta|stable|vX.Y.Z> [summary] [--scope full|host-npm]",
        ].join("\n"),
      );
      if (command && command !== "--help") process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
