// Node-only entry for Host tools that need the Windows launcher without loading Agent adapters.
import { resolve } from "node:path";
import { findExecutableOnPath, prepareAgentSpawn } from "./internal/process.ts";
import { type LaunchCommand, windowsEnv } from "./internal/windows-launch.ts";

export { normalizeWindowsEnv } from "./internal/windows-launch.ts";

export interface PreparedSpawn extends LaunchCommand {
  env: NodeJS.ProcessEnv;
}

/** Resolve only the supplied PATH or explicit file. Never apply Agent overrides or add user bins. */
export async function preparePathSpawn(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<PreparedSpawn | null> {
  if (process.platform !== "win32") return { binary: command, args, env, windowsVerbatimArguments: false };
  const name = command.trim().replace(/^"(.*)"$/, "$1");
  const wanted = cwd && /[\\/]/.test(name) ? resolve(cwd, name) : name;
  // A manual retry must see a repaired installation even during the discovery cache TTL.
  const binary = await findExecutableOnPath(wanted, windowsEnv(env, "PATH")?.split(";") ?? [], env, { fresh: true });
  return binary ? prepareAgentSpawn(binary, args, env) : null;
}
