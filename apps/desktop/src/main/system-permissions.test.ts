import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSystemPermissionsController,
  MACOS_DRAG_SUPPORTED_PERMISSIONS,
  MACOS_SYSTEM_PRIVACY_URLS,
  parseLocalNetworkTarget,
  resolveMacAppBundlePath,
} from "./system-permissions.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-sysperm-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseLocalNetworkTarget", () => {
  it("accepts empty input as mDNS probe and allowlists private LAN IPs and .local hostnames", () => {
    expect(parseLocalNetworkTarget(null)).toEqual({ kind: "mdns" });
    expect(parseLocalNetworkTarget("   ")).toEqual({ kind: "mdns" });
    expect(parseLocalNetworkTarget("192.168.1.42:4317")).toEqual({
      kind: "tcp",
      host: "192.168.1.42",
      port: 4317,
      display: "192.168.1.42:4317",
    });
    expect(parseLocalNetworkTarget("http://10.0.0.5:8080/health")).toEqual({
      kind: "tcp",
      host: "10.0.0.5",
      port: 8080,
      display: "10.0.0.5:8080",
    });
    expect(parseLocalNetworkTarget("172.16.10.2:80")).toEqual({
      kind: "tcp",
      host: "172.16.10.2",
      port: 80,
      display: "172.16.10.2:80",
    });
    expect(parseLocalNetworkTarget("100.64.0.10:4317")).toEqual({
      kind: "tcp",
      host: "100.64.0.10",
      port: 4317,
      display: "100.64.0.10:4317",
    });
    expect(parseLocalNetworkTarget("studio.local:4317")).toEqual({
      kind: "tcp",
      host: "studio.local",
      port: 4317,
      display: "studio.local:4317",
    });
    expect(parseLocalNetworkTarget("[fe80::1]:4317")).toEqual({
      kind: "tcp",
      host: "fe80::1",
      port: 4317,
      display: "[fe80::1]:4317",
    });
  });

  it("rejects loopback, public internet hosts, missing ports, and malformed targets", () => {
    expect(parseLocalNetworkTarget("127.0.0.1:4317")).toEqual({ kind: "invalid", reason: "loopback_disallowed" });
    expect(parseLocalNetworkTarget("localhost:4317")).toEqual({ kind: "invalid", reason: "loopback_disallowed" });
    expect(parseLocalNetworkTarget("[::1]:4317")).toEqual({ kind: "invalid", reason: "loopback_disallowed" });
    expect(parseLocalNetworkTarget("8.8.8.8:53")).toEqual({ kind: "invalid", reason: "non_lan_target" });
    expect(parseLocalNetworkTarget("example.com:443")).toEqual({ kind: "invalid", reason: "non_lan_target" });
    expect(parseLocalNetworkTarget("192.168.1.1")).toEqual({ kind: "invalid", reason: "port_required" });
    expect(parseLocalNetworkTarget("192.168.1.1:70000")).toEqual({ kind: "invalid", reason: "invalid_port" });
    expect(parseLocalNetworkTarget("192.168.1.1:80\nfoo")).toEqual({ kind: "invalid", reason: "invalid_target" });
  });
});

describe("createSystemPermissionsController", () => {
  it("inspects all 8 macOS permissions, triggers native prompts, and persists successful LAN tests", async () => {
    const desktopData = makeTempDir();
    const mediaStatus: Record<"microphone" | "camera" | "screen", string> = {
      microphone: "not-determined",
      camera: "denied",
      screen: "not-determined",
    };
    let axTrusted = false;
    let fdaStatus: "granted" | "not_determined" = "not_determined";

    const openExternal = vi.fn(async () => {});
    const askForMediaAccess = vi.fn(async (kind: "microphone" | "camera") => {
      mediaStatus[kind] = "granted";
      return true;
    });
    const isTrustedAccessibilityClient = vi.fn((prompt: boolean) => {
      if (prompt) axTrusted = false;
      return axTrusted;
    });
    const getSources = vi.fn(async () => []);
    const showTest = vi.fn(() => true);
    const triggerAutomationPrompt = vi.fn(async () => ({ ok: true, message: "system_events_ok" }));
    const probeMdns = vi.fn(async () => ({ ok: true, latencyMs: 4, message: null }));
    const probeLanTcp = vi.fn<
      (
        host: string,
        port: number,
        timeoutMs: number,
      ) => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>
    >(async (_host, _port) => ({ ok: true, latencyMs: 12, message: null }));

    const ctrl = createSystemPermissionsController({
      desktopData,
      platform: "darwin",
      canRelaunch: true,
      getLocale: () => "zh-CN",
      now: () => 1_700_000_000_000,
      systemPreferences: {
        getMediaAccessStatus: (kind) => mediaStatus[kind],
        askForMediaAccess,
        isTrustedAccessibilityClient,
      },
      desktopCapturer: { getSources },
      shell: { openExternal },
      notification: { isSupported: () => true, showTest },
      probeFullDiskAccess: () => fdaStatus,
      triggerAutomationPrompt,
      probeMdns,
      probeLanTcp,
    });

    const snap = await ctrl.inspect();
    expect(snap.platform).toBe("darwin");
    expect(snap.inheritsPrivacyEnvelope).toBe(true);
    expect(snap.canRelaunch).toBe(true);
    expect(snap.permissions.map((p) => [p.id, p.status])).toEqual([
      ["microphone", "not_determined"],
      ["camera", "denied"],
      ["screen_recording", "not_determined"],
      ["accessibility", "not_determined"],
      ["full_disk_access", "not_determined"],
      ["automation", "check_manually"],
      ["local_network", "managed_by_os"],
      ["notifications", "managed_by_os"],
    ]);

    // Microphone not-determined -> direct native prompt
    const micRes = await ctrl.request("microphone");
    expect(askForMediaAccess).toHaveBeenCalledExactlyOnceWith("microphone");
    expect(micRes).toEqual({
      id: "microphone",
      action: "request",
      triggered: true,
      status: "granted",
      message: null,
    });

    // Camera denied -> falls back to opening exact macOS Privacy pane
    const camRes = await ctrl.request("camera");
    expect(camRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.camera);

    // Screen Recording -> runs desktopCapturer probe and opens ScreenCapture pane
    const srRes = await ctrl.request("screen_recording");
    expect(getSources).toHaveBeenCalledTimes(1);
    expect(srRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.screen_recording);

    // Accessibility -> invokes prompt=true and opens Accessibility pane when still untrusted
    const axRes = await ctrl.request("accessibility");
    expect(isTrustedAccessibilityClient).toHaveBeenCalledWith(true);
    expect(axRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.accessibility);

    // Full Disk Access -> opens AllFiles pane
    const fdaRes = await ctrl.request("full_disk_access");
    expect(fdaRes.action).toBe("open_settings");
    expect(openExternal).toHaveBeenLastCalledWith(MACOS_SYSTEM_PRIVACY_URLS.full_disk_access);

    // Automation -> triggers Apple Events probe and records result on inspect
    const autoRes = await ctrl.request("automation");
    expect(triggerAutomationPrompt).toHaveBeenCalledTimes(1);
    expect(autoRes.message).toBe("system_events_ok");

    // Local Network request -> sends mDNS multicast probe
    const lnReq = await ctrl.request("local_network");
    expect(probeMdns).toHaveBeenCalledTimes(1);
    expect(lnReq.triggered).toBe(true);

    // Notifications -> triggers localized test notification
    const notifRes = await ctrl.request("notifications");
    expect(showTest).toHaveBeenCalledTimes(1);
    expect(notifRes.triggered).toBe(true);

    // Local Network test -> rejects public host without calling TCP probe
    const badRes = await ctrl.testLocalNetwork("example.com:80");
    expect(badRes.ok).toBe(false);
    expect(badRes.message).toBe("non_lan_target");
    expect(probeLanTcp).not.toHaveBeenCalled();

    // Local Network test -> connects to LAN target and persists across controller restarts
    const okRes = await ctrl.testLocalNetwork("192.168.1.42:4317");
    expect(okRes).toEqual({
      ok: true,
      target: "192.168.1.42:4317",
      latencyMs: 12,
      checkedAt: 1_700_000_000_000,
      message: null,
    });
    expect(probeLanTcp).toHaveBeenCalledWith("192.168.1.42", 4317, 3_000);

    // Failed subsequent test does not erase saved successful record
    probeLanTcp.mockResolvedValueOnce({ ok: false, latencyMs: null, message: "ECONNREFUSED" });
    const failRes = await ctrl.testLocalNetwork("192.168.1.99:4317");
    expect(failRes.ok).toBe(false);

    // Re-instantiate controller on same desktopData -> persisted test survives
    fdaStatus = "granted";
    const reloaded = createSystemPermissionsController({
      desktopData,
      platform: "darwin",
      shell: { openExternal },
      probeFullDiskAccess: () => fdaStatus,
    });
    const snap2 = await reloaded.inspect();
    expect(snap2.lastLocalNetworkTest).toEqual(okRes);
    expect(snap2.permissions.find((p) => p.id === "full_disk_access")?.status).toBe("granted");
  });

  it("degrades cleanly on Windows and Linux without exposing macOS-only TCC rows", async () => {
    const desktopData = makeTempDir();
    const openExternal = vi.fn(async () => {});
    const winCtrl = createSystemPermissionsController({
      desktopData,
      platform: "win32",
      shell: { openExternal },
      notification: { isSupported: () => true, showTest: () => true },
    });

    const snap = await winCtrl.inspect();
    expect(snap.platform).toBe("win32");
    expect(snap.inheritsPrivacyEnvelope).toBe(false);
    expect(snap.dragTarget).toBeNull();
    expect(winCtrl.getAppBundlePath()).toBeNull();
    expect(winCtrl.revealAppBundle()).toBe(false);
    expect(snap.permissions.map((p) => p.id)).toEqual(["microphone", "camera", "notifications"]);
    await expect(winCtrl.openSettings("microphone")).resolves.toBe(true);
    expect(openExternal).toHaveBeenCalledWith("ms-settings:privacy-microphone");
    await expect(winCtrl.openSettings("full_disk_access")).resolves.toBe(false);
  });

  it("resolves outermost macOS .app bundle, exposes dragTarget metadata, and reveals the bundle in Finder", async () => {
    const root = makeTempDir();
    const appDir = join(root, "Ramulus.app");
    const helperDir = join(appDir, "Contents", "Frameworks", "Ramulus Helper.app");
    mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(appDir, "Contents", "Info.plist"), "<plist/>");
    mkdirSync(join(helperDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(helperDir, "Contents", "Info.plist"), "<plist/>");
    const fakeDir = join(root, "NotAnApp.app");
    mkdirSync(fakeDir, { recursive: true });

    expect(resolveMacAppBundlePath(join(appDir, "Contents", "MacOS", "Ramulus"))).toEqual({
      path: appDir,
      bundleName: "Ramulus.app",
    });
    expect(resolveMacAppBundlePath(join(helperDir, "Contents", "MacOS", "Ramulus Helper"))).toEqual({
      path: appDir,
      bundleName: "Ramulus.app",
    });
    expect(resolveMacAppBundlePath(join(fakeDir, "bin", "ramulus"))).toBeNull();
    expect(resolveMacAppBundlePath("/usr/local/bin/node")).toBeNull();

    const showItemInFolder = vi.fn();
    const ctrl = createSystemPermissionsController({
      desktopData: makeTempDir(),
      platform: "darwin",
      isPackaged: true,
      execPath: join(appDir, "Contents", "MacOS", "Ramulus"),
      hasNativeGuide: () => true,
      shell: { openExternal: vi.fn(), showItemInFolder },
    });

    const snap = await ctrl.inspect();
    expect(snap.dragTarget).toEqual({
      bundleName: "Ramulus.app",
      isPackaged: true,
      hasNativeGuide: true,
      supportedPermissions: [...MACOS_DRAG_SUPPORTED_PERMISSIONS],
    });
    expect(ctrl.getAppBundlePath()).toBe(appDir);
    expect(ctrl.revealAppBundle()).toBe(true);
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(appDir);
  });
});
