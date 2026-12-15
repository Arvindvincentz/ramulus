import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SystemPermissionGuideState, SystemPermissionsSnapshot } from "@ramulus/workbench-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMacPermissionGuideController } from "./permission-guide.ts";
import type { DesktopSystemPermissionsController } from "./system-permissions.ts";

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  written: Record<string, unknown>[] = [];

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    let buf = "";
    this.stdin.on("data", (chunk: string) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.written.push(JSON.parse(line) as Record<string, unknown>);
        idx = buf.indexOf("\n");
      }
    });
  }

  emitEvent(event: Record<string, unknown>) {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }

  kill() {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, null);
    return true;
  }
}

describe("MacPermissionGuideController", () => {
  const dirs: string[] = [];

  function makeFakeBinary(): string {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-perm-guide-test-"));
    dirs.push(dir);
    const bin = join(dir, "ramulus-permission-guide");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    return bin;
  }

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeFakeSystemPermissions(
    statuses: Record<string, "granted" | "not_determined"> = {
      accessibility: "not_determined",
      screen_recording: "not_determined",
      full_disk_access: "granted",
    },
  ) {
    const current = { ...statuses };
    const inspect = vi.fn(
      async (): Promise<SystemPermissionsSnapshot> => ({
        platform: "darwin",
        checkedAt: Date.now(),
        inheritsPrivacyEnvelope: true,
        canRelaunch: true,
        permissions: [
          {
            id: "accessibility",
            status: current.accessibility ?? "not_determined",
            canRequest: true,
            canOpenSettings: true,
          },
          {
            id: "screen_recording",
            status: current.screen_recording ?? "not_determined",
            canRequest: false,
            canOpenSettings: true,
          },
          {
            id: "full_disk_access",
            status: current.full_disk_access ?? "granted",
            canRequest: false,
            canOpenSettings: true,
          },
        ],
        dragTarget: {
          bundleName: "Ramulus.app",
          isPackaged: true,
          hasNativeGuide: true,
          supportedPermissions: ["accessibility", "screen_recording", "full_disk_access"],
        },
      }),
    );
    const openSettings = vi.fn(async () => true);
    const revealAppBundle = vi.fn(() => true);
    const controller: DesktopSystemPermissionsController = {
      inspect,
      request: vi.fn(),
      resetPermission: vi.fn(),
      openSettings,
      testLocalNetwork: vi.fn(),
      getAppBundlePath: () => "/Applications/Ramulus.app",
      revealAppBundle,
    };
    return { controller, current, inspect, openSettings, revealAppBundle };
  }

  it("opens System Settings, spawns the native guide, relays drag/drop/pane events, and pushes live TCC grants", async () => {
    vi.useFakeTimers();
    const bin = makeFakeBinary();
    const fakeChild = new FakeChildProcess();
    const sys = makeFakeSystemPermissions();
    const states: SystemPermissionGuideState[] = [];
    const pushedSnaps: SystemPermissionsSnapshot[] = [];
    const focusMainWindow = vi.fn();
    const relaunchApp = vi.fn();

    const guide = createMacPermissionGuideController({
      platform: "darwin",
      env: { RAMULUS_PERMISSION_GUIDE_BIN: bin },
      isPackaged: true,
      systemPermissions: sys.controller,
      resolveIconPath: () => "/Applications/Ramulus.app/Contents/Resources/ramulus-app-alabaster.png",
      focusMainWindow,
      relaunchApp,
      onStateChange: (s) => states.push(s),
      onPermissionsChanged: (snap) => pushedSnaps.push(snap),
      spawnProcess: (() => fakeChild) as unknown as typeof import("node:child_process").spawn,
    });

    expect(guide.isAvailable()).toBe(true);

    const opened = await guide.open({
      pane: "accessibility",
      queue: ["accessibility", "screen_recording"],
      appearance: "light",
      accentHex: "#1F6A52",
    });
    expect(opened).toBe(true);
    expect(sys.openSettings).toHaveBeenCalledWith("accessibility");
    expect(fakeChild.written[0]).toMatchObject({
      type: "show",
      pane: "accessibility",
      queue: ["accessibility", "screen_recording"],
      appPath: "/Applications/Ramulus.app",
      bundleName: "Ramulus.app",
      appearance: "light",
      accentHex: "#1F6A52",
      isDevBundle: false,
    });

    // Helper reports tracking -> drag -> drop accepted
    fakeChild.emitEvent({ type: "tracking", found: true });
    expect(guide.getState().phase).toBe("ready");

    fakeChild.emitEvent({ type: "drag_started", pane: "accessibility" });
    expect(guide.getState().phase).toBe("dragging");

    // Simulate TCC flipping right as drop_accepted triggers an immediate fast poll
    sys.current.accessibility = "granted";
    fakeChild.emitEvent({ type: "drop_accepted", pane: "accessibility" });
    await vi.advanceTimersByTimeAsync(10);

    expect(pushedSnaps).toHaveLength(1);
    expect(guide.getState().phase).toBe("granted");
    expect(fakeChild.written.at(-1)).toMatchObject({
      type: "update",
      statuses: expect.objectContaining({ accessibility: "granted" }),
    });

    // Helper switches to Screen Recording -> Main opens Screen Recording pane
    fakeChild.emitEvent({ type: "select_pane", pane: "screen_recording" });
    expect(sys.openSettings).toHaveBeenCalledWith("screen_recording");
    expect(guide.getState().pane).toBe("screen_recording");

    // Reveal in Finder and close -> brings Ramulus back to focus
    fakeChild.emitEvent({ type: "reveal_in_finder" });
    expect(sys.revealAppBundle).toHaveBeenCalledTimes(1);

    fakeChild.emitEvent({ type: "closed", reason: "user" });
    expect(guide.getState().active).toBe(false);
    expect(focusMainWindow).toHaveBeenCalledTimes(1);
    expect(states.length).toBeGreaterThanOrEqual(4);

    guide.dispose();
  });

  it("falls back cleanly to openSettings on non-macOS or when native binary is absent", async () => {
    const sys = makeFakeSystemPermissions();
    const guide = createMacPermissionGuideController({
      platform: "linux",
      systemPermissions: sys.controller,
    });
    expect(guide.isAvailable()).toBe(false);
    await expect(guide.open({ pane: "accessibility" })).resolves.toBe(true);
    expect(sys.openSettings).toHaveBeenCalledWith("accessibility");
    expect(guide.getState().active).toBe(false);
  });
});
