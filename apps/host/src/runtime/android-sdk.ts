import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Never fill an explicitly selected SDK with tools from a second SDK in
// the user's default directory. Detection and installation use the same root.
export function androidSdkRoot(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  for (const root of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT]) {
    if (root && isAbsolute(root)) return root;
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "darwin") return join(home, "Library", "Android", "sdk");
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Android", "Sdk");
  return join(home, "Android", "Sdk");
}
