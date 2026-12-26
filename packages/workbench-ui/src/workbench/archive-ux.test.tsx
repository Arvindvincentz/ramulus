import { createHostStore } from "@ramulus/client";
import type { Agent, ExecutorInfo } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient, FIXTURE_SHOWCASE_AGENT } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { selectWorktrees } from "../shell/navigation.test-support.ts";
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
      platform: webPlatform(),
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
    expect(runningItems.some((item) => item.label === i18n.t("window.open"))).toBe(false);
    const archiveIdx = runningItems.findIndex((it) => it.label === i18n.t("agent.archive"));
    const exportChat = runningItems.find((it) => it.label === i18n.t("agent.menu.exportCopy"));
    expect(runningItems.some((it) => it.label === i18n.t("agent.stop"))).toBe(false);
    expect(archiveIdx).toBeGreaterThan(-1);
    for (const surface of ["sidebar", "hub", "tab", "topbar"] as const) {
      const items = agentMenuItems(fakeApi, running, { surface });
      expect(items.filter((item) => item.icon === "archive")).toHaveLength(1);
      expect(items.findIndex((item) => item.icon === "archive")).toBeLessThan(items.findIndex((item) => item.preview));
    }
    expect(runningItems[archiveIdx]?.disabled).toBeFalsy();
    expect(runningItems[archiveIdx]?.sub).toBe(i18n.t("agent.archiveSubActive"));
    // Identity actions stay directly available while work is running.
    expect(runningItems.some((it) => it.label === i18n.t("context.inspectAction"))).toBe(true);
    expect(runningItems.some((it) => it.label === i18n.t("agent.copyContext"))).toBe(true);
    expect(runningItems.some((it) => it.label === i18n.t("agent.copyAgentId"))).toBe(true);
    expect(runningItems.some((it) => it.label === i18n.t("sessions.copyUri"))).toBe(true);
    expect(runningItems.some((it) => it.label === i18n.t("agent.copyNativeSessionId"))).toBe(false);
    const exportSub = typeof exportChat?.submenu === "function" ? exportChat.submenu() : exportChat?.submenu;
    expect(exportSub?.find((it) => it.label === i18n.t("agent.copyNativeSessionId"))?.preview).toBe("thread-1");
    expect(exportSub?.some((it) => it.label === i18n.t("agent.copyAgentId"))).toBe(false);
    expect(exportSub?.some((it) => it.label === i18n.t("context.inspectAction"))).toBe(false);
    expect(exportSub?.some((it) => it.label === i18n.t("agent.copyContext"))).toBe(false);
    const inspectorItems = agentMenuItems(fakeApi, running, { surface: "inspector" });
    for (const key of ["agent.copyAgentId", "agent.copyNativeSessionId", "sessions.copyUri"] as const) {
      expect(inspectorItems.find((it) => it.label === i18n.t(key))?.run).toBeDefined();
    }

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

      await selectWorktrees();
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

      // 2. Check the same Agent in Threads, which offers one-tap Archive in the detail header.
      fireEvent.click(screen.getByRole("button", { name: "工作台视图 · 工作树" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /^对话/ }));
      await screen.findByRole("button", { name: "工作台视图 · 对话" });
      const showcaseAgent = store.getState().agents.find((a) => a.id === FIXTURE_SHOWCASE_AGENT);
      expect(showcaseAgent?.state).toBe("running");
      const showcaseCardMain = [...document.querySelectorAll<HTMLButtonElement>(".mob-agent-main")].find((btn) =>
        btn.textContent?.includes(showcaseAgent?.title ?? ""),
      );
      expect(showcaseCardMain).toBeTruthy();
      if (showcaseCardMain) fireEvent.click(showcaseCardMain);

      // 3. Threads puts Archive next to More and keeps it in both accessible menus.
      await waitFor(() => expect(document.querySelector('.mob-top[data-mode="detail"]')).not.toBeNull());
      const quickArchive = document.querySelector('.mob-top[data-mode="detail"] [data-act="agent-archive"]');
      expect(quickArchive?.getAttribute("aria-label")).toBe("归档");
      expect(quickArchive?.getAttribute("data-tip")).toContain("会先停止");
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
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(document.querySelector(".conv")).not.toBeNull());

      // Topbar has one-click Archive button inside the Agent window
      const topArchive = document.querySelector<HTMLButtonElement>('[data-act="agent-archive"]');
      expect(topArchive?.dataset.kbd).toBe("⇧⌘X");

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
        expect(archiveMenuItem?.querySelector(".kbd-sr")?.textContent).toBe(formatChordText("⇧⌘X", mac));
      });

      const pressArchive = ({ repeat = false, composing = false, altGraph = false } = {}) => {
        const event = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "X",
          code: "KeyX",
          shiftKey: true,
          isComposing: composing,
          metaKey: mac,
          ctrlKey: !mac,
          repeat,
        });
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
      pressArchive({ composing: true });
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
