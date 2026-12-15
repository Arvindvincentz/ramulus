// @vitest-environment happy-dom
import type { Agent, ExecutorInfo, Project, Workspace } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { agentMenuItems, projectMenuItems, terminalMenuItems, workspaceMenuItems } from "../workbench/actions.tsx";
import { foldSubmenu, MenuBody, type MenuItem, normalizeMenuItems } from "./overlays.tsx";

afterEach(cleanup);

function actionableCount(items: readonly MenuItem[]): number {
  return items.filter((item) => !item.sep && !item.group).length;
}

function sampleExecutor(): ExecutorInfo {
  return {
    id: "codex",
    kind: "external",
    name: "Codex",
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

function sampleWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "w-1",
    projectId: "p-1",
    hostId: "local",
    name: "ramulus",
    path: "/repo/ramulus",
    branch: "feat/menus",
    primary: false,
    worktree: true,
    git: {
      gitCommonDir: "/repo/ramulus/.git",
      repoKey: "repo-1",
      primaryPath: "/repo/ramulus",
      headCommit: "abc1234",
      detached: false,
    },
    role: null,
    archived: false,
    unavailable: null,
    createdAt: 1,
    ...overrides,
  };
}

function sampleAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "a-1",
    workspaceId: "w-1",
    title: "Refine overflow menus",
    executor: "codex",
    model: "gpt-5.4",
    effort: "medium",
    permissionMode: "ask",
    state: "idle",
    attention: null,
    unread: false,
    pinned: false,
    archived: false,
    parentId: null,
    forkOf: null,
    forkMode: null,
    profile: null,
    suite: null,
    coordinationId: null,
    assignmentId: null,
    nativeSubagent: null,
    nativeRef: { executor: "codex", nativeId: "sess-1" },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeFakeApi(opts?: {
  agents?: Agent[];
  workspaces?: Workspace[];
  revealPath?: ((path: string) => void) | undefined;
}) {
  const i18n = createI18n("zh-CN");
  const agents = opts?.agents ?? [sampleAgent()];
  const workspaces = opts?.workspaces ?? [
    sampleWorkspace({ id: "w-main", name: "main", branch: "main", primary: true, worktree: false }),
    sampleWorkspace(),
  ];
  return {
    t: i18n.t,
    host: {
      getState: () => ({
        agents,
        workspaces,
        runs: [],
        schedules: [],
        executors: [sampleExecutor()],
        assignments: [],
      }),
      client: {
        worktreeDiff: vi.fn(),
        worktreeCheckConflicts: vi.fn(),
      },
      isLocalWorkspace: () => true,
    },
    ui: {
      getState: () => ({
        prefs: { shortcuts: {}, sidebarOrder: { agents: {} } },
        terms: { t1: { workspaceId: "w-1", title: null, terminalId: "pty-1" } },
      }),
    },
    platform: {
      kind: "desktop",
      ...(opts && "revealPath" in opts ? { revealPath: opts.revealPath } : { revealPath: vi.fn() }),
    },
    actions: {
      newAgent: vi.fn(),
      newTerminal: vi.fn(),
    },
    overlays: { toast: vi.fn(), menu: vi.fn(), confirm: vi.fn() },
    openTab: vi.fn(),
  } as unknown as Parameters<typeof agentMenuItems>[0];
}

describe("Menu normalization and scenario-based condensation", () => {
  it("strips leading, trailing, and duplicate separators and avoids 1-item submenus", () => {
    const normalized = normalizeMenuItems([
      { sep: true },
      { label: "One" },
      { sep: true },
      { sep: true },
      { label: "Two" },
      { sep: true },
    ]);
    expect(normalized.map((it) => (it.sep ? "|" : it.label))).toEqual(["One", "|", "Two"]);

    expect(foldSubmenu("Group", "more", [{ sep: true }])).toEqual([]);
    expect(foldSubmenu("Group", "more", [{ label: "Sole" }])).toEqual([{ label: "Sole" }]);
    const folded = foldSubmenu("Group", "more", [{ label: "A" }, { label: "B" }]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.label).toBe("Group");
    expect(Array.isArray(folded[0]?.submenu) ? folded[0].submenu : []).toHaveLength(2);
  });

  it("keeps agentMenuItems compact per surface while keeping all capabilities reachable via submenus", () => {
    const idle = sampleAgent({ state: "idle" });
    const running = sampleAgent({ id: "a-run", state: "running" });
    const subagent = sampleAgent({
      id: "a-sub",
      parentId: "a-1",
      nativeSubagent: { nativeId: "sub-1", ownerAgentId: "a-1", role: "research" },
    });
    const api = makeFakeApi({ agents: [idle, running, subagent] });

    const sidebarIdle = agentMenuItems(api, idle, { surface: "sidebar" });
    expect(actionableCount(sidebarIdle)).toBeLessThanOrEqual(10);
    expect(sidebarIdle.some((it) => it.label === api.t("agent.stop"))).toBe(false);
    expect(sidebarIdle.some((it) => it.label === api.t("context.inspectAction"))).toBe(true);
    expect(sidebarIdle.some((it) => it.label === api.t("agent.copyContext"))).toBe(true);
    // Developer IDs & links converge out of everyday sidebar menus into topbar/inspector
    expect(sidebarIdle.some((it) => it.label === api.t("agent.copyAgentId"))).toBe(false);
    expect(sidebarIdle.some((it) => it.label === api.t("agent.copyNativeSessionId"))).toBe(false);
    expect(sidebarIdle.some((it) => it.label === api.t("agent.menu.copyIdLink"))).toBe(false);
    expect(sidebarIdle.some((it) => it.label === api.t("autoResume.menu"))).toBe(false);

    const topbarIdle = agentMenuItems(api, idle, { surface: "topbar" });
    expect(actionableCount(topbarIdle)).toBeLessThanOrEqual(11);
    expect(topbarIdle.some((it) => it.label === api.t("agent.openBeside"))).toBe(false);
    expect(topbarIdle.some((it) => it.label === api.t("context.inspectAction"))).toBe(true);
    expect(topbarIdle.some((it) => it.label === api.t("agent.copyContext"))).toBe(true);
    const idSubItem = topbarIdle.find((it) => it.label === api.t("agent.menu.copyIdLink"));
    expect(idSubItem?.submenu).toBeTruthy();
    const idSub = typeof idSubItem?.submenu === "function" ? idSubItem.submenu() : idSubItem?.submenu;
    expect(idSub?.some((it) => it.label === api.t("agent.copyAgentId"))).toBe(true);
    expect(idSub?.some((it) => it.label === api.t("agent.copyNativeSessionId"))).toBe(true);
    expect(idSub?.some((it) => it.label === api.t("entityChip.copyLink"))).toBe(true);

    // Tab menu stays flat (max 1 submenu depth — no nested "More -> Export" 3-level chain)
    const tabIdle = agentMenuItems(api, idle, { surface: "tab" });
    expect(actionableCount(tabIdle)).toBeLessThanOrEqual(7);
    expect(tabIdle.some((it) => it.label === api.t("agent.menu.more"))).toBe(false);
    expect(tabIdle.some((it) => it.label === api.t("agent.copyContext"))).toBe(true);
    expect(tabIdle.some((it) => it.label === api.t("agent.copyAgentId"))).toBe(false);
    const tabExport = tabIdle.find((it) => it.label === api.t("chat.export"));
    expect(tabExport?.submenu).toBeTruthy();

    // Export chat submenu stays strictly pure (4 export formats only, whether or not nativeRef exists).
    const noNativeItems = agentMenuItems(api, sampleAgent({ nativeRef: null }), { surface: "topbar" });
    const exportOnly = noNativeItems.find((it) => it.label === api.t("chat.export"));
    expect(exportOnly?.submenu).toBeTruthy();
    const exportOnlySub = typeof exportOnly?.submenu === "function" ? exportOnly.submenu() : exportOnly?.submenu;
    expect(actionableCount(exportOnlySub ?? [])).toBe(4);
    expect(exportOnlySub?.some((it) => it.label === api.t("agent.copyNativeSessionId"))).toBe(false);

    const sidebarRunning = agentMenuItems(api, running, { surface: "sidebar" });
    expect(sidebarRunning.some((it) => it.label === api.t("agent.stop"))).toBe(true);

    // Subagent without assignment flattens Collaborate & transfer directly to Hand off to agent…
    const subItems = agentMenuItems(api, subagent, { surface: "sidebar" });
    expect(subItems.some((it) => it.label === api.t("agent.handOffToAgent"))).toBe(true);
    expect(subItems.some((it) => it.label === api.t("agent.menu.collaborate"))).toBe(false);
    expect(subItems.some((it) => it.label === api.t("autoResume.menu"))).toBe(false);
  });

  it("folds Git/Worktree and management actions in workspaceMenuItems and omits unavailable rows", () => {
    const wt = sampleWorkspace();
    const apiLocal = makeFakeApi();
    const localItems = workspaceMenuItems(apiLocal, wt);
    expect(actionableCount(localItems)).toBeLessThanOrEqual(10);
    expect(localItems.some((it) => it.label === apiLocal.t("wb.newBrowser"))).toBe(true);
    expect(localItems.some((it) => it.label === apiLocal.t("wb.newComputer"))).toBe(true);
    // High-frequency Rename & Copy path sit directly on the top level
    expect(localItems.some((it) => it.label === apiLocal.t("common.rename"))).toBe(true);
    expect(localItems.some((it) => it.label === apiLocal.t("ws.copyPath"))).toBe(true);

    const gitEntry = localItems.find((it) => it.label === apiLocal.t("ws.menu.gitWorktree"));
    expect(gitEntry?.submenu).toBeTruthy();
    const gitSub = Array.isArray(gitEntry?.submenu) ? gitEntry.submenu : [];
    expect(gitSub.some((it) => it.label === apiLocal.t("wt.delivery.sync"))).toBe(true);
    expect(gitSub.some((it) => it.label === apiLocal.t("wt.delivery.merge"))).toBe(true);
    expect(gitSub.some((it) => it.label === apiLocal.t("wt.delivery.pushPr"))).toBe(true);
    expect(localItems.some((it) => it.label === apiLocal.t("wt.remove.action") && it.danger)).toBe(true);

    const manageEntry = localItems.find((it) => it.label === apiLocal.t("ws.menu.manage"));
    const manageSub = Array.isArray(manageEntry?.submenu) ? manageEntry.submenu : [];
    expect(manageSub.some((it) => it.label === apiLocal.t("avatar.customize"))).toBe(true);
    expect(manageSub.some((it) => it.label === apiLocal.t("ws.move"))).toBe(true);
    expect(manageSub.some((it) => it.label === apiLocal.t("ws.archive"))).toBe(true);

    // Browser / remote without revealPath omits Reveal row instead of showing a disabled 2-line row.
    const apiWeb = makeFakeApi({ revealPath: undefined });
    const webItems = workspaceMenuItems(apiWeb, wt);
    expect(webItems.some((it) => it.label === apiWeb.t("ws.reveal"))).toBe(false);
    expect(actionableCount(webItems)).toBeLessThanOrEqual(9);

    // System workspace omits unarchivable Archive and Move rows.
    const sysWs = sampleWorkspace({ id: "w-home", role: "home", branch: null, git: null, worktree: false });
    const sysItems = workspaceMenuItems(apiLocal, sysWs);
    expect(sysItems.some((it) => it.label === apiLocal.t("ws.archive"))).toBe(false);
    expect(actionableCount(sysItems)).toBeLessThanOrEqual(8);

    // Unavailable derived worktree still exposes one-click Delete worktree at top level.
    const unavWt = sampleWorkspace({ id: "w-unav", unavailable: "Directory missing", git: null, branch: null });
    const unavItems = workspaceMenuItems(apiLocal, unavWt);
    expect(unavItems.some((it) => it.label === apiLocal.t("wt.remove.action") && it.danger && !it.disabled)).toBe(true);

    // Non-personal project exposes enabled Delete project regardless of workspace count; personal project omits it.
    const regularProject: Project = { id: "p-1", name: "Repo", personal: false, createdAt: 1 };
    const projItems = projectMenuItems(apiLocal, regularProject);
    const deleteItem = projItems.find((it) => it.label === apiLocal.t("project.delete"));
    expect(deleteItem).toBeTruthy();
    expect(deleteItem?.danger).toBe(true);
    expect(deleteItem?.disabled).toBeFalsy();

    const personalProject: Project = { id: "p-personal", name: "Personal", personal: true, createdAt: 1 };
    expect(projectMenuItems(apiLocal, personalProject).some((it) => it.label === apiLocal.t("project.delete"))).toBe(
      false,
    );
  });

  it("keeps terminalMenuItems concise for tab vs topbar vs canvas surfaces", () => {
    const api = makeFakeApi();
    const tabItems = terminalMenuItems(api, "t1", { surface: "tab" });
    expect(actionableCount(tabItems)).toBe(4);
    expect(tabItems.some((it) => it.label === api.t("sessions.copyUri"))).toBe(false);

    const topbarItems = terminalMenuItems(api, "t1", { surface: "topbar", hideGive: true, hideSearch: true });
    expect(topbarItems.some((it) => it.label === api.t("term.search"))).toBe(false);
    expect(topbarItems.some((it) => it.label === api.t("sessions.copyUri"))).toBe(true);
    expect(actionableCount(topbarItems)).toBeLessThanOrEqual(6);
  });

  it("renders MenuBody with clean separators and smooth nested submenu drill-in and back navigation", () => {
    const i18n = createI18n("zh-CN");
    const onRun = vi.fn();
    const onClose = vi.fn();
    const items: MenuItem[] = [
      { sep: true },
      { label: "Top action", run: vi.fn() },
      { sep: true },
      { sep: true },
      {
        label: "Parent submenu",
        submenu: [
          {
            label: "Nested submenu",
            submenu: [{ label: "Deep action", run: onRun }],
          },
        ],
      },
      { sep: true },
    ];
    const { container } = render(
      <I18nProvider i18n={i18n}>
        <MenuBody items={items} close={onClose} />
      </I18nProvider>,
    );

    expect(container.querySelectorAll("hr.msep")).toHaveLength(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "Parent submenu" }));
    expect(screen.getByRole("menuitem", { name: "Nested submenu" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Nested submenu" }));
    fireEvent.click(within(container).getByRole("button", { name: "返回" }));
    expect(screen.getByRole("menuitem", { name: "Nested submenu" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Nested submenu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Deep action" }));
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
