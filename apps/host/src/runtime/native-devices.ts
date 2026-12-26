import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { NativeDevice, NativeDeviceAction, NativeInventory, NativeRead, NativeResult } from "@ramulus/core";
import { nativeBinary, nativeRun } from "./native-tools.ts";
import { sendSimulatorInput, simulatorInput, verifyAxe } from "./simulator-input.ts";
import { readSimulatorFrame, SimulatorSessions } from "./simulator-session.ts";

const validAvd = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const validSerial = /^[a-zA-Z0-9_[\].:][a-zA-Z0-9_[\].:%-]{0,159}$/;
const emulatorSerial = /^emulator-\d+$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const xcrun = "/usr/bin/xcrun";
type Env = NodeJS.ProcessEnv;
type State = NativeResult["state"];

function simArgs(env: Env, ...args: string[]) {
  const dir = env.SIMULATOR_DEVICE_SET_PATH;
  return ["simctl", ...(dir && isAbsolute(dir) ? ["--set", dir] : []), ...args];
}

export function androidDevices(text: string): NativeDevice[] {
  const devices: NativeDevice[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [serial, status, ...info] = line.trim().split(/\s+/);
    const transport = info.find((item) => /^transport_id:\d{1,12}$/.test(item))?.split(":")[1];
    if (
      !serial ||
      !validSerial.test(serial) ||
      !status ||
      !["device", "unauthorized", "offline", "no"].includes(status)
    )
      continue;
    const model = info
      .find((item) => item.startsWith("model:"))
      ?.slice(6)
      .replaceAll("_", " ");
    devices.push({
      id: `android:${transport ?? "none"}:${serial}`,
      kind: "android",
      name: (model || serial).slice(0, 160),
      detail: serial,
      state:
        status === "unauthorized" || status === "no"
          ? "unauthorized"
          : status === "device" && transport
            ? "ready"
            : "offline",
    });
  }
  return devices;
}

export function simulators(text: string): NativeDevice[] {
  const parsed = JSON.parse(text);
  const result: NativeDevice[] = [];
  for (const [key, items] of Object.entries(parsed.devices)) {
    const version = key.match(/\.iOS-([\d-]+)$/)?.[1];
    if (!version || !Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.isAvailable === false || !uuid.test(item?.udid) || typeof item.name !== "string") continue;
      result.push({
        id: `sim:${item.udid}`,
        kind: "simulator",
        name: item.name.slice(0, 160),
        detail: `iOS ${version.replaceAll("-", ".")}`,
        state:
          item.state === "Booted"
            ? "ready"
            : item.state === "Shutdown"
              ? "stopped"
              : item.state === "Booting"
                ? "starting"
                : "offline",
      });
    }
  }
  return result;
}

function androidTarget(device: NativeDevice) {
  const tid = device.id.split(":")[1];
  if (device.kind !== "android" || !tid || !/^\d+$/.test(tid)) throw new Error("unavailable");
  return ["-t", tid];
}

async function adbList(env: Env, adb: string, signal?: AbortSignal, details = true) {
  const rows = androidDevices((await nativeRun(env, adb, ["devices", "-l"], { signal })).toString());
  if (!details) return rows;
  // Query only emulator consoles. A USB or wireless phone is never read by discovery.
  for (const row of rows) {
    if (row.state !== "ready" || !emulatorSerial.test(row.detail)) continue;
    const target = androidTarget(row);
    // The emulator console ignores -t. It requires an explicit serial when
    // two virtual devices are present. Keep -t for all device transport calls.
    const [name, boot] = await Promise.all([
      nativeRun(env, adb, ["-s", row.detail, "emu", "avd", "name"], { signal, timeout: 1800 }).catch(() => null),
      nativeRun(env, adb, [...target, "shell", "getprop", "sys.boot_completed"], { signal, timeout: 1800 }).catch(
        () => null,
      ),
    ]);
    const avd = name?.toString().split(/\r?\n/)[0]?.trim();
    if (avd && validAvd.test(avd)) {
      row.avd = avd;
      row.name = avd;
    }
    if (boot?.toString().trim() !== "1") row.state = "starting";
  }
  return rows;
}

async function avds(env: Env, emulator: string, signal?: AbortSignal): Promise<NativeDevice[]> {
  const root =
    env.ANDROID_AVD_HOME ||
    join(env.ANDROID_USER_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".android"), "avd");
  const names = (await nativeRun(env, emulator, ["-list-avds"], { signal }))
    .toString()
    .split(/\r?\n/)
    .filter((n) => validAvd.test(n));
  return Promise.all(
    names.map(async (name): Promise<NativeDevice> => {
      const ini = await readFile(join(root, `${name}.ini`), "utf8").catch(() => "");
      const path = ini.match(/^path=(.+)$/m)?.[1]?.trim();
      const broken =
        !!path &&
        isAbsolute(path) &&
        !(await stat(join(path, "config.ini"))
          .then((s) => s.isFile())
          .catch(() => false));
      return {
        id: `avd:${name}`,
        kind: "avd",
        name,
        detail:
          ini
            .match(/^target=(.+)$/m)?.[1]
            ?.trim()
            .slice(0, 180) || "Android",
        state: broken ? "broken" : "stopped",
      };
    }),
  );
}

async function iosList(env: Env, signal?: AbortSignal) {
  const result = await nativeRun(env, xcrun, simArgs(env, "list", "devices", "available", "--json"), {
    signal,
    timeout: 10000,
  });
  return simulators(result.toString());
}

export async function inventory(env: Env, instance: string, signal?: AbortSignal): Promise<NativeInventory> {
  const adb = nativeBinary("adb", env);
  const emulator = nativeBinary("emulator", env);
  const issues: NativeInventory["issues"] = [];
  const fallback = (id: NativeInventory["issues"][number]) => {
    issues.push(id);
    return [];
  };
  const [running, saved, ios] = await Promise.all([
    adb ? adbList(env, adb.file, signal).catch(() => fallback("adb")) : fallback("adb"),
    emulator ? avds(env, emulator.file, signal).catch(() => fallback("emulator")) : fallback("emulator"),
    process.platform === "darwin" ? iosList(env, signal).catch(() => fallback("simctl")) : [],
  ]);
  if (ios.some((device) => device.state === "ready")) {
    const input = await simulatorInput(env);
    for (const device of ios) if (device.state === "ready") device.simulatorInput = input;
  }
  // Reuse saved targets for running AVDs without probing attached phones.
  const targets = new Map(saved.map((d) => [d.name, d.detail]));
  for (const row of running) {
    if (!row.avd) continue;
    let api = targets.get(row.avd)?.match(/^android-([1-9]\d{0,2})$/)?.[1];
    // An emulator started in a different AVD home has no saved target here.
    // An exact, verified emulator console name is required before this read.
    if (!api && adb && row.state === "ready") {
      const result = await nativeRun(
        env,
        adb.file,
        [...androidTarget(row), "shell", "getprop", "ro.build.version.sdk"],
        { signal, timeout: 1200 },
      ).catch(() => null);
      api = result
        ?.toString()
        .trim()
        .match(/^([1-9]\d{0,2})$/)?.[1];
    }
    if (api) row.androidApi = Number(api);
  }
  const active = new Set(running.map((d) => d.avd));
  return { instance, devices: [...running, ...ios, ...saved.filter((d) => !active.has(d.name))], issues };
}

async function resolveTarget(env: Env, id: string, signal?: AbortSignal, screens?: SimulatorScreens) {
  const adb = nativeBinary("adb", env);
  const ios = id.startsWith("sim:") && process.platform === "darwin";
  const list = ios ? await iosList(env, signal) : adb ? await adbList(env, adb.file, signal, false) : [];
  if (ios) screens?.remember(env, list);
  const device = list.find((d) => d.id === id && d.state === "ready");
  if (!device) throw new Error("unavailable");
  return { device, adb: adb?.file };
}

// A screen poll needs the exact booted iOS UDID, not a full enumeration every
// frame. Remember only one recent iOS inventory per Host. simctl io itself
// requires that UDID to be live. Input and logs always re-resolve the target.
export class SimulatorScreens {
  readonly sessions = new SimulatorSessions();
  private set?: string | undefined;
  private developer?: string | undefined;
  private expires = 0;
  private devices: NativeDevice[] = [];

  remember(env: Env, devices: NativeDevice[]) {
    for (const previous of this.devices) {
      if (
        this.set !== env.SIMULATOR_DEVICE_SET_PATH ||
        this.developer !== env.DEVELOPER_DIR ||
        !devices.some((d) => d.id === previous.id && d.state === "ready")
      )
        this.sessions.stop(previous.id.slice(4));
    }
    this.set = env.SIMULATOR_DEVICE_SET_PATH;
    this.developer = env.DEVELOPER_DIR;
    this.devices = devices.filter((d) => d.kind === "simulator" && d.state === "ready");
    this.expires = Date.now() + 30000;
  }

  find(env: Env, id: string) {
    if (
      Date.now() >= this.expires ||
      this.set !== env.SIMULATOR_DEVICE_SET_PATH ||
      this.developer !== env.DEVELOPER_DIR
    )
      return undefined;
    return this.devices.find((d) => d.id === id);
  }
}

export async function readDevice(env: Env, input: NativeRead, signal?: AbortSignal, screens?: SimulatorScreens) {
  const cached = input.kind === "screen" ? screens?.find(env, input.id) : undefined;
  const { device, adb } = cached
    ? { device: cached, adb: undefined }
    : await resolveTarget(env, input.id, signal, screens);
  const screen = input.kind === "screen";
  const ios = device.kind === "simulator";
  const udid = device.id.slice(4);
  const file = ios ? xcrun : adb;
  if (!file) throw new Error("unavailable");
  // Xcode releases differ on "-" and /dev/stdout. Never write to cwd.
  if (ios && screen) {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-sim-"));
    try {
      const axe = screens && nativeBinary("axe", env);
      if (axe && screens) {
        const binary = await verifyAxe(env, axe.file, "use").catch(() => null);
        signal?.throwIfAborted();
        if (binary) {
          const png = join(dir, "screen.png");
          const pipe = await screens.sessions.acquire(env, binary.path, binary.identity, udid, true).catch(() => null);
          if (pipe) {
            signal?.throwIfAborted();
            try {
              const bytes = await readSimulatorFrame(pipe, udid, png, signal);
              return { bytes, mime: "image/png" };
            } catch {
              // Only reads can fall back. Never retry an interrupted gesture.
              signal?.throwIfAborted();
            }
          }
        }
      }
      signal?.throwIfAborted();
      const path = join(dir, "screen.jpg");
      await nativeRun(env, file, simArgs(env, "io", udid, "screenshot", "--type=jpeg", path), {
        signal,
        timeout: 12000,
      });
      if ((await stat(path)).size > 24 * 1024 * 1024) throw new Error("invalid");
      const bytes = await readFile(path, { signal });
      if (bytes.readUInt16BE(0) !== 0xffd8) throw new Error("invalid");
      return { bytes, mime: "image/jpeg" };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const args = ios
    ? simArgs(
        env,
        "spawn",
        udid,
        "log",
        "show",
        "--style",
        "compact",
        "--last",
        "8s",
        "--predicate",
        "messageType == error OR messageType == fault",
      )
    : [
        ...androidTarget(device),
        ...(screen ? ["exec-out", "screencap", "-p"] : ["logcat", "-d", "-t", "180", "-v", "time"]),
      ];
  const output = await nativeRun(env, file, args, {
    signal,
    limit: screen ? 24 * 1024 * 1024 : 4 * 1024 * 1024,
    timeout: 12000,
  });
  if (!screen) return { text: output.toString().slice(-128 * 1024) };
  if (output.readUInt32BE(0) !== 0x89504e47) throw new Error("invalid");
  return { bytes: output, mime: "image/png" };
}

async function launch(env: Env, device: NativeDevice, adb: string): Promise<State> {
  const exe = nativeBinary("emulator", env);
  if (!exe) return "unavailable";
  // Use the same headless Metal path as the mobile harness on Apple Silicon.
  const mac = process.platform === "darwin" && process.arch === "arm64";
  const child = spawn(
    exe.file,
    [
      "-avd",
      device.name,
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      ...(mac ? ["-gpu", "host", "-feature", "-ModemSimulator"] : []),
    ],
    {
      env,
      cwd: homedir(),
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    },
  );
  let exited = false;
  child.once("error", () => {
    exited = true;
  });
  child.once("exit", () => {
    exited = true;
  });
  child.unref();
  const until = Date.now() + 180000;
  while (Date.now() < until) {
    await wait(1500);
    const devices = await adbList(env, adb).catch(() => []);
    if (devices.some((d) => d.avd === device.name && d.state === "ready")) return "ok";
    if (exited) return "failed";
  }
  return "unknown";
}

export async function controlDevice(env: Env, input: NativeDeviceAction, screens?: SimulatorScreens): Promise<State> {
  const lifecycle = input.kind === "start" || input.kind === "stop";
  if (!lifecycle && process.platform === "darwin" && input.id.startsWith("sim:")) {
    const udid = input.id.slice(4);
    const binary = nativeBinary("axe", env);
    if (!binary || !uuid.test(udid)) return "unavailable";
    const exe = await verifyAxe(env, binary.file, "use").catch(() => null);
    if (!exe) return "unavailable";
    const session = await screens?.sessions.acquire(env, exe.path, exe.identity, udid, false);
    return sendSimulatorInput(
      env,
      exe.path,
      udid,
      input,
      async () => {
        const { device } = await resolveTarget(env, input.id);
        return device.kind === "simulator" && device.id === input.id;
      },
      nativeRun,
      session,
    );
  }
  const snapshot = lifecycle ? await inventory(env, "") : null;
  const device = snapshot
    ? snapshot.devices.find((d) => d.id === input.id)
    : (await resolveTarget(env, input.id)).device;
  if (!device) return "unavailable";
  if (device.kind === "simulator") {
    const udid = device.id.slice(4);
    if (input.kind !== "start" && input.kind !== "stop") return "unavailable";
    if (input.kind === "start" && device.state === "stopped") {
      await nativeRun(env, xcrun, simArgs(env, "bootstatus", udid, "-b"), { timeout: 180000 });
    } else if (input.kind === "stop" && device.state === "ready") {
      screens?.sessions.stop(udid);
      await nativeRun(env, xcrun, simArgs(env, "shutdown", udid), { timeout: 30000 });
    } else return "unavailable";
    const expected = input.kind === "start" ? "ready" : "stopped";
    return (await iosList(env)).some((d) => d.id === device.id && d.state === expected) ? "ok" : "unknown";
  }
  const adb = nativeBinary("adb", env);
  if (!adb || snapshot?.issues.includes("adb")) return "unavailable";
  if (input.kind === "start") {
    if (device.kind !== "avd" || device.state !== "stopped") return "unavailable";
    return launch(env, device, adb.file);
  }
  if (device.kind !== "android" || device.state !== "ready") return "unavailable";
  const target = androidTarget(device);
  if (input.kind === "stop") {
    if (!device.avd || !emulatorSerial.test(device.detail)) return "unavailable";
    // An emulator can close its console before adb receives the acknowledgement.
    // Confirm disappearance of this serial independently. A failed inventory
    // read is never evidence of shutdown and must not cause a second kill.
    await nativeRun(env, adb.file, ["-s", device.detail, "emu", "kill"]).catch(() => undefined);
    const until = Date.now() + 25000;
    while (Date.now() < until) {
      await wait(400);
      const rows = await adbList(env, adb.file, undefined, false).catch(() => null);
      if (rows && !rows.some((d) => d.detail === device.detail)) return "ok";
    }
    return "unknown";
  }
  const action =
    input.kind === "key"
      ? ["keyevent", { back: "4", home: "3", recent: "187" }[input.key]]
      : input.kind === "tap"
        ? ["tap", String(input.x), String(input.y)]
        : ["swipe", input.x, input.y, input.endX, input.endY, input.duration].map(String);
  await nativeRun(env, adb.file, [...target, "shell", "input", ...action]);
  return "ok";
}
