import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// PRoot can represent a hard link by two symlinks to a hidden file inside
// the source directory. npm retires that directory during an in-place upgrade.
async function underProot(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const status = await readFile("/proc/self/status", "utf8").catch(() => "");
  const pid = /^TracerPid:\s*([1-9]\d*)$/m.exec(status)?.[1];
  if (!pid) return false;
  const tracer = await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "");
  return tracer.trim() === "proot";
}

// Let the vendor select and validate its platform package, then take its own
// copyFileSync fallback. Limit the preload to npm lifecycle children in this
// one invocation. The private cache directory is removed by the runner.
export async function prootNpmEnv(
  packageName: string,
  env: NodeJS.ProcessEnv,
  cacheDir: string,
): Promise<NodeJS.ProcessEnv> {
  if (packageName !== "@opencode/cli" && packageName !== "@anthropic-ai/claude-code") return env;
  if (!(await underProot())) return env;
  const preload = join(cacheDir, "copy-launcher.cjs");
  await writeFile(
    preload,
    `const entry = require("node:path").basename(process.argv[1] ?? "")
const pkg = process.env.npm_package_name
const installer = pkg === "@opencode/cli"
  ? entry === "postinstall.mjs"
  : entry === "install.cjs" || process.execArgv.includes("require('./install.cjs')")
if (pkg === ${JSON.stringify(packageName)} && process.env.npm_lifecycle_event === "postinstall" && installer) {
  require("node:fs").linkSync = () => {
    throw Object.assign(new Error("Hard links unavailable"), { code: "EXDEV" })
  }
}
`,
    { flag: "wx", mode: 0o600 },
  );
  const current = env.npm_config_node_options ?? env.NPM_CONFIG_NODE_OPTIONS ?? "";
  const next = { ...env };
  delete next.NPM_CONFIG_NODE_OPTIONS;
  next.npm_config_node_options = `${current} --require=${JSON.stringify(preload)}`.trim();
  return next;
}
