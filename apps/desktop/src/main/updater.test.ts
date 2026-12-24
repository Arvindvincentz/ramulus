import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckRollout } from "@ramulus/core";
import type { DesktopUpgradeAttempt } from "@ramulus/workbench-ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NightlyManifest } from "./nightly-updates.ts";
import { officialFixture } from "./official-update-fixture.ts";
import { UpdateDownloadError } from "./update-download.ts";
import { classifyDesktopUpgradeAttempt, desktopUpgradeAttemptFailed } from "./update-install.ts";
import { type DesktopUpdateTarget, resolveDesktopUpdateTarget } from "./update-package.ts";
import { UpdatePartial } from "./update-partial.ts";
import { createDesktopUpdaterController, type DesktopUpdateHistory } from "./updater.ts";

const hour = 3_600_000;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(
  mode: "manual" | "notify" | "auto",
  history: DesktopUpdateHistory = {},
  version = "0.1.1",
  checkRollout?: CheckRollout,
) {
  const fixture = officialFixture(version);
  const listeners = new Map<string, (info: unknown) => void>();
  const offer = () =>
    listeners.get("update-available")?.({
      ...fixture.info,
      ramulusSummary: "A newer build",
    });
  const backend = {
    setFeedURL: vi.fn(),
    on(event: string, fn: (info: unknown) => void) {
      listeners.set(event, fn);
    },
    checkForUpdates: vi.fn(async () => {
      offer();
    }),
    downloadUpdate: vi.fn(async () => {
      listeners.get("update-downloaded")?.({ downloadedFile: `/mock/${fixture.asset.name}` });
    }),
    quitAndInstall: vi.fn(),
  };
  const saveHistory = vi.fn((_history: DesktopUpdateHistory) => true);
  const controller = createDesktopUpdaterController({
    ...fixture.options,
    checkRollout,
    currentVersion: "0.1.0",
    isPackaged: true,
    platform: "darwin",
    history,
    saveHistory,
    initialPolicy: { updateChannel: "stable", updateMode: mode },
    loadAutoUpdater: async () => backend,
  });
  controller.start();
  return { controller, backend, offer, saveHistory, listeners, fixture };
}

it("reports real delta transfer sizes independently of full package size and clears them on completion", async () => {
  const { controller, backend, listeners } = setup("notify");
  await controller.check();
  backend.downloadUpdate.mockImplementationOnce(async () => {
    listeners.get("update-downloaded")?.({ downloadedFile: "/mock/update.zip" });
    const report = listeners.get("download-progress")!;
    report({ percent: 42, total: 1000, transferred: 420, bytesPerSecond: 80 });
    expect(controller.status()).toMatchObject({
      downloadBytes: 180000000,
      progressPercent: 42,
      transfer: { total: 1000, transferred: 420, bytesPerSecond: 80 },
    });
    report({ percent: 42.1, total: 1000, transferred: 421, bytesPerSecond: NaN });
    expect(controller.status().transfer).toEqual({ total: 1000, transferred: 421 });
    report({ percent: 50, total: 0, transferred: 500 });
    expect(controller.status().transfer).toBeNull();
  });
  const ready = await controller.download("stable", "0.1.1");
  expect(ready.state).toBe("downloaded");
  expect(ready.transfer).toBeNull();
});

it.each(["auto", "notify", "manual"] as const)(
  "checks without downloading in %s mode and binds consent to the exact offer",
  async (mode) => {
    const { controller, backend } = setup(mode);
    expect(await controller.check()).toMatchObject({
      state: "available",
      downloadBytes: 180000000,
      releaseSummary: "A newer build",
      checkedAt: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(12 * hour);
    await controller.download("stable", "0.1.2");
    await controller.download("beta", "0.1.1");
    expect(backend.downloadUpdate).not.toHaveBeenCalled();
    backend.downloadUpdate.mockRejectedValueOnce(new Error("offline"));
    expect(await controller.download("stable", "0.1.1")).toMatchObject({ state: "available", downloadFailed: true });
    expect(controller.install()).toBe(false);
    await Promise.all([controller.download("stable", "0.1.1"), controller.download("stable", "0.1.1")]);
    expect(controller.status()).toMatchObject({ state: "downloaded", downloadFailed: false });
    expect(Boolean(controller.status().installOnQuit)).toBe(mode === "auto");
    expect(backend.downloadUpdate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(24 * hour);
    expect(controller.status().state).toBe("downloaded");
    expect(await controller.revalidateForInstall()).toBe(true);
    expect(controller.installOnQuit()).toBe(mode === "auto");
  },
);

it.each([
  ["stable", 2],
  ["beta", 1],
] as const)("polls %s at the channel interval without downloading", async (channel, interval) => {
  const { controller, backend } = setup("notify");
  controller.setPolicy({ updateChannel: channel, updateMode: "notify" });
  await vi.advanceTimersByTimeAsync((channel === "beta" ? 20_000 : 30_000) + interval * hour - 1);
  expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  expect(controller.status().shouldNotify).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("honors automatic transfers only for scheduled checks and never repeats a ready download", async () => {
  const { controller, backend } = setup("auto");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(controller.status()).toMatchObject({ state: "downloaded", shouldNotify: false, installOnQuit: true });
  await vi.advanceTimersByTimeAsync(24 * hour);
  expect(controller.status().shouldNotify).toBe(false);
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.installOnQuit()).toBe(true);
  expect(backend.quitAndInstall).toHaveBeenCalledWith(false, false);
});

it.each(["1.0.0", "0.1.1"])("requires explicit install for a major or marked important release %s", async (version) => {
  const { controller, backend, listeners, fixture } = setup("auto", {}, version);
  if (version === "0.1.1")
    backend.checkForUpdates.mockImplementationOnce(async () => {
      listeners.get("update-available")?.({ ...fixture.info, releaseName: "[important] v0.1.1" });
    });
  await vi.advanceTimersByTimeAsync(30000);
  expect(controller.status()).toMatchObject({ state: "downloaded", urgency: "important", shouldNotify: true });
  expect(controller.shouldInstallOnQuit()).toBe(false);
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.installOnQuit()).toBe(false);
  expect(controller.install()).toBe(true);
});

it("lets a manual check join a background check without consenting to a transfer", async () => {
  const { controller, backend, offer } = setup("auto");
  let finish!: () => void;
  backend.checkForUpdates.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          offer();
          resolve();
        };
      }),
  );
  await vi.advanceTimersByTimeAsync(30_000);
  const joined = controller.check();
  finish();
  expect((await joined).state).toBe("available");
  expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("retries failed background checks, scopes cooldown to the channel and revalidates pending offers on launch", async () => {
  const { controller, backend, saveHistory } = setup("notify");
  backend.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(controller.status().state).toBe("error");
  expect(saveHistory).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(controller.status()).toMatchObject({ state: "available", shouldNotify: true });
  controller.dismiss();
  controller.stop();
  const next = setup("notify", saveHistory.mock.lastCall![0]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(next.controller.status()).toMatchObject({ state: "available", shouldNotify: false });
  next.controller.setPolicy({ updateChannel: "beta", updateMode: "notify" });
  await vi.advanceTimersByTimeAsync(1);
  expect(next.controller.status()).toMatchObject({ state: "available", channel: "beta", shouldNotify: true });
  expect(next.backend.downloadUpdate).not.toHaveBeenCalled();
});

function nightlyFixture() {
  const target = resolveDesktopUpdateTarget("darwin", "arm64") as DesktopUpdateTarget;
  const assetName = "Ramulus-Nightly-1.2.3-nightly.4-mac-arm64.zip";
  const asset = {
    name: assetName,
    url: `https://releases.ramulus.dev/nightly/builds/1.2.3-nightly.4/${assetName}`,
    size: 1234,
    sha256: "b".repeat(64),
    sha512: Buffer.alloc(64, 7).toString("base64"),
    signing: "signed" as const,
    kind: "desktop" as const,
    target: target.target,
  };
  const manifest: NightlyManifest = {
    schema: 1,
    channel: "nightly",
    appId: "dev.ramulus.desktop.nightly",
    version: "1.2.3-nightly.4",
    sha: "a".repeat(40),
    builtAt: "2026-01-01T00:00:00.000Z",
    summary: "Nightly fixes",
    regressionRunId: 4012,
    packagingRunId: 9081,
    desktopHostProtocol: 1,
    assets: [asset],
  };
  const updateInfo = {
    version: manifest.version,
    channel: manifest.channel,
    appId: manifest.appId,
    buildSha: manifest.sha,
    builtAt: manifest.builtAt,
    releaseName: "Nightly fixes",
    ramulusSummary: manifest.summary,
    target: target.target,
    files: [{ url: asset.url, size: asset.size, sha512: asset.sha512 }],
  };
  return { target, asset, manifest, updateInfo };
}

function setupNightly(
  mode: "manual" | "notify" | "auto",
  feed?: () => Promise<NightlyManifest>,
  config: {
    arch?: string;
    isArm64Mac?: boolean;
    important?: boolean;
    partialDirectory?: string;
    history?: DesktopUpdateHistory;
  } = {},
) {
  const { target, manifest, asset, updateInfo } = nightlyFixture();
  if (config.important) {
    manifest.summary = `[important] ${manifest.summary}`;
    updateInfo.ramulusSummary = manifest.summary;
  }
  const listeners = new Map<string, (info: unknown) => void>();
  const filePath = `/nightly-cache/${asset.name}`;
  const backend = {
    on(event: string, fn: (info: unknown) => void) {
      listeners.set(event, fn);
    },
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => {
      listeners.get("update-available")?.(updateInfo);
      return { isUpdateAvailable: true };
    }),
    downloadUpdate: vi.fn(async () => [filePath]),
    quitAndInstall: vi.fn(),
  };
  const nextManifest = feed ?? (async () => manifest);
  const verifyFile = vi.fn(async () => {});
  const saveHistory = vi.fn((_history: DesktopUpdateHistory) => true);
  const controller = createDesktopUpdaterController({
    currentVersion: "1.2.3-nightly.3",
    isPackaged: true,
    hasUpdateFeed: true,
    distribution: "nightly",
    ...(config.partialDirectory ? { partialDirectory: config.partialDirectory } : {}),
    buildSha: "c".repeat(40),
    platform: "darwin",
    arch: config.arch ?? "arm64",
    isArm64Mac: config.isArm64Mac ?? false,
    initialPolicy: { updateChannel: "stable", updateMode: mode },
    ...(config.history ? { history: config.history } : {}),
    saveHistory,
    fetchNightlyManifest: nextManifest,
    verifyFile,
    loadAutoUpdater: async () => backend,
  });
  controller.start();
  return {
    controller,
    backend,
    listeners,
    manifest,
    asset,
    filePath,
    verifyFile,
    updateInfo,
    target,
    saveHistory,
  };
}

it("offers saved progress in manual mode only while the updater can resume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-offer-"));
  const { backend, controller, asset } = setupNightly("manual", undefined, { partialDirectory: directory });
  const isProtocolHandled = vi.fn(() => false);
  Object.assign(backend, { netSession: { protocol: { isProtocolHandled } } });
  try {
    const partial = await UpdatePartial.open(directory, asset);
    await partial?.append(Buffer.alloc(512));
    await partial?.flush();
    expect(await controller.check()).toMatchObject({
      state: "available",
      transfer: { transferred: 512, total: asset.size },
    });
    isProtocolHandled.mockReturnValue(true);
    expect((await controller.check()).transfer).toBeUndefined();
    expect(backend.downloadUpdate).not.toHaveBeenCalled();
  } finally {
    controller.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("checks Nightly ten seconds after relaunch and polls every fifteen minutes", async () => {
  const { backend, controller } = setupNightly("notify", undefined, {
    history: { channel: "nightly", checkedAt: Date.now() },
  });
  controller.resume();
  await vi.advanceTimersByTimeAsync(9_999);
  expect(backend.checkForUpdates).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("coalesces wake and online events and respects pause, manual mode and stop", async () => {
  const { backend, controller } = setupNightly("notify");
  await vi.advanceTimersByTimeAsync(70_000);
  controller.resume();
  controller.resume();
  await vi.advanceTimersByTimeAsync(0);
  controller.resume();
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  controller.setPolicy({ updateChannel: "stable", updateMode: "auto", updatePausedUntil: Date.now() + hour });
  await vi.advanceTimersByTimeAsync(hour - 1);
  controller.resume();
  controller.setPolicy({ updateChannel: "stable", updateMode: "manual" });
  controller.resume();
  await vi.advanceTimersByTimeAsync(hour);
  controller.stop();
  controller.setPolicy({ updateChannel: "stable", updateMode: "auto" });
  controller.resume();
  await vi.advanceTimersByTimeAsync(hour);
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("retries an offline check after two minutes and keeps verified packages across outages", async () => {
  const { manifest } = nightlyFixture();
  const feed = vi.fn(async () => manifest).mockRejectedValueOnce(new Error("offline"));
  const { controller, backend, verifyFile } = setupNightly("auto", feed);
  await vi.advanceTimersByTimeAsync(129_999);
  expect(controller.status().state).toBe("error");
  expect(feed).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(controller.status().state).toBe("downloaded");
  feed.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(controller.status()).toMatchObject({ state: "downloaded", message: "offline" });
  expect(controller.install()).toBe(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(controller.status()).toMatchObject({ state: "downloaded", message: null });
  expect(feed).toHaveBeenCalledTimes(4);
  expect(verifyFile).toHaveBeenCalledOnce();
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
  expect(controller.install()).toBe(false);
  expect(await controller.revalidateForInstall()).toBe(true);
});

it("replaces a pending Nightly only after checking the next offer and its downloaded file", async () => {
  let current = nightlyFixture().manifest;
  const { controller, backend, updateInfo, asset, verifyFile, filePath } = setupNightly("auto", async () => current);
  await vi.advanceTimersByTimeAsync(10_000);
  const next = {
    ...asset,
    name: asset.name.replace("nightly.4", "nightly.5"),
    url: asset.url.replaceAll("nightly.4", "nightly.5"),
  };
  current = { ...current, version: "1.2.3-nightly.5", assets: [next] };
  updateInfo.version = current.version;
  updateInfo.files = [{ url: next.url, size: next.size, sha512: next.sha512 }];
  const newPath = filePath.replace(asset.name, next.name);
  backend.downloadUpdate.mockResolvedValueOnce([newPath]);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await vi.waitFor(() => expect(verifyFile).toHaveBeenLastCalledWith(newPath, next));
  expect(controller.status()).toMatchObject({ state: "downloaded", availableVersion: current.version });
  expect(controller.install()).toBe(false);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(backend.downloadUpdate).toHaveBeenCalledTimes(2);
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.installOnQuit()).toBe(true);
});

it.each([true, false])("keeps only important automatic downloads prominent (important=%s)", async (important) => {
  const { controller, backend } = setupNightly("auto", undefined, { important });
  const notifications: boolean[] = [];
  backend.downloadUpdate.mockImplementationOnce(async () => {
    notifications.push(Boolean(controller.status().shouldNotify));
    return ["/nightly-cache/update.zip"];
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(notifications).toEqual([important]);
  expect(controller.status()).toMatchObject({ state: "downloaded", shouldNotify: important });
  expect(controller.shouldInstallOnQuit()).toBe(!important);
});

it.each(["network", "unavailable"] as const)("retains the Nightly download failure reason (%s)", async (kind) => {
  const { controller, backend, manifest } = setupNightly("notify");
  backend.downloadUpdate.mockRejectedValueOnce(new UpdateDownloadError(kind, "failed"));
  await controller.check();
  const failed = await controller.download("nightly", manifest.version);
  expect(failed).toMatchObject({ state: "available", downloadFailure: kind, downloadFailed: true });
  if (kind === "unavailable") expect(failed.message).toContain("no longer available");
  controller.stop();
});

it("shows verification separately, evicts a rejected package and allows a fresh check", async () => {
  const { controller, backend, verifyFile, manifest, asset } = setupNightly("notify");
  const directory = await mkdtemp(join(tmpdir(), "nightly-rejected-"));
  const file = join(directory, asset.name);
  try {
    await writeFile(file, "corrupt");
    backend.downloadUpdate.mockResolvedValueOnce([file]);
    const observed: unknown[] = [];
    verifyFile.mockImplementationOnce(async () => {
      observed.push(controller.status());
      throw new Error("invalid signature");
    });
    await controller.check();
    const failed = await controller.download("nightly", manifest.version);
    expect(observed[0]).toMatchObject({ state: "downloading", downloadPhase: "verifying", transfer: null });
    expect(failed).toMatchObject({ state: "available", downloadFailure: "verification", downloadFailed: true });
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(controller.install()).toBe(false);
    await controller.check();
    expect(backend.downloadUpdate).toHaveBeenCalledOnce();
    expect(await controller.download("nightly", manifest.version)).toMatchObject({
      state: "downloaded",
      downloadPhase: null,
      downloadFailure: null,
    });
  } finally {
    controller.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps an offline package for retry but invalidates the previous install authorization", async () => {
  const feed = vi.fn(async () => nightlyFixture().manifest);
  const { controller, backend } = setupNightly("auto", feed);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await controller.revalidateForInstall()).toBe(true);
  feed.mockRejectedValueOnce(new Error("offline"));
  expect(await controller.revalidateForInstall()).toBe(false);
  expect(controller.installOnQuit()).toBe(false);
  expect(controller.status().state).toBe("downloaded");
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
});

it("invalidates a revoked package on a scheduled check without authorizing a downgrade", async () => {
  let current = nightlyFixture().manifest;
  const { controller, backend } = setupNightly("auto", async () => current);
  await vi.advanceTimersByTimeAsync(10_000);
  current = { ...current, version: "1.2.3-nightly.3" };
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await vi.waitFor(() => expect(controller.status()).toMatchObject({ state: "not_available", availableVersion: null }));
  expect(controller.installOnQuit()).toBe(false);
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
});

it("confirms installed Nightly upgrades by exact version, SHA, channel, and architecture", () => {
  const attempt: DesktopUpgradeAttempt = {
    result: "pending",
    source: {
      version: "1.2.3-nightly.3",
      sha: "a".repeat(40),
      channel: "nightly",
      architecture: "darwin-arm64",
    },
    target: {
      version: "1.2.3-nightly.4",
      sha: "a".repeat(40),
      channel: "nightly",
      architecture: "darwin-arm64",
    },
    validatedDigest: { sha256: "b".repeat(64), sha512: Buffer.alloc(64, 7).toString("base64") },
    attemptedAt: Date.now(),
  };
  const base = {
    version: "1.2.3-nightly.4",
    sha: "a".repeat(40),
    channel: "nightly" as const,
    architecture: "darwin-arm64",
  };
  expect(classifyDesktopUpgradeAttempt(attempt, base, 10).result).toBe("success");
  expect(classifyDesktopUpgradeAttempt(attempt, { ...base, version: "1.2.3-nightly.3" }, 10).result).toBe("unchanged");
  expect(classifyDesktopUpgradeAttempt(attempt, { ...base, architecture: "darwin-x64" }, 10).result).toBe("unexpected");
  expect(classifyDesktopUpgradeAttempt(attempt, { version: base.version }, 10).result).toBe("unknown");
  expect(desktopUpgradeAttemptFailed({ ...attempt, result: "unchanged" })).toBe(true);
});

it("selects the ARM64 archive under Rosetta using electron-updater's real MacUpdater filter", async () => {
  const { controller, manifest, target } = setupNightly("notify", undefined, {
    arch: "x64",
    isArm64Mac: true,
  });
  expect(target).toMatchObject({ arch: "arm64", target: "darwin-arm64" });
  expect(await controller.check()).toMatchObject({
    state: "available",
    availableVersion: manifest.version,
    availableBuildSha: manifest.sha,
  });
  const { MacUpdater } = createRequire(import.meta.url)("electron-updater/out/MacUpdater.js") as {
    MacUpdater: {
      filterFilesForArch<T extends { url: URL; info: { url: string } }>(files: T[], isArm64Mac: boolean): T[];
    };
  };
  const files = [
    {
      url: new URL("https://updates.test/Ramulus-mac-x64.zip"),
      info: { url: "Ramulus-mac-x64.zip" },
    },
    {
      url: new URL("https://updates.test/Ramulus-mac-arm64.zip"),
      info: { url: "Ramulus-mac-arm64.zip" },
    },
  ];
  expect(MacUpdater.filterFilesForArch(files, true)).toEqual([files[1]]);
  expect(MacUpdater.filterFilesForArch(files, false)).toEqual([files[0]]);
});

it("surfaces important Nightly metadata and removes the marker from the visible summary", async () => {
  const { controller, manifest } = setupNightly("notify", undefined, { important: true });
  expect(await controller.check()).toMatchObject({
    urgency: "important",
    releaseSummary: "Nightly fixes",
    availableBuildSha: manifest.sha,
  });
});

it("does not auto-install again after an unchanged startup and leaves explicit recovery available", async () => {
  const { target, manifest, asset } = nightlyFixture();
  const history: DesktopUpdateHistory = {
    pending: `nightly:${manifest.version}`,
    installAttempt: {
      result: "pending",
      source: {
        version: "1.2.3-nightly.3",
        sha: "c".repeat(40),
        channel: "nightly",
        architecture: target.target,
      },
      target: {
        version: manifest.version,
        sha: manifest.sha,
        channel: "nightly",
        architecture: target.target,
      },
      validatedDigest: { sha256: asset.sha256, sha512: asset.sha512 },
      attemptedAt: Date.now() - 1000,
    },
  };
  const { controller, backend, saveHistory } = setupNightly("auto", undefined, { history });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.status()).toMatchObject({ state: "available", upgradeAttempt: { result: "unchanged" } });
  expect(saveHistory).toHaveBeenCalledWith(expect.objectContaining({ reviewed: `nightly:${manifest.version}` }));
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
  await controller.download("nightly", manifest.version);
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
});

it("pins Nightly checks to the dedicated generic feed and validates immutable metadata and downloaded digests", async () => {
  const { controller, backend, manifest, asset, filePath, verifyFile } = setupNightly("notify");
  expect(await controller.check()).toMatchObject({
    state: "available",
    channel: "nightly",
    availableVersion: manifest.version,
  });
  expect(backend.setFeedURL).toHaveBeenCalledWith({
    provider: "generic",
    url: "https://releases.ramulus.dev/nightly/",
    channel: "nightly",
  });
  const { GenericProvider } = createRequire(import.meta.url)("electron-updater/out/providers/GenericProvider.js");
  const config = backend.setFeedURL.mock.calls[0]?.[0];
  vi.stubEnv("TEST_UPDATER_ARCH", "x64");
  try {
    for (const [platform, name] of [
      ["darwin", "nightly-mac"],
      ["win32", "nightly"],
      ["linux", "nightly-linux"],
    ]) {
      const provider = new GenericProvider(config, backend, { platform });
      const request = vi.fn(async () => JSON.stringify({ version: manifest.version }));
      provider.httpRequest = request;
      await provider.getLatestVersion();
      expect(request).toHaveBeenCalledWith(new URL(`${config.url}${name}.yml`));
    }
  } finally {
    vi.unstubAllEnvs();
  }
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
  expect((await controller.download("nightly", manifest.version)).state).toBe("downloaded");
  expect(verifyFile).toHaveBeenCalledWith(filePath, asset);
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.install()).toBe(true);
  expect(backend.quitAndInstall).toHaveBeenCalledWith(false, true);
});

it("keeps Nightly running when the profile cannot persist the restart check", async () => {
  const { controller, backend, saveHistory } = setupNightly("auto");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await controller.revalidateForInstall()).toBe(true);
  saveHistory.mockReturnValueOnce(false);
  expect(controller.install()).toBe(false);
  expect(controller.status()).toMatchObject({ state: "error" });
  expect(controller.status().upgradeAttempt).toBeUndefined();
  expect(controller.shouldInstallOnQuit()).toBe(false);
  expect(backend.quitAndInstall).not.toHaveBeenCalled();
});

it("does not treat a manually started Nightly install as a second quit install", async () => {
  const { controller, backend } = setupNightly("auto");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.status()).toMatchObject({ state: "downloaded", channel: "nightly" });
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.install()).toBe(true);
  expect(controller.shouldInstallOnQuit()).toBe(false);
  expect(backend.quitAndInstall).toHaveBeenCalledWith(false, true);
});

it("does not fall back to the official feed when the Nightly manifest is unavailable", async () => {
  const { controller, backend } = setupNightly("notify", async () => {
    throw new Error("Nightly feed unavailable");
  });
  expect(await controller.check()).toMatchObject({ state: "error", channel: "nightly" });
  expect(backend.setFeedURL).not.toHaveBeenCalled();
  expect(backend.checkForUpdates).not.toHaveBeenCalled();
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("blocks invalid Nightly metadata and refuses auto-install after the pending build is withdrawn", async () => {
  const { controller, backend, listeners, manifest, updateInfo } = setupNightly("auto");
  backend.checkForUpdates.mockImplementationOnce(async () => {
    listeners.get("update-available")?.({ ...updateInfo, appId: "dev.ramulus.desktop" });
    return { isUpdateAvailable: true };
  });
  expect(await controller.check()).toMatchObject({ state: "error", channel: "nightly" });
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
  expect(manifest.appId).toBe("dev.ramulus.desktop.nightly");
});

it("rejects a changed commit even if the same version and archive are still offered", async () => {
  let current = nightlyFixture().manifest;
  const { controller, backend } = setupNightly("auto", async () => current);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.shouldInstallOnQuit()).toBe(true);
  current = { ...current, sha: "d".repeat(40) };
  expect(await controller.revalidateForInstall()).toBe(false);
  expect(controller.installOnQuit()).toBe(false);
  expect(backend.quitAndInstall).not.toHaveBeenCalled();
});

it("confirms the running package on restart and records Host availability separately", async () => {
  const { controller, manifest, saveHistory } = setupNightly("auto");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.installOnQuit()).toBe(true);
  const history = structuredClone(saveHistory.mock.lastCall?.[0]);
  expect(history?.installAttempt?.result).toBe("pending");
  const restart = createDesktopUpdaterController({
    isPackaged: true,
    currentVersion: manifest.version,
    buildSha: manifest.sha,
    distribution: "nightly",
    arch: "arm64",
    platform: "darwin",
    history: history ?? {},
    saveHistory,
  });
  expect(restart.needsStartupHostHealth()).toBe(true);
  restart.recordStartupHostHealth("unavailable");
  expect(restart.status().upgradeAttempt).toMatchObject({ result: "success", hostHealth: "unavailable" });
  expect(restart.needsStartupHostHealth()).toBe(false);
  expect(saveHistory.mock.lastCall?.[0].pending).toBeUndefined();
});

it("requires the pending version to remain current before installing on quit", async () => {
  let current = nightlyFixture().manifest;
  const { controller, backend, manifest, filePath } = setupNightly("auto", async () => current);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.status()).toMatchObject({ state: "downloaded", channel: "nightly" });
  expect(controller.shouldInstallOnQuit()).toBe(true);
  expect(controller.installOnQuit()).toBe(false);
  current = {
    ...manifest,
    version: "1.2.3-nightly.5",
    assets: manifest.assets.map((asset) => ({
      ...asset,
      name: asset.name.replace("nightly.4", "nightly.5"),
      url: asset.url.replace("nightly.4", "nightly.5"),
    })),
  };
  expect(await controller.revalidateForInstall()).toBe(false);
  expect(controller.status()).toMatchObject({ state: "not_available", availableVersion: null });
  expect(controller.shouldInstallOnQuit()).toBe(false);
  expect(controller.install()).toBe(false);
  expect(backend.quitAndInstall).not.toHaveBeenCalled();
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
  expect(filePath).toContain("Ramulus-Nightly");
});

it("keeps a verified Stable download offline but blocks a later withdrawal", async () => {
  const { controller, fixture, backend } = setup("auto");
  await vi.advanceTimersByTimeAsync(30000);
  fixture.options.fetchOfficialManifest.mockRejectedValueOnce(new Error("offline"));
  expect(await controller.revalidateForInstall()).toBe(false);
  expect(controller.status().state).toBe("downloaded");
  expect(controller.installOnQuit()).toBe(false);
  fixture.options.fetchOfficialManifest.mockResolvedValueOnce(null);
  expect(await controller.revalidateForInstall()).toBe(false);
  expect(controller.status().state).toBe("not_available");
  expect(backend.quitAndInstall).not.toHaveBeenCalled();
});
it("replaces a downloaded Stable release when a newer Desktop is available", async () => {
  const { controller, fixture, backend, listeners } = setup("notify");
  await controller.check();
  await controller.download("stable", "0.1.1");
  const next = officialFixture("0.1.2");
  fixture.options.fetchOfficialManifest.mockResolvedValueOnce(next.manifest);
  backend.checkForUpdates.mockImplementationOnce(async () => {
    listeners.get("update-available")?.(next.info);
  });
  expect(await controller.check()).toMatchObject({ state: "available", availableVersion: "0.1.2" });
  expect(controller.install()).toBe(false);
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
});
it("does not publish a completed verification after changing channels", async () => {
  const { controller, fixture } = setup("notify");
  await controller.check();
  fixture.options.verifyFile.mockImplementationOnce(async () => {
    controller.setPolicy({ updateChannel: "beta", updateMode: "notify" });
  });
  expect(await controller.download("stable", "0.1.1")).toMatchObject({ state: "idle", channel: "beta" });
  expect(await controller.revalidateForInstall()).toBe(false);
});
it.each([
  ["stable", 15],
  ["beta", 5],
] as const)("throttles %s wake checks and respects manual mode", async (updateChannel, minutes) => {
  const { controller, backend } = setup("notify");
  controller.setPolicy({ updateChannel, updateMode: "notify" });
  await controller.check();
  await vi.advanceTimersByTimeAsync(minutes * 60000 - 1);
  controller.resume();
  expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  controller.resume();
  await vi.advanceTimersByTimeAsync(1);
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  controller.setPolicy({ updateChannel, updateMode: "manual" });
  await vi.advanceTimersByTimeAsync(hour);
  controller.resume();
  await vi.advanceTimersByTimeAsync(1);
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
});
it("records the actual Stable target picked by Beta policy and checks the next launch and Host", async () => {
  const { controller, fixture, saveHistory } = setup("auto");
  controller.setPolicy({ updateChannel: "beta", updateMode: "auto" });
  await vi.advanceTimersByTimeAsync(20000);
  expect(await controller.revalidateForInstall()).toBe(true);
  expect(controller.install()).toBe(true);
  controller.stop();
  const history = saveHistory.mock.lastCall![0];
  expect(history.installAttempt?.target.channel).toBe("stable");
  const next = createDesktopUpdaterController({
    ...fixture.options,
    distribution: "stable",
    currentVersion: "0.1.1",
    isPackaged: true,
    buildSha: fixture.manifest.sha,
    history,
  });
  expect(next.needsStartupHostHealth()).toBe(true);
  next.recordStartupHostHealth("healthy");
  expect(next.status().upgradeAttempt).toMatchObject({ result: "success", hostHealth: "healthy" });
  const failed = setup("auto", history);
  failed.controller.setPolicy({ updateChannel: "beta", updateMode: "auto" });
  await vi.advanceTimersByTimeAsync(20000);
  expect(failed.controller.status().upgradeAttempt?.result).toBe("unchanged");
  expect(failed.backend.downloadUpdate).not.toHaveBeenCalled();
});

it("checks the exact Desktop archive before offering a patch and again before installing", async () => {
  const gate = vi.fn<CheckRollout>().mockResolvedValue("hold");
  const { controller, backend, fixture } = setup("auto", {}, "0.1.1", gate);
  await vi.advanceTimersByTimeAsync(30000);
  expect(backend.checkForUpdates).not.toHaveBeenCalled();
  expect(gate).toHaveBeenCalledWith({
    component: "desktop",
    channel: "stable",
    version: "0.1.1",
    installed: "0.1.0",
    platform: "darwin",
    sha256: fixture.asset.sha256,
    revision: fixture.manifest.sha,
  });
  gate.mockResolvedValueOnce("offer");
  await vi.advanceTimersByTimeAsync(2 * hour);
  expect(controller.status().state).toBe("downloaded");
  expect(await controller.revalidateForInstall()).toBe(false);
  expect(controller.installOnQuit()).toBe(false);
  expect(controller.status().state).toBe("not_available");
  expect(backend.quitAndInstall).not.toHaveBeenCalled();
});

it("does not download a Desktop offer withdrawn after a manual check", async () => {
  const gate = vi.fn<CheckRollout>().mockResolvedValueOnce("offer").mockResolvedValue("hold");
  const { controller, backend } = setup("notify", {}, "0.1.1", gate);
  await controller.check();
  await controller.download("stable", "0.1.1");
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
  expect(controller.status().state).toBe("not_available");
});
