import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeDeviceAction } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { installPlans } from "./native-installer.ts";
import type { nativeRun } from "./native-tools.ts";
import { sendSimulatorInput as dispatch, simulatorInput, verifyAxe } from "./simulator-input.ts";

const udid = randomUUID();
const id = `sim:${udid}`;
const panel = { width: 393, height: 852, scale: 3, id: 1, rotation: 0, uuid: randomUUID() };
const frame = { width: 1179, height: 2556 };
const tap = { id, kind: "tap", frame, x: 390, y: 360 } as const;
const env = { AXE_DEVICE_SET_PATH: "not-the-target", SIMULATOR_DEVICE_SET_PATH: join(tmpdir(), "custom device set") };

function response(command: string, result: unknown) {
  return Buffer.from(
    JSON.stringify({
      schema: "axe.output.command-result",
      schemaVersion: "1",
      didError: false,
      command,
      data: { result },
    }),
  );
}
const sendSimulatorInput = (
  env: NodeJS.ProcessEnv,
  path: string,
  target: string,
  input: Parameters<typeof dispatch>[3],
  run: typeof nativeRun,
) => dispatch(env, path, target, input, async () => true, run);

function mockRunner(screen = panel) {
  return vi.fn<typeof nativeRun>(async (_env, _exe, args) => {
    const command = args[2]!;
    if (command === "displays") return response(command, { udid, activeScreen: screen, otherScreens: [] });
    return response(
      command,
      command === "batch" ? { outcome: "completed", steps: 2 } : { outcome: "completed", screen },
    );
  });
}

describe("Simulator input", () => {
  it("never injects while target verification is pending or when it fails", async () => {
    const run = mockRunner();
    let fail = () => {};
    const match = new Promise<boolean>((resolve) => {
      fail = () => resolve(false);
    });
    const request = vi.fn(async () => ({ udid, activeScreen: panel, otherScreens: [] }));
    const result = dispatch({}, "axe", udid, tap, () => match, run, { request });
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith(["displays"]);
    fail();
    expect(await result).toBe("unavailable");
    expect(request).toHaveBeenCalledTimes(1);
    expect(await dispatch({}, "axe", udid, tap, async () => false, run)).toBe("unavailable");
    expect(run).not.toHaveBeenCalled();
  });
  it("never replays a lost pipe receipt through a one-shot command", async () => {
    const run = mockRunner();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ udid, activeScreen: panel, otherScreens: [] })
      .mockRejectedValueOnce(new Error("interrupted"));
    expect(await dispatch({}, "axe", udid, tap, async () => true, run, { request })).toBe("unknown");
    expect(run).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("shares known version failures with Settings without running the tool there and rechecks replacements", async () => {
    const root = mkdtempSync(join(tmpdir(), "sim-version-"));
    const file = join(root, "axe");
    const run = vi.fn<typeof nativeRun>().mockResolvedValue(Buffer.alloc(0));
    try {
      writeFileSync(file, "old");
      await verifyAxe({}, file, "inspect", run);
      expect(run.mock.calls.map(([, exe]) => exe)).toEqual(["/usr/bin/codesign"]);
      run.mockResolvedValueOnce(Buffer.from("2.2.9"));
      await expect(verifyAxe({}, file, "use", run)).rejects.toThrow("unavailable");
      await expect(verifyAxe({}, file, "inspect", run)).rejects.toThrow("unavailable");
      expect(run).toHaveBeenCalledTimes(2);

      writeFileSync(file, "upgraded");
      run.mockResolvedValueOnce(Buffer.alloc(0)).mockResolvedValueOnce(Buffer.from("v2.3.0\n"));
      await verifyAxe({}, file, "use", run);
      await verifyAxe({}, file, "use", run);
      await verifyAxe({}, file, "inspect", run);
      expect(run.mock.calls[2]?.[1]).toBe("/usr/bin/codesign");
      expect(run.mock.calls[3]?.[2]).toEqual(["--version"]);
      expect(run).toHaveBeenCalledTimes(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("targets the checked device set, UDID and active screen in points", async () => {
    const run = mockRunner();
    expect(await sendSimulatorInput(env, "axe", udid, tap, run)).toBe("ok");
    const target = ["--udid", udid, "--device-set", env.SIMULATOR_DEVICE_SET_PATH];
    expect(run.mock.calls.map(([e, , args]) => [e.AXE_DEVICE_SET_PATH, args])).toEqual([
      [undefined, ["--output", "json", "displays", ...target]],
      [
        undefined,
        [
          "--output",
          "json",
          "tap",
          "-x",
          "130",
          "-y",
          "120",
          "--input-mode",
          "selected",
          "--screen-id",
          "1",
          "--screen-uuid",
          panel.uuid,
          ...target,
        ],
      ],
    ]);
  });
  it("scales both swipe endpoints for landscape at 2x and converts milliseconds", async () => {
    const run = mockRunner({ ...panel, width: 1194, height: 834, rotation: 270, scale: 2 });
    expect(
      await sendSimulatorInput(
        {},
        "axe",
        udid,
        {
          kind: "swipe",
          id,
          x: 2000,
          y: 800,
          endX: 225,
          endY: 600,
          duration: 250,
          frame: { width: 2388, height: 1668 },
        },
        run,
      ),
    ).toBe("ok");
    const args = run.mock.calls[1]?.[2];
    expect(args?.slice(2, 13)).toEqual([
      "swipe",
      "--start-x",
      "1000",
      "--start-y",
      "400",
      "--end-x",
      "112.5",
      "--end-y",
      "300",
      "--duration",
      "0.25",
    ]);
    expect(args).not.toContain("--device-set");
  });
  it.each([
    ["home", ["button", "home"]],
    ["recent", ["batch", "--step", "button home", "--step", "button home"]],
    ["back", ["swipe", "--start-x", "1", "--start-y", "426", "--end-x", "283", "--end-y", "426", "--duration", "0.32"]],
  ] as const)("maps %s to one bound native command", async (key, expected) => {
    const run = mockRunner();
    expect(await sendSimulatorInput(env, "axe", udid, { kind: "key", id, key }, run)).toBe("ok");
    expect(run.mock.calls[1]?.[2].slice(2, 2 + expected.length)).toEqual(expected);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("never targets an alias, mismatched id or relative device set", async () => {
    const run = mockRunner();
    for (const [config, target] of [
      [env, "booted"],
      [env, randomUUID()],
      [{ SIMULATOR_DEVICE_SET_PATH: "relative" }, udid],
    ] as const) {
      expect(await sendSimulatorInput(config, "axe", target, tap, run)).toBe("unavailable");
    }
    expect(run).not.toHaveBeenCalled();
  });
  it("refuses stale frames and out-of-bounds coordinates before dispatch", async () => {
    for (const action of [
      { ...tap, frame: undefined },
      { ...tap, frame: { width: 2556, height: 1179 } },
      { ...tap, x: frame.width },
      { ...tap, kind: "swipe", endX: 0, endY: frame.height, duration: 200 },
    ] as const) {
      const run = mockRunner();
      expect(await sendSimulatorInput(env, "axe", udid, action, run)).toBe("unavailable");
      expect(run).toHaveBeenCalledTimes(1);
    }
    for (const invalid of [
      { width: 0, height: 20 },
      { ...frame, scale: 1 },
      { ...frame, height: 16385 },
    ]) {
      expect(NativeDeviceAction.safeParse({ ...tap, frame: invalid }).success).toBe(false);
    }
  });
  it("rejects unverified screens and unexpected responses without a fallback", async () => {
    const info = { udid, activeScreen: panel, otherScreens: [] };
    for (const bad of [
      { ...info, udid: randomUUID() },
      { ...info, activeScreen: { ...panel, uuid: "--help" } },
      { ...info, activeScreen: { ...panel, scale: 0 } },
      { ...info, otherScreens: [panel] },
      {},
    ]) {
      const run = mockRunner().mockResolvedValueOnce(response("displays", bad));
      expect(await sendSimulatorInput(env, "axe", udid, tap, run)).toBe("unavailable");
      expect(run).toHaveBeenCalledTimes(1);
    }
  });
  it("treats lost or ambiguous post-dispatch receipts as unknown and never retries", async () => {
    for (const result of [
      null,
      { outcome: "completed", screen: { ...panel, rotation: 90 } },
      { outcome: "failed" },
      { outcome: "completed", screen: { ...panel, uuid: randomUUID() } },
    ]) {
      const run = mockRunner().mockResolvedValueOnce(
        response("displays", { udid, activeScreen: panel, otherScreens: [] }),
      );
      if (result) run.mockResolvedValueOnce(response("tap", result));
      else run.mockRejectedValueOnce(new Error("interrupted"));
      expect(await sendSimulatorInput(env, "axe", udid, tap, run)).toBe("unknown");
      expect(run).toHaveBeenCalledTimes(2);
    }
  });
  it.runIf(process.platform !== "win32")(
    "offers installation on Mac only and never invokes a same-name script",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "sim-input-"));
      const config = { PATH: root, HOME: root };
      try {
        expect(await simulatorInput(config)).toBe("setup");
        const plans = (os: NodeJS.Platform) => installPlans(config, os, "arm64").map((p) => p.id);
        expect(plans("darwin")).toContain("axe");
        expect(plans("linux")).not.toContain("axe");
        writeFileSync(join(root, "axe"), '#!/bin/sh\n: > "$HOME/marker"\n', { mode: 0o755 });
        expect(await simulatorInput(config)).toBe("incompatible");
        expect(plans("darwin")).not.toContain("axe");
        expect(existsSync(join(root, "marker"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
