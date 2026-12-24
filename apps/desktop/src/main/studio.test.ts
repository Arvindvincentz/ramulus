import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import { createStudioWindows, studioDocument } from "./studio.ts";

const harness = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), key: vi.fn(), spawn: vi.fn() }));
vi.mock("electron", () => ({
  nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false, prefersReducedTransparency: false }),
  MessageChannelMain: class {
    port1 = {};
    port2 = {};
  },
  ipcMain: { on: harness.on, removeListener: harness.off },
  globalShortcut: { register: harness.key, unregister: vi.fn() },
  screen: {
    getAllDisplays: () => [{ id: 5, workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
    getCursorScreenPoint: () => ({ x: 200, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  BrowserWindow: class extends EventEmitter {
    static fromWebContents(sender: unknown) {
      return harness.spawn.mock.calls.find(([win]) => win.webContents === sender)?.[0];
    }
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      send: vi.fn(),
      postMessage: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    gone = false;
    constructor(options: unknown) {
      super();
      harness.spawn(this, options);
    }
    setAspectRatio() {}
    setAlwaysOnTop() {}
    setPosition() {}
    setBounds() {}
    setIgnoreMouseEvents() {}
    setContentProtection() {}
    setVisibleOnAllWorkspaces() {}
    visible = false;
    showInactive() {
      this.visible = true;
    }
    isVisible() {
      return this.visible;
    }
    hide() {
      this.visible = false;
    }
    getMediaSourceId() {
      return "window:883:0";
    }
    loadURL() {
      return Promise.resolve();
    }
    getBounds() {
      return { x: 0, y: 0, width: 100, height: 100 };
    }
    isDestroyed() {
      return this.gone;
    }
    destroy() {
      this.gone = true;
      this.emit("closed");
    }
  },
}));
beforeEach(() => vi.clearAllMocks());
it("renders isolated documents without loading active content or device APIs", () => {
  for (const panel of ["controls", "camera", "notes"] as const) {
    const html = studioDocument(panel, "en");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script|getUserMedia|https?:/);
  }
  expect(studioDocument("camera", "zh-CN")).toContain("镜像");
});
it("keeps camera and recording controls independent and drops unrelated senders", async () => {
  const stopLost = vi.fn(async () => {}),
    open = vi.fn();
  const ui = createStudioWindows({ locale: () => "en", preload: "preload", open, stopLost });
  const owner = Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { send: vi.fn() }),
  });
  const win = owner as unknown as BrowserWindow;
  ui.camera(win, true);
  const [face, opts] = harness.spawn.mock.calls[0]!;
  expect(opts).toMatchObject({
    width: 240,
    height: 240,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  const id = "vs-11111111-1111-1111-1111-111111111111";
  ui.update(win, { id, status: "recording", sessionId: "cs-123", window: true, camera: true });
  await Promise.resolve();
  const controls = harness.spawn.mock.calls[1]![0];
  expect(harness.spawn.mock.calls[1]![1]).toMatchObject({ width: 408, height: 46 });
  ui.frame(win, "https://invalid.example");
  expect(face.webContents.send).not.toHaveBeenCalledWith("studio:frame", expect.anything());
  const frame = new Uint8Array([255, 216, 255, 217]).buffer;
  ui.frame(win, frame);
  expect(face.webContents.send).toHaveBeenCalledWith("studio:frame", frame);
  const event = harness.on.mock.calls.find(([channel]) => channel === "studio:popup-action")![1];
  event({ sender: face.webContents, senderFrame: face.webContents.mainFrame }, "stop");
  expect(owner.webContents.send).not.toHaveBeenCalled();
  ui.camera(win, false);
  expect(face.gone).toBe(true);
  expect(controls.gone).toBe(false);
  event({ sender: controls.webContents, senderFrame: controls.webContents.mainFrame }, "pause");
  expect(owner.webContents.send).toHaveBeenCalledWith("studio:control", { id, action: "pause" });
  const other = {} as BrowserWindow;
  expect(ui.claimCapture(other)).toBe(false);
  expect(ui.claimCapture(win)).toBe(true);
  ui.update(other, { id, status: "stopped" });
  expect(ui.recordingIn(other)).toBe(false);
  expect(ui.recordingIn(win)).toBe(true);
  ui.stopIn(other);
  expect(owner.webContents.send).toHaveBeenCalledTimes(1);
  ui.stopIn(win);
  expect(owner.webContents.send).toHaveBeenLastCalledWith("studio:control", { id, action: "stop" });
  ui.update(win, { id, status: "unconfirmed" });
  ui.update(win, { id, status: "stopping" });
  ui.update(win, { id: "vs-22222222-2222-2222-2222-222222222222", status: "recording" });
  expect(ui.recordingIn(win)).toBe(true);
  expect(ui.claimCapture(other)).toBe(false);
  stopLost.mockRejectedValueOnce(new Error("disconnected"));
  owner.webContents.emit("render-process-gone");
  owner.webContents.emit("did-start-loading");
  await Promise.resolve();
  expect(stopLost).toHaveBeenCalledTimes(1);
  expect(stopLost).toHaveBeenCalledWith("cs-123");
  ui.update(win, { id, status: "stopped" });
  expect(ui.recordingIn(win)).toBe(true);
  expect(ui.claimCapture(win)).toBe(false);
  expect(ui.claimCapture(other)).toBe(false);
  expect(controls.gone).toBe(false);
  ui.stopIn(win);
  await Promise.resolve();
  expect(stopLost).toHaveBeenCalledTimes(2);
  expect(stopLost).toHaveBeenLastCalledWith("cs-123");
  expect(ui.recordingIn(win)).toBe(false);
  expect(controls.gone).toBe(true);
  ui.dispose();
});
it("keeps the recorder hit area flush and gives only the confirmation window permission to start", async () => {
  const ui = createStudioWindows({ locale: () => "en", preload: "preload", open: vi.fn(), stopLost: vi.fn() });
  const send = vi.fn();
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    show: vi.fn(),
    focus: vi.fn(),
    webContents: Object.assign(new EventEmitter(), { send }),
  }) as unknown as BrowserWindow;
  const target = { id: "window:123", kind: "window", label: "Demo", bounds: { x: 25, y: 60, width: 880, height: 610 } };
  const input = {
    targets: [target],
    workspace: "Studio",
    agents: [],
    remaining: null,
    selected: null,
    cameras: [],
    cameraId: "",
    cameraActual: "",
    resolution: 1080,
    micLabel: "",
    delay: 3,
    fps: 30,
    error: "",
  };
  expect(ui.prepare(owner, input)).toBe(true);
  await Promise.resolve();
  expect(harness.spawn).toHaveBeenCalledTimes(1);
  const [[bar, bounds]] = harness.spawn.mock.calls as [[BrowserWindow, unknown]];
  expect(bounds).toMatchObject({ width: 968, height: 54, transparent: true });
  const ready = { ...input, selected: target.id };
  ui.prepare(owner, ready);
  await Promise.resolve();
  expect(harness.spawn).toHaveBeenCalledTimes(2);
  const summary = harness.spawn.mock.calls.find(
    ([win, b]) => win !== bar && b.webPreferences.partition === "studio-picker",
  )?.[0];
  expect(summary).toBeDefined();
  const action = harness.on.mock.calls.find(([channel]) => channel === "studio:pick-action")![1];
  const dispatch = (from: BrowserWindow, name: string) =>
    action({ sender: from.webContents, senderFrame: from.webContents.mainFrame }, { action: name });
  dispatch(bar, "record");
  expect(send).not.toHaveBeenCalled();
  dispatch(bar, "details");
  expect(send).toHaveBeenCalledWith("studio:pick", { action: "details" });
  dispatch(bar, "cursor");
  expect(send).toHaveBeenCalledWith("studio:pick", { action: "cursor" });
  dispatch(summary, "record");
  expect(send).toHaveBeenCalledWith("studio:pick", { action: "record" });
  send.mockClear();
  ui.prepare(owner, { ...ready, remaining: 3 });
  dispatch(summary, "record");
  expect(send).not.toHaveBeenCalled();
  dispatch(summary, "cancel");
  expect(send).toHaveBeenCalledWith("studio:pick", { action: "cancel" });
  ui.conceal({} as BrowserWindow, true);
  expect(bar.isDestroyed()).toBe(false);
  ui.conceal(owner, true);
  expect(owner.show).toHaveBeenCalledOnce();
  expect(owner.focus).toHaveBeenCalledOnce();
  expect(bar.isDestroyed()).toBe(true);
  expect(summary.isDestroyed()).toBe(true);
  ui.dispose();
});

it("reuses the live palette and follows system appearance without recreating the camera", async () => {
  const { nativeTheme } = await import("electron");
  const ui = createStudioWindows({ locale: () => "en", preload: "preload", open: vi.fn(), stopLost: vi.fn() });
  const owner = Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    isDestroyed: () => false,
    webContents: new EventEmitter(),
  }) as unknown as BrowserWindow;
  try {
    ui.setTheme({ theme: "paper", darkTheme: "iris", glass: 65, darkGlass: 40 });
    ui.camera(owner, true);
    const face = harness.spawn.mock.calls[0]![0];
    face.webContents.emit("did-finish-load");
    expect(face.webContents.send).toHaveBeenLastCalledWith("studio:material", {
      theme: "paper",
      glass: 65,
      dark: false,
      custom: null,
    });
    Object.assign(nativeTheme, { shouldUseDarkColors: true });
    nativeTheme.emit("updated");
    expect(face.webContents.send).toHaveBeenLastCalledWith("studio:material", {
      theme: "iris",
      glass: 40,
      dark: true,
      custom: null,
    });
    Object.assign(nativeTheme, { prefersReducedTransparency: true });
    nativeTheme.emit("updated");
    expect(face.webContents.send).toHaveBeenLastCalledWith("studio:material", expect.objectContaining({ glass: 0 }));
    expect(harness.spawn).toHaveBeenCalledTimes(1);
  } finally {
    ui.dispose();
    Object.assign(nativeTheme, { shouldUseDarkColors: false, prefersReducedTransparency: false });
  }
});

it("connects the latest camera session when the popup finishes loading before did-stop-loading", async () => {
  const ui = createStudioWindows({ locale: () => "en", preload: "preload", open: vi.fn(), stopLost: vi.fn() });
  const post = vi.fn();
  const owner = Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { send: vi.fn(), postMessage: post }),
  }) as unknown as BrowserWindow;
  try {
    ui.camera(owner, true, "11111111-1111-1111-1111-111111111111");
    const face = harness.spawn.mock.calls[0]![0] as BrowserWindow;
    Object.assign(face.webContents, { isLoadingMainFrame: () => true });
    const latest = "22222222-2222-2222-2222-222222222222";
    ui.camera(owner, true, latest);
    ui.portrait(owner, false, true);
    expect(post).not.toHaveBeenCalled();
    expect(face.webContents.send).not.toHaveBeenCalledWith("studio:portrait", false, true);
    expect(await ui.previewId(owner)).toBe(883);
    expect(face.webContents.send).toHaveBeenCalledWith("studio:portrait", false, process.platform === "darwin");
    expect(post).toHaveBeenCalledExactlyOnceWith("studio:preview-port", latest, [expect.anything()]);
    expect(face.webContents.postMessage).toHaveBeenCalledTimes(1);
  } finally {
    ui.dispose();
  }
});

it("keeps the same excluded camera window through preview hide and restore on a display", async () => {
  const ui = createStudioWindows({ locale: () => "en", preload: "preload", open: vi.fn(), stopLost: vi.fn() });
  const owner = Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { send: vi.fn() }),
  }) as unknown as BrowserWindow;
  try {
    const post = vi.fn();
    Object.assign(owner.webContents, { postMessage: post });
    const session = "11111111-1111-1111-1111-111111111111";
    ui.camera(owner, true, session);
    expect(await ui.previewId(owner)).toBe(883);
    expect(post).toHaveBeenCalledExactlyOnceWith("studio:preview-port", session, [expect.anything()]);
    expect(await ui.previewId({} as BrowserWindow)).toBeNull();
    const [[face, attrs]] = harness.spawn.mock.calls as [[BrowserWindow, unknown]];
    expect(attrs).toMatchObject({ hasShadow: false });
    ui.update(owner, {
      id: "vs-11111111-1111-1111-1111-111111111111",
      status: "recording",
      window: false,
      camera: true,
      displayId: 5,
      cameraWindowId: 883,
    });
    ui.camera(owner, false);
    expect(face.isDestroyed()).toBe(false);
    expect(face.isVisible()).toBe(false);
    expect(face.webContents.send).toHaveBeenCalledWith("studio:preview-end");
    const resumed = "22222222-2222-2222-2222-222222222222";
    ui.camera(owner, true, resumed);
    expect(post).toHaveBeenLastCalledWith("studio:preview-port", resumed, [expect.anything()]);
    expect(face.webContents.postMessage).toHaveBeenCalledTimes(2);
    ui.frame(owner, new Uint8Array([255, 216, 255, 217]).buffer, true);
    expect(face.webContents.send).not.toHaveBeenCalledWith("studio:frame", expect.anything());
    expect(face.isVisible()).toBe(true);
    expect(harness.spawn).toHaveBeenCalledTimes(1);
  } finally {
    ui.dispose();
  }
});

it("keeps the excluded controller through display polls and routes workbench and save to its owner", async () => {
  const ui = createStudioWindows({ locale: () => "en", preload: "preload", open: vi.fn(), stopLost: vi.fn() });
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    show: vi.fn(),
    focus: vi.fn(),
    getBounds: () => ({ x: 0, y: 0, width: 500, height: 400 }),
    webContents: Object.assign(new EventEmitter(), {
      send: vi.fn(),
      getBackgroundThrottling: () => true,
      setBackgroundThrottling: vi.fn(),
    }),
  });
  const win = owner as unknown as BrowserWindow;
  const id = "vs-11111111-1111-1111-1111-111111111111";
  try {
    expect(ui.claimCapture(win)).toBe(true);
    ui.camera(win, true);
    expect(owner.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    expect(await ui.controlsId(win)).toBe(883);
    ui.cancelControls(win);
    expect(await ui.previewId(win)).toBe(883);
    expect(harness.spawn.mock.calls[1]?.[0].isDestroyed()).toBe(true);
    expect(await ui.controlsId(win)).toBe(883);
    const hud = harness.spawn.mock.calls[2]?.[0];
    const state = { id, status: "recording", window: false, displayId: 5, controlsWindowId: 883 };
    ui.update(win, state);
    expect(owner.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    ui.update(win, { id, status: "recording" });
    hud.hide();
    ui.update(win, { ...state, count: 1 });
    expect(hud.isDestroyed()).toBe(false);
    expect(hud.isVisible()).toBe(false);
    const event = harness.on.mock.calls.find(([channel]) => channel === "studio:popup-action")![1];
    for (const action of ["workbench", "save"]) {
      event({ sender: hud.webContents, senderFrame: hud.webContents.mainFrame }, action);
      expect(owner.webContents.send).toHaveBeenLastCalledWith("studio:control", { id, action });
    }
    expect(owner.focus).toHaveBeenCalledOnce();
    ui.update(win, { id, status: "ready" });
    expect(hud.isDestroyed()).toBe(true);
    ui.update(win, { ...state, controlsWindowId: undefined });
    expect(harness.spawn).toHaveBeenCalledTimes(3);
  } finally {
    ui.dispose();
  }
});
