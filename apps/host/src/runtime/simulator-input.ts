import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { NativeDeviceAction, NativeResult } from "@ramulus/core";
import { z } from "zod";
import { nativeBinary, nativeRun } from "./native-tools.ts";
import { display, screen, simulatorReply } from "./simulator-session.ts";

type Env = NodeJS.ProcessEnv;
type Gesture = Exclude<NativeDeviceAction, { kind: "start" | "stop" }>;
type State = NativeResult["state"];

// "axe" also names unrelated tools. Resolve links and verify the publisher
// before running anything. Only retain the last successful file identity.
let verified: { identity: string; compatible?: boolean } | undefined;
export async function verifyAxe(env: Env, file: string, mode: "inspect" | "use", run = nativeRun) {
  const path = await realpath(file);
  const info = await stat(path, { bigint: true });
  const identity = JSON.stringify([path, String(info.dev), String(info.ino), String(info.ctimeNs), String(info.size)]);
  let binary = verified;
  if (binary?.identity !== identity) {
    await run(env, "/usr/bin/codesign", [
      "--verify",
      "--strict",
      '-R=anchor apple generic and identifier "axe" and certificate leaf[subject.OU] = BR6WD3M6ZD',
      path,
    ]);
    binary = { identity };
    verified = binary;
  }
  // Settings never executes a PATH match. Honor incompatibilities already
  // detected by inventory, installation or a direct input request.
  if (mode === "use" && binary.compatible === undefined) {
    const version = (await run(env, path, ["--version"])).toString().trim();
    const match = /^v?2\.(\d+)\.\d+$/.exec(version);
    binary.compatible = !!match && Number(match[1]) >= 3;
  }
  if (binary.compatible === false) throw new Error("unavailable");
  return { path, identity };
}

export async function simulatorInput(env: Env) {
  const exe = nativeBinary("axe", env);
  if (!exe) return "setup";
  try {
    await verifyAxe(env, exe.file, "use");
    return "axe";
  } catch {
    return "incompatible";
  }
}

const receipt = z.object({
  outcome: z.literal("completed"),
  steps: z.number().optional(),
  screen: screen.optional(),
});
type Display = z.infer<typeof display>["activeScreen"];

function gesture(input: Gesture, panel: Display): string[] | null {
  const { width, height, scale } = panel;
  const swipe = (x: number, y: number, endX: number, endY: number, duration: number) =>
    ["swipe", "--start-x", x, "--start-y", y, "--end-x", endX, "--end-y", endY, "--duration", duration].map(String);
  if (input.kind === "key") {
    if (input.key === "home") return ["button", "home"];
    if (input.key === "recent") return ["batch", "--step", "button home", "--step", "button home"];
    // iOS has no global Back key. Offer the standard interactive pop gesture.
    return swipe(1, height / 2, Math.round(width * 0.72), height / 2, 0.32);
  }
  const { frame, x, y } = input;
  if (!frame || frame.width !== Math.round(width * scale) || frame.height !== Math.round(height * scale)) return null;
  if (x >= frame.width || y >= frame.height) return null;
  if (input.kind === "tap") return ["tap", "-x", String(x / scale), "-y", String(y / scale)];
  if (input.endX >= frame.width || input.endY >= frame.height) return null;
  return swipe(x / scale, y / scale, input.endX / scale, input.endY / scale, input.duration / 1000);
}

// Resolve the exact booted UDID and display concurrently. Neither read can authorize input alone.
// No shell, foreground app, physical-device fallback or client-supplied flags.
export async function sendSimulatorInput(
  env: Env,
  path: string,
  udid: string,
  input: Gesture,
  matchBooted: () => Promise<boolean>,
  run = nativeRun,
  session?: { request: (command: string[]) => Promise<unknown> },
): Promise<State> {
  if (input.id !== `sim:${udid}` || !z.string().uuid().safeParse(udid).success) return "unavailable";
  const dir = env.SIMULATOR_DEVICE_SET_PATH;
  if (dir && !isAbsolute(dir)) return "unavailable";
  const target = ["--udid", udid, ...(dir ? ["--device-set", dir] : [])];
  const clean = { ...env };
  delete clean.AXE_DEVICE_SET_PATH;
  async function invoke(command: string[]) {
    // AXe serve does not accept batch. Choose the transport before dispatch.
    if (session && command[0] !== "batch") return session.request(command);
    const bytes = await run(clean, path, ["--output", "json", ...command, ...target], { timeout: 10000 });
    return simulatorReply(bytes, command[0] ?? "");
  }
  const booted = matchBooted().catch(() => false);
  // A cold invocation has no simulator-bound pipe. Never probe an arbitrary UDID.
  if (!session && !(await booted)) return "unavailable";
  const info = await invoke(["displays"])
    .then((r) => display.parse(r))
    .catch(() => null);
  if (!(await booted) || !info || info.udid.toUpperCase() !== udid.toUpperCase()) return "unavailable";
  const panel = info.activeScreen;
  const args = gesture(input, panel);
  if (!args) return "unavailable";
  // Bind the actual injection to the same screen, even if the active panel
  // changes between commands. Lost or inconsistent receipts are never replayed.
  try {
    const done = receipt.parse(
      await invoke([...args, "--input-mode", "selected", "--screen-id", String(panel.id), "--screen-uuid", panel.uuid]),
    );
    if (args[0] === "batch") return done.steps === 2 ? "ok" : "unknown";
    const actual = done.screen;
    return actual &&
      actual.id === panel.id &&
      actual.uuid === panel.uuid &&
      actual.width === panel.width &&
      actual.height === panel.height &&
      actual.rotation === panel.rotation
      ? "ok"
      : "unknown";
  } catch {
    return "unknown";
  }
}
