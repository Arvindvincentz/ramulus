import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBrowserActivity } from "./browser-activity.ts";
import { attachBrowserPage } from "./browser-page.ts";

const mock = vi.hoisted(() => ({ ask: vi.fn(), reveal: vi.fn(), menu: vi.fn(), popup: vi.fn() }));
vi.mock("electron", () => ({
  dialog: { showMessageBox: mock.ask },
  shell: { showItemInFolder: mock.reveal },
  Menu: { buildFromTemplate: mock.menu },
  clipboard: {},
}));
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "browser-activity-"));
  mock.menu.mockReturnValue({ popup: mock.popup });
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});
const site = "https://example.test";
function setup(profile = "default") {
  let request!: NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>;
  let check!: NonNullable<Parameters<Session["setPermissionCheckHandler"]>[0]>;
  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: (fn: typeof request) => {
      request = fn;
    },
    setPermissionCheckHandler: (fn: typeof check) => {
      check = fn;
    },
  });
  const guest = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isFocused: () => true,
    mainFrame: { detached: false },
    session,
    getURL: () => `${site}/login`,
    downloadURL: vi.fn(),
    id: 1,
    setWindowOpenHandler: vi.fn(),
  });
  const win = { isDestroyed: () => false, isFocused: () => true, webContents: { send: vi.fn() } };
  const controller = createBrowserActivity({
    directory,
    profile,
    session: session as unknown as Session,
    owner: (g) => (g === (guest as never) ? (win as never) : undefined),
    locale: () => "en",
    changed: () => {},
  });
  const ask = (p: Parameters<typeof request>[1], details = {}) =>
    new Promise<boolean>((cb) =>
      request(guest as never, p, cb, { requestingUrl: site, isMainFrame: true, ...details }),
    );
  const allowed = (p: Parameters<typeof check>[1], details = {}) =>
    check(guest as never, p, site, { isMainFrame: true, ...details });
  return { ...controller, ask, allowed, session, guest, win };
}

it("persists only explicit origin and profile decisions, with separate media grants and revocation", async () => {
  mock.ask.mockResolvedValueOnce({ response: 2 });
  const page = setup();
  expect(await page.ask("media", { mediaTypes: ["audio"] })).toBe(true);
  expect(page.allowed("media", { mediaType: "audio" })).toBe(true);
  expect(page.allowed("media", { mediaType: "video" })).toBe(false);
  expect(page.allowed("media", { mediaType: "audio", embeddingOrigin: "https://other.test" })).toBe(false);
  expect(setup("work").activity().permissions).toEqual([]);
  const restart = setup();
  expect(await restart.ask("media", { mediaTypes: ["audio"] })).toBe(true);
  expect(mock.ask).toHaveBeenCalledTimes(1);
  restart.activity({ type: "resetPermission", origin: site, key: "sysPerm.item.microphone" });
  expect(setup().activity().permissions).toEqual([]);
});
it("denies untrusted frames and stale dialogs, and never persists file access", async () => {
  const page = setup();
  expect(await page.ask("notifications", { isMainFrame: false })).toBe(false);
  expect(await page.ask("geolocation", { requestingUrl: "https://other.test/" })).toBe(false);
  expect(await page.ask("openExternal")).toBe(false);
  expect(mock.ask).not.toHaveBeenCalled();
  mock.ask.mockImplementationOnce(() => {
    page.guest.mainFrame = { detached: false };
    return { response: 2 };
  });
  expect(await page.ask("notifications")).toBe(false);
  mock.ask.mockResolvedValueOnce({ response: 1 });
  expect(await page.ask("fileSystem", { fileAccessType: "writable", filePath: "/example/folder" })).toBe(true);
  expect(mock.ask.mock.calls.at(-1)?.[1].buttons).toHaveLength(2);
  expect(page.activity().permissions).toEqual([]);
});
it("allows once, remembers a refusal and drops it on clear", async () => {
  const page = setup();
  mock.ask.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 3 });
  expect(await page.ask("clipboard-read")).toBe(true);
  expect(page.allowed("clipboard-read")).toBe(false);
  expect(await page.ask("clipboard-read")).toBe(false);
  expect(await page.ask("clipboard-read")).toBe(false);
  expect(mock.ask).toHaveBeenCalledTimes(2);
  page.clear(false);
  expect(setup().activity().permissions).toEqual([]);
});
it("keeps transfer effects and secrets in the owning profile", () => {
  const page = setup();
  const url = `${site}/sample?signed-token`;
  const path = "/private/user/received.txt";
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => "test.txt",
    getReceivedBytes: () => 19,
    getTotalBytes: () => 32,
    getURLChain: () => [url],
    getSavePath: () => path,
    isPaused: () => false,
    canResume: () => true,
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  });
  const event = { preventDefault: vi.fn() };
  page.session.emit("will-download", event, item, null);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  page.session.emit("will-download", event, item, page.guest);
  const id = page.activity().downloads[0]!.id;
  expect(() => setup("work").activity({ type: "cancel", id })).toThrow();
  expect(page.activity({ type: "pause", id }).downloads[0]?.state).toBe("paused");
  page.activity({ type: "resume", id });
  expect(item.resume).toHaveBeenCalledOnce();
  expect(page.activity({ type: "clearDownloads" }).downloads).toHaveLength(1);
  item.emit("done", {}, "interrupted");
  page.activity({ type: "retry", id });
  expect(page.guest.downloadURL).toHaveBeenCalledWith(url);
  page.session.emit("will-download", event, item, page.guest);
  item.emit("done", {}, "completed");
  const data = page.activity();
  expect(JSON.stringify(data)).not.toContain("signed-token");
  expect(JSON.stringify(data)).not.toContain("/private/");
  page.activity({ type: "reveal", id: data.downloads[0]!.id });
  expect(mock.reveal).toHaveBeenCalledWith(path);
  expect(page.activity({ type: "clearDownloads" }).downloads).toEqual([]);
});
it("routes ordinary links separately and preserves the opener only inside sandboxed profile windows", () => {
  const { guest, win, session } = setup();
  const owners = new WeakMap();
  const canDetach = attachBrowserPage(
    guest as never,
    win as never,
    owners,
    () => "en",
    () => false,
  );
  const open = guest.setWindowOpenHandler.mock.calls[0]![0];
  expect(open({ url: site, frameName: "_blank" }).action).toBe("deny");
  expect(win.webContents.send).toHaveBeenCalledOnce();
  expect(open({ url: "file:///example", disposition: "new-window" }).action).toBe("deny");
  expect(open({ url: "about:blank" }).action).toBe("allow");
  const details = { url: `${site}/auth`, disposition: "new-window" };
  expect(canDetach()).toBe(true);
  const options = open(details);
  expect(options.action).toBe("allow");
  expect(options.overrideBrowserWindowOptions.webPreferences).toMatchObject({
    session,
    sandbox: true,
    webSecurity: true,
    nodeIntegration: false,
    webviewTag: false,
  });
  const page = Object.assign(new EventEmitter(), { session, setWindowOpenHandler: vi.fn() });
  const child = Object.assign(new EventEmitter(), {
    webContents: page,
    setTitle: vi.fn(),
    show: vi.fn(),
    isDestroyed: () => false,
    destroy: vi.fn(),
  });
  guest.emit("did-create-window", child, details);
  expect(canDetach()).toBe(false);
  expect(child.setTitle).toHaveBeenCalledWith(site);
  expect(owners.get(page)).toBe(child);
  expect(open(details).action).toBe("deny");
  const e = { preventDefault: vi.fn() };
  page.emit("will-redirect", e, "file:///example");
  expect(e.preventDefault).toHaveBeenCalled();
  child.emit("closed");
  expect(canDetach()).toBe(true);
  expect(owners.has(page)).toBe(false);
  guest.emit("did-create-window", child, details);
  guest.emit("destroyed");
  expect(child.destroy).toHaveBeenCalled();
});
it("avoids copy, cut and search commands on a password field", async () => {
  const { guest, win } = setup();
  attachBrowserPage(
    guest as never,
    win as never,
    new WeakMap(),
    () => "en",
    () => false,
  );
  guest.emit(
    "context-menu",
    {},
    {
      formControlType: "input-password",
      isEditable: true,
      selectionText: "private",
      editFlags: { canCopy: true, canPaste: true },
    },
  );
  await vi.waitFor(() => expect(mock.popup).toHaveBeenCalled());
  const labels = mock.menu.mock.calls[0]![0].map((i: { label?: string }) => i.label);
  expect(labels).toContain("Paste");
  for (const text of ["Copy", "Cut", "Search selected text", "private"]) expect(labels).not.toContain(text);
});
