import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { RAMULUS_URLS } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMobileUpdates } from "./mobile-updates.ts";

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

  it("deduplicates checks, recovers on reconnect, and defers only one release", async () => {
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
    updates.defer();
    expect(await createMobileUpdates(options).check()).toMatchObject({ state: "available", deferred: true });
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
