import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore } from "@ramulus/client";
import type { BrowserSession, TerminalInfo, Workspace } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { selectWorktrees } from "../shell/navigation.test-support.ts";
import { Workbench } from "../Workbench.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function mountWithOwnedSessionsAndWorktrees() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const closeTerminalSpy = vi.spyOn(client, "closeTerminal");
  const snap = await client.snapshot();
  const baseWs = snap.workspaces.find((w) => !w.archived && !w.worktree)!;
  const baseAgent = snap.agents.find((a) => a.workspaceId === baseWs.id && !a.archived && !a.parentId)!;
  const archivedAgent = {
    ...baseAgent,
    id: "a-archived-owner",
    title: "Archived Owner Agent",
    archived: true,
    updatedAt: baseAgent.updatedAt - 10,
  };
  const emptyWorktree: Workspace = {
    id: "w-empty-agent-wt",
    projectId: baseWs.projectId,
    hostId: baseWs.hostId,
    name: "wt/oauth-fix",
    path: `${baseWs.path}/.worktrees/oauth-fix`,
    branch: "wt/oauth-fix",
    primary: false,
    worktree: true,
    git: baseWs.git ?? {
      repoKey: "repo-test",
      gitCommonDir: `${baseWs.path}/.git`,
      primaryPath: baseWs.path,
      headCommit: "abc1234",
      detached: false,
    },
    originWorkspaceId: baseWs.id,
    createdByAgentId: baseAgent.id,
    baseRef: baseWs.branch ?? "main",
    role: null,
    unavailable: null,
    archived: false,
    createdAt: Date.now(),
  };

  const ownedTerm: TerminalInfo = {
    id: "term-owned-1",
    workspaceId: baseWs.id,
    title: "pnpm dev",
    ownerKind: "agent",
    agentId: baseAgent.id,
    running: true,
    exitCode: null,
    createdAt: Date.now(),
  };
  const manualTerm: TerminalInfo = {
    id: "term-manual-1",
    workspaceId: baseWs.id,
    title: "manual-zsh",
    ownerKind: "user",
    agentId: null,
    running: true,
    exitCode: null,
    createdAt: Date.now(),
  };
  const orphanedAgentTerm: TerminalInfo = {
    id: "term-orphan-1",
    workspaceId: baseWs.id,
    title: "legacy-watch",
    ownerKind: "agent",
    agentId: archivedAgent.id,
    running: true,
    exitCode: null,
    createdAt: Date.now(),
  };
  const ownedBrowser: BrowserSession = {
    id: "br-owned-1",
    workspaceId: baseWs.id,
    agentId: baseAgent.id,
    ownerKind: "agent",
    name: "localhost-preview",
    customTitle: null,
    lifecycle: "task",
    url: "http://localhost:5173",
    title: "Local Preview",
    favicon: null,
    profileId: "default",
    viewport: "responsive",
    customViewport: null,
    rotated: false,
    zoom: 1,
    appearance: "system",
    state: "ready",
    backend: "headless_cdp",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    audible: false,
    muted: false,
    consoleErrorCount: 0,
    networkErrorCount: 0,
    lastError: null,
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    handoff: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastActivityAt: Date.now(),
  };

  let emitEvent: ((ev: import("@ramulus/core").HostEvent) => void) | null = null;
  let seq = 10_000;
  const patchedClient: typeof client = {
    ...client,
    async snapshot() {
      const s = await client.snapshot();
      return {
        ...s,
        workspaces: [...s.workspaces, emptyWorktree],
        agents: [...s.agents, archivedAgent],
        terminals: [...(s.terminals ?? []), ownedTerm, manualTerm, orphanedAgentTerm],
        browserSessions: [...(s.browserSessions ?? []), ownedBrowser],
      };
    },
    async *observe(since, signal, onOpen, opts) {
      const upstream = client.observe(since, signal, onOpen, opts);
      const pending: import("@ramulus/core").HostEvent[] = [];
      let wake: (() => void) | null = null;
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal.addEventListener("abort", onAbort, { once: true });
      emitEvent = (ev) => {
        pending.push(ev);
        wake?.();
        wake = null;
      };
      const iter = upstream[Symbol.asyncIterator]();
      try {
        while (!signal.aborted) {
          if (pending.length > 0) {
            yield pending.shift()!;
            continue;
          }
          const nextUp = iter.next();
          const nextInjected = new Promise<
            { done: false; value: import("@ramulus/core").HostEvent } | { done: true; value: undefined }
          >((resolve) => {
            wake = () => {
              const ev = pending.shift();
              if (ev) resolve({ done: false as const, value: ev });
              else resolve({ done: true as const, value: undefined });
            };
          });
          const res = await Promise.race([nextUp, nextInjected]);
          if (res.done) break;
          yield res.value;
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        emitEvent = null;
        await iter.return?.(undefined);
      }
    },
  };

  const host = createHostStore(patchedClient, { reconnectDelayMs: 50 });
  const view = render(<Workbench store={host} platform={webPlatform()} storageKey={null} synthetic />);
  await selectWorktrees();
  await waitFor(() => {
    expect(screen.getAllByText(baseAgent.title).length).toBeGreaterThan(0);
  });

  return {
    view,
    host,
    emitBrowserSession(session: BrowserSession) {
      emitEvent?.({ seq: ++seq, type: "browser.session.upserted", session });
    },
    closeTerminalSpy,
    baseWs,
    baseAgent,
    archivedAgent,
    emptyWorktree,
    ownedTerm,
    manualTerm,
    orphanedAgentTerm,
    ownedBrowser,
  };
}

describe("Agent session mounting, Worktree ownership marks, and terminal close don't-ask-again", () => {
  it("mounts Agent-owned sessions directly beneath their owning Agent, collapses into micro-badges, and keeps standalone/archived sessions separate without duplication", async () => {
    const { baseAgent, emptyWorktree } = await mountWithOwnedSessionsAndWorktrees();

    const sidebar = document.querySelector(".sb-wb-tree") as HTMLElement;
    expect(sidebar).toBeTruthy();

    // Owned sessions render inside the owning Agent's node (not duplicated into Standalone)
    const agentNode = Array.from(sidebar.querySelectorAll(".sb-agent-node")).find((n) =>
      n.textContent?.includes(baseAgent.title),
    ) as HTMLElement;
    expect(agentNode).toBeTruthy();
    expect(within(agentNode).getByText("pnpm dev")).toBeTruthy();
    expect(within(agentNode).getByText("localhost-preview")).toBeTruthy();
    expect(sidebar.querySelectorAll('[data-node="asessitem:term:term-owned-1"]').length).toBe(1);
    expect(sidebar.querySelectorAll('[data-node="sessitem:term:term-owned-1"]').length).toBe(0);

    // Manual session & archived-owner session stay in workspace Standalone subgroup; archived owner shows real title
    const standaloneGroup = sidebar.querySelector(".sb-sess-subgroup") as HTMLElement;
    expect(standaloneGroup).toBeTruthy();
    expect(within(standaloneGroup).getByText("manual-zsh")).toBeTruthy();
    expect(within(standaloneGroup).getByText("legacy-watch")).toBeTruthy();
    expect(within(standaloneGroup).getByText("Archived Owner Agent")).toBeTruthy();

    // Collapsing the Agent hides its mounted session rows and shows compact icon+count micro-badges
    const toggleBtn = agentNode.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      const summary = agentNode.querySelector(".sb-agent-sess-summary");
      expect(summary).toBeTruthy();
      expect(summary?.textContent).toContain("1");
    });

    // Empty worktree created by baseAgent displays fixed-width creator micro-avatar & tooltip
    const wtNode = Array.from(sidebar.querySelectorAll(".sb-ws-group")).find((n) =>
      n.textContent?.includes(emptyWorktree.name),
    ) as HTMLElement;
    expect(wtNode).toBeTruthy();
    expect(wtNode.querySelectorAll("button.ws-wt-owner-dot")).toHaveLength(1);

    const wtRow = wtNode.querySelector(".row.ws") as HTMLElement;
    const selected = sidebar.querySelector('[aria-current="true"]');
    fireEvent.pointerOver(wtRow, { pointerType: "mouse" });
    expect(agentNode.hasAttribute("data-constellation")).toBe(false);
    fireEvent.pointerOver(agentNode.querySelector(".row.agent")!, { pointerType: "mouse" });
    expect(wtNode.hasAttribute("data-constellation")).toBe(false);
    expect(sidebar.querySelector('[aria-current="true"]')).toBe(selected);
  });

  it("opens the creator from its worktree icon or row without duplicating the tab or toggling the worktree", async () => {
    const { baseAgent, baseWs, emptyWorktree } = await mountWithOwnedSessionsAndWorktrees();
    const sidebar = document.querySelector(".sb-wb-tree")!;
    const row = sidebar.querySelector(`[data-node="w:${emptyWorktree.id}"]`)!;
    const group = row.closest(".sb-ws-group")!;
    const creator = `[data-node="a:${baseAgent.id}"]`;
    const tab = `.tab[data-key="agent:${baseAgent.id}"]`;
    expect(sidebar.querySelectorAll(creator)).toHaveLength(1);
    expect(group.querySelector(creator)).toBeTruthy();
    expect(group.querySelector('[data-node="asessitem:term:term-owned-1"]')).toBeTruthy();
    const shortcut = row.querySelector("button.ws-wt-owner-dot")!;
    expect(shortcut.getAttribute("aria-label")).toContain(baseAgent.title);
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(shortcut.querySelector(".amark")!);
    await waitFor(() => expect(document.querySelector(tab)?.getAttribute("aria-selected")).toBe("true"));
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.getAttribute("aria-current")).toBe("true");
    fireEvent.click(row);
    await waitFor(() => expect(group.querySelector(creator)?.getAttribute("aria-current")).toBe("true"));
    expect(sidebar.querySelector(`[data-node="w:${baseWs.id}"]`)?.hasAttribute("aria-current")).toBe(false);
    fireEvent.click(sidebar.querySelector('[data-node="sessitem:term:term-manual-1"]')!);
    await waitFor(() => expect(document.querySelector(tab)?.getAttribute("aria-selected")).toBe("false"));
    fireEvent.click(group.querySelector(creator)!);
    await waitFor(() => expect(document.querySelector(tab)?.getAttribute("aria-selected")).toBe("true"));
    // Even a newly focused empty split must not capture a shortcut to an existing tab.
    const pane = document.querySelector(tab)!.closest(".pane")!;
    fireEvent.click(pane.querySelector('[data-act="split"]')!);
    await waitFor(() => expect(pane.getAttribute("data-focus")).toBe("false"));
    fireEvent.click(shortcut);
    await waitFor(() => expect(pane.getAttribute("data-focus")).toBe("true"));
    expect(document.querySelectorAll(tab)).toHaveLength(1);
    expect(row.getAttribute("aria-expanded")).toBe("true");
  });

  it("supports Don't show this again switch in terminal close confirmation without saving on cancel and skipping prompt after confirming", async () => {
    const { closeTerminalSpy } = await mountWithOwnedSessionsAndWorktrees();
    closeTerminalSpy.mockResolvedValue(undefined);

    const sidebar = document.querySelector(".sb-wb-tree") as HTMLElement;
    const mountedTermRow = sidebar.querySelector('[data-node="asessitem:term:term-owned-1"]') as HTMLElement;
    expect(mountedTermRow).toBeTruthy();

    const endBtn = mountedTermRow.querySelector(
      'button[aria-label="End session"], button[aria-label="结束会话"]',
    ) as HTMLButtonElement;
    expect(endBtn).toBeTruthy();

    // 1. Click close -> dialog appears with "Don't show this again" switch
    fireEvent.click(endBtn);
    const skipSwitch = await screen.findByRole("switch");
    expect(skipSwitch.getAttribute("aria-checked")).toBe("false");

    // 2. Toggle switch ON, then Cancel -> preference must NOT be persisted, terminal NOT closed
    fireEvent.click(skipSwitch);
    expect(skipSwitch.getAttribute("aria-checked")).toBe("true");
    const cancelBtn = screen.getByRole("button", { name: /cancel|取消/i });
    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByRole("switch")).toBeNull();
    });
    expect(closeTerminalSpy).not.toHaveBeenCalled();

    // 3. Click close again -> dialog STILL appears because Cancel did not persist skip
    fireEvent.click(endBtn);
    const skipSwitch2 = await screen.findByRole("switch");
    fireEvent.click(skipSwitch2);
    expect(skipSwitch2.getAttribute("aria-checked")).toBe("true");
    const confirmBtn = document.querySelector(".dlg.confirm .btn.danger") as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    await waitFor(() => {
      expect(closeTerminalSpy).toHaveBeenCalledWith("term-owned-1");
    });

    // 4. Subsequent close on another terminal skips the confirmation dialog immediately!
    const manualRow = sidebar.querySelector('[data-node="sessitem:term:term-manual-1"]') as HTMLElement;
    const manualEndBtn = manualRow.querySelector(
      'button[aria-label="End session"], button[aria-label="结束会话"]',
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(manualEndBtn);
    });
    await waitFor(() => {
      expect(closeTerminalSpy).toHaveBeenCalledWith("term-manual-1");
    });
    expect(document.querySelector(".dlg.confirm")).toBeNull();
  });

  it("applies fresh creation styling, kind-aware concentric emblem, and live acting badge when a child browser session appears post-hydration", async () => {
    const { emitBrowserSession, baseWs, baseAgent } = await mountWithOwnedSessionsAndWorktrees();
    const sidebar = document.querySelector(".sb-wb-tree") as HTMLElement;

    // Initial mounted browser renders with kind-aware concentric emblem and is NOT marked fresh on initial boot
    const initialRow = sidebar.querySelector('[data-node="asessitem:browser:br-owned-1"]') as HTMLElement;
    expect(initialRow).toBeTruthy();
    expect(initialRow.querySelector('.sb-sess-mark[data-kind="browser"]')).toBeTruthy();
    expect(initialRow.classList.contains("is-fresh")).toBe(false);

    // Dynamically emit a brand-new child browser session actively driven by the agent post-hydration
    const newBrowser: BrowserSession = {
      id: "br-live-fresh",
      workspaceId: baseWs.id,
      agentId: baseAgent.id,
      ownerKind: "agent",
      name: "accept-ws-row-toggle",
      customTitle: null,
      lifecycle: "task",
      url: "http://127.0.0.1:4317",
      title: "accept-ws-row-toggle",
      favicon: null,
      profileId: "default",
      viewport: "responsive",
      customViewport: null,
      rotated: false,
      zoom: 1,
      appearance: "system",
      state: "agent_acting",
      backend: "headless_cdp",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 0,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "agent", actorId: baseAgent.id, leaseId: "lease-1", expiresAt: Date.now() + 60_000 },
      handoff: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    act(() => {
      emitBrowserSession(newBrowser);
    });

    await waitFor(() => {
      const freshRow = sidebar.querySelector('[data-node="asessitem:browser:br-live-fresh"]') as HTMLElement | null;
      expect(freshRow).toBeTruthy();
      expect(freshRow?.classList.contains("is-fresh")).toBe(true);
      expect(freshRow?.classList.contains("is-acting")).toBe(true);
      expect(freshRow?.querySelector('.sb-sess-mark[data-kind="browser"][data-tone="acting"]')).toBeTruthy();
      expect(freshRow?.querySelector(".sb-sess-live-pill.is-acting")).toBeTruthy();
    });
  });

  it("marks favicon-backed browser sessions cleanly and clears data-has-favicon on image error", async () => {
    const { emitBrowserSession, baseWs, baseAgent } = await mountWithOwnedSessionsAndWorktrees();
    const sidebar = document.querySelector(".sb-wb-tree") as HTMLElement;

    const faviconSession: BrowserSession = {
      id: "br-live-fav",
      workspaceId: baseWs.id,
      agentId: baseAgent.id,
      ownerKind: "agent",
      name: "ramulus-sketch15",
      customTitle: null,
      lifecycle: "task",
      url: "http://127.0.0.1:5173",
      title: "ramulus-sketch15",
      favicon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
      profileId: "default",
      viewport: "responsive",
      customViewport: null,
      rotated: false,
      zoom: 1,
      appearance: "system",
      state: "agent_acting",
      backend: "headless_cdp",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 0,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "agent", actorId: baseAgent.id, leaseId: "lease-fav", expiresAt: Date.now() + 60_000 },
      handoff: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    act(() => {
      emitBrowserSession(faviconSession);
    });

    await waitFor(() => {
      const mark = sidebar.querySelector(
        '[data-node="asessitem:browser:br-live-fav"] .sb-sess-mark',
      ) as HTMLElement | null;
      expect(mark?.getAttribute("data-has-favicon")).toBe("true");
      expect(mark?.querySelector("img.sb-sess-fav")).toBeTruthy();
    });

    const favImg = sidebar.querySelector(
      '[data-node="asessitem:browser:br-live-fav"] img.sb-sess-fav',
    ) as HTMLImageElement;
    fireEvent.error(favImg);

    await waitFor(() => {
      const mark = sidebar.querySelector(
        '[data-node="asessitem:browser:br-live-fav"] .sb-sess-mark',
      ) as HTMLElement | null;
      expect(mark?.getAttribute("data-has-favicon")).toBeNull();
      expect(mark?.querySelector("img.sb-sess-fav")).toBeNull();
      expect(mark?.querySelector(".i")).toBeTruthy();
    });
  });

  it("keeps file-tree icons unfiltered, frame-0 git status pills in shell.css, and chromatic live session tokens", () => {
    const stylesDir = resolve(import.meta.dirname, "../styles");
    const baseCss = readFileSync(resolve(stylesDir, "base.css"), "utf8");
    const palettesCss = readFileSync(resolve(stylesDir, "palettes.css"), "utf8");
    const shellCss = readFileSync(resolve(stylesDir, "shell.css"), "utf8");
    const sidebarCss = readFileSync(resolve(stylesDir, "sidebar.css"), "utf8");

    expect(baseCss).toContain("--status-live: var(--brand-accent);");
    expect(palettesCss).toMatch(/:root\[data-theme="neutral"\]\s*\{[^}]*--status-live:\s*var\(--status-running\);/);

    expect(shellCss).not.toMatch(/\.ftree\s+\.fi\s+img\s*\{[^}]*filter:/);
    expect(shellCss).not.toMatch(/:root\[data-appearance="light"\]\s+\.ftree\s+\.fi\s+img\s*\{[^}]*filter:/);
    expect(shellCss).toContain(".fs:is(.M, .T, .U)");

    expect(sidebarCss).toMatch(/\.sb-sess-mark\s*\{[^}]*isolation:\s*isolate;/);
    expect(sidebarCss).toMatch(/\.sb-sess-mark\[data-tone="acting"\]::before\s*\{[^}]*z-index:\s*0;/);
    expect(sidebarCss).toMatch(/\.sb-sess-fav\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;/);
    expect(sidebarCss).toMatch(/\.sb-sess-mark\[data-tone="acting"\]\s+\.sb-sess-dot\s*\{[^}]*var\(--status-live\)/);
    expect(sidebarCss).toMatch(/\.meta\.sb-sess-live-pill\.is-acting\s*\{[^}]*var\(--status-live\)/);
  });
});
