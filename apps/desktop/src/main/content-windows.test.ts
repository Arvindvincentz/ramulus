import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentWindows } from "./content-windows.ts";
import { createWindowMaterial } from "./window-material.ts";
import { newRecord, visibleBounds, type WindowRecord, windowSession } from "./window-session.ts";

const display = { x: 0, y: 0, width: 1440, height: 900 };
const folders: string[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "window-session-"));
  folders.push(directory);
  const store = windowSession(directory, [display]);
  const quit = vi.fn();
  const capture = vi.fn((_win: BrowserWindow) => false);
  const spawn = vi.fn(create);
  const registry = contentWindows({ session: () => store, create: spawn, changed: vi.fn(), quit, capturing: capture });
  const registrations = new Map<BrowserWindow, ReturnType<typeof registry.attach>>();
  function create(record: WindowRecord, _preferencesFrom?: string) {
    const win = Object.assign(new EventEmitter(), {
      webContents: { send: vi.fn(), getZoomFactor: () => 2 },
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      focus: vi.fn(),
      show: vi.fn(),
      close: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      getContentBounds: () => ({ ...display, x: 800 }),
    }) as unknown as BrowserWindow;
    registrations.set(win, registry.attach(win, record));
    return win;
  }
  const first = create(store.launch()[0]!);
  const next = create(newRecord("workbench"));
  registry.handle(first, { type: "ready" });
  return { registry, first, next, spawn, create, registrations, quit, capture, directory, store };
}
afterEach(() => {
  vi.useRealTimers();
  for (const directory of folders.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("independent content windows", () => {
  it("uses the last focused window for menu creation and the sender for explicit requests", () => {
    const { registry, first, next, spawn } = fixture();
    const secondId = registry.ordered()[0]!.record.id;
    first.emit("focus");
    registry.newWorkbench();
    expect(first.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "flush-preferences" });
    expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "workbench" }), "initial");
    registry.handle(next, { type: "new" });
    expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "workbench" }), secondId);
  });
  it("keeps each window's requested material and palette across a system transparency override", () => {
    const workbench = { setVibrancy: vi.fn(), setBackgroundColor: vi.fn() };
    const floating = { setVibrancy: vi.fn(), setBackgroundColor: vi.fn() };
    const first = createWindowMaterial(workbench, true, "#123456", false);
    const second = createWindowMaterial(floating, false, "#abcdef", false);
    first.update(true);
    second.update(true);
    first.update(true, { enabled: true, bgColor: "#223344" });
    second.update(true, { bgColor: "#ddeeff" });
    first.refresh(true);
    expect(workbench.setVibrancy.mock.calls).toEqual([[null]]);
    expect(workbench.setBackgroundColor.mock.calls).toEqual([["#123456"], ["#223344"]]);
    first.update(false);
    second.update(false);
    first.update(false);
    second.refresh(false);
    expect(workbench.setVibrancy.mock.calls).toEqual([[null], ["popover"]]);
    expect(workbench.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
    expect(floating.setVibrancy).not.toHaveBeenCalled();
    expect(floating.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#ddeeff");
  });
  it("only persists a focus change when another window becomes most recent", () => {
    const { first, next, store } = fixture();
    const activate = vi.spyOn(store, "activate");
    next.emit("focus");
    expect(activate).not.toHaveBeenCalled();
    first.emit("focus");
    first.emit("focus");
    expect(activate).toHaveBeenCalledOnce();
    expect(store.session.open[0]?.id).toBe("initial");
    store.flush();
  });
  it("imports legacy bounds once and writes subsequent moves only to the multi-window session", () => {
    const directory = mkdtempSync(join(tmpdir(), "legacy-window-"));
    folders.push(directory);
    const file = join(directory, "window-bounds.json");
    const bounds = { x: 30, y: 40, width: 940, height: 720 };
    writeFileSync(file, JSON.stringify(bounds));
    const store = windowSession(directory, [display]);
    const initial = store.launch()[0]!;
    expect(initial).toMatchObject({ id: "initial", bounds });
    initial.bounds.x = 100;
    expect(store.flush()).toBe(true);
    expect(windowSession(directory, [display]).launch()[0]?.bounds.x).toBe(100);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(bounds);
  });
  it("allows only the pointed-at composer to finish a reference without committing ownership", () => {
    const { registry, first, next } = fixture();
    registry.handle(next, { type: "ready" });
    const token = randomUUID();
    registry.handle(first, { type: "offer", target: "drop", point: { x: 1000, y: 200 }, token });
    expect(() => registry.handle(first, { type: "referenced", token })).toThrow();
    registry.handle(next, { type: "referenced", token });
    expect(first.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "done", token });
    expect(next.webContents.send).not.toHaveBeenCalledWith("ramulus:windows", { type: "commit", token });
    expect(() => registry.handle(next, { type: "referenced", token })).toThrow();
    expect(first.close).not.toHaveBeenCalled();
    expect(next.close).not.toHaveBeenCalled();
  });
  it("preserves the selected pane and position for keyboard moves and never closes an existing destination", () => {
    const { registry, first, next } = fixture();
    registry.handle(next, { type: "ready" });
    const id = registry.ordered().find((entry) => entry.win === next)!.record.id;
    const token = randomUUID();
    const placement = { scope: "workbench@ws", drop: { pane: "right", dir: "center" as const, before: "agent:old" } };
    expect(() => registry.handle(first, { type: "offer", token, target: "float", placement })).toThrow();
    registry.handle(first, { type: "offer", token, target: "window", id, placement });
    expect(next.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "offer", token, placement });
    expect(() => registry.handle(next, { type: "referenced", token })).toThrow();
    registry.handle(next, { type: "abort", token });
    expect(next.close).not.toHaveBeenCalled();
  });
  it("routes matching local ids through the requested host and uses the underlying PTY id", () => {
    const { registry, first, next } = fixture();
    const tab = {
      key: "term:tab",
      resource: "term:source~pty",
      title: "Shell",
      scope: "workbench@ws",
      pane: "p1",
      visible: true,
    };
    for (const [win, host] of [
      [first, "first"],
      [next, "second"],
    ] as const) {
      registry.handle(win, {
        type: "report",
        summary: { title: "Same", workspace: "ws", workspaceHost: host, tabs: [{ ...tab, host }], protected: false },
      });
    }
    expect(registry.route("term:pty", "first")).toBe(first);
    expect(registry.route(undefined, "first", "ws")).toBe(first);
    expect(registry.route("term:pty", "second")).toBe(next);
    expect(registry.route(undefined, "second", "ws")).toBe(next);
  });
  it("selects the original workbench and falls back to another when it closes", () => {
    const { registry, first, next, create, registrations } = fixture();
    const parent = registry.ordered().find((entry) => entry.win === first)!.record.id;
    const child = create(newRecord("float", parent));
    for (const win of [child, next]) registry.handle(win, { type: "ready" });
    for (const expected of [first, next]) {
      const token = randomUUID();
      registry.handle(child, { type: "offer", token, target: "return", id: parent });
      expect(expected.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "offer", token });
      registry.handle(child, { type: "abort", token });
      registrations.get(expected)?.remove(false);
    }
  });
  it("uses visible resources, host identity and MRU order without dispatching to unregistered guests", () => {
    const { registry, first, next } = fixture();
    const tab = { key: "agent:abc", title: "Agent", scope: "workbench@ws", pane: "pane", host: "local", visible: true };
    registry.handle(first, { type: "report", summary: { tabs: [tab], title: "First", protected: false } });
    registry.handle(next, {
      type: "report",
      summary: { tabs: [{ ...tab, visible: false }], title: "Second", protected: true },
    });
    expect(registry.route(tab.key, "local")).toBe(first);
    expect(registry.route(tab.key, "remote")).toBe(next);
    first.emit("focus");
    expect(registry.route()).toBe(first);
    expect(() => registry.handle({ webContents: {} } as BrowserWindow, { type: "new" })).toThrow();
    const target = registry.ordered().find((row) => row.win === next)!;
    registry.handle(first, { type: "focus", id: target.record.id, tab });
    expect(next.webContents.send).not.toHaveBeenCalled();
    registry.handle(next, { type: "ready" });
    expect(next.webContents.send).toHaveBeenCalledWith("ramulus:windows", {
      type: "focus",
      tab: { ...tab, visible: false },
    });
  });
  it("aborts expired or reloaded transfers, forbids out-of-order commit and requires the actual target", () => {
    vi.useFakeTimers();
    const { registry, first, next, registrations } = fixture();
    registry.handle(next, { type: "ready" });
    const token = randomUUID();
    registry.handle(first, { type: "offer", target: "drop", point: { x: 1020, y: 120 }, token });
    expect(next.webContents.send).toHaveBeenCalledWith("ramulus:windows", {
      type: "offer",
      token,
      point: { x: 110, y: 60 },
    });
    expect(() => registry.handle(first, { type: "prepared", token })).toThrow();
    expect(() => registry.handle(first, { type: "commit", token })).toThrow();
    registry.handle(next, { type: "prepared", token });
    expect(() => registry.handle(next, { type: "prepared", token })).toThrow();
    registrations.get(next)?.reset();
    expect(first.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "abort", token });
    expect(() => registry.handle(first, { type: "commit", token })).toThrow();
    const retry = randomUUID();
    registry.handle(first, { type: "offer", target: "float", token: retry });
    vi.advanceTimersByTime(31000);
    expect(first.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "abort", token: retry });
  });
  it("never turns a missing, replaced or reloading drop destination into a new float", () => {
    const { registry, first, next, registrations, create } = fixture();
    const point = { x: 900, y: 100 };
    const id = registry.handle(first, { type: "list", point })!.dropTarget!;
    expect(id).toBe(registry.ordered().find((entry) => entry.win === next)?.record.id);
    const offer = () => registry.handle(first, { type: "offer", token: randomUUID(), target: "drop", point, id });
    expect(offer).toThrow("Drop target unavailable");
    registrations.get(next)?.remove(false);
    expect(offer).toThrow("Drop target unavailable");
    const replacement = create(newRecord("workbench"));
    registry.handle(replacement, { type: "ready" });
    expect(offer).toThrow("Drop target unavailable");
    expect(registry.ordered()).toHaveLength(2);
    expect(registry.handle(first, { type: "list", point: { x: 100, y: 100 } })?.dropTarget).toBeUndefined();
  });
  it("requires unanimous exit and leaves active capture in the owning window", () => {
    const { registry, first, next, quit, capture, registrations } = fixture();
    registry.handle(next, { type: "ready" });
    capture.mockReturnValue(true);
    expect(registrations.get(first)?.intercept()).toBe(true);
    expect(first.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "capture" });
    capture.mockReturnValue(false);
    registry.requestQuit();
    registry.handle(next, { type: "can-quit", allow: false });
    registry.handle(first, { type: "can-quit", allow: true });
    expect(quit).not.toHaveBeenCalled();
    registry.requestQuit();
    registry.handle(first, { type: "can-quit", allow: true });
    expect(quit).not.toHaveBeenCalled();
    registry.handle(next, { type: "can-quit", allow: true });
    expect(quit).toHaveBeenCalledOnce();
  });
  it("blocks exit and moves during an owner's reload and permits a retry after stop confirmation", () => {
    const { registry, first, next, capture, registrations } = fixture();
    capture.mockImplementation((win) => win === first);
    registry.handle(next, { type: "ready" });
    expect(() => registry.handle(first, { type: "offer", token: randomUUID(), target: "float" })).toThrow(
      "Window busy",
    );
    registrations.get(first)?.reset();
    const resolve = vi.fn();
    expect(registry.requestQuit(resolve)).toBe(true);
    expect(resolve).toHaveBeenCalledWith(false);
    expect(first.focus).toHaveBeenCalledOnce();
    registry.handle(first, { type: "ready" });
    expect(first.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "capture" });
    capture.mockReturnValue(false);
    registry.requestQuit(resolve);
    registry.handle(first, { type: "can-quit", allow: true });
    registry.handle(next, { type: "can-quit", allow: true });
    expect(resolve).toHaveBeenLastCalledWith(true);
  });
  it("cancels a stalled quit and ignores late approvals after a new window joins", () => {
    vi.useFakeTimers();
    const { registry, first, next, create, quit } = fixture();
    registry.handle(next, { type: "ready" });
    const resolve = vi.fn();
    registry.requestQuit(resolve);
    registry.handle(first, { type: "can-quit", allow: true });
    vi.advanceTimersByTime(16000);
    expect(resolve).toHaveBeenCalledWith(false);
    expect(next.webContents.send).toHaveBeenCalledWith("ramulus:windows", { type: "unsaved" });
    registry.requestQuit();
    create(newRecord("workbench"));
    registry.handle(first, { type: "can-quit", allow: true });
    registry.handle(next, { type: "can-quit", allow: true });
    expect(quit).not.toHaveBeenCalled();
  });
  it("only commits to the chosen destination and rejects a disappeared window", () => {
    const { registry, first, next, registrations } = fixture();
    const id = registry.ordered().find((row) => row.win === next)!.record.id;
    const token = randomUUID();
    registry.handle(next, { type: "ready" });
    registry.handle(first, { type: "offer", target: "window", id, token });
    registry.handle(next, { type: "prepared", token });
    registry.handle(first, { type: "commit", token });
    registry.handle(next, { type: "done", token });
    expect(next.focus).toHaveBeenCalledOnce();
    expect(() => registry.handle(next, { type: "done", token })).toThrow();
    registrations.get(next)?.remove(false);
    expect(() => registry.handle(first, { type: "offer", target: "window", id, token: randomUUID() })).toThrow();
    expect(registry.ordered()).toHaveLength(1);
  });
  it("restores pinned floats, preserves protected history and falls back after corruption", () => {
    const { store, directory } = fixture();
    const floating = { ...newRecord("float", "initial"), pinned: true, protected: true };
    store.activate(floating);
    expect(store.flush()).toBe(true);
    expect(store.flush()).toBe(true);
    writeFileSync(join(directory, "content-windows.json"), "{");
    const restored = windowSession(directory, [display]);
    expect(restored.launch()[0]).toMatchObject({ id: floating.id, pinned: true, compact: true });
    restored.session.restore = "last";
    const [previous] = restored.launch();
    expect(previous?.kind).toBe("workbench");
    expect(restored.session.recent.some((row) => row.id === floating.id)).toBe(true);
    restored.session.restore = "empty";
    expect(restored.launch()[0]?.id).not.toBe(previous?.id);
    expect(visibleBounds({ ...display, x: 4000, y: -200, width: 1920 }, [display])).toEqual({
      width: 1440,
      height: 900,
    });
    restored.flush();
  });
});
