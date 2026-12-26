import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeRequest } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  androidDevices,
  controlDevice,
  inventory,
  readDevice,
  SimulatorScreens,
  simulators,
} from "./native-devices.ts";
import { installNative, installPlans } from "./native-installer.ts";
import { NativeOperations } from "./native-operations.ts";

const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "native-devices-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("native device contracts", () => {
  it("distinguishes transports, real connection states and missing permissions", () => {
    const rows = androidDevices(
      [
        "List of devices attached",
        "emulator-5554 device product:sdk model:Pixel_Tablet transport_id:2",
        "192.0.2.1:5555 offline transport_id:9",
        "B unauthorized transport_id:7",
        "C device",
        "-option device transport_id:3",
        "?? no permissions",
      ].join("\n"),
    );
    expect(rows.map((d) => d.state)).toEqual(["ready", "offline", "unauthorized", "offline"]);
    expect(rows[0]).toMatchObject({ id: "android:2:emulator-5554", name: "Pixel Tablet" });
  });
  it("finishes fast input with a single request", async () => {
    const ops = new NativeOperations(async () => "ok");
    const request = {
      instance: ops.instance,
      commandId: `c-${randomUUID()}`,
      action: { kind: "key", key: "home", id: "abc" },
    } as const;
    expect((await ops.submit(request)).state).toBe("ok");
  });
  it.runIf(process.platform !== "win32")("uses -s for console names even with multiple running AVDs", async () => {
    const dir = temporary();
    writeFileSync(
      join(dir, "adb"),
      `#!/bin/sh
case "$*" in
"devices -l") echo "emulator-5554 device transport_id:2"
 echo "emulator-5556 device transport_id:4";;
"-s emulator-5554 emu avd name") printf 'RamulusA\\r\\nOK\\r\\n';;
"-s emulator-5556 emu avd name") printf 'RamulusB\\r\\nOK\\r\\n';;
"-t 2 shell getprop sys.boot_completed"|"-t 4 shell getprop sys.boot_completed") echo 1;;
*) exit 1;;
esac`,
      { mode: 0o755 },
    );
    const snapshot = await inventory({ PATH: dir, HOME: dir, DEVELOPER_DIR: dir }, "test");
    expect(snapshot.devices.filter((d) => d.kind === "android").map((d) => d.avd)).toEqual(["RamulusA", "RamulusB"]);
  });
  it.runIf(process.platform !== "win32")(
    "matches a booted AVD and verifies shutdown even if the console closes first",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, DEVELOPER_DIR: root };
      writeFileSync(
        join(root, "emulator"),
        `#!/bin/sh
if [ "$1" = "-list-avds" ]; then echo TestPhone; exit; fi
[ "$1 $2" = "-avd TestPhone" ] && echo "ready" > "$HOME/state"`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(root, "adb"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$*" in
"devices -l")
  if [ -f "$HOME/state" ]; then
    read state < "$HOME/state"
    case "$state" in
      ready) echo "emulator-5554 device transport_id:6";;
      closing) echo offline > "$HOME/state"; exit 1;;
      offline) echo "emulator-5554 offline transport_id:7"; echo stopped > "$HOME/state";;
    esac
  fi
  echo "emulator-5556 device transport_id:2";;
"-s emulator-5554 emu avd name") echo TestPhone;;
"-s emulator-5556 emu avd name") echo TestTablet;;
"-t 2 shell getprop ro.build.version.sdk") echo 36;;
"-t 6 shell getprop sys.boot_completed"|"-t 2 shell getprop sys.boot_completed") echo 1;;
"-s emulator-5554 emu kill") echo closing > "$HOME/state"; exit 1;;
*) exit 1;;
esac`,
        { mode: 0o755 },
      );
      expect(await controlDevice(env, { kind: "start", id: "avd:TestPhone" })).toBe("ok");
      expect(await controlDevice(env, { kind: "stop", id: "android:6:emulator-5554" })).toBe("ok");
      expect(readFileSync(join(root, "state"), "utf8").trim()).toBe("stopped");
      expect(
        readFileSync(join(root, "calls"), "utf8")
          .split("\n")
          .filter((c) => c.endsWith("emu kill")),
      ).toEqual(["-s emulator-5554 emu kill"]);
      const after = await inventory(env, "test");
      expect(after.devices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "TestPhone", state: "stopped" }),
          expect.objectContaining({ name: "TestTablet", state: "ready", androidApi: 36 }),
        ]),
      );
    },
    12000,
  );

  it("uses only available iOS devices with exact UDIDs", () => {
    const sim = { name: "iPhone", state: "Shutdown", udid: randomUUID() };
    const result = simulators(
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
            sim,
            { ...sim, isAvailable: false },
            { ...sim, udid: "booted" },
          ],
          "com.apple.CoreSimulator.SimRuntime.tvOS-26-5": [sim],
        },
      }),
    );
    expect(result).toEqual([
      { id: `sim:${sim.udid}`, name: "iPhone", state: "stopped", kind: "simulator", detail: "iOS 26.5" },
    ]);
  });
  it("limits screenshot reuse to recent booted simulators in the same Host device set and Xcode", () => {
    const env = { SIMULATOR_DEVICE_SET_PATH: "/set", DEVELOPER_DIR: "/developer" };
    const screens = new SimulatorScreens();
    const device = {
      id: `sim:${randomUUID()}`,
      kind: "simulator",
      state: "ready",
      name: "Phone",
      detail: "iOS",
    } as const;
    vi.useFakeTimers();
    try {
      screens.remember(env, [
        device,
        { ...device, id: "two", state: "stopped" },
        { ...device, id: "three", kind: "android" },
      ]);
      expect(screens.find(env, device.id)).toBe(device);
      expect(screens.find(env, "two")).toBeUndefined();
      expect(screens.find(env, "three")).toBeUndefined();
      expect(screens.find({ ...env, SIMULATOR_DEVICE_SET_PATH: "/another" }, device.id)).toBeUndefined();
      expect(screens.find({ ...env, DEVELOPER_DIR: "/other" }, device.id)).toBeUndefined();
      vi.advanceTimersByTime(30001);
      expect(screens.find(env, device.id)).toBeUndefined();
      screens.remember(env, [device]);
      screens.remember(env, []);
      expect(screens.find(env, device.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects unknown package ids, command flags, invalid gestures and injected shell strings", () => {
    const key = { instance: randomUUID(), commandId: `c-${randomUUID()}` };
    for (const action of [
      { kind: "install", id: "foo" },
      { kind: "install", id: "gh", args: ["--force"] },
      { kind: "tap", x: -1, y: 0, id: "a" },
      { kind: "key", id: "a", key: "back;whoami" },
      { kind: "swipe", id: "a", x: 0, y: 0, endX: 2, endY: 3, duration: 9999 },
    ]) {
      expect(NativeRequest.safeParse({ ...key, action }).success).toBe(false);
    }
  });
  it("shares an in-flight receipt and rejects conflicts and stale Host instances", async () => {
    const execute = vi.fn(async () => "ok" as const);
    const ops = new NativeOperations(execute);
    const req = {
      instance: ops.instance,
      commandId: `c-${randomUUID()}`,
      action: { kind: "install", id: "androidKit" },
    } as const;
    expect(ops.perform(req).state).toBe("running");
    expect(ops.installation()?.installing).toBe("androidKit");
    expect(ops.perform(req).state).toBe("running");
    expect(ops.perform({ ...req, action: { kind: "install", id: "gh" } }).state).toBe("conflict");
    expect(ops.perform({ ...req, commandId: "other" }).state).toBe("busy");
    expect(ops.perform({ ...req, instance: randomUUID() }).state).toBe("unknown");
    await Promise.resolve();
    expect(ops.result(req).state).toBe("ok");
    expect(ops.perform(req).state).toBe("ok");
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it.runIf(process.platform !== "win32")(
    "checks the kit one component at a time without bringing up QEMU or accepting licenses",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, ANDROID_HOME: join(root, "sdk") };
      writeFileSync(
        join(root, "android"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$*" in
*"sdk install --no-downgrade platform-tools") /bin/cp "$HOME/check" "$HOME/adb";;
*"sdk install --no-downgrade emulator") /bin/cp "$HOME/check" "$HOME/emulator";;
*) exit 2;;
esac`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(root, "check"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
[ "$*" = version ] || [ "$*" = "-list-avds" ]`,
        { mode: 0o755 },
      );
      const progress: string[] = [];
      expect(await installNative("androidKit", env, root, (id) => progress.push(id))).toBe("ok");
      expect(progress).toEqual(["adb", "emulator"]);
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual([
        `--no-metrics --sdk=${env.ANDROID_HOME} sdk install --no-downgrade platform-tools`,
        "version",
        `--no-metrics --sdk=${env.ANDROID_HOME} sdk install --no-downgrade emulator`,
        "-list-avds",
      ]);
    },
  );
  it("offers the Windows Android bundle through WinGet with explicit prerequisites", () => {
    const root = temporary();
    writeFileSync(join(root, "winget.exe"), "fixture");
    const plans = installPlans({ Path: root, PATHEXT: ".EXE", USERPROFILE: root }, "win32", "x64");
    expect(plans).toContainEqual({ id: "androidKit", method: "winget", packages: ["android", "adb", "emulator"] });
    expect(plans).toContainEqual({ id: "adb", method: "winget", packages: ["android", "adb"] });
    expect(plans).toContainEqual({ id: "gh", method: "winget", packages: ["gh"] });
  });
  it.runIf(process.platform !== "win32")("skips existing tools and selects only supported installers", () => {
    const root = temporary();
    const env = { HOME: root, PATH: root };
    expect(installPlans(env, "darwin", "arm64").find((p) => p.id === "androidKit")?.packages).toEqual([
      "android",
      "adb",
      "emulator",
    ]);
    expect(installPlans(env, "linux", "arm64")).toEqual([]);
    writeFileSync(join(root, "brew"), "", { mode: 0o755 });
    for (const name of ["android", "emulator"]) writeFileSync(join(root, name), "", { mode: 0o755 });
    mkdirSync(join(root, "sdk", "platform-tools"), { recursive: true });
    writeFileSync(join(root, "sdk", "platform-tools", "adb"), "", { mode: 0o755 });
    expect(installPlans({ ...env, ANDROID_HOME: join(root, "sdk") }, "darwin", "arm64")).toEqual([
      { id: "gh", method: "brew", packages: ["gh"] },
      { id: "axe", method: "axe", packages: ["axe"] },
    ]);
  });
  it.runIf(process.platform !== "win32")(
    "verifies SDK setup, targets the exact transport, and refuses stale or unauthorized devices",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, ANDROID_HOME: join(root, "sdk") };
      const command = (file: string, body: string) =>
        writeFileSync(join(root, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      command("sdkmanager", 'echo "$@" >> "$HOME/packages"\n/bin/cp "$HOME/template" "$HOME/adb"');
      command(
        "template",
        `echo "$@" >> "$HOME/argv"
if [ "$1" = devices ]; then
 echo "ABC device transport_id:12"
 echo "def unauthorized transport_id:15"
elif [ "$3" = logcat ]; then
 echo "test"
fi`,
      );
      expect(await installNative("adb", env, root)).toBe("ok");
      expect(await installNative("adb", env, root)).toBe("unavailable");
      expect(readFileSync(join(root, "packages"), "utf8")).toBe(
        `--sdk_root=${env.ANDROID_HOME} --install platform-tools\n`,
      );
      await expect(readDevice(env, { id: "android:13:ABC", kind: "screen" })).rejects.toThrow("unavailable");
      await expect(readDevice(env, { id: "android:15:def", kind: "logs" })).rejects.toThrow("unavailable");
      const id = "android:12:ABC";
      expect(await readDevice(env, { id, kind: "logs" })).toEqual({ text: "test\n" });
      expect(await controlDevice(env, { kind: "tap", id, x: 12, y: 34 })).toBe("ok");
      expect(readFileSync(join(root, "argv"), "utf8")).toContain("-t 12 shell input tap 12 34");
    },
  );
});
