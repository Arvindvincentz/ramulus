import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import * as mobileShell from "./lazy-mobile-shell.tsx";

const original = [window.innerWidth, window.innerHeight] as const;
function resize(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}
beforeEach(() => resize(390, 844));
afterEach(() => {
  cleanup();
  resize(...original);
});

const el = (selector: string) => document.querySelector<HTMLElement>(selector);
const group = '.mob-tree-group[data-workspace="w-renderer"]';
const linked = '.mob-agent-card[data-mobile-agent-id="a-review"]';
const ids = () =>
  [...document.querySelectorAll<HTMLElement>(".mob-agent-card")].map((row) => row.dataset.mobileAgentId).sort();
async function choose(name: RegExp) {
  fireEvent.click(el(".mob-hub .wb-view-menu")!);
  const option = await screen.findByRole("menuitemradio", { name });
  expect(option.closest(".is-sheet")).toBeTruthy();
  fireEvent.click(option);
}

describe("phone Workbench presentation", () => {
  it("keeps a single launch mark while the pending Hub covers the Stage and releases it on resize", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    // The test setup preloads the mobile module. Suspend its Hub slot for this first visit.
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const hub = vi.spyOn(mobileShell, "LazyMobileHubOverlay").mockImplementation(() => {
      throw pending;
    });
    const mark = ".app > .surface-pending .surface-pending-mark";
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(document.querySelectorAll(mark)).toHaveLength(1));
      const stage = el(".stage");
      expect(stage).toBeTruthy();
      act(() => resize(820, 1180));
      await waitFor(() => expect(el(mark)).toBeNull());
      expect(el(".stage")).toBe(stage);
      act(() => resize(390, 844));
      await waitFor(() => expect(el(mark)).toBeTruthy());
      hub.mockRestore();
      await act(async () => finish());
      await waitFor(() => expect(el(linked)).toBeTruthy());
      expect(el(mark)).toBeNull();
    } finally {
      hub.mockRestore();
      store.stop();
      client.dispose();
    }
  });

  it("offers recovery when the mobile shell chunk fails after the first commit", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const top = vi.spyOn(mobileShell, "LazyMobileTopBar").mockImplementation(() => {
      throw new TypeError("Failed to fetch dynamically imported module: /assets/mobile.js");
    });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const alert = await screen.findByRole("alert");
      expect(alert.querySelectorAll("button")).toHaveLength(2);
      top.mockRestore();
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(el(linked)).toBeTruthy());
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      top.mockRestore();
      log.mockRestore();
      store.stop();
      client.dispose();
    }
  });

  it("regroups the same conversations and retains folds, filters, swipe controls and the new-thread target", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      expect(el(".wb-view-menu")?.dataset.view).toBe("worktrees");
      const originalIds = ids();
      expect(originalIds).toContain("a-review");
      await choose(/^对话 从最近的对话接着聊$/);
      expect(ids()).toEqual(originalIds);
      expect(el(".mob-ws-rail")).toBeTruthy();
      expect(el(`${linked} .mob-ws-cap`)).toBeNull();
      expect(el('[data-mobile-agent-id="a-wiki"] .mob-ws-cap')?.textContent).toContain("main");
      await choose(/^工作树 按项目和工作树查找对话$/);
      expect(ids()).toEqual(originalIds);
      expect(el(".mob-ws-rail")).toBeNull();
      expect(el(`${group} ${linked} .mob-ws-cap`)).toBeNull();
      expect(el(`${group} ${linked}`)?.closest(".swipe-row")).toBeTruthy();
      const toggle = el(`${group} .mob-tree-label`)!;
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await waitFor(() => expect(el(linked)).toBeNull());
      await choose(/^对话/);
      expect(ids()).toEqual(originalIds);
      await choose(/^工作树/);
      expect(el(`${group} .mob-tree-label`)?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(el(".mob-chip:nth-child(2)")!);
      await waitFor(() => expect(el(`${group} ${linked}`)).toBeTruthy());
      expect(el(`${group} .mob-tree-label`)?.getAttribute("aria-expanded")).toBe("true");
      const filtered = ids();
      expect(filtered.length).toBeLessThan(originalIds.length);
      await choose(/^对话/);
      expect(el(".mob-chip:nth-child(2)")?.getAttribute("aria-selected")).toBe("true");
      expect(ids()).toEqual(filtered);
      fireEvent.click(el(".mob-chip:first-child")!);
      await choose(/^工作树/);
      expect(el(`${group} .mob-tree-label`)?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(el(`${group} [data-act="new-in-worktree"]`)!);
      await waitFor(() => expect(el(".app")?.dataset.mobileTab).toBe("create"));
      expect(el(".mob-top .mob-scope-pill")?.textContent).toContain("渲染器实验");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("opens the child's actions once and keeps the worktree expanded on a hold", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      await choose(/^对话/);
      const child = el('.mob-subagent-row[data-mobile-agent-id="a-cite"]')!;
      fireEvent.pointerDown(child, { pointerType: "mouse", button: 2 });
      fireEvent.contextMenu(child, { button: 2 });
      const menu = await screen.findByRole("menu");
      expect(menu.textContent).toContain("a-cite");
      expect(menu.textContent).not.toContain("a-wiki");
      expect(child.dataset.contextMenuOpen).toBe("true");
      fireEvent.click(el(".pop-rsheet-host .rsheet-scrim")!);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await choose(/^工作树/);
      const label = el(`${group} .mob-tree-label`)!;
      const press = { pointerId: 7, pointerType: "touch", clientX: 80, clientY: 220 };
      vi.useFakeTimers();
      fireEvent.pointerDown(label, press);
      act(() => vi.advanceTimersByTime(150));
      expect(label.dataset.pressing).toBe("true");
      fireEvent.pointerMove(label, { ...press, clientY: 255 });
      act(() => vi.advanceTimersByTime(450));
      expect(label.dataset.pressing).toBeUndefined();
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.pointerUp(label, press);
      fireEvent.pointerDown(label, press);
      act(() => vi.advanceTimersByTime(450));
      const sheet = el(".pop-rsheet-host")!;
      expect(sheet.textContent).toContain("w-renderer");
      fireEvent.contextMenu(label);
      fireEvent.pointerUp(label, press);
      fireEvent.click(label, { detail: 1 });
      expect(el(".pop-rsheet-host")).toBe(sheet);
      expect(label.getAttribute("aria-expanded")).toBe("true");
      expect(el(".app")?.dataset.mobileView).toBe("hub");
    } finally {
      vi.useRealTimers();
      store.stop();
      client.dispose();
    }
  });

  it("returns to the chosen worktree after opening a conversation running in the primary checkout", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      fireEvent.click(el(".mob-scope-pill")!);
      const scope = await screen.findByRole("button", { name: /^渲染器实验/, pressed: false });
      fireEvent.click(scope);
      await waitFor(() => expect(el(".mob-ws-ctx")?.textContent).toContain("渲染器实验"));
      expect(el(".mob-worktrees")).toBeNull();
      const list = el(".mob-hub-scroll")!;
      list.scrollTop = 86;
      const before = ids();
      expect(before).toContain("a-review");
      fireEvent.click(el(`${linked} .mob-agent-main`)!);
      await waitFor(() => expect(el(".app")?.dataset.mobileView).toBe("detail"));
      fireEvent.click(el(".mob-back")!);
      await waitFor(() => expect(el(".mob-scope-pill")?.textContent).toContain("渲染器实验"));
      expect(ids()).toEqual(before);
      expect(el(".mob-hub-scroll")).toBe(list);
      expect(list.scrollTop).toBe(86);
      expect(el(".wb-view-menu")?.dataset.view).toBe("worktrees");
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
