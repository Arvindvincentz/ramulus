import { createHostStore } from "@ramulus/client";
import type { Agent, ExecutorInfo } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient, FIXTURE_SHOWCASE_AGENT } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { formatChordText, isMacPlatform } from "../state/shortcuts.ts";
import { Workbench } from "../Workbench.tsx";
import { agentMenuItems } from "./actions.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function sampleRunningAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "a-running",
    workspaceId: "w-main",
    title: "运行中的任务",
    executor: "codex",
    model: "gpt-5-codex",
    effort: "medium",
    permissionMode: "ask",
    parentId: null,
    forkOf: null,
    profile: null,
    suite: null,
    coordinationId: null,
    assignmentId: null,
    state: "running",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: { executor: "codex", nativeId: "thread-1" },
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function sampleExecutor(): ExecutorInfo {
  return {
    id: "codex",
    name: "Codex",
    kind: "external",
    protocol: "codex",
    readiness: {
      status: "ready",
      version: "1.0.0",
      binary: "/usr/local/bin/codex",
      message: null,
      loginCommand: null,
      models: [],
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: true,
      cancel: true,
      steer: true,
      resume: true,
      fork: true,
      forkFromTurn: true,
      modelCatalog: true,
      compact: true,
      review: true,
      imageInput: true,
    },
  };
}

describe("Agent archive UX across Mobile H5, tabs, and conversation window", () => {
  it("enables Archive on running agents with auto-stop subline, hides Stop when idle, and promotes high-value context/ID actions outside Export & copy", () => {
    const i18n = createI18n("zh-CN");
    const running = sampleRunningAgent();
    const idle: Agent = { ...running, id: "a-idle", state: "idle" };
    const fakeApi = {
      t: i18n.t,
      host: {
        getState: () => ({
          agents: [running, idle],
          workspaces: [],
          runs: [],
          schedules: [],
          executors: [sampleExecutor()],
          assignments: [],
        }),
      },
      ui: { getState: () => ({ prefs: { sidebarOrder: { agents: {} } } }) },
      overlays: { toast: vi.fn(), menu: vi.fn() },
    } as unknown as Parameters<typeof agentMenuItems>[0];

    const runningItems = agentMenuItems(fakeApi, running);
    const stopIdx = runningItems.findIndex((it) => it.label === i18n.t("agent.stop"));
    const archiveIdx = runningItems.findIndex((it) => it.label === i18n.t("agent.archive"));
    const exportChat = runningItems.find((it) => it.label === i18n.t("chat.export"));
    expect(stopIdx).toBeGreaterThan(-1);
    expect(archiveIdx).toBeGreaterThan(stopIdx);
    expect(runningItems[archiveIdx]?.disabled).toBeFalsy();
    expect(runningItems[archiveIdx]?.sub).toBe(i18n.t("agent.archiveSubActive"));
    // Inspect full context and Copy Context live on the outer menu; Export chat holds only the 4 export formats,
    // while developer IDs & links converge into topbar/inspector.
    expect(runningItems.some((it) => it.label === i18n.t("context.inspectAction"))).toBe(true);
    expect(runningItems.some((it) => it.label === i18n.t("agent.copyContext"))).toBe(true);
    expect(runningItems.some((it) => it.label === i18n.t("agent.copyAgentId"))).toBe(false);
    expect(runningItems.some((it) => it.label === i18n.t("agent.copyNativeSessionId"))).toBe(false);
    const exportSub = typeof exportChat?.submenu === "function" ? exportChat.submenu() : exportChat?.submenu;
    expect(exportSub?.some((it) => it.label === i18n.t("agent.copyNativeSessionId"))).toBe(false);
    expect(exportSub?.some((it) => it.label === i18n.t("agent.copyAgentId"))).toBe(false);
    expect(exportSub?.some((it) => it.label === i18n.t("context.inspectAction"))).toBe(false);
    expect(exportSub?.some((it) => it.label === i18n.t("agent.copyContext"))).toBe(false);
    const inspectorItems = agentMenuItems(fakeApi, running, { surface: "inspector" });
    const idLinkMenu = inspectorItems.find((it) => it.label === i18n.t("agent.menu.copyIdLink"));
    const idLinkSub = typeof idLinkMenu?.submenu === "function" ? idLinkMenu.submenu() : idLinkMenu?.submenu;
    expect(idLinkSub?.some((it) => it.label === i18n.t("agent.copyAgentId"))).toBe(true);
    expect(idLinkSub?.some((it) => it.label === i18n.t("agent.copyNativeSessionId"))).toBe(true);

    // Idle agents omit Stop and verbose idle archive subline.
    const idleItems = agentMenuItems(fakeApi, idle);
    expect(idleItems.some((it) => it.label === i18n.t("agent.stop"))).toBe(false);
    const idleArchive = idleItems.find((it) => it.label === i18n.t("agent.archive"));
    expect(idleArchive?.sub).toBeUndefined();
  });

  it("exposes Archive via Mobile Hub card menu, Mobile Detail actions/long-press, Mobile tabs sheet, and auto-stops running agents", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
    window.dispatchEvent(new Event("resize"));

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(document.querySelectorAll(".mob-agent-card").length).toBeGreaterThan(0));

      // 1. Mobile Workbench Hub keeps cards minimal (no inline archive button clutter), exposing Archive via card context menu / swipe tray
      expect(document.querySelector('.mob-agent-card [data-act="agent-archive"]')).toBeNull();
      const firstCardMain = document.querySelector<HTMLButtonElement>(".mob-agent-card .mob-agent-main");
      expect(firstCardMain).not.toBeNull();
      if (firstCardMain) fireEvent.contextMenu(firstCardMain);
      await waitFor(() => {
        const archiveMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes("归档"),
        );
        expect(archiveMenuItem).toBeTruthy();
        expect(archiveMenuItem?.getAttribute("aria-disabled")).toBeNull();
      });
      const hubScrim = document.querySelector<HTMLElement>(".pop-rsheet-host .rsheet-scrim");
      expect(hubScrim).not.toBeNull();
      if (hubScrim) fireEvent.click(hubScrim);
      await waitFor(() => expect(document.querySelector('[role="menuitem"]')).toBeNull());

      // 2. Open the running showcase Agent into Mobile Detail view
      const showcaseAgent = store.getState().agents.find((a) => a.id === FIXTURE_SHOWCASE_AGENT);
      expect(showcaseAgent?.state).toBe("running");
      const showcaseCardMain = [...document.querySelectorAll<HTMLButtonElement>(".mob-agent-main")].find((btn) =>
        btn.textContent?.includes(showcaseAgent?.title ?? ""),
      );
      expect(showcaseCardMain).toBeTruthy();
      if (showcaseCardMain) fireEvent.click(showcaseCardMain);

      // 3. Mobile Detail topbar stays minimal (Archive lives inside the "..." action menu and title long-press)
      await waitFor(() => expect(document.querySelector('.mob-top[data-mode="detail"]')).not.toBeNull());
      expect(document.querySelector('.mob-top[data-mode="detail"] [data-act="agent-archive"]')).toBeNull();
      const detailMoreBtn = document.querySelector<HTMLButtonElement>(
        '.mob-top[data-mode="detail"] .mob-top-actions [aria-haspopup="menu"]',
      );
      expect(detailMoreBtn).not.toBeNull();
      if (detailMoreBtn) fireEvent.click(detailMoreBtn);
      await waitFor(() => {
        const archiveMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes("归档"),
        );
        expect(archiveMenuItem).toBeTruthy();
        expect(archiveMenuItem?.getAttribute("aria-disabled")).toBeNull();
      });
      const moreScrim = document.querySelector<HTMLElement>(".pop-rsheet-host .rsheet-scrim");
      expect(moreScrim).not.toBeNull();
      if (moreScrim) fireEvent.click(moreScrim);
      await waitFor(() => expect(document.querySelector('[role="menuitem"]')).toBeNull());

      // 4. Context menu / long-press on MobileDetailTitle opens the tab action sheet containing Archive
      const titleBtn = document.querySelector<HTMLButtonElement>(".mob-title-btn");
      expect(titleBtn).not.toBeNull();
      if (titleBtn) fireEvent.contextMenu(titleBtn);
      await waitFor(() => {
        const archiveMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes("归档"),
        );
        expect(archiveMenuItem).toBeTruthy();
        expect(archiveMenuItem?.getAttribute("aria-disabled")).toBeNull();
      });

      // Dismiss overlay before opening MobileTabsSheet
      const scrim = document.querySelector<HTMLElement>(".pop-rsheet-host .rsheet-scrim");
      expect(scrim).not.toBeNull();
      if (scrim) fireEvent.click(scrim);
      await waitFor(() => expect(document.querySelector('[role="menuitem"]')).toBeNull());

      // 5. Clicking MobileDetailTitle opens MobileTabsSheet with direct Archive button and context menu Archive
      if (titleBtn) fireEvent.click(titleBtn);
      await waitFor(() => expect(document.querySelector(".mob-tabs-list")).not.toBeNull());
      const curTabArchiveBtn = document.querySelector<HTMLButtonElement>(
        '.mob-tab-row.is-cur [data-act="tab-archive"]',
      );
      expect(curTabArchiveBtn).not.toBeNull();

      // Click the current tab's Archive button on the running showcase agent -> auto-stops and archives it!
      if (curTabArchiveBtn) fireEvent.click(curTabArchiveBtn);
      await waitFor(() => {
        const updated = store.getState().agents.find((a) => a.id === FIXTURE_SHOWCASE_AGENT);
        expect(updated?.archived).toBe(true);
        expect(updated?.state).toBe("interrupted");
      });
    } finally {
      store.stop();
      client.dispose();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("exposes Archive in the conversation controls and archives the selected tab by shortcut", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 900 });
    window.dispatchEvent(new Event("resize"));

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const command = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(document.querySelector(".conv")).not.toBeNull());

      // Topbar has one-click Archive button inside the Agent window
      const topArchive = document.querySelector<HTMLButtonElement>('[data-act="agent-archive"]');
      expect(topArchive).not.toBeNull();

      // Right-clicking inside the Conversation window shows Archive with its shortcut
      const conv = document.querySelector<HTMLDivElement>(".conv");
      expect(conv).not.toBeNull();
      if (conv) fireEvent.contextMenu(conv);

      const mac = isMacPlatform();
      await waitFor(() => {
        const archiveMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes("归档"),
        );
        expect(archiveMenuItem).toBeTruthy();
        expect(archiveMenuItem?.getAttribute("aria-disabled")).toBeNull();
        expect(archiveMenuItem?.querySelector(".kbd-sr")?.textContent).toBe(formatChordText("⌥⌘A", mac));
      });

      const pressArchive = ({ repeat = false, altGraph = false } = {}) => {
        const event = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "a",
          code: "KeyA",
          altKey: true,
          metaKey: mac,
          ctrlKey: !mac,
          repeat,
        });
        // Happy DOM reports ordinary Alt as AltGraph, unlike this chord in Chromium.
        vi.spyOn(event, "getModifierState").mockImplementation((key) => key === "AltGraph" && altGraph);
        fireEvent(document.body, event);
      };
      const key = document
        .querySelector('[role="tab"][aria-selected="true"][data-key^="agent:"]')
        ?.getAttribute("data-key");
      const agentId = key?.slice("agent:".length);
      expect(agentId).toBeTruthy();

      pressArchive();
      fireEvent.keyDown(document.body, { key: "Escape" });
      await waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
      pressArchive({ repeat: true });
      if (!mac) pressArchive({ altGraph: true });
      expect(command.mock.calls.filter(([type]) => type === "agent.archive")).toHaveLength(0);

      pressArchive();
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === agentId)?.archived).toBe(true));
      expect(command.mock.calls.filter(([type]) => type === "agent.archive").map(([, payload]) => payload)).toEqual([
        { agentId, archived: true },
      ]);
    } finally {
      store.stop();
      client.dispose();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
      window.dispatchEvent(new Event("resize"));
    }
  });
});
