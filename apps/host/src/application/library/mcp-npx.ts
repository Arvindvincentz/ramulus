// Background pre-installer for `npx -y <pkg>` MCP servers so repeated launches skip npm download delays.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { preparePathSpawn } from "@ramulus/agents/launch";
import type { LibraryMcp } from "@ramulus/core";

const execFileAsync = promisify(execFile);

export interface NpxPreinstallResult {
  ok: boolean;
  packageSpec: string | null;
  binPath: string | null;
  message: string;
}

export function mcpCommandName(command: string): string {
  return (
    command
      .trim()
      .split(/[\\/]/)
      .at(-1)
      ?.replace(/\.(?:exe|cmd|bat|com)$/i, "")
      .toLowerCase() ?? ""
  );
}

function extractNpxPackage(server: LibraryMcp): { pkg: string; extraArgs: string[] } | null {
  if (server.transport !== "stdio") return null;
  const cmd = (server.localOverride?.command ?? server.command).trim();
  if (mcpCommandName(cmd) !== "npx") return null;
  const args = server.localOverride?.args ?? server.args;
  for (const [i, a] of args.entries()) {
    if (a === "-y" || a === "--yes" || a === "--quiet" || a === "-q") continue;
    if (a.startsWith("-")) continue;
    if (!a || a.startsWith("github:") || a.includes("://")) return null;
    return { pkg: a, extraArgs: args.slice(i + 1) };
  }
  return null;
}

/**
 * Installs an `npx -y <pkg>` server into `<dataDir>/library/npx-cache/<hash>/` using `npm install --prefix`,
 * returning the resolved binary path under `node_modules/.bin/` for fast zero-network launches.
 */
export async function preinstallNpxMcp(
  dataDir: string,
  server: LibraryMcp,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NpxPreinstallResult> {
  const parsed = extractNpxPackage(server);
  if (!parsed) {
    return { ok: false, packageSpec: null, binPath: null, message: "Server does not use an npm npx package" };
  }
  const hash = createHash("sha256").update(parsed.pkg).digest("hex").slice(0, 16);
  const cacheDir = join(dataDir, "library", "npx-cache", hash);
  mkdirSync(cacheDir, { recursive: true });

  try {
    const args = ["install", "--prefix", cacheDir, "--no-audit", "--no-fund", "--silent", parsed.pkg];
    const launch = await preparePathSpawn("npm", args, env);
    if (!launch) throw new Error("npm not found on PATH");
    await execFileAsync(launch.binary, [...launch.args], {
      env: launch.env,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      timeout: 120_000,
    });
    const binDir = join(cacheDir, "node_modules", ".bin");
    const pkgName = parsed.pkg.replace(/^(@[^/]+\/[^@]+|[^@]+)(?:@.*)?$/, "$1");
    const pkgJsonPath = join(cacheDir, "node_modules", pkgName, "package.json");
    let binName: string | null = null;
    if (existsSync(pkgJsonPath)) {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        bin?: string | Record<string, string>;
        name?: string;
      };
      if (typeof pkgJson.bin === "string") {
        binName = (pkgJson.name ?? pkgName).split("/").pop() ?? null;
      } else if (pkgJson.bin && typeof pkgJson.bin === "object") {
        binName = Object.keys(pkgJson.bin)[0] ?? null;
      }
    }
    const candidate = binName ? join(binDir, process.platform === "win32" ? `${binName}.cmd` : binName) : null;
    const binPath = candidate && existsSync(candidate) ? candidate : null;
    return {
      ok: true,
      packageSpec: parsed.pkg,
      binPath,
      message: binPath ? `Pre-installed ${parsed.pkg} at ${binPath}` : `Cached ${parsed.pkg} in ${cacheDir}`,
    };
  } catch (err) {
    return {
      ok: false,
      packageSpec: parsed.pkg,
      binPath: null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
