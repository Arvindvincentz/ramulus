// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebUpdates, documentRelease } from "./updates.ts";

const hosted = {
  version: "2026.12.13.1",
  revision: "a".repeat(40),
  previous: "b".repeat(40),
  level: "feature",
  notes: [{ en: "Review Web updates", "zh-CN": "查看网页版更新" }],
};

it("reads the installed document without accepting malformed release metadata", () => {
  const meta = document.createElement("meta");
  meta.name = "ramulus-web-release";
  document.head.append(meta);
  try {
    for (const value of [
      null,
      { ...hosted, revision: "../other" },
      { ...hosted, notes: [{}] },
      { ...hosted, level: "silent" },
    ]) {
      meta.content = encodeURIComponent(JSON.stringify(value));
      expect(documentRelease()).toBeUndefined();
    }
    meta.content = "%AB";
    expect(documentRelease()).toBeUndefined();
    meta.content = encodeURIComponent(JSON.stringify(hosted));
    expect(documentRelease()).toEqual(hosted);
  } finally {
    meta.remove();
  }
});

function worker(id: string, state: ServiceWorkerState = "installed", channel?: "stable" | "beta" | "nightly") {
  const postMessage = vi.fn((data: { type: string }, ports?: MessagePort[]) => {
    if (data.type === "ramulus:update-info") {
      ports?.[0]?.postMessage({
        id,
        release: {
          version: "1.2.3",
          summary: "Fix reconnection",
          important: true,
          ...(channel ? { channel } : {}),
          ...(channel === "nightly" ? { revision: "a".repeat(40) } : {}),
        },
      });
    }
  });
  return Object.assign(new EventTarget(), { postMessage, state });
}

const disposers: (() => void)[] = [];

function harness(waiting: ReturnType<typeof worker> | null = null, expectedDistribution?: "nightly") {
  const registration = Object.assign(new EventTarget(), {
    waiting,
    installing: null as ReturnType<typeof worker> | null,
    update: vi.fn(async () => {}),
  });
  const registerSpy = vi.fn(async () => registration);
  const workers = Object.assign(new EventTarget(), {
    controller: worker("old", "activated", expectedDistribution) as ReturnType<typeof worker> | null,
    register: registerSpy,
  });
  const reload = vi.fn();
  const { updates, register, dispose } = createWebUpdates(
    workers as unknown as ServiceWorkerContainer,
    reload,
    expectedDistribution,
  );
  disposers.push(dispose);
  function activate() {
    if (!registration.waiting) throw new Error("Missing worker");
    workers.controller = registration.waiting;
    workers.controller.state = "activated";
    registration.waiting = null;
    workers.dispatchEvent(new Event("controllerchange"));
  }
  return { updates, reload, registration, workers, registerSpy, activate, register, dispose };
}

async function setup(
  waiting: ReturnType<typeof worker> | null = worker("first"),
  expectedDistribution?: "nightly",
  expectedState: "ready" | "checkFailed" = "ready",
) {
  const test = harness(waiting, expectedDistribution);
  await test.register();
  if (waiting) await vi.waitFor(() => expect(test.updates.getState().state).toBe(expectedState));
  return test;
}

function setOnline(online: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe("Web updates", () => {
  beforeEach(() => {
    localStorage.clear();
    setOnline(true);
    setHidden(false);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    while (disposers.length) disposers.pop()?.();
    document.querySelector('meta[name="ramulus-shell"]')?.remove();
    setOnline(true);
    setHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("defers only one build, even after activation from a second tab", async () => {
    const { updates, reload, activate, registration } = await setup();
    expect(updates.getState().release).toEqual({ version: "1.2.3", summary: "Fix reconnection", important: true });
    updates.defer();
    activate();
    expect(reload).not.toHaveBeenCalled();
    expect(updates.getState().deferred).toBe(true);
    registration.waiting = worker("second");
    registration.dispatchEvent(new Event("updatefound"));
    await vi.waitFor(() => expect(updates.getState().deferred).toBe(false));
  });

  it("reads hosted notes from the waiting worker without hiding an inconsistent important update", async () => {
    for (const important of [false, true]) {
      const next = worker("changed");
      next.postMessage.mockImplementationOnce((_, ports) =>
        ports?.[0]?.postMessage({
          id: "changed",
          release: { version: hosted.version, important, hosted },
        }),
      );
      const { updates } = await setup(next);
      expect(updates.getState().release?.hosted).toEqual(important ? undefined : hosted);
    }
  });

  it("does not offer a Stable service worker as an update to the Nightly PWA", async () => {
    const { updates, reload } = await setup(worker("stable", "installed", "stable"), "nightly", "checkFailed");
    expect(updates.getState().state).toBe("checkFailed");
    expect(updates.getState().release).toBeUndefined();
    updates.apply(() => true);
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not offer a Nightly service worker as an update to the official PWA", async () => {
    const { updates, reload } = await setup(worker("nightly", "installed", "nightly"), undefined, "checkFailed");
    expect(updates.getState().state).toBe("checkFailed");
    expect(updates.getState().release).toBeUndefined();
    updates.apply(() => true);
    expect(reload).not.toHaveBeenCalled();
  });

  it("offers Nightly updates to the Nightly PWA", async () => {
    const { updates } = await setup(worker("nightly", "installed", "nightly"), "nightly");
    expect(updates.getState().state).toBe("ready");
    expect(updates.getState().release?.channel).toBe("nightly");
    expect(updates.getState().release?.revision).toBe("a".repeat(40));
  });

  it("rechecks dirty edits when control changes and supports refreshing an already activated tab", async () => {
    const { updates, activate, reload } = await setup();
    let clean = true;
    updates.apply(() => clean);
    clean = false;
    activate();
    expect(reload).not.toHaveBeenCalled();
    expect(updates.getState().state).toBe("ready");
    updates.apply(() => true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("expires the reload request after timeout and lets the user retry", async () => {
    const { updates, activate, reload } = await setup();
    updates.apply(() => true);
    vi.advanceTimersByTime(10_000);
    expect(updates.getState().state).toBe("applyFailed");
    activate();
    expect(reload).not.toHaveBeenCalled();
    updates.apply(() => true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not transfer consent to a newer worker that replaces a pending update", async () => {
    const { updates, registration, activate, reload } = await setup();
    updates.apply(() => true);
    registration.waiting = worker("newer");
    registration.dispatchEvent(new Event("updatefound"));
    await vi.waitFor(() => expect(updates.getState().state).toBe("ready"));
    activate();
    vi.advanceTimersByTime(10_000);
    expect(reload).not.toHaveBeenCalled();
    expect(updates.getState().state).toBe("ready");
  });

  it("recovers when the worker cannot receive an activation message", async () => {
    const waiting = worker("first");
    const { updates, activate, reload } = await setup(waiting);
    waiting.postMessage.mockImplementationOnce(() => {
      throw new Error("unavailable");
    });
    updates.apply(() => true);
    expect(updates.getState().state).toBe("applyFailed");
    updates.apply(() => true);
    activate();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("polls the Nightly worker every fifteen minutes without accelerating the official channel", async () => {
    const nightly = await setup(null, "nightly");
    const official = await setup(null);
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(nightly.registration.update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(nightly.registration.update).toHaveBeenCalledOnce();
    expect(official.registration.update).not.toHaveBeenCalled();
  });

  it("coalesces manual checks and recovers from a failed check", async () => {
    const { updates, registration } = await setup(null);
    registration.update.mockRejectedValueOnce(new Error("offline"));
    updates.check();
    updates.check();
    await vi.waitFor(() => expect(updates.getState().state).toBe("checkFailed"));
    expect(registration.update).toHaveBeenCalledOnce();
    updates.check();
    await vi.waitFor(() => expect(updates.getState().state).toBe("current"));
  });

  it("registers with updateViaCache none and checks on resume after the 5-minute cooldown", async () => {
    const { registration, registerSpy } = await setup(null);
    expect(registerSpy).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" });

    vi.setSystemTime(Date.now() + 4 * 60 * 1000);
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(registration.update).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 60 * 1000);
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(registration.update).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await flushMicrotasks();
    expect(registration.update).toHaveBeenCalledTimes(2);
  });

  it("checks immediately on reconnect after offline launch and retries failed checks with backoff", async () => {
    setOnline(false);
    const { registration, updates } = await setup(null);
    expect(registration.update).not.toHaveBeenCalled();

    setOnline(true);
    registration.update.mockRejectedValueOnce(new Error("still waking"));
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(updates.getState().state).toBe("checkFailed");

    await vi.advanceTimersByTimeAsync(30_000);
    expect(registration.update).toHaveBeenCalledTimes(2);
    expect(updates.getState().state).toBe("current");
  });

  it("schedules a retry when a background service worker install becomes redundant", async () => {
    const { registration } = await setup(null);
    const installing = worker("broken", "installing");
    registration.installing = installing;
    registration.dispatchEvent(new Event("updatefound"));
    installing.state = "redundant";
    registration.installing = null;
    installing.dispatchEvent(new Event("statechange"));

    await vi.advanceTimersByTimeAsync(30_000);
    expect(registration.update).toHaveBeenCalledTimes(1);
  });

  it("recovers after registration itself failed offline, even if the tab was hidden at reconnect", async () => {
    setOnline(false);
    const { registerSpy, register, updates, registration } = harness();
    registerSpy.mockRejectedValueOnce(new Error("offline"));
    await expect(register()).rejects.toThrow("offline");
    setHidden(true);
    setOnline(true);
    window.dispatchEvent(new Event("online"));
    expect(registerSpy).toHaveBeenCalledOnce();
    setHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(updates.getState().state).toBe("current"));
    expect(registerSpy).toHaveBeenCalledTimes(2);
    expect(registration.update).toHaveBeenCalledOnce();
  });

  it("bounds backoff, still polls while visible, and drops timers on disposal", async () => {
    const { registration, updates, dispose } = await setup(null);
    registration.update.mockRejectedValue(new Error("unavailable"));
    updates.check();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(registration.update).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(3_000_000);
    expect(registration.update).toHaveBeenCalledTimes(5);
    dispose();
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(registration.update).toHaveBeenCalledTimes(5);
  });

  it("notices a waiting worker on bfcache restore even within the network cooldown", async () => {
    const { updates, registration } = await setup(null);
    registration.waiting = worker("missed");
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await vi.waitFor(() => expect(updates.getState().state).toBe("ready"));
    expect(registration.update).not.toHaveBeenCalled();
  });

  it("detects a controller change before registration completes", async () => {
    const { updates, workers, register } = harness();
    const pending = register();
    workers.controller = worker("v2", "activated");
    await pending;
    await vi.waitFor(() => expect(updates.getState().state).toBe("ready"));
  });

  it.each(["startup", "manual", "resume"])("reconciles a stale document on %s", async (phase) => {
    const meta = document.createElement("meta");
    meta.name = "ramulus-shell";
    meta.content = "old";
    document.head.append(meta);
    const { workers, updates, register, reload } = harness();
    const active = worker("new-shell", "activated");
    if (phase !== "resume") workers.controller = active;
    if (phase === "manual") {
      // The first controller read is still in flight, and will return no usable metadata.
      active.postMessage.mockImplementationOnce((_, ports) => ports?.[0]?.postMessage(null));
    }
    await register();
    if (phase === "manual") updates.check();
    if (phase === "resume") {
      workers.controller = active;
      document.dispatchEvent(new Event("visibilitychange"));
    }
    await vi.waitFor(() => expect(updates.getState().state).toBe("ready"));
    expect(reload).not.toHaveBeenCalled();
    updates.apply(() => true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not claim the page is current if the active worker cannot confirm its build", async () => {
    const meta = document.createElement("meta");
    meta.name = "ramulus-shell";
    meta.content = "old";
    document.head.append(meta);
    const { workers, updates, register } = harness();
    workers.controller?.postMessage.mockImplementation((_, ports) => ports?.[0]?.postMessage(null));
    await register();
    updates.check();
    await vi.waitFor(() => expect(updates.getState().state).toBe("checkFailed"));
  });

  it("awaits registration.update() when check() runs before register() resolves", async () => {
    const { updates, registerSpy, registration } = harness();
    updates.check();
    await vi.waitFor(() => expect(updates.getState().state).toBe("current"));
    expect(registerSpy).toHaveBeenCalledOnce();
    expect(registration.update).toHaveBeenCalledOnce();
  });
});
