import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NativeCliId, type NativeCliReport, type SkillPackage } from "@ramulus/core";
import { nativeBinary } from "./native-tools.ts";
import { verifyAxe } from "./simulator-input.ts";

const run = promisify(execFile);
type Status = NativeCliReport["tools"][number]["status"];
type AppleTool = "simctl" | "devicectl";

// Only use the OS launchers. A PATH match (including a workspace shim) is
// never executed by a Settings read, nor do we start the adb server.
async function appleTools(env: NodeJS.ProcessEnv): Promise<Record<AppleTool, Status>> {
  const options = { env, timeout: 1800, maxBuffer: 8192, encoding: "utf8" as const };
  const failure = (e: unknown): Status => {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || typeof code === "number" ? "missing" : "unknown";
  };
  try {
    // Avoid invoking xcrun on a Mac with no active developer directory.
    await run("/usr/bin/xcode-select", ["-p"], options);
  } catch (e) {
    return { simctl: failure(e), devicectl: failure(e) };
  }
  const find = async (id: AppleTool): Promise<Status> => {
    try {
      const { stdout } = await run("/usr/bin/xcrun", ["--find", id], options);
      return stdout.trim() ? "found" : "unknown";
    } catch (e) {
      return failure(e);
    }
  };
  const [simctl, devicectl] = await Promise.all([find("simctl"), find("devicectl")]);
  return { simctl, devicectl };
}

export async function inspectNativeCli(
  env: NodeJS.ProcessEnv,
  skills: readonly Pick<SkillPackage, "name" | "nativeTools">[],
  platform: NodeJS.Platform = process.platform,
): Promise<NativeCliReport> {
  const apple = platform === "darwin" ? await appleTools(env) : null;
  const axe = apple && nativeBinary("axe", env, platform);
  const axeStatus: Status = !apple
    ? "unsupported"
    : !axe
      ? "missing"
      : await verifyAxe(env, axe.file, "inspect").then(
          () => "found" as const,
          () => "unknown" as const,
        );
  function inspect(id: NativeCliId): Status {
    if (id === "axe") return axeStatus;
    if (id === "simctl" || id === "devicectl") return apple?.[id] ?? "unsupported";
    return nativeBinary(id, env, platform)?.status ?? "missing";
  }
  return {
    tools: NativeCliId.options.map((id) => ({
      id,
      status: inspect(id),
      skills: skills.filter((s) => s.nativeTools?.includes(id)).map((s) => s.name),
    })),
  };
}
