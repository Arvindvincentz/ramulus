import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { RAMULUS_URLS } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AndroidApkUpdate, createMobileUpdates } from "./mobile-updates.ts";

vi.mock("@capacitor/app", () => ({ App: { getInfo: vi.fn() } }));
vi.mock("@capacitor/browser", () => ({ Browser: { open: vi.fn() } }));

const playStoreUrl = "https://play.google.com/store/apps/details?id=dev.ramulus.mobile";
const apk = {
  name: "Ramulus-1.2.4-android.apk",
  url: "https://github.com/ramulus-ai/ramulus/releases/download/v1.2.4/Ramulus-1.2.4-android.apk",
  sha256: "a".repeat(64),
  size: 1024,
};
const android = { version: "1.2.4", tag: "v1.2.4", apk };
const openExternal = vi.fn();
const fetchRelease = vi.fn<typeof fetch>();
const options = {
  platform: "android",
  buildVersion: "1.2.3",
  nightly: false,
  locale: () => "zh-CN",
  openExternal,
} as const;

function reply(data: unknown) {
  fetchRelease.mockImplementation(async () => new Response(JSON.stringify(data)));
}

function stable(component: unknown, version = "1.2.4") {
  reply({
    schema: 1,
    channels: { stable: { version, tag: `v${version}`, summary: "Release", mobile: { android: component } } },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  vi.stubGlobal("fetch", fetchRelease);
  vi.mocked(App.getInfo).mockResolvedValue({ version: "1.2.3", name: "Ramulus", id: "dev.ramulus.mobile", build: "2" });
  vi.mocked(Browser.open).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("mobile update fallback chain", () => {
  it("accepts a store-only release and never opens it during a check", async () => {
    stable({ ...android, apk: undefined, playStoreUrl });
    const updates = createMobileUpdates(options);
    expect(await updates.check()).toMatchObject({ state: "available", source: "store", availableVersion: "1.2.4" });
    expect(Browser.open).not.toHaveBeenCalled();
    await updates.openUpdate();
    expect(Browser.open).toHaveBeenCalledWith({ url: playStoreUrl });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("tries the pinned APK after a rejected store handoff and the official page after both fail", async () => {
    stable({ ...android, playStoreUrl });
    const updates = createMobileUpdates(options);
    await updates.check();
    vi.mocked(Browser.open).mockRejectedValue(Error("No handler"));
    await updates.openUpdate();
    expect(Browser.open).toHaveBeenNthCalledWith(1, { url: playStoreUrl });
    expect(Browser.open).toHaveBeenNthCalledWith(2, { url: apk.url });
    expect(openExternal).toHaveBeenCalledWith("https://ramulus.dev/zh-CN/download/#mobile");
  });

  it("compares the Android component independently from the host and drops stale offers", async () => {
    const updates = createMobileUpdates(options);
    stable({ ...android, playStoreUrl: "https://play.google.com/store/apps/details?id=another.app" }, "2.0.0");
    expect(await updates.check()).toMatchObject({
      state: "available",
      availableVersion: "1.2.4",
      source: "download",
      releaseSummary: null,
    });
    await updates.openUpdate();
    expect(Browser.open).toHaveBeenCalledWith({ url: apk.url });
    vi.mocked(App.getInfo).mockResolvedValue({
      version: "1.2.4",
      name: "Ramulus",
      id: "dev.ramulus.mobile",
      build: "3",
    });
    expect(await updates.check()).toMatchObject({ state: "current", currentVersion: "1.2.4" });
    expect(updates.getState()).not.toHaveProperty("availableVersion");
  });

  it.each([
    undefined,
    { ...android, version: "bad" },
    { ...android, version: "1.2.4-beta.1" },
    { ...android, tag: "v1.2.5" },
    { ...android, apk: { ...apk, sha256: "bad" } },
    { ...android, apk: { ...apk, name: "Other.apk" } },
    { ...android, apk: { ...apk, url: `https://github.com/other/project/releases/download/v1.2.4/${apk.name}` } },
    { ...android, apk: { ...apk, url: `${apk.url}?other=1` } },
  ])("rejects absent, mismatched or untrusted Android data (%#)", async (component) => {
    stable(component);
    const updates = createMobileUpdates(options);
    expect((await updates.check()).state).toBe("error");
    await updates.openUpdate();
    expect(Browser.open).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith("https://ramulus.dev/zh-CN/download/#mobile");
  });

  it("keeps the bundled beta suffix on iOS and prefers TestFlight", async () => {
    const testflightUrl = "https://testflight.apple.com/join/abc123";
    const appStoreUrl = "https://apps.apple.com/app/ramulus/id123456";
    const version = "1.2.3-beta.10";
    reply({
      schema: 1,
      channels: { beta: { version, tag: `v${version}`, mobile: { ios: { version, testflightUrl, appStoreUrl } } } },
    });
    const updates = createMobileUpdates({ ...options, platform: "ios", buildVersion: "1.2.3-beta.9" });
    expect(await updates.check()).toMatchObject({
      state: "available",
      currentVersion: "1.2.3-beta.9",
      availableVersion: version,
    });
    vi.mocked(Browser.open).mockRejectedValueOnce(Error("Unavailable"));
    await updates.openUpdate();
    expect(Browser.open).toHaveBeenNthCalledWith(1, { url: testflightUrl });
    expect(Browser.open).toHaveBeenNthCalledWith(2, { url: appStoreUrl });
    updates.openWebsite();
    expect(openExternal).toHaveBeenCalledWith("https://ramulus.dev/zh-CN/download/beta/#mobile");
  });

  it("only offers the signed Android Nightly artifact with a newer sequence", async () => {
    vi.mocked(App.getInfo).mockRejectedValue(Error("Unavailable"));
    const version = "1.2.4-nightly.8";
    const name = `Ramulus-Nightly-${version}-android.apk`;
    const url = `${RAMULUS_URLS.downloadNightly}builds/${version}/${name}`;
    const manifest = {
      schema: 1,
      channel: "nightly",
      version,
      android: true,
      signing: { android: true },
      assets: [{ ...apk, name, url, kind: "android", target: "android", signing: "signed" }],
    };
    reply(manifest);
    const updates = createMobileUpdates({ ...options, nightly: true, buildVersion: "1.2.3-nightly.7" });
    expect(await updates.check()).toMatchObject({ state: "available", availableVersion: version });
    expect(fetchRelease).toHaveBeenCalledWith("https://releases.ramulus.dev/nightly/manifest.json", expect.anything());
    await updates.openUpdate();
    expect(Browser.open).toHaveBeenCalledWith({ url });
    expect(
      (await createMobileUpdates({ ...options, nightly: true, buildVersion: "1.2.3-nightly.9" }).check()).state,
    ).toBe("current");
    reply({ ...manifest, signing: { android: false } });
    expect((await updates.check()).state).toBe("error");
    await updates.openUpdate();
    expect(openExternal).toHaveBeenCalledWith("https://ramulus.dev/zh-CN/download/nightly/#mobile");
  });

  it("defers for this session and keeps a manual update available", async () => {
    stable(android);
    const updates = createMobileUpdates(options);
    await updates.check();
    updates.defer();
    expect(await updates.check()).toMatchObject({ deferred: true, skipped: false });
    expect(await createMobileUpdates(options).check()).toMatchObject({ deferred: false, skipped: false });
    await updates.openUpdate();
    expect(Browser.open).toHaveBeenCalledWith({ url: apk.url });
  });

  it("deduplicates checks, recovers on reconnect, and skips only one release across restarts", async () => {
    vi.useFakeTimers();
    fetchRelease.mockRejectedValueOnce(Error("offline"));
    const updates = createMobileUpdates(options);
    updates.start();
    updates.start();
    const work = updates.check();
    expect(updates.check()).toBe(work);
    expect((await work).state).toBe("error");
    await updates.openUpdate();
    expect(openExternal).toHaveBeenCalledOnce();
    stable(android);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(updates.getState()).toMatchObject({ state: "available", deferred: false });
    updates.skip();
    expect(await createMobileUpdates(options).check()).toMatchObject({
      state: "available",
      deferred: true,
      skipped: true,
    });
    expect(fetchRelease).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event("ramulus:app-resume"));
    expect(fetchRelease).toHaveBeenCalledTimes(3);
    stable({ version: "1.2.5", tag: "v1.2.5", playStoreUrl }, "1.2.5");
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(updates.getState()).toMatchObject({ state: "available", deferred: false, availableVersion: "1.2.5" });
    updates.dispose();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    window.dispatchEvent(new Event("ramulus:app-resume"));
    expect(fetchRelease).toHaveBeenCalledTimes(4);
  });
});

describe("Android system downloads", () => {
  function setup() {
    vi.useFakeTimers();
    stable(android);
    const bridge = {
      start: vi.fn<AndroidApkUpdate["start"]>().mockResolvedValue({ phase: "downloading", bytes: 0 }),
      status: vi.fn<AndroidApkUpdate["status"]>().mockResolvedValue({ phase: "idle" }),
      cancel: vi.fn<AndroidApkUpdate["cancel"]>().mockResolvedValue(undefined),
      showDownloads: vi.fn<AndroidApkUpdate["showDownloads"]>().mockResolvedValue(undefined),
    };
    return { bridge, updates: createMobileUpdates({ ...options, apk: bridge }) };
  }

  it("only hands off an explicitly requested download, follows progress and preserves a manual fallback", async () => {
    const { bridge, updates } = setup();
    await updates.check();
    const expected = { version: android.version, sha256: apk.sha256, size: apk.size, github: true };
    expect(bridge.status).toHaveBeenCalledWith({ ...expected, open: false });
    expect(bridge.start).not.toHaveBeenCalled();
    await Promise.all([updates.openUpdate(), updates.openUpdate()]);
    expect(bridge.start).toHaveBeenCalledExactlyOnceWith(expected);
    expect(Browser.open).not.toHaveBeenCalled();
    bridge.status
      .mockResolvedValueOnce({ phase: "downloading", bytes: 512 })
      .mockResolvedValue({ phase: "ready", name: apk.name });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await updates.check()).toMatchObject({ download: { phase: "downloading", bytes: 512, total: apk.size } });
    expect(fetchRelease).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.status).toHaveBeenCalledTimes(3);
    expect(bridge.status).toHaveBeenLastCalledWith({ ...expected, open: true });
    expect(updates.getState()).toMatchObject({ download: { phase: "ready", name: apk.name } });
    await updates.openUpdate();
    expect(bridge.start).toHaveBeenCalledOnce();
    await updates.showDownloads?.();
    expect(bridge.showDownloads).toHaveBeenCalledOnce();
    const restored = createMobileUpdates({ ...options, apk: bridge });
    expect(await restored.check()).toMatchObject({ download: { phase: "ready" } });
    expect(bridge.status).toHaveBeenLastCalledWith({ ...expected, open: false });
  });

  it("resumes a pending system task without an unsolicited launch or another download", async () => {
    const { bridge, updates } = setup();
    bridge.status.mockResolvedValueOnce({ phase: "downloading", bytes: 0, waiting: true });
    updates.start();
    expect(await updates.check()).toMatchObject({ download: { waiting: true } });
    bridge.status.mockResolvedValue({ phase: "ready", name: apk.name });
    window.dispatchEvent(new Event("ramulus:app-resume"));
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(2500);
    expect(updates.getState()).toMatchObject({ download: { phase: "ready" } });
    expect(bridge.status).toHaveBeenCalledTimes(2);
    expect(bridge.status).toHaveBeenLastCalledWith(expect.objectContaining({ open: false }));
    expect(bridge.start).not.toHaveBeenCalled();
    updates.dispose();
  });

  it("uses only validated mirrors when retrying an Android download", async () => {
    const { bridge, updates } = setup();
    stable({ ...android, apk: { ...apk, fallbackUrl: `${RAMULUS_URLS.releases}/v1.2.4/${apk.name}` } });
    await updates.check();
    bridge.start.mockRejectedValueOnce(Error("Unavailable"));
    await updates.openUpdate();
    expect(updates.getState()).toMatchObject({ download: { phase: "failed" } });
    await updates.openUpdate();
    expect(bridge.start.mock.calls.map(([target]) => target.github)).toEqual([true, false]);
    expect(Browser.open).not.toHaveBeenCalled();
    updates.dispose();
  });

  it("keeps a full byte count cancellable until Android confirms success, then allows retry", async () => {
    const { bridge, updates } = setup();
    await updates.check();
    bridge.status.mockResolvedValue({ phase: "downloading", bytes: apk.size });
    await updates.openUpdate();
    await vi.advanceTimersByTimeAsync(62_000);
    expect(updates.getState()).toMatchObject({ download: { phase: "downloading", stalled: true } });
    await updates.cancelDownload();
    expect(bridge.cancel).toHaveBeenCalledOnce();
    expect(updates.getState()).toMatchObject({ download: undefined });
    await updates.openUpdate();
    bridge.status.mockResolvedValue({ phase: "invalid" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(updates.getState()).toMatchObject({ download: { phase: "invalid" } });
    expect(bridge.start).toHaveBeenCalledTimes(2);
    expect(bridge.showDownloads).not.toHaveBeenCalled();
  });

  it("ignores late answers after cancellation and recovers from an unresponsive bridge", async () => {
    const { bridge, updates } = setup();
    await updates.check();
    await updates.openUpdate();
    let complete!: () => void;
    bridge.status.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = () => resolve({ phase: "ready", name: apk.name });
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await updates.cancelDownload();
    complete();
    await vi.advanceTimersByTimeAsync(1000);
    expect(updates.getState()).toMatchObject({ download: undefined });
    bridge.start.mockReturnValueOnce(new Promise(() => {}));
    const work = updates.openUpdate();
    await vi.advanceTimersByTimeAsync(10_001);
    await work;
    expect(updates.getState()).toMatchObject({ download: { phase: "failed" } });
    await updates.openUpdate();
    updates.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.status).toHaveBeenCalledTimes(2);
  });
});

it("rechecks a TestFlight offer at handoff and honors a stop without opening the store", async () => {
  const version = "1.2.4-beta.1";
  const checkRollout = vi.fn().mockResolvedValueOnce("offer").mockResolvedValue("hold");
  vi.mocked(App.getInfo).mockRejectedValue(Error("no version"));
  reply({
    schema: 1,
    channels: {
      beta: {
        version,
        tag: `v${version}`,
        mobile: { ios: { version, testflightUrl: "https://testflight.apple.com/join/Ramu123" } },
      },
    },
  });
  const updates = createMobileUpdates({ ...options, platform: "ios", buildVersion: "1.2.3-beta.1", checkRollout });
  expect((await updates.check()).state).toBe("available");
  await updates.openUpdate();
  expect(checkRollout).toHaveBeenCalledTimes(2);
  expect(checkRollout).toHaveBeenLastCalledWith(
    expect.objectContaining({ component: "ios", channel: "beta", version }),
  );
  expect(updates.getState().state).toBe("current");
  expect(Browser.open).not.toHaveBeenCalled();
  expect(openExternal).not.toHaveBeenCalled();
});

it("holds an Android update outside the signed rollout and never opens the APK", async () => {
  stable(android);
  const checkRollout = vi.fn().mockResolvedValue("hold");
  const updates = createMobileUpdates({ ...options, checkRollout });
  expect((await updates.check()).state).toBe("current");
  await updates.openUpdate();
  expect(checkRollout).toHaveBeenCalledWith(expect.objectContaining({ component: "android", sha256: apk.sha256 }));
  expect(Browser.open).not.toHaveBeenCalled();
  expect(openExternal).not.toHaveBeenCalled();
});

it.each(["auto", "manual", "skip", "withdraw", "notify", "cancel"] as const)(
  "stages Nightly safely (%s)",
  async (mode) => {
    vi.useFakeTimers();
    vi.mocked(App.getInfo).mockRejectedValue(Error("no version"));
    const version = "1.2.4-nightly.8";
    const name = `Ramulus-Nightly-${version}-android.apk`;
    const url = `${RAMULUS_URLS.downloadNightly}builds/${version}/${name}`;
    reply({
      schema: 1,
      channel: "nightly",
      version,
      android: true,
      signing: { android: true },
      assets: [{ ...apk, name, url, kind: "android", target: "android", signing: "signed" }],
    });
    const bridge = {
      start: vi.fn().mockResolvedValue({ phase: "downloading", bytes: 0 }),
      status: vi.fn().mockResolvedValueOnce({ phase: "idle" }).mockResolvedValue({ phase: "ready", name }),
      cancel: vi.fn(),
      showDownloads: vi.fn(),
    };
    const checkRollout = vi.fn().mockResolvedValue("prefetch");
    if (mode === "skip") localStorage.setItem("ramulus.mobile.deferredUpdate", version);
    const updates = createMobileUpdates({
      ...options,
      buildVersion: "1.2.3-nightly.7",
      nightly: true,
      apk: bridge,
      checkRollout,
    });
    updates.start();
    try {
      if (mode === "manual") await updates.check();
      if (mode === "notify") {
        updates.setAutoDownload?.(false);
        expect(updates.autoDownload?.()).toBe(false);
      }
      if (mode === "cancel") {
        bridge.cancel.mockResolvedValue(undefined);
        await vi.advanceTimersByTimeAsync(1700);
        expect(updates.getState()).toMatchObject({ download: { phase: "downloading" }, deferred: true });
        await updates.cancelDownload();
        updates.dispose();
        bridge.status.mockResolvedValue({ phase: "idle" });
        const next = createMobileUpdates({
          ...options,
          buildVersion: "1.2.3-nightly.7",
          nightly: true,
          apk: bridge,
          checkRollout,
        });
        next.start();
        try {
          await vi.advanceTimersByTimeAsync(2000);
          expect(bridge.start).toHaveBeenCalledOnce();
        } finally {
          next.dispose();
        }
        return;
      }
      await vi.advanceTimersByTimeAsync(3000);
      if (mode === "auto" || mode === "withdraw") {
        expect(bridge.start).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ version, background: true, sha256: apk.sha256 }),
        );
        expect(updates.getState()).toMatchObject({ download: { phase: "ready" } });
        if (mode === "withdraw") {
          checkRollout.mockResolvedValue("hold");
          await updates.openUpdate();
          expect(updates.getState().state).toBe("current");
        }
      } else expect(bridge.start).not.toHaveBeenCalled();
      expect(bridge.status).not.toHaveBeenCalledWith(expect.objectContaining({ open: true }));
      expect(Browser.open).not.toHaveBeenCalled();
    } finally {
      updates.dispose();
    }
  },
);
