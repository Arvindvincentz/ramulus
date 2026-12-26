import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { androidSdkRoot } from "./android-sdk.ts";
import { resolveExecutablesOnPath } from "./manager.ts";

const sdkDirs = { adb: "platform-tools", emulator: "emulator", sdkmanager: join("cmdline-tools", "latest", "bin") };
export function nativeBinary(
  id: "gh" | "android" | "adb" | "emulator" | "sdkmanager" | "brew" | "winget" | "axe",
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
) {
  const find = (path: NodeJS.ProcessEnv) =>
    resolveExecutablesOnPath(id, path, { platform }).find(
      (p) => isAbsolute(p) && (platform !== "win32" || /\.exe$/i.test(p)),
    );
  const direct = find(env);
  if (direct) return { file: direct, status: "found" as const };
  if (id === "adb" || id === "emulator" || id === "sdkmanager") {
    const file = find({ PATH: join(androidSdkRoot(env, platform), sdkDirs[id]), PATHEXT: env.PATHEXT });
    if (file) return { file, status: "sdk" as const };
  }
  return null;
}

// No shell, inherited workspace cwd, or interactive stdin. Never relay subprocess
// diagnostics (they can contain device identifiers, account info or log payloads).
export function nativeRun(
  env: NodeJS.ProcessEnv,
  file: string,
  args: string[],
  options: { signal?: AbortSignal | undefined; timeout?: number; limit?: number } = {},
) {
  return new Promise<Buffer>((resolve, reject) => {
    const proc = execFile(
      file,
      args,
      {
        env,
        cwd: homedir(),
        windowsHide: true,
        encoding: "buffer",
        timeout: options.timeout ?? 6500,
        signal: options.signal,
        maxBuffer: options.limit ?? 1024 * 1024,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error) reject(new Error(error.killed || error.name === "AbortError" ? "interrupted" : "failed"));
        else resolve(stdout);
      },
    );
    proc.stdin?.end();
  });
}
