import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { createShellApi } from "../shell/api.ts";
import { selectWorktrees } from "../shell/navigation.test-support.ts";
import type { DestDef } from "../shell/types.ts";
import { createGroup, panes } from "../state/layout.ts";
import { createUiStore } from "../state/ui-store.ts";
import type { Overlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions, switchWorkspace } from "./actions.tsx";
import { workbenchDest } from "./index.tsx";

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

function makeMultiWorkspaceApi() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(client, { reconnectDelayMs: 50 });
  const ui = createUiStore(null);
  const i18n = createI18n("en");
  const singleDest = (id: DestDef["id"]): DestDef => ({
    id,
    label: "rail.workbench",
    icon: "panels",
    Crumb: () => null,
    Single: () => null,
  });
  const dests: Record<DestDef["id"], DestDef> = {
    workbench: workbenchDest(),
    computer: singleDest("computer"),
    companion: singleDest("companion"),
    history: singleDest("history"),
    plans: singleDest("plans"),
    spec: singleDest("spec"),
    library: singleDest("library"),
  };
  const api = createShellApi({
    ui,
    host,
    overlays: stubOverlays(),
    platform: webPlatform(),
    dests,
    t: (k, v) => translate(i18n, k, v),
    actions: createWorkbenchActions,
  });
  return { api, ui, host, client };
}

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

describe("workspace switching reliability and performance", () => {
  it("switches repeatedly into a workspace whose saved group holds an empty New Agent draft (and across destinations)", async () => {
    setViewport(1440, 900);
    const { api, ui, host, client } = makeMultiWorkspaceApi();
    try {
      host.start();
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      const mainAgent = host.getState().agents.find((a) => a.workspaceId === "w-main" && !a.archived && !a.parentId)!;
      expect(mainAgent).toBeTruthy();

      ui.getState().set(() => ({
        ws: "w-main",
        dest: "workbench",
        onboarded: true,
        groups: { "workbench@w-main": createGroup([`agent:${mainAgent.id}`]) },
      }));

      // 1st visit to an empty workspace seeds a blank `new:w-empty:...` draft tab.
      api.actions.newAgent("w-empty");
      expect(ui.getState().ws).toBe("w-empty");
      const firstDraftKey = api.activeKey();
      expect(firstDraftKey).toMatch(/^new:w-empty:/);

      // Switch back to w-main; `workbench@w-empty` stays persisted with that empty draft active.
      api.openTab(`agent:${mainAgent.id}`, { dest: "workbench" });
      expect(ui.getState().ws).toBe("w-main");

      // 2nd and 3rd clicks into w-empty MUST actually switch back and reuse the same draft key.
      api.actions.newAgent("w-empty");
      expect(ui.getState().dest).toBe("workbench");
      expect(ui.getState().ws).toBe("w-empty");
      expect(api.activeKey()).toBe(firstDraftKey);
      expect(panes(api.group().root)[0]?.tabs).toEqual([firstDraftKey]);

      // Switching from another destination (Plans) back to w-empty must also switch dest & focus the draft.
      api.go("plans");
      expect(ui.getState().dest).toBe("plans");
      api.actions.newAgent("w-empty");
      expect(ui.getState().dest).toBe("workbench");
      expect(ui.getState().ws).toBe("w-empty");
      expect(api.activeKey()).toBe(firstDraftKey);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("scopes Agent shortcuts to the workspace and leaves unsent and stashed prompts alone", async () => {
    const { api, ui, host, client } = makeMultiWorkspaceApi();
    try {
      host.start();
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      const codex = host.getState().executors.find((e) => e.id === "codex")!;
      host.executorsForWorkspace = (id) => (id === "w-main" ? [{ ...codex, id: "remote~codex" }] : []);
      const toast = vi.spyOn(api.overlays, "toast");
      const stash = { text: "restore later", materials: [], savedAt: Date.now() };
      ui.getState().set(() => ({
        ws: "w-main",
        dest: "workbench",
        onboarded: true,
        newDraftStash: { "w-main": stash },
      }));
      api.actions.newAgent(undefined, { executor: "codex" });
      const first = api.activeKey()!;
      expect(ui.getState().comp[first]).toMatchObject({
        workspaceId: "w-main",
        executor: "remote~codex",
        executorTouched: true,
      });
      expect(ui.getState().drafts[first]).toBeUndefined();
      ui.getState().set((s) => ({ drafts: { ...s.drafts, [first]: "still editing" } }));
      api.actions.newAgent(undefined, { executor: "codex" });
      const next = api.activeKey();
      expect(next).not.toBe(first);
      expect(ui.getState().drafts[first]).toBe("still editing");
      expect(ui.getState().newDraftStash["w-main"]).toBe(stash);
      api.actions.newAgent(undefined, { executor: "claude" });
      expect(api.activeKey()).toBe(next);
      expect(toast).toHaveBeenCalledWith(expect.stringContaining("Claude Code"), { kind: "err" });
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("escapes cross-workspace splits cleanly via switchWorkspace and primary openTab without no-op traps", async () => {
    setViewport(1440, 900);
    const { api, ui, host, client } = makeMultiWorkspaceApi();
    try {
      host.start();
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      const mainAgent = host.getState().agents.find((a) => a.workspaceId === "w-main" && !a.archived && !a.parentId)!;
      const sibAgent = host
        .getState()
        .agents.find((a) => a.workspaceId === "w-renderer" && !a.archived && !a.parentId)!;
      expect(mainAgent).toBeTruthy();
      expect(sibAgent).toBeTruthy();

      ui.getState().set(() => ({
        ws: "w-main",
        dest: "workbench",
        onboarded: true,
        groups: { "workbench@w-main": createGroup([`agent:${mainAgent.id}`]) },
      }));

      // Open sibling worktree agent via split (`beside: true`) inside w-main's window group.
      api.openTab(`agent:${sibAgent.id}`, { dest: "workbench", beside: true });
      expect(ui.getState().ws).toBe("w-main");
      expect(api.activeKey()).toBe(`agent:${sibAgent.id}`);

      // Explicit switchWorkspace back to w-main MUST refocus w-main's own tab even though ui.ws is already w-main.
      switchWorkspace(api, "w-main");
      expect(ui.getState().ws).toBe("w-main");
      expect(api.activeKey()).toBe(`agent:${mainAgent.id}`);

      // Re-focus sibling tab in w-main split, then primary openTab (no beside) MUST switch ui.ws to w-renderer.
      api.openTab(`agent:${sibAgent.id}`, { dest: "workbench", beside: true });
      expect(ui.getState().ws).toBe("w-main");
      api.openTab(`agent:${sibAgent.id}`, { dest: "workbench" });
      expect(ui.getState().ws).toBe("w-renderer");
      expect(api.activeKey()).toBe(`agent:${sibAgent.id}`);

      // Manual empty split pane focused in w-renderer must not trap switchWorkspace(w-main).
      api.splitPane("right");
      expect(panes(api.group().root)).toHaveLength(2);
      switchWorkspace(api, "w-main");
      expect(ui.getState().ws).toBe("w-main");
      expect(api.activeKey()).toBe(`agent:${mainAgent.id}`);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("follows the conversation tree in Files without moving the Agent or leaking a manual preview to another tab", async () => {
    setViewport(1440, 900);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const files = vi.spyOn(client, "listFiles");
    try {
      render(
        <StrictMode>
          <Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />
        </StrictMode>,
      );
      await selectWorktrees();
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });
      fireEvent.click(document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!);
      const right = document.getElementById("right-sidebar")!;
      const title = () => right.querySelector(".rctx-top b")?.textContent;
      const select = (id: string) =>
        fireEvent.click(document.querySelector<HTMLElement>(`#destination-sidebar .row.agent[data-node="a:${id}"]`)!);
      await waitFor(() => expect(right.querySelector(".fpanel")).toBeTruthy());
      const panel = right.querySelector(".fpanel");
      await waitFor(() => expect(files).toHaveBeenCalledTimes(1));
      select("a-theme");
      expect(title()).toBe("主检出");
      select("a-review");
      expect(title()).toBe("渲染器实验");
      expect(document.querySelector('[data-stage-active="true"]')?.getAttribute("data-stage-scope")).toBe(
        "workbench@w-main",
      );
      expect(store.getState().agents.find((a) => a.id === "a-review")?.workspaceId).toBe("w-main");
      select("a-sub2");
      expect(title()).toBe("渲染器实验");
      fireEvent.click(right.querySelector<HTMLButtonElement>(".rctx-wt-btn")!);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /主检出/ }));
      expect(title()).toBe("主检出");
      expect(right.querySelector(".rctx-wt-banner")).toBeTruthy();
      // Parent and child share both the runtime workspace and linked worktree.
      select("a-review");
      expect(title()).toBe("渲染器实验");
      expect(right.querySelector(".rctx-wt-banner")).toBeNull();
      select("a-sub2");
      expect(title()).toBe("渲染器实验");
      expect(right.querySelector(".fpanel")).toBe(panel);
      select("a-theme");
      expect(title()).toBe("主检出");
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("handles repeated sidebar clicks on an agent-created empty worktree, reuses right-sidebar panels in place, and avoids eager worktree telemetry storms", async () => {
    setViewport(1440, 900);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const wtSpy = vi.spyOn(client, "workspaceWorktrees");
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });

      // Simulate an Agent creating an empty child worktree in the same repo family.
      let emptyWtId = "";
      await act(async () => {
        const res = await store.command("worktree.create", {
          sourceWorkspaceId: "w-main",
          branch: "feat/agent-empty-wt",
          name: "agent-empty-wt",
          createBranch: true,
          baseRef: null,
          path: null,
          projectId: null,
          carryChanges: "none",
          runBootstrap: false,
          grantToCaller: false,
        });
        expect(res.status).toBe("accepted");
        emptyWtId = res.result?.workspaceId ?? "";
      });
      expect(emptyWtId).toBeTruthy();

      const sidebar = document.getElementById("destination-sidebar") as HTMLElement;
      const emptyWtRow = await waitFor(() => {
        const row = sidebar.querySelector<HTMLElement>(`.row.ws[data-node="w:${emptyWtId}"]`);
        if (!row) throw new Error("expected agent-created worktree row");
        return row;
      });
      const mainWsRow = sidebar.querySelector<HTMLElement>('.row.ws[data-node="w:w-main"]') as HTMLElement;
      const rendererWsRow = sidebar.querySelector<HTMLElement>('.row.ws[data-node="w:w-renderer"]') as HTMLElement;
      expect(mainWsRow).toBeTruthy();
      expect(rendererWsRow).toBeTruthy();

      // Open right sidebar so FilesPanel & ChangesPanel mount.
      fireEvent.click(document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!);
      const right = document.getElementById("right-sidebar") as HTMLElement;
      const filesPanelBefore = await waitFor(() => {
        const el = right.querySelector<HTMLElement>(".fpanel");
        if (!el) throw new Error("expected mounted FilesPanel");
        return el;
      });
      const filterInput = filesPanelBefore.querySelector<HTMLInputElement>(".fsearch input")!;
      fireEvent.change(filterInput, { target: { value: "stale-search" } });
      expect(filterInput.value).toBe("stale-search");

      const originalStage = document.querySelector<HTMLElement>('[data-stage-active="true"]')!;
      // 1st click on agent-created empty worktree -> switches to it and keeps FilesPanel mounted in place.
      fireEvent.click(emptyWtRow);
      await waitFor(() => {
        expect(document.querySelector('.crumb [data-act="crumb-ws"]')?.textContent).toContain("agent-empty-wt");
      });
      expect(right.querySelector(".fpanel")).toBe(filesPanelBefore);
      expect(filterInput.value).toBe("");
      expect(originalStage.hasAttribute("data-still")).toBe(true);
      const draftStage = document.querySelector<HTMLElement>('[data-stage-active="true"]')!;
      const tab = draftStage.querySelector(".tab")!;
      tab.dispatchEvent(new Event("animationstart", { bubbles: true }));

      // Clicking anywhere on an expandable workspace row body toggles expand/collapse without hijacking workspace focus.
      const mainLabel = mainWsRow.querySelector<HTMLElement>(".ws-two")!;
      expect(mainLabel).toBeTruthy();
      expect(mainWsRow.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(mainLabel);
      expect(mainWsRow.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('.crumb [data-act="crumb-ws"]')?.textContent).toContain("agent-empty-wt");
      fireEvent.click(mainLabel);
      expect(mainWsRow.getAttribute("aria-expanded")).toBe("true");

      // Clicking a child agent in w-main switches back to w-main and keeps FilesPanel mounted in place.
      const mainAgent = store.getState().agents.find((a) => a.workspaceId === "w-main" && !a.archived && !a.parentId)!;
      const mainAgentRow = sidebar.querySelector<HTMLElement>(`.row.agent[data-node="a:${mainAgent.id}"]`)!;
      expect(mainAgentRow).toBeTruthy();
      fireEvent.click(mainAgentRow);
      await waitFor(() => {
        expect(document.querySelector('.crumb [data-act="crumb-ws"]')?.textContent).toContain("主检出");
      });
      expect(right.querySelector(".fpanel")).toBe(filesPanelBefore);

      expect(originalStage.hasAttribute("data-still")).toBe(false);
      expect(draftStage.hasAttribute("data-still")).toBe(false);
      // 2nd click on agent-created empty worktree -> MUST switch back cleanly (previously a silent no-op!).
      fireEvent.click(emptyWtRow);
      await waitFor(() => {
        expect(document.querySelector('.crumb [data-act="crumb-ws"]')?.textContent).toContain("agent-empty-wt");
      });

      // Switch to sibling worktree via its child agent -> works cleanly and still reuses the exact same FilesPanel node.
      const rendererAgent = store
        .getState()
        .agents.find((a) => a.workspaceId === "w-renderer" && !a.archived && !a.parentId)!;
      const rendererAgentRow = sidebar.querySelector<HTMLElement>(`.row.agent[data-node="a:${rendererAgent.id}"]`)!;
      expect(rendererAgentRow).toBeTruthy();
      fireEvent.click(rendererAgentRow);
      await waitFor(() => {
        expect(document.querySelector('.crumb [data-act="crumb-ws"]')?.textContent).toContain("渲染器实验");
      });
      expect(right.querySelector(".fpanel")).toBe(filesPanelBefore);

      // Clicking either the row body or the trailing chevron on a workspace with children toggles without hijacking focus.
      const chev = rendererWsRow.querySelector<HTMLButtonElement>(".row-chev")!;
      expect(chev).toBeTruthy();
      expect(rendererWsRow.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(chev);
      expect(rendererWsRow.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(rendererWsRow);
      expect(rendererWsRow.getAttribute("aria-expanded")).toBe("true");

      // Switching workspaces MUST NOT eagerly trigger full-family `workspaceWorktrees` Git scans.
      expect(wtSpy).not.toHaveBeenCalled();

      // Hovering/opening the right-sidebar worktree menu primes telemetry on demand.
      const wtBtn = right.querySelector<HTMLButtonElement>(".rctx-wt-btn")!;
      expect(wtBtn).toBeTruthy();
      fireEvent.pointerEnter(wtBtn);
      await waitFor(() => expect(wtSpy).toHaveBeenCalledTimes(1));

      // Browsing a sibling worktree in the right inspector automatically resets when switching active workspaces.
      fireEvent.click(wtBtn);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /主检出/ }));
      await waitFor(() => expect(right.querySelector(".rctx-wt-banner")).toBeTruthy());
      fireEvent.click(emptyWtRow);
      await waitFor(() => {
        expect(document.querySelector('.crumb [data-act="crumb-ws"]')?.textContent).toContain("agent-empty-wt");
        expect(right.querySelector(".rctx-wt-banner")).toBeNull();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
