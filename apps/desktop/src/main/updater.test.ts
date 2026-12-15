import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDesktopUpdaterController, type DesktopUpdateHistory } from "./updater.ts";

const hour = 3_600_000;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(mode: "manual" | "notify" | "auto", history: DesktopUpdateHistory = {}) {
  const listeners = new Map<string, (info: unknown) => void>();
  const offer = () =>
    listeners.get("update-available")?.({
      version: "0.1.1",
      files: [{ url: "app.zip", size: 180000000 }],
      ramulusSummary: "A newer build",
    });
  const backend = {
    on(event: string, fn: (info: unknown) => void) {
      listeners.set(event, fn);
    },
    checkForUpdates: vi.fn(async () => {
      offer();
    }),
    downloadUpdate: vi.fn(async () => {}),
    quitAndInstall: vi.fn(),
  };
  const saveHistory = vi.fn();
  const controller = createDesktopUpdaterController({
    currentVersion: "0.1.0",
    isPackaged: true,
    platform: "darwin",
    history,
    saveHistory,
    initialPolicy: { updateChannel: "stable", updateMode: mode },
    loadAutoUpdater: async () => backend,
  });
  controller.start();
  return { controller, backend, offer, saveHistory };
}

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
    expect(backend.downloadUpdate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(24 * hour);
    expect(controller.status().state).toBe("downloaded");
    expect(controller.installOnQuit()).toBe(mode === "auto");
  },
);

it.each([
  ["stable", 4],
  ["beta", 2],
] as const)("polls %s at the channel interval without downloading", async (channel, interval) => {
  const { controller, backend } = setup("notify");
  controller.setPolicy({ updateChannel: channel, updateMode: "notify" });
  await vi.advanceTimersByTimeAsync(60_000 + interval * hour - 1);
  expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  expect(controller.status().shouldNotify).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("honors automatic transfers only for scheduled checks and never repeats a ready download", async () => {
  const { controller, backend } = setup("auto");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.status()).toMatchObject({ state: "downloaded", shouldNotify: true });
  await vi.advanceTimersByTimeAsync(24 * hour);
  expect(backend.downloadUpdate).toHaveBeenCalledOnce();
  expect(controller.installOnQuit()).toBe(true);
  expect(backend.quitAndInstall).toHaveBeenCalledWith(false, false);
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
  await vi.advanceTimersByTimeAsync(60_000);
  const joined = controller.check();
  finish();
  expect((await joined).state).toBe("available");
  expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  expect(backend.downloadUpdate).not.toHaveBeenCalled();
});

it("retries failed background checks, scopes cooldown to the channel and revalidates pending offers on launch", async () => {
  const { controller, backend, saveHistory } = setup("notify");
  backend.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controller.status().state).toBe("error");
  expect(saveHistory).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(controller.status()).toMatchObject({ state: "available", shouldNotify: true });
  controller.dismiss();
  controller.stop();
  const next = setup("notify", saveHistory.mock.lastCall![0]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(next.controller.status()).toMatchObject({ state: "available", shouldNotify: false });
  next.controller.setPolicy({ updateChannel: "beta", updateMode: "notify" });
  await vi.advanceTimersByTimeAsync(1);
  expect(next.controller.status()).toMatchObject({ state: "available", channel: "beta", shouldNotify: true });
  expect(next.backend.downloadUpdate).not.toHaveBeenCalled();
});
