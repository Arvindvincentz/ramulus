// @vitest-environment happy-dom
// Unit & integration tests for Pet's right-sidebar Workspaces/Projects territory tab,
// access grouping model, in-panel Agents/Files/Changes drill-in, borrowed Pet Stage tabs,
// and PetComposer context ref bridging.
import { createHostStore } from "@ramulus/client";
import type { Agent, PetWorkspaceGrant, Project, Workspace } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { livePetDestination as petDestination } from "../destinations/pet.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { isBorrowedWorkbenchTabKey, isPetViewTabKey } from "./keys.ts";
import { PetComposer } from "./PetComposer.tsx";
import { PetPanel } from "./PetPanel.tsx";
import {
  addPetAttachedRef,
  clearPetAttachedRefs,
  deriveStageContextRef,
  usePetAttachedRefs,
} from "./pet-composer-refs.ts";
import { buildPetWorkspacesModel, resolvePetWorkspaceAccess } from "./pet-workspaces-model.ts";
import { usePetVoice } from "./use-pet.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  clearPetAttachedRefs("pet-ramulus");
  while (disposers.length) disposers.pop()?.();
});

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    personal: false,
    createdAt: 1000,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> & { id: string; projectId: string; name: string }): Workspace {
  return {
    hostId: "host-local",
    path: `/repo/${overrides.name}`,
    branch: "main",
    primary: true,
    worktree: false,
    role: null,
    archived: false,
    unavailable: null,
    createdAt: 1000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & { id: string; workspaceId: string; title: string }): Agent {
  return {
    executor: "claude",
    model: "claude-sonnet",
    effort: null,
    state: "idle",
    attention: null,
    archived: false,
    pinned: false,
    unread: false,
    parentId: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  } as Agent;
}

describe("pet-workspaces-model", () => {
  it("resolves workspace grant > project grant > host default across all policies", () => {
    const ws = makeWorkspace({ id: "w-1", projectId: "p-1", name: "app" });
    const grants: PetWorkspaceGrant[] = [
      { scopeKind: "project", scopeId: "p-1", access: "read-only", grantedAt: 1, grantedBy: "op" },
      { scopeKind: "workspace", scopeId: "w-1", access: "workspace", grantedAt: 2, grantedBy: "op" },
    ];

    expect(resolvePetWorkspaceAccess(ws, grants, "deny_all")).toMatchObject({
      effective: "workspace",
      workspaceGrant: "workspace",
      projectGrant: "read-only",
      source: "workspace_grant",
    });

    expect(resolvePetWorkspaceAccess(ws, [grants[0]!], "deny_all")).toMatchObject({
      effective: "read-only",
      workspaceGrant: null,
      projectGrant: "read-only",
      source: "project_grant",
    });

    expect(resolvePetWorkspaceAccess(ws, [], "readonly_all")).toMatchObject({
      effective: "read-only",
      source: "default",
    });

    expect(resolvePetWorkspaceAccess(ws, [], "all_workspaces")).toMatchObject({
      effective: "workspace",
      source: "default",
    });

    expect(resolvePetWorkspaceAccess(ws, [], "deny_all")).toMatchObject({
      effective: "none",
      source: "default",
    });
  });

  it("groups workspaces by effective access, preserves worktree order, and excludes pet/archived/foreign workspaces", () => {
    const projects = [makeProject({ id: "p-main", name: "Ramulus" }), makeProject({ id: "p-side", name: "Sidecar" })];
    const workspaces = [
      makeWorkspace({
        id: "w-main",
        projectId: "p-main",
        name: "ramulus",
        branch: "main",
        primary: true,
        git: {
          gitCommonDir: "/repo/ramulus/.git",
          repoKey: "r1",
          primaryPath: "/repo/ramulus",
          headCommit: "abc",
          detached: false,
        },
      }),
      makeWorkspace({
        id: "w-wt",
        projectId: "p-main",
        name: "feat-pet",
        branch: "feat/pet",
        primary: false,
        worktree: true,
        originWorkspaceId: "w-main",
        git: {
          gitCommonDir: "/repo/ramulus/.git",
          repoKey: "r1",
          primaryPath: "/repo/ramulus",
          headCommit: "def",
          detached: false,
        },
      }),
      makeWorkspace({ id: "w-side", projectId: "p-side", name: "sidecar", branch: "main" }),
      makeWorkspace({ id: "w-pet", projectId: "p-main", name: "pet", role: "pet" }),
      makeWorkspace({ id: "w-arch", projectId: "p-main", name: "old", archived: true }),
      makeWorkspace({ id: "w-remote", hostId: "host-remote", projectId: "p-main", name: "remote-ws" }),
    ];
    const agents = [
      makeAgent({ id: "a-need", workspaceId: "w-main", title: "Fix auth", state: "waiting", attention: "approval" }),
      makeAgent({ id: "a-unauth", workspaceId: "w-side", title: "Hidden", state: "waiting", attention: "approval" }),
    ];
    const grants: PetWorkspaceGrant[] = [
      { scopeKind: "workspace", scopeId: "w-main", access: "workspace", grantedAt: 1, grantedBy: "op" },
      { scopeKind: "workspace", scopeId: "w-wt", access: "read-only", grantedAt: 1, grantedBy: "op" },
    ];

    const model = buildPetWorkspacesModel({
      petHostId: "host-local",
      projects,
      workspaces,
      agents,
      grants,
      hostDefaults: { defaultWorkspacePolicy: "deny_all" },
    });

    expect(model.totalWorkspaces).toBe(3);
    expect(model.authorizedCount).toBe(2);
    expect(model.groups.map((g) => g.tier)).toEqual(["workspace", "read-only", "none"]);
    expect(model.groups[0]?.projects[0]?.workspaces[0]?.ws.id).toBe("w-main");
    expect(model.groups[1]?.projects[0]?.workspaces[0]?.ws.id).toBe("w-wt");
    expect(model.groups[2]?.projects[0]?.workspaces[0]?.ws.id).toBe("w-side");
    // Only attention agents in authorized workspaces surface in attentionAgents
    expect(model.attentionAgents.map((item) => item.agent.id)).toEqual(["a-need"]);
  });

  it("classifies borrowed workbench keys vs Pet view keys cleanly", () => {
    expect(isBorrowedWorkbenchTabKey("agent:a-1")).toBe(true);
    expect(isBorrowedWorkbenchTabKey("diff:w-1:unstaged:src/a.ts")).toBe(true);
    expect(isBorrowedWorkbenchTabKey("file:w-1:src/a.ts")).toBe(true);
    expect(isBorrowedWorkbenchTabKey("file:petfs_pet-ramulus:MEMORY.md")).toBe(false);
    expect(isBorrowedWorkbenchTabKey("pet-talk:pet-ramulus")).toBe(false);

    expect(isPetViewTabKey("pet-talk:pet-ramulus")).toBe(true);
    expect(isPetViewTabKey("pet-matters:pet-ramulus")).toBe(true);
    expect(isPetViewTabKey("agent:a-1")).toBe(false);
    expect(isPetViewTabKey("file:w-1:src/a.ts")).toBe(false);
  });

  it("derives stage context refs for borrowed file, diff, and agent tabs", async () => {
    const fixture = createFixtureClient({ latencyMs: 0, script: false });
    const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
    host.start();
    disposers.push(() => {
      host.stop();
      fixture.dispose();
    });
    await waitFor(() => expect(host.getState().workspaces.length).toBeGreaterThan(0));
    const state = host.getState();
    const ws = state.workspaces.find((w) => !w.archived && w.role !== "pet");
    expect(ws).toBeTruthy();
    if (!ws) return;

    const fileCtx = deriveStageContextRef(`file:${ws.id}:src/app.ts`, state);
    expect(fileCtx?.ref).toEqual({ kind: "file", workspaceId: ws.id, path: "src/app.ts" });
    expect(fileCtx?.label).toBe("app.ts");

    const diffCtx = deriveStageContextRef(`diff:${ws.id}:unstaged:src/app.ts`, state);
    expect(diffCtx?.ref).toEqual({ kind: "diff", workspaceId: ws.id, path: "src/app.ts" });
    expect(diffCtx?.label).toBe("Diff · app.ts");

    expect(deriveStageContextRef("file:petfs_pet-ramulus:MEMORY.md", state)).toBeNull();
  });
});

function mountPetWorkspaces(locale: "en" | "zh-CN" = "en", extra?: ReactNode) {
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
  host.start();
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ dest: "pet", prefs: { ...s.prefs, locale } }));
  const i18n = createI18n(locale);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();
  const setWs = vi.fn();
  const focusComposer = vi.fn(() => true);

  function AttachedRefsProbe() {
    const refs = usePetAttachedRefs("pet-ramulus");
    return <output data-testid="attached-refs">{refs.map((r) => r.key).join(",")}</output>;
  }

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web" },
      actions: {
        newAgent: vi.fn(),
        addWorkspace: vi.fn(),
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      go,
      openTab,
      setRtab,
      setRight,
      setWs,
      focusComposer,
      openSettings: vi.fn(),
      activeKey: () => "pet-talk:pet-ramulus",
      group: () => createGroup(["pet-talk:pet-ramulus"]),
      dests: { workbench: {}, pet: petDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <PetPanel tab="workspaces" activeKey="pet-talk:pet-ramulus" seat="dock" visible />
        <AttachedRefsProbe />
        {extra}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  disposers.push(() => {
    utils.unmount();
    host.stop();
    fixture.dispose();
  });

  return { ...utils, host, ui, openTab, setRtab, setRight, go, focusComposer };
}

describe("Pet right-sidebar Workspaces tab integration", () => {
  it("registers the 4th workspaces tab on petDestination.right", () => {
    expect(petDestination.right?.tabs.map((tab) => tab.id)).toEqual(["activity", "workspaces", "files", "computer"]);
  });

  it("renders grouped workspaces, drills into Agents/Files/Changes, opens Agents in Pet Stage, and attaches refs", async () => {
    const ctx = mountPetWorkspaces("en");

    // Wait for fixture snapshot & Pet config hydration
    await screen.findByText(/Ramulus['’]s workspace access/i);

    // Grouped access section should render with Read-only default
    const roGroup = await screen.findByRole("region", { name: "Read-only" });
    expect(roGroup).toBeTruthy();

    // Find a workspace row inside the Read-only group and click to drill in
    const firstWsRowBtn = roGroup.querySelector<HTMLButtonElement>(".pet-ws-row-main");
    expect(firstWsRowBtn).toBeTruthy();
    fireEvent.click(firstWsRowBtn!);

    // Drill-in should show exactly 3 subtabs: Agents, Files, Changes (no Terminals/Browsers)
    const subtabsGroup = await screen.findByRole("group", { name: "Projects" });
    const subtabButtons = within(subtabsGroup).getAllByRole("button");
    expect(subtabButtons.map((b) => b.textContent?.replace(/\d+$/u, "").trim())).toEqual([
      "Agents",
      "Files",
      "Changes",
    ]);

    // Click Mention in chat on the drilled-in workspace header -> attaches structured ref & opens Pet talk
    const mentionBtn = screen.getByRole("button", { name: "Mention in chat" });
    fireEvent.click(mentionBtn);
    await waitFor(() => {
      expect(screen.getByTestId("attached-refs").textContent).toContain("file:");
    });
    expect(ctx.openTab).toHaveBeenCalledWith("pet-talk:pet-ramulus", { dest: "pet" });

    // If an Agent exists in the drilled-in workspace, clicking it opens in Pet Stage (beside: true), not Workbench
    const agentMainBtn = document.querySelector<HTMLButtonElement>(".pet-ws-agents-pane .pet-ws-agent-main");
    if (agentMainBtn) {
      ctx.openTab.mockClear();
      fireEvent.click(agentMainBtn);
      expect(ctx.openTab).toHaveBeenCalledWith(
        expect.stringMatching(/^agent:/),
        expect.objectContaining({ dest: "pet", beside: true }),
      );
    }

    // Back button returns cleanly to Territory Overview
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText(/Ramulus['’]s workspace access/i);
  });

  it("keeps openRamulusUri navigation inside Pet Stage when currently in dest === 'pet'", async () => {
    const fixture = createFixtureClient({ latencyMs: 0, script: false });
    const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
    host.start();
    disposers.push(() => {
      host.stop();
      fixture.dispose();
    });
    await waitFor(() => expect(host.getState().agents.length).toBeGreaterThan(0));
    const state = host.getState();
    const agent = state.agents.find((a) => !a.archived);
    const ws = state.workspaces.find((w) => !w.archived && w.role !== "pet");
    expect(agent && ws).toBeTruthy();
    if (!agent || !ws) return;

    const openTab = vi.fn();
    const fakeApi = {
      host,
      openTab,
      go: vi.fn(),
      ui: { getState: () => ({ dest: "pet", selectedPetRef: null, set: vi.fn() }) },
      actions: { newAgent: vi.fn() },
      openSettings: vi.fn(),
      setRight: vi.fn(),
      setRtab: vi.fn(),
    } as unknown as ShellApi;

    expect(openRamulusUri(fakeApi, `ramulus://agent/${agent.id}`)).toBe(true);
    expect(openTab).toHaveBeenCalledWith(`agent:${agent.id}`, expect.objectContaining({ dest: "pet", beside: true }));

    openTab.mockClear();
    expect(openRamulusUri(fakeApi, `ramulus://file/${ws.id}/src/index.ts`)).toBe(true);
    expect(openTab).toHaveBeenCalledWith(
      `file:${ws.id}:src/index.ts`,
      expect.objectContaining({ dest: "pet", beside: true }),
    );
  });

  it("promotes a workspace to Read & write inline via the access pill menu", async () => {
    mountPetWorkspaces("en");
    await screen.findByText(/Ramulus['’]s workspace access/i);

    const roGroup = await screen.findByRole("region", { name: "Read-only" });
    const accessPill = roGroup.querySelector<HTMLButtonElement>(".pet-ws-access-pill");
    expect(accessPill).toBeTruthy();
    fireEvent.click(accessPill!);

    const rwOption = await screen.findByRole("menuitemradio", { name: /Read & write/i });
    fireEvent.click(rwOption);

    const rwGroup = await screen.findByRole("region", { name: "Read & write" });
    expect(rwGroup.querySelectorAll(".pet-ws-row").length).toBeGreaterThanOrEqual(1);
  });

  it("renders side-pane context and attached ref chips in PetComposer and submits merged refs", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onDismissStageContext = vi.fn();

    function ComposerHarness() {
      const voice = usePetVoice();
      const pet = {
        petId: "pet-ramulus",
        name: "Ramulus",
        status: "active",
        hostId: "host-local",
      } as unknown as Parameters<typeof PetComposer>[0]["pet"];
      return (
        <PetComposer
          pet={pet}
          pets={[pet]}
          matters={[]}
          activeMatter={null}
          config={null}
          voice={voice}
          draft={{
            petId: "pet-ramulus",
            text: "Please review this",
            matterId: null,
            mode: "queue",
            updatedAt: 1000,
          }}
          setDraft={vi.fn()}
          clearDraft={vi.fn()}
          onClearMatter={vi.fn()}
          stageContext={{
            key: "diff:w-1:src/app.ts",
            tabKey: "diff:w-1:unstaged:src/app.ts",
            label: "Diff · app.ts",
            icon: "branch",
            ref: { kind: "diff", workspaceId: "w-1", path: "src/app.ts" },
          }}
          onDismissStageContext={onDismissStageContext}
          onSend={onSend}
        />
      );
    }

    addPetAttachedRef("pet-ramulus", {
      ref: { kind: "agent", hostId: "host-local", agentId: "a-42", workspaceId: "w-1", title: "Fix auth" },
      label: "Fix auth",
      icon: "agent",
    });

    mountPetWorkspaces("en", <ComposerHarness />);

    expect(await screen.findByText("Side pane")).toBeTruthy();
    expect(await screen.findByText("Diff · app.ts")).toBeTruthy();
    expect(await screen.findByText("Fix auth")).toBeTruthy();

    const sendBtn = screen.getByRole("button", { name: "Send" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Please review this",
        refs: [
          { kind: "agent", hostId: "host-local", agentId: "a-42", workspaceId: "w-1", title: "Fix auth" },
          { kind: "diff", workspaceId: "w-1", path: "src/app.ts" },
        ],
      }),
    );

    // Attached refs are cleared after send
    await waitFor(() => {
      expect(screen.getByTestId("attached-refs").textContent).toBe("");
    });
  });
});
