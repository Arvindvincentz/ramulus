import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import type { T } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createGroup, focusPane, panes } from "../state/layout.ts";
import { createUiStore, type UiStore } from "../state/ui-store.ts";
import type { Overlays } from "../ui/overlays.tsx";
import { preloadSettings, Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { openWebLink } from "../workbench/model/web-links.ts";
import { createShellApi, draftKey } from "./api.ts";
import { primaryModifier, selectWorktrees } from "./navigation.test-support.ts";
import type { DestDef } from "./types.ts";
import { useWebLinks } from "./use-web-links.ts";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function stubOverlays(): Overlays {
  const noop = () => () => {};
  return {
    popover: noop,
    menu: noop,
    dialog: noop,
    confirm: async () => false,
    toast: () => {},
    closeAll: () => {},
    hasOverlay: () => false,
  };
}

function makeTestApi(initialWs = "ws-1", initialTabs: string[] = ["agent:a1"]) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(client, { reconnectDelayMs: 50 });
  const ui = createUiStore(null);
  ui.getState().set(() => ({
    ws: initialWs,
    onboarded: true,
    ...(initialTabs.length ? { groups: { [`workbench@${initialWs}`]: createGroup(initialTabs) } } : {}),
  }));
  const i18n = createI18n("zh-CN");
  const t: T = (key, values) => translate(i18n, key, values);
  const wb = workbenchDest();
  const singleDest = (id: DestDef["id"]): DestDef => ({
    id,
    label: "rail.workbench",
    icon: "panels",
    Crumb: () => null,
    Single: () => null,
  });
  const plansDest: DestDef = {
    id: "plans",
    label: "rail.plans",
    icon: "sched",
    Crumb: () => null,
    tabs: {
      seed: () => ["plans:overview"],
      fill: () => "plans:overview",
      useInfo: () => ({ title: "Plans" }),
      Render: () => null,
    },
  };
  const dests: Record<DestDef["id"], DestDef> = {
    workbench: wb,
    computer: singleDest("computer"),
    companion: singleDest("companion"),
    history: singleDest("history"),
    plans: plansDest,
    spec: singleDest("spec"),
    library: singleDest("library"),
  };
  const api = createShellApi({
    ui,
    host,
    overlays: stubOverlays(),
    platform: webPlatform(),
    dests,
    t,
    actions: createWorkbenchActions,
  });
  return { api, ui, host, client };
}

describe("Workbench default split opening (openMode)", () => {
  const origWidth = window.innerWidth;
  const origHeight = window.innerHeight;

  beforeEach(() => {
    setViewport(1440, 900);
  });

  afterEach(() => {
    cleanup();
    setViewport(origWidth, origHeight);
    localStorage.clear();
  });

  it("asks once per window before navigating to Companion and ignores repeated entry while deciding", async () => {
    const { api, ui, client } = makeTestApi();
    try {
      const confirm = vi.spyOn(api.overlays, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      api.go("companion");
      api.openTab("companion-talk:pet-a");
      await Promise.resolve();
      expect(confirm).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      expect(ui.getState().dest).toBe("workbench");
      expect(ui.getState().companionPreviewAccepted).toBe(false);
      api.openTab("companion-talk:pet-a");
      expect(ui.getState().dest).toBe("workbench");
      await waitFor(() => expect(ui.getState().dest).toBe("companion"));
      api.go("workbench");
      api.go("companion");
      expect(ui.getState().dest).toBe("companion");
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      client.dispose();
    }
  });

  it("keeps the localized preview actionable when the Companion shortcut launches a fresh window", async () => {
    const { host, client } = makeTestApi();
    const win = window as Window & { __ramulusPendingLaunchIntent?: { shortcut: string } };
    win.__ramulusPendingLaunchIntent = { shortcut: "companion" };
    try {
      render(
        <StrictMode>
          <Workbench store={host} platform={webPlatform()} storageKey={null} synthetic />
        </StrictMode>,
      );
      const preview = await screen.findByRole("dialog", { name: "伙伴即将开放" });
      expect(document.querySelector(".companion-talk-stage")).toBeNull();
      fireEvent.click(within(preview).getByRole("button", { name: "试用实验版" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "伙伴即将开放" })).toBeNull());
      await waitFor(() => expect(document.querySelector(".companion-talk-stage")).toBeTruthy());
    } finally {
      delete win.__ramulusPendingLaunchIntent;
      host.stop();
      client.dispose();
    }
  });

  it("does not save a Companion Quick Entry draft until the user opts in", async () => {
    const { host, client } = makeTestApi();
    const platform = webPlatform();
    let submit: () => void;
    platform.desktopEvents = {
      onQuickEntrySubmit(listener) {
        submit = () => listener({ target: "companion", text: "Try a new idea" });
        return () => {};
      },
    };
    const save = vi.spyOn(host, "saveCompanionDraft");
    try {
      render(<Workbench store={host} platform={platform} storageKey={null} synthetic />);
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      act(() => submit());
      fireEvent.click(await screen.findByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "伙伴即将开放" })).toBeNull());
      expect(save).not.toHaveBeenCalled();
      act(() => submit());
      fireEvent.click(await screen.findByRole("button", { name: "试用实验版" }));
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ text: "Try a new idea" })),
      );
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("keeps the old matter address with its owner and restores each Companion independently", () => {
    const key = "ramulus.test.companionTargets";
    const owner = { companionId: "pet-a", hostId: "host", dataEpoch: "e" };
    localStorage.setItem(
      key,
      JSON.stringify({ state: { selectedCompanionRef: owner, companionActiveMatterSlug: "topic-a" }, version: 1 }),
    );
    const s = createUiStore(key);
    expect(s.getState().companionTalkTargets).toEqual({ "pet-a": "topic-a" });
    s.getState().set((state) => ({
      dest: "companion",
      companionPreviewAccepted: true,
      selectedCompanionRef: { ...owner, companionId: "pet-b" },
      companionTalkTargets: { ...state.companionTalkTargets, "pet-b": "topic-b" },
    }));
    s.dispose();
    const again = createUiStore(key);
    expect(again.getState()).toMatchObject({
      dest: "workbench",
      mobileTab: "workbench",
      companionPreviewAccepted: false,
    });
    expect(again.getState().companionTalkTargets).toEqual({ "pet-a": "topic-a", "pet-b": "topic-b" });
    again.dispose();
  });

  it("defaults prefs.openMode to 'split' and persists valid values", () => {
    const key = "ramulus.test.openMode";
    localStorage.removeItem(key);
    const s1: UiStore = createUiStore(key);
    expect(s1.getState().prefs.openMode).toBe("split");
    expect(s1.getState().prefs.webLinks).toBe("auto");
    s1.getState().set((s) => ({ prefs: { ...s.prefs, openMode: "tab", webLinks: "external" } }));
    s1.dispose();

    const s2: UiStore = createUiStore(key);
    expect(s2.getState().prefs.openMode).toBe("tab");
    expect(s2.getState().prefs.webLinks).toBe("external");
    s2.dispose();

    localStorage.setItem(key, JSON.stringify({ state: { prefs: { openMode: "invalid" } }, version: 1 }));
    const s3: UiStore = createUiStore(key);
    expect(s3.getState().prefs.openMode).toBe("split");
    s3.dispose();
  });

  it("splits beside on contextual/auxiliary opens and reuses the auxiliary pane without clobbering the companion Agent", () => {
    const { api, client } = makeTestApi("ws-1");
    try {
      api.openTab("agent:a1", { dest: "workbench" });
      expect(panes(api.group().root)).toHaveLength(1);

      // 1. Open first file from Right Sidebar (`beside: true`) -> splits right beside agent:a1
      api.openTab("file:ws-1:src/a.ts", { dest: "workbench", beside: true });
      const afterFirst = panes(api.group().root);
      expect(afterFirst).toHaveLength(2);
      expect(afterFirst[0]?.tabs).toEqual(["agent:a1"]);
      expect(afterFirst[1]?.tabs).toEqual(["file:ws-1:src/a.ts"]);
      expect(api.group().focus).toBe(afterFirst[1]?.id);

      // 2. Open second file from Right Sidebar while right file pane is focused -> reuses right pane, agent:a1 stays intact
      api.openTab("file:ws-1:src/b.ts", { dest: "workbench", beside: true });
      const afterSecond = panes(api.group().root);
      expect(afterSecond).toHaveLength(2);
      expect(afterSecond[0]?.tabs).toEqual(["agent:a1"]);
      expect(afterSecond[1]?.tabs).toEqual(["file:ws-1:src/a.ts", "file:ws-1:src/b.ts"]);
      expect(afterSecond[1]?.act).toBe(1);

      // 3. Refocus agent:a1 pane and open a third file -> still routes to the existing right pane (no 3rd pane)
      const leftId = afterSecond[0]?.id;
      if (!leftId) throw new Error("expected left pane");
      api.updateGroup((g) => ({ ...g, focus: leftId }));
      api.openTab("file:ws-1:src/c.ts", { dest: "workbench", beside: { paneId: leftId } });
      const afterThird = panes(api.group().root);
      expect(afterThird).toHaveLength(2);
      expect(afterThird[0]?.tabs).toEqual(["agent:a1"]);
      expect(afterThird[1]?.tabs).toContain("file:ws-1:src/c.ts");

      // 4. Clicking an already-open tab focuses it in place without duplicating
      api.openTab("file:ws-1:src/a.ts", { dest: "workbench", beside: { paneId: leftId } });
      const afterReopen = panes(api.group().root);
      expect(afterReopen).toHaveLength(2);
      expect(afterReopen[1]?.tabs[afterReopen[1].act]).toBe("file:ws-1:src/a.ts");
    } finally {
      client.dispose();
    }
  });

  it("keeps the active file and draft stable on repeated opens and sidebar switches", () => {
    const file = "file:ws-1:README.md";
    const { api, client } = makeTestApi("ws-1", ["agent:a1", file]);
    try {
      api.openTab(file, { beside: true });
      const focus = api.group().focus;
      expect(panes(api.group().root).map((p) => p.tabs)).toEqual([["agent:a1"], [file]]);
      api.openTab(file, { beside: true });
      expect(api.group().focus).toBe(focus);
      api.openTab("agent:a2");
      expect(panes(api.group().root).map((p) => p.tabs[p.act])).toEqual(["agent:a2", file]);
      api.collapsePane(focus);
      expect(panes(api.group().root).map((p) => p.tabs)).toEqual([["agent:a1", "agent:a2", file]]);
      api.openTab(file);
      api.openTab("file:ws-1:app.txt", { beside: true });
      expect(panes(api.group().root)).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it("routes a single Desktop link click, keyboard override and menu without changing preferences", () => {
    const { api, ui, client } = makeTestApi();
    const external = vi.fn(),
      internal = vi.fn();
    const desktop = {
      ...api,
      actions: { ...api.actions, newBrowser: internal },
      platform: { ...api.platform, kind: "desktop" as const, openExternal: external },
    };
    const menu = vi.spyOn(api.overlays, "menu");
    const url = "https://example.org/docs?q=1#topic";
    function View() {
      useWebLinks(desktop);
      return (
        <div className="md">
          <a href={url}>Docs</a>
        </div>
      );
    }
    try {
      render(<View />);
      const anchor = screen.getByRole("link", { name: "Docs" });
      fireEvent.click(anchor);
      expect(external).toHaveBeenCalledExactlyOnceWith(url);
      fireEvent.click(anchor, { altKey: true });
      expect(internal).toHaveBeenCalledExactlyOnceWith(
        "ws-1",
        expect.objectContaining({ url, beside: { force: true } }),
      );
      fireEvent.keyDown(anchor, { key: "Enter", ctrlKey: true });
      expect(internal).toHaveBeenCalledTimes(2);
      fireEvent.keyDown(anchor, { key: "Enter", ctrlKey: true, isComposing: true });
      expect(internal).toHaveBeenCalledTimes(2);
      ui.getState().set((s) => ({ prefs: { ...s.prefs, webLinks: "internal" } }));
      fireEvent.click(anchor, { shiftKey: true });
      fireEvent.keyDown(anchor, { key: "Enter", shiftKey: true });
      expect(external).toHaveBeenCalledTimes(3);
      fireEvent.contextMenu(anchor);
      expect(menu.mock.calls[0]?.[1]).toHaveLength(3);
      expect(menu.mock.calls[0]?.[1].map((item) => item.kbd)).toEqual(["⌃↵", "⇧↵", undefined]);
      menu.mock.calls[0]?.[1][0]?.run?.();
      expect(internal).toHaveBeenCalledTimes(3);
      expect(ui.getState().prefs.webLinks).toBe("internal");
    } finally {
      client.dispose();
    }
  });

  it("opens one session for repeated clicks during startup and reuses it after closing the tab", async () => {
    const { api, client, host } = makeTestApi();
    try {
      const url = "http://localhost:8787/";
      if (!client.browser) throw new Error("missing browser client");
      const open = vi.spyOn(client.browser, "openSession");
      openWebLink(api, url);
      openWebLink(api, url);
      expect(open).toHaveBeenCalledTimes(1);
      const session = await open.mock.results[0]?.value;
      await waitFor(() => expect(api.activeKey()).toBe(`browser:${session.id}`));
      api.closeTab(`browser:${session.id}`);
      const state = host.getState();
      vi.spyOn(host, "getState").mockReturnValue({ ...state, browserSessions: [session] });
      openWebLink(api, url);
      expect(open).toHaveBeenCalledTimes(1);
      expect(panes(api.group().root).map((p) => p.tabs[p.act])).toEqual(["agent:a1", `browser:${session.id}`]);
    } finally {
      client.dispose();
    }
  });

  it("keeps virtual Companion files out of browser workspace IDs and confirms remote loopback links", async () => {
    const { api, client, host, ui } = makeTestApi();
    try {
      const url = "http://localhost:8787/";
      const launch = vi.spyOn(api.actions, "newBrowser").mockImplementation(() => {});
      openWebLink(api, url, { workspaceId: "companionfs_pet" });
      expect(launch).toHaveBeenCalledWith("ws-1", expect.objectContaining({ url }));

      const state = host.getState();
      vi.spyOn(host, "getState").mockReturnValue({
        ...state,
        hostSources: [
          {
            key: "studio",
            reference: null,
            name: "Studio",
            local: false,
            enabled: true,
            host: { id: "remote", name: "Studio", kind: "remote", status: "online", version: "1" },
            path: "relay",
            observations: [],
            observedAt: null,
            capabilities: null,
            authorization: null,
            paths: ["relay"],
            mode: "auto",
            connection: "live",
            error: null,
          },
        ],
      });
      ui.getState().set(() => ({
        dest: "companion",
        selectedCompanionRef: { hostId: "remote", dataEpoch: "e", companionId: "pet" },
      }));
      openWebLink(api, url);
      expect(launch).toHaveBeenLastCalledWith(
        null,
        expect.objectContaining({ dest: "companion", hostKey: "studio", url }),
      );
      const confirm = vi.spyOn(api.overlays, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const external = vi.fn();
      const desktop = { ...api, platform: { ...api.platform, kind: "desktop" as const, openExternal: external } };
      openWebLink(desktop, url, { target: "external" });
      await Promise.resolve();
      expect(confirm.mock.calls[0]?.[0].body).toContain("Studio");
      expect(external).not.toHaveBeenCalled();
      openWebLink(desktop, url, { target: "external" });
      await Promise.resolve();
      expect(external).toHaveBeenCalledExactlyOnceWith(url);
    } finally {
      client.dispose();
    }
  });

  it("keeps the source visible when explicitly opening beside an already borrowed conversation", () => {
    const { api, client } = makeTestApi();
    try {
      api.openTab("agent:a2", { beside: true });
      api.openTab("browser:b", { beside: { paneId: "p1", force: true } });
      expect(panes(api.group().root).map((p) => p.tabs)).toEqual([["agent:a1"], ["agent:a2", "browser:b"]]);
    } finally {
      client.dispose();
    }
  });

  it("moves a second hidden file into the reading pane without hiding the draft", () => {
    const one = "file:ws-1:one",
      two = "file:ws-1:two";
    const { api, client } = makeTestApi("ws-1", ["agent:a1", one, two]);
    try {
      api.openTab(one, { beside: true });
      api.openTab(two, { beside: true });
      api.openTab(two, { beside: true });
      const views = panes(api.group().root);
      expect(views.map((p) => p.tabs)).toEqual([["agent:a1"], [one, two]]);
      expect(views.map((p) => p.tabs[p.act])).toEqual(["agent:a1", two]);
    } finally {
      client.dispose();
    }
  });

  it("respects explicit beside even in current-pane mode and keeps later edits on undo", () => {
    const { api, ui, client } = makeTestApi();
    try {
      ui.getState().set((s) => ({ prefs: { ...s.prefs, openMode: "tab" } }));
      api.openTab("agent:a2", { beside: { paneId: "p1", force: true } });
      expect(panes(api.group().root)).toHaveLength(2);
      const toast = vi.spyOn(api.overlays, "toast");
      api.closeGroup(api.group().focus);
      const undo = toast.mock.calls.at(-1)?.[1]?.action;
      const fresh = draftKey("ws-1");
      api.openTab(fresh);
      undo?.run();
      expect(api.activeKey()).toBe(fresh);
      expect(panes(api.group().root).map((p) => p.tabs)).toEqual([["agent:a1", fresh], ["agent:a2"]]);
    } finally {
      client.dispose();
    }
  });

  it("opens in place when the focused pane is an untouched blank draft, and splits once draft has content", () => {
    const blank = draftKey("ws-1");
    const { api, ui, client } = makeTestApi("ws-1", [blank]);
    try {
      // Untouched blank draft -> opens file in place without splitting an empty screen
      api.openTab("file:ws-1:README.md", { dest: "workbench", beside: true });
      expect(panes(api.group().root)).toHaveLength(1);
      expect(api.activeKey()).toBe("file:ws-1:README.md");

      // Non-empty draft -> splits beside so the user keeps their unsent message visible
      const typed = draftKey("ws-1");
      ui.getState().set((s) => ({
        groups: { "workbench@ws-1": createGroup([typed]) },
        drafts: { ...s.drafts, [typed]: "Please inspect this file" },
      }));
      api.openTab("file:ws-1:src/app.ts", { dest: "workbench", beside: true });
      const splitPanes = panes(api.group().root);
      expect(splitPanes).toHaveLength(2);
      expect(splitPanes[0]?.tabs).toEqual([typed]);
      expect(splitPanes[1]?.tabs).toEqual(["file:ws-1:src/app.ts"]);
    } finally {
      client.dispose();
    }
  });

  it("keeps the manual layout and shared file draft until its last view closes", () => {
    const file = "file:ws-1:README.md";
    const { api, client } = makeTestApi("ws-1", [file, "agent:a1"]);
    try {
      const guard = vi.spyOn(api.dests.workbench.tabs!, "beforeClose").mockReturnValue(true);
      api.splitPane("right");
      const right = api.group().focus;
      api.openTab(file, { dest: "workbench", beside: true });
      expect(panes(api.group().root).map((p) => p.tabs)).toEqual([[file, "agent:a1"], [file]]);
      api.closeTab(file, right);
      expect(guard).toHaveBeenLastCalledWith(api, []);
      expect(api.group().focus).toBe(right);
      expect(api.activeKey()).toBeNull();
      api.closeGroup(right);
      api.closeTab(file, "p1");
      expect(guard).toHaveBeenLastCalledWith(api, [file]);
    } finally {
      client.dispose();
    }
  });

  it("opens a blank split, preserves the source view and lets the keyboard open a file in the new pane", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client);
    try {
      render(<Workbench store={host} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const original = document.querySelector<HTMLElement>('.stage [data-tab-panel="agent:a-wiki"]')!;
      expect(original).toBeTruthy();
      const controls = original.closest(".pane")!.querySelector<HTMLElement>(".tacts")!;
      fireEvent.click(within(controls).getByRole("button", { name: "向右分屏" }));
      const target = document.querySelector<HTMLElement>(".stage .pane[data-empty]")!;
      const open = await within(target).findByRole("button", { name: "打开内容…" });
      expect(document.activeElement).toBe(within(target).getByRole("button", { name: "新建 Agent" }));
      expect(document.querySelector('.stage [data-tab-panel="agent:a-wiki"]')).toBe(original);
      fireEvent.click(open);
      await vi.dynamicImportSettled();
      const picker = within(await screen.findByRole("dialog", { name: "打开内容…" }, { timeout: 5_000 }));
      const search = picker.getByRole("combobox");
      fireEvent.change(search, { target: { value: "README.md" } });
      await picker.findByRole("option", { name: /README\.md/ });
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() => expect(target.querySelector('[data-tab-panel$=":README.md"]')).toBeTruthy());
      const strip = within(target.querySelector<HTMLElement>(".strip")!);
      fireEvent.click(strip.getByRole("button", { name: /关闭.*README\.md/ }));
      await within(target).findByRole("button", { name: "打开内容…" });
      fireEvent.click(within(target).getByRole("button", { name: "收起分屏" }));
      expect(document.querySelectorAll(".stage .pane")).toHaveLength(1);
      expect(document.querySelector('.stage [data-tab-panel="agent:a-wiki"]')).toBe(original);
    } finally {
      host.stop();
      client.dispose();
    }
  }, 30_000);

  it("opens a second view from the tab menu with independent preview and source controls", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client);
    try {
      render(<Workbench store={host} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      fireEvent.click(screen.getByRole("button", { name: "右侧栏" }));
      fireEvent.click(await screen.findByRole("treeitem", { name: "README.md" }));
      const tab = await screen.findByRole("tab", { name: /README\.md/ });
      const original = tab.closest<HTMLElement>(".pane")!;
      fireEvent.contextMenu(tab);
      fireEvent.click(await screen.findByRole("menuitem", { name: "分屏与排列" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "在下方打开此标签" }));
      const copy = document.querySelector<HTMLElement>('.stage .pane[data-focus="true"]')!;
      expect(copy).not.toBe(original);
      fireEvent.click(await within(copy).findByRole("button", { name: "源码" }));
      expect(within(original).getByRole("button", { name: "预览" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(copy).getByRole("button", { name: "源码" }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      host.stop();
      client.dispose();
    }
  }, 15_000);

  it("keeps primary navigation (left-sidebar agent switch / newAgent) and Plans tabs in the current pane", () => {
    const { api, client } = makeTestApi("ws-1");
    try {
      api.openTab("agent:a1", { dest: "workbench" });
      api.openTab("agent:a2", { dest: "workbench" });
      expect(panes(api.group().root)).toHaveLength(1);
      expect(api.activeKey()).toBe("agent:a2");

      api.actions.newAgent("ws-1");
      expect(panes(api.group().root)).toHaveLength(1);

      // Plans remains single-pane
      api.openTab("plans:overview", { dest: "plans" });
      api.openTab("schedule:s1", { dest: "plans" });
      expect(panes(api.group(undefined, "plans").root)).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it("supports cross-destination jumps into Workbench splitting beside the existing Workbench tab", () => {
    const { api, client } = makeTestApi("ws-1");
    try {
      api.openTab("agent:a1", { dest: "workbench" });
      api.go("library");
      expect(api.ui.getState().dest).toBe("library");

      api.openTab("file:ws-1:AGENTS.md", { dest: "workbench", beside: true });
      expect(api.ui.getState().dest).toBe("workbench");
      const splitPanes = panes(api.group().root);
      expect(splitPanes).toHaveLength(2);
      expect(splitPanes[0]?.tabs).toEqual(["agent:a1"]);
      expect(splitPanes[1]?.tabs).toEqual(["file:ws-1:AGENTS.md"]);
    } finally {
      client.dispose();
    }
  });

  it("respects openMode='tab' for automatic beside jumps while still honoring explicit manual splits", () => {
    const { api, ui, client } = makeTestApi("ws-1");
    try {
      ui.getState().set((s) => ({ prefs: { ...s.prefs, openMode: "tab" } }));
      api.openTab("agent:a1", { dest: "workbench" });

      // Contextual / auxiliary open -> stays in current pane
      api.openTab("file:ws-1:src/a.ts", { dest: "workbench", beside: true });
      expect(panes(api.group().root)).toHaveLength(1);
      expect(api.group().root.kind).toBe("pane");
      expect(api.activeKey()).toBe("file:ws-1:src/a.ts");

      // Explicit `beside: { force: true }` (e.g. context menu "Open in the group beside") still splits
      api.openTab("agent:a2", { dest: "workbench", beside: { force: true } });
      expect(panes(api.group().root)).toHaveLength(2);

      // Explicit `split: "right"` still splits
      api.openTab("file:ws-1:src/b.ts", { dest: "workbench", split: "right" });
      expect(panes(api.group().root)).toHaveLength(3);
    } finally {
      client.dispose();
    }
  });

  it("falls back to single pane on mobile viewports even when openMode='split'", () => {
    setViewport(390, 844);
    const { api, client } = makeTestApi("ws-1");
    try {
      api.openTab("agent:a1", { dest: "workbench" });
      api.openTab("file:ws-1:src/a.ts", { dest: "workbench", beside: true });
      expect(panes(api.group().root)).toHaveLength(1);
      expect(api.activeKey()).toBe("file:ws-1:src/a.ts");
    } finally {
      client.dispose();
    }
  });

  it.each(["cold", "live"])("keeps a phone HTML preview open across workspace updates (%s start)", async (start) => {
    setViewport(390, 844);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const read = vi.spyOn(client, "readFile").mockResolvedValue({
      path: "reports/trail.html",
      text: "<p>Trail report</p>",
      size: 19,
      truncated: false,
      version: "v1",
    });
    try {
      const detail = { url: "ramulus://file/hostfs_root/reports/trail.html" };
      const pending = start === "cold" ? [detail] : [];
      const platform = { ...webPlatform(), consumePendingDeepLinks: () => pending.splice(0) };
      render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      if (start === "live") fireEvent(window, new CustomEvent("ramulus:deep-link", { detail }));
      const frame = await screen.findByTitle("reports/trail.html");
      expect(read).toHaveBeenCalledWith("hostfs_root", "reports/trail.html", expect.anything());

      await act(async () => {
        await store.command("workspace.rename", { workspaceId: "w-main", name: "Renamed" });
      });
      await waitFor(() => expect(store.getState().workspaces.find((w) => w.id === "w-main")?.name).toBe("Renamed"));
      expect(document.querySelector(".mob-title-btn")?.textContent).toContain("trail.html");
      expect(document.querySelector(".preview-html-frame")).toBe(frame);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it.each(["hostfs_root:report.html", "peer~hostfs_c:chart.png", "specfs_demo:notes.md", "companionfs_demo:data.csv"])(
    "keeps the virtual file address %s in the current tab group",
    (address) => {
      setViewport(390, 844);
      const { api, ui, client } = makeTestApi();
      try {
        const file = `file:${address}`;
        api.openTab(file, { dest: "workbench", beside: { paneId: "p1" } });
        expect(ui.getState().ws).toBe("ws-1");
        expect(api.activeKey()).toBe(file);
        expect(panes(api.group().root)[0]?.tabs).toEqual(["agent:a1", file]);
        api.closeTab(file);
        expect(api.activeKey()).toBe("agent:a1");
        api.openTab("file:ws-2:report.html", { dest: "workbench", beside: true });
        expect(ui.getState().ws).toBe("ws-2");
      } finally {
        client.dispose();
      }
    },
  );

  it("unwinds fullscreen and the media viewer before leaving a phone conversation", () => {
    setViewport(390, 844);
    const { api, ui, client } = makeTestApi();
    const frame = document.createElement("iframe");
    frame.className = "genui-frame";
    const shell = document.createElement("section");
    shell.className = "preview-video-shell";
    const modal = document.createElement("div");
    modal.dataset.mediaPreviewModal = "true";
    const close = vi.fn((event: KeyboardEvent) => {
      if (event.key === "Escape") modal.remove();
    });
    const exit = vi.fn().mockResolvedValue(undefined);
    let fullscreen: Element | null = frame;
    Object.defineProperties(document, {
      fullscreenElement: { configurable: true, get: () => fullscreen },
      exitFullscreen: { configurable: true, value: exit },
    });
    window.addEventListener("keydown", close);
    try {
      api.openTab("agent:a1");
      expect(api.handleBackNavigation()).toBe(true);
      expect(exit).toHaveBeenCalledOnce();
      document.body.append(modal);
      fullscreen = shell;
      expect(api.handleBackNavigation()).toBe(true);
      expect(exit).toHaveBeenCalledTimes(2);
      expect(close).not.toHaveBeenCalled();
      fullscreen = null;
      expect(api.handleBackNavigation()).toBe(true);
      expect(modal.isConnected).toBe(false);
      expect(ui.getState().mobileView).toBe("detail");
      expect(api.handleBackNavigation()).toBe(true);
      expect(ui.getState().mobileView).toBe("hub");
    } finally {
      window.removeEventListener("keydown", close);
      modal.remove();
      Reflect.deleteProperty(document, "fullscreenElement");
      Reflect.deleteProperty(document, "exitFullscreen");
      client.dispose();
    }
  });

  it("exposes Workbench opening setting in Settings › General (desktop/tablet), wires search, and hides it on phone", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      await preloadSettings();
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Open Settings via Cmd+,
      await act(async () => {
        fireEvent.keyDown(window, { key: ",", ...primaryModifier() });
      });

      await vi.dynamicImportSettled();
      const splitBtn = await screen.findByRole("button", { name: "智能分屏" }, { timeout: 5_000 });

      const row = document.querySelector<HTMLElement>('[data-setting="set.general.openMode"]');
      expect(row).toBeTruthy();
      const tabBtn = screen.getByRole("button", { name: "当前窗格" });
      expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
      expect(tabBtn.getAttribute("aria-pressed")).toBe("false");

      // Toggle to Current pane
      fireEvent.click(tabBtn);
      expect(tabBtn.getAttribute("aria-pressed")).toBe("true");
      expect(splitBtn.getAttribute("aria-pressed")).toBe("false");
      expect(row?.textContent).toContain("始终在当前窗格新增标签页");

      // Search Settings for "工作台打开" -> matches set.general.openMode
      const searchInput = document.querySelector<HTMLInputElement>(".set-nav .set-search input");
      expect(searchInput).toBeTruthy();
      if (!searchInput) throw new Error("expected settings search input");
      fireEvent.change(searchInput, { target: { value: "工作台打开" } });
      const hits = [...document.querySelectorAll<HTMLButtonElement>(".set-main .set-row.hit")];
      const match = hits.find((btn) => btn.textContent?.includes("工作台打开与跳转"));
      expect(match).toBeTruthy();

      // Clicking the search hit jumps back to the setting row
      if (!match) throw new Error("expected openMode search hit");
      fireEvent.click(match);
      expect(await screen.findByRole("button", { name: "智能分屏" })).toBeTruthy();

      // Verify Tablet (820×1180) still exposes the setting
      await act(async () => {
        setViewport(820, 1180);
      });
      await waitFor(() => {
        expect(document.querySelector('[data-setting="set.general.openMode"]')).toBeTruthy();
      });

      // Resize to Phone (390×844) -> hides split setting
      await act(async () => {
        setViewport(390, 844);
      });
      await waitFor(() => {
        expect(document.querySelector('[data-setting="set.general.openMode"]')).toBeNull();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("opens files from the Workbench right sidebar in a split pane by default, and in the same pane when set to 'tab'", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(document.querySelectorAll(".stage .pane").length).toBe(1));

      // Open right sidebar Files panel
      fireEvent.click(screen.getByRole("button", { name: "右侧栏" }));
      await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());

      // Default openMode='split': clicking README.md splits into 2 panes
      fireEvent.click(screen.getByText("README.md"));
      await waitFor(() => expect(document.querySelectorAll(".stage .pane").length).toBe(2));

      // Switch setting to 'tab' and close the split pane, then open another file -> stays single-pane
      await act(async () => {
        fireEvent.keyDown(window, { key: ",", ...primaryModifier() });
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "当前窗格" })).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "当前窗格" }));
      fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));

      // The pane's close button must remove its tabs, not move them into the other pane.
      const filePane = screen.getByRole("tab", { name: /README\.md/ }).closest<HTMLElement>(".pane")!;
      fireEvent.click(within(filePane).getByRole("button", { name: "关闭窗组" }));
      await waitFor(() => expect(document.querySelectorAll(".stage .pane").length).toBe(1));
      expect(screen.queryByRole("tab", { name: /README\.md/ })).toBeNull();

      // Click README.md again while openMode='tab' -> remains 1 pane
      fireEvent.click(screen.getByText("README.md"));
      await waitFor(() => {
        const tabs = [...document.querySelectorAll<HTMLElement>('.stage .tab[aria-selected="true"]')];
        expect(tabs.some((t) => t.dataset.key?.endsWith("README.md"))).toBe(true);
      });
      expect(document.querySelectorAll(".stage .pane").length).toBe(1);
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("keeps newTerminal and newBrowser in the focused split pane (while still smart-splitting from a single pane)", async () => {
    const { api, client } = makeTestApi("ws-1");
    try {
      // Single pane: smart-split opens newTerminal beside agent:a1
      api.openTab("agent:a1", { dest: "workbench" });
      api.actions.newTerminal("ws-1");
      const singleSplit = panes(api.group().root);
      expect(singleSplit).toHaveLength(2);
      expect(singleSplit[0]?.tabs).toEqual(["agent:a1"]);
      expect(singleSplit[1]?.tabs[0]).toMatch(/^term:/);

      // Two primary panes without keepEmpty: focusing pane 2 and creating Terminal or Browser stays in pane 2
      api.openTab("agent:a2", { dest: "workbench", split: "right", paneId: "p1" });
      // Close the extra terminal pane so we have cleanly [agent:a1] | [agent:a2] (no keepEmpty)
      const allNow = panes(api.group().root);
      const termPane = allNow.find((p) => p.tabs.some((k) => k.startsWith("term:")));
      if (termPane) api.closeGroup(termPane.id);
      const twoPrimary = panes(api.group().root);
      expect(twoPrimary).toHaveLength(2);
      const [left, right] = twoPrimary;
      expect(left?.tabs).toEqual(["agent:a1"]);
      expect(right?.tabs).toEqual(["agent:a2"]);
      if (!left || !right) throw new Error("expected two panes");

      // Focus right pane (agent:a2) and create a terminal -> must open in right pane, never clobbering left pane
      api.updateGroup((g) => focusPane(g, right.id));
      api.actions.newTerminal("ws-1");
      const afterTerm = panes(api.group().root);
      expect(afterTerm).toHaveLength(2);
      expect(afterTerm[0]?.tabs).toEqual(["agent:a1"]);
      expect(afterTerm[1]?.tabs[afterTerm[1].act]).toMatch(/^term:/);
      expect(api.group().focus).toBe(right.id);

      // Refocus agent:a2 in right pane and create a browser -> must also land in right pane
      api.openTab("agent:a2", { dest: "workbench", paneId: right.id });
      api.actions.newBrowser("ws-1");
      await waitFor(() => {
        const afterBrowser = panes(api.group().root);
        expect(afterBrowser[0]?.tabs).toEqual(["agent:a1"]);
        expect(afterBrowser[1]?.tabs[afterBrowser[1].act]).toMatch(/^browser:/);
        expect(api.group().focus).toBe(right.id);
      });

      // Left pane has auxiliary file, right pane (focused) has agent:a2 -> newTerminal still stays in focused right pane
      api.openTab("file:ws-1:README.md", { dest: "workbench", paneId: left.id });
      api.openTab("agent:a2", { dest: "workbench", paneId: right.id });
      expect(api.group().focus).toBe(right.id);
      api.actions.newTerminal("ws-1");
      const afterAuxLeft = panes(api.group().root);
      expect(afterAuxLeft[0]?.tabs).toEqual(["agent:a1", "file:ws-1:README.md"]);
      expect(afterAuxLeft[1]?.tabs[afterAuxLeft[1].act]).toMatch(/^term:/);
      expect(api.group().focus).toBe(right.id);
    } finally {
      client.dispose();
    }
  });

  it("never jumps to or clones another split pane's New Agent draft when creating a New Agent in the focused pane", () => {
    const firstDraft = draftKey("ws-1");
    const { api, client } = makeTestApi("ws-1", [firstDraft]);
    try {
      // Split right without keepEmpty -> left has firstDraft, right (focused) has agent:a2
      api.openTab("agent:a2", { dest: "workbench", split: "right", paneId: "p1" });
      const [left, right] = panes(api.group().root);
      if (!left || !right) throw new Error("expected two panes");
      expect(api.group().focus).toBe(right.id);

      // Creating a New Agent while focused on right pane must create a fresh draft in right pane, not jump to left
      api.actions.newAgent("ws-1");
      const afterRightNew = panes(api.group().root);
      expect(api.group().focus).toBe(right.id);
      expect(afterRightNew[0]?.tabs).toEqual([firstDraft]);
      const rightDraft = afterRightNew[1]?.tabs[afterRightNew[1].act];
      expect(rightDraft).toMatch(/^new:ws-1:/);
      expect(rightDraft).not.toBe(firstDraft);

      // Switching back to agent:a2 in right pane then clicking newAgent again reuses right pane's own draft
      api.openTab("agent:a2", { dest: "workbench", paneId: right.id });
      api.actions.newAgent("ws-1");
      expect(api.group().focus).toBe(right.id);
      expect(api.activeKey()).toBe(rightDraft);

      // Manual empty split (keepEmpty) beside a pane holding a draft must also get a distinct draft key
      api.closeGroup(right.id);
      api.splitPane("right", "p1");
      const emptyRight = api.group().focus;
      api.actions.newAgent("ws-1", { paneId: emptyRight });
      const afterEmptyNew = panes(api.group().root);
      expect(api.group().focus).toBe(emptyRight);
      expect(afterEmptyNew[0]?.tabs).toEqual([firstDraft]);
      expect(afterEmptyNew[1]?.tabs).toHaveLength(1);
      expect(afterEmptyNew[1]?.tabs[0]).toMatch(/^new:ws-1:/);
      expect(afterEmptyNew[1]?.tabs[0]).not.toBe(firstDraft);
    } finally {
      client.dispose();
    }
  });

  it("does not clobber another primary Agent pane when openBeside is triggered externally with two primary panes", () => {
    const { api, client } = makeTestApi("ws-1", ["agent:a1"]);
    try {
      api.openTab("agent:a2", { dest: "workbench", split: "right", paneId: "p1" });
      const [left, right] = panes(api.group().root);
      if (!left || !right) throw new Error("expected two panes");
      expect(api.group().focus).toBe(right.id);

      // External `beside: true` when both panes hold primary Agents opens in the focused pane instead of overwriting left
      api.openTab("file:ws-1:src/a.ts", { dest: "workbench", beside: true });
      const afterFile = panes(api.group().root);
      expect(afterFile).toHaveLength(2);
      expect(afterFile[0]?.tabs).toEqual(["agent:a1"]);
      expect(afterFile[1]?.tabs).toEqual(["agent:a2", "file:ws-1:src/a.ts"]);
      expect(api.group().focus).toBe(right.id);
    } finally {
      client.dispose();
    }
  });

  it("targets the exact pane whose '+' new-tab menu is clicked in a multi-pane split and syncs focus from embedded iframes", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Open an Agent in pane 1, then open a second Agent in a non-keepEmpty right split
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const leftTab = await screen.findByRole("tab", { name: /完善仓库 Wiki 工作台/ });
      const leftPane = leftTab.closest<HTMLElement>(".pane")!;
      fireEvent.contextMenu(leftTab);
      fireEvent.click(await screen.findByRole("menuitem", { name: "分屏与排列" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "在右侧打开此标签" }));

      const splitPanes = [...document.querySelectorAll<HTMLElement>(".stage .pane")];
      expect(splitPanes).toHaveLength(2);
      const [p1, p2] = splitPanes;
      if (!p1 || !p2) throw new Error("expected two panes");
      expect(p1).toBe(leftPane);
      expect(p2.dataset.focus).toBe("true");

      // Click '+' on pane 2 -> 新建终端 must appear inside pane 2 (not bounce to pane 1)
      fireEvent.click(within(p2).getByRole("button", { name: "新建标签" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /新建终端/ }));
      await waitFor(() => {
        expect(p2.querySelector('.tab[aria-selected="true"][data-key^="term:"]')).toBeTruthy();
      });
      expect(p1.querySelector('.tab[data-key^="term:"]')).toBeNull();

      // Click '+' on pane 1 (while pane 2 was focused) -> 浏览器 must open inside pane 1 (not pane 2)
      fireEvent.click(within(p1).getByRole("button", { name: "新建标签" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /浏览器/ }));
      await waitFor(() => {
        expect(p1.querySelector('.tab[aria-selected="true"][data-key^="browser:"]')).toBeTruthy();
        expect(p1.dataset.focus).toBe("true");
      });
      expect(p2.querySelector('.tab[data-key^="browser:"]')).toBeNull();

      // Clicking inside an embedded webview inside pane 2 syncs pane focus to pane 2 on window blur
      const embedded = document.createElement("webview");
      embedded.tabIndex = 0;
      p2.querySelector(".pane-body")?.appendChild(embedded);
      embedded.focus();
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      await waitFor(() => {
        expect(p2.dataset.focus).toBe("true");
        expect(p1.dataset.focus).toBe("false");
      });
      embedded.remove();
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("smart-splits Context Inspector horizontally at 1280x800 with both sidebars docked, reuses empty manual splits, and never covers its own Agent across 2 primary panes", () => {
    // 1. 1280x800 with both Left (296) + Right (316) + Rail (54) => stageW = 614px (>= 604px threshold)
    setViewport(1280, 800);
    const { api, ui, client } = makeTestApi("ws-1", ["agent:a1"]);
    try {
      ui.getState().set(() => ({ left: true, right: true, sbw: 296, rbw: 316 }));
      api.openTab("context:a1", { dest: "workbench", beside: { paneId: "p1" } });
      const dualDockRoot = api.group().root;
      const dualDockSplit = panes(dualDockRoot);
      expect(dualDockSplit).toHaveLength(2);
      expect(dualDockRoot.kind).toBe("split");
      if (dualDockRoot.kind === "split") {
        expect(dualDockRoot.dir).toBe("row");
      }
      expect(dualDockSplit[0]?.tabs).toEqual(["agent:a1"]);
      expect(dualDockSplit[1]?.tabs).toEqual(["context:a1"]);

      // 2. Manual empty split (keepEmpty on both panes) -> explicit beside from left lands in empty right pane
      api.closeGroup(dualDockSplit[1]!.id);
      api.splitPane("right", "p1");
      api.updateGroup((g) => focusPane(g, "p1"));
      api.openTab("context:a1", { dest: "workbench", beside: { paneId: "p1" } });
      const manualSplitPanes = panes(api.group().root);
      expect(manualSplitPanes).toHaveLength(2);
      expect(manualSplitPanes[0]?.tabs).toEqual(["agent:a1"]);
      expect(manualSplitPanes[1]?.tabs).toEqual(["context:a1"]);

      // 3. Two primary panes [agent:a1 | agent:a2] at 1440x900 -> explicit inspect from agent:a2 never covers agent:a2
      setViewport(1440, 900);
      ui.getState().set(() => ({ left: false, right: false }));
      api.closeGroup(manualSplitPanes[1]!.id);
      api.openTab("agent:a2", { dest: "workbench", split: "right", paneId: "p1" });
      const [, rightPane] = panes(api.group().root);
      if (!rightPane) throw new Error("expected right pane");
      api.openTab("context:a2", { dest: "workbench", beside: { paneId: rightPane.id } });
      const afterInspect = panes(api.group().root);
      expect(afterInspect.some((p) => p.tabs[p.act] === "agent:a2")).toBe(true);
      expect(afterInspect.some((p) => p.tabs[p.act] === "context:a2")).toBe(true);
    } finally {
      client.dispose();
    }
  });
});
