import { createHostStore } from "@ramulus/client";
import type { LibraryEntry, ProfilePackage, SuitePackage, SuitePreview } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { ShellContext } from "../shell/context.ts";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Conversation } from "./Conversation.tsx";
import {
  ComposerOrchChip,
  DraftOrchBar,
  type DraftOrchSelection,
  normalizeAgentOrchSelection,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
  suiteEmblemIcon,
  suiteShortTitle,
} from "./DraftOrchPickers.tsx";
import { NewAgentDraft } from "./NewAgent.tsx";

afterEach(() => cleanup());

const DIGEST = `sha256:${"a".repeat(64)}`;

const SAMPLE_SUITES: SuitePackage[] = [
  {
    kind: "suite",
    name: "parallel-fanout",
    source: "builtin",
    category: "delivery",
    version: "1.0.0",
    digest: DIGEST,
    description: "Parallel worktree fan-out engineering suite.",
    whenToUse: "Parallel feature tracks in isolated worktrees with independent review.",
    starters: [
      {
        label: "Split multi-module feature",
        prompt: "Decompose this feature into parallel worktree tracks and verify diffs.",
      },
    ],
    entryMarkdown: "# Parallel Fan-Out",
    orchestration: {
      schemaVersion: 1,
      mode: "worktree-fanout",
      entryProfile: "coordinator",
      worktreePolicy: "parallel-writes-require-worktree",
      delegationRules: [],
      acceptanceGates: [
        {
          id: "review-clean",
          description: "Reviewer approves",
          requiredReportStatus: "done",
          humanApprovalRequired: false,
        },
      ],
    },
    profiles: [
      {
        kind: "profile",
        name: "coordinator",
        source: "suite",
        category: "delivery",
        version: "1.0.0",
        digest: DIGEST,
        description: "Orchestrates parallel sibling worktrees.",
        archetype: "planner",
        entryMarkdown: "# Coordinator",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "workspace",
        nativeSubagentEligible: false,
        readOnly: true,
      },
      {
        kind: "profile",
        name: "worker",
        source: "suite",
        category: "delivery",
        version: "1.0.0",
        digest: DIGEST,
        description: "Implements scoped tasks inside a dedicated worktree.",
        archetype: "builder",
        entryMarkdown: "# Worker",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "workspace",
        nativeSubagentEligible: true,
        readOnly: true,
      },
      {
        kind: "profile",
        name: "reviewer",
        source: "suite",
        category: "delivery",
        version: "1.0.0",
        digest: DIGEST,
        description: "Audits diffs and checks tests read-only.",
        archetype: "critic",
        preferHeterogeneousFrom: ["worker"],
        entryMarkdown: "# Reviewer",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "read-only",
        nativeSubagentEligible: true,
        readOnly: true,
      },
    ],
    sharedSkills: [],
    references: {},
    templates: {},
    readOnly: true,
  },
  {
    kind: "suite",
    name: "council",
    source: "builtin",
    category: "knowledge",
    version: "1.0.0",
    digest: DIGEST,
    description: "Parallel independent perspectives with cross-verification.",
    entryMarkdown: "# Council",
    orchestration: {
      schemaVersion: 1,
      mode: "council",
      entryProfile: "lead",
      worktreePolicy: "none",
      delegationRules: [],
      acceptanceGates: [],
    },
    profiles: [
      {
        kind: "profile",
        name: "lead",
        source: "suite",
        category: "knowledge",
        version: "1.0.0",
        digest: DIGEST,
        description: "Synthesizes independent reports.",
        entryMarkdown: "# Lead",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "workspace",
        nativeSubagentEligible: false,
        readOnly: true,
      },
    ],
    sharedSkills: [],
    references: {},
    templates: {},
    readOnly: true,
  },
];

const SAMPLE_PROFILES: ProfilePackage[] = [
  {
    kind: "profile",
    name: "writer",
    source: "builtin",
    category: "knowledge",
    version: "1.0.0",
    digest: DIGEST,
    description: "Writer and editor for docs, proposals, and briefs.",
    entryMarkdown: "# Writer",
    references: {},
    bundledSkills: [],
    bundledMcp: [],
    optionalLibrarySkills: [],
    optionalLibraryMcp: [],
    access: "workspace",
    archetype: "chronicler",
    nativeSubagentEligible: true,
    readOnly: true,
  },
  {
    kind: "profile",
    name: "researcher",
    source: "builtin",
    category: "knowledge",
    version: "1.0.0",
    digest: DIGEST,
    description: "Read-only researcher, analyst, and planner.",
    entryMarkdown: "# Researcher",
    references: {},
    bundledSkills: [],
    bundledMcp: [],
    optionalLibrarySkills: [],
    optionalLibraryMcp: [],
    access: "read-only",
    archetype: "scout",
    nativeSubagentEligible: true,
    readOnly: true,
  },
];

const SAMPLE_LIBRARY: LibraryEntry[] = [
  {
    id: "lib-prof-custom",
    revision: 1,
    resource: {
      kind: "profile",
      name: "release-checker",
      description: "Custom verification role auditing diffs before release.",
      text: "# Release Checker",
      access: "read-only",
      nativeSubagentEligible: true,
      bundledSkills: [
        {
          kind: "skill",
          name: "diff-audit",
          description: "Audit worktree diffs",
          text: "# Diff Audit",
          source: "bundled",
        },
      ],
    },
    targets: [],
    createdAt: 1,
  },
];

function HarnessInner({
  sel,
  setSel,
  uiStore,
  workspaceDefault,
  onChangeSpy,
  onSelectStarterSpy,
  onPinWorkspaceDefault,
  onClearWorkspaceDefault,
  previewSuiteSpy,
  goSpy,
}: {
  sel: DraftOrchSelection;
  setSel: (next: DraftOrchSelection) => void;
  uiStore: ReturnType<typeof createUiStore>;
  workspaceDefault?:
    | {
        suite: string | null;
        profile: string | null;
        isPinned: boolean;
      }
    | undefined;
  onChangeSpy?: ((next: DraftOrchSelection) => void) | undefined;
  onSelectStarterSpy?: ((suiteName: string, prompt: string) => void) | undefined;
  onPinWorkspaceDefault?: ((selection?: DraftOrchSelection) => void) | undefined;
  onClearWorkspaceDefault?: (() => void) | undefined;
  previewSuiteSpy?: ((name: string) => Promise<SuitePreview>) | undefined;
  goSpy: ReturnType<typeof vi.fn>;
}) {
  const overlays = useOverlays();
  return (
    <ShellContext.Provider
      value={
        {
          overlays,
          go: goSpy,
          ui: uiStore,
          ...(previewSuiteSpy ? { host: { client: { previewSuite: previewSuiteSpy } } } : {}),
        } as never
      }
    >
      <DraftOrchBar
        suite={sel.suite}
        profile={sel.profile}
        suitesCatalog={SAMPLE_SUITES}
        profilesCatalog={SAMPLE_PROFILES}
        library={SAMPLE_LIBRARY}
        {...(workspaceDefault ? { workspaceDefault } : {})}
        {...(onPinWorkspaceDefault ? { onPinWorkspaceDefault } : {})}
        {...(onClearWorkspaceDefault ? { onClearWorkspaceDefault } : {})}
        {...(onSelectStarterSpy ? { onSelectStarter: onSelectStarterSpy } : {})}
        onChange={(next) => {
          setSel(next);
          onChangeSpy?.(next);
        }}
      />
      <OverlayLayer />
    </ShellContext.Provider>
  );
}

function Harness({
  locale = "zh-CN",
  initial = { suite: null, profile: null },
  workspaceDefault,
  onChangeSpy,
  onSelectStarterSpy,
  onPinWorkspaceDefault,
  onClearWorkspaceDefault,
  previewSuiteSpy,
  goSpy = vi.fn(),
}: {
  locale?: "zh-CN" | "en";
  initial?: DraftOrchSelection;
  workspaceDefault?: {
    suite: string | null;
    profile: string | null;
    isPinned: boolean;
  };
  onChangeSpy?: (next: DraftOrchSelection) => void;
  onSelectStarterSpy?: (suiteName: string, prompt: string) => void;
  onPinWorkspaceDefault?: (selection?: DraftOrchSelection) => void;
  onClearWorkspaceDefault?: () => void;
  previewSuiteSpy?: (name: string) => Promise<SuitePreview>;
  goSpy?: ReturnType<typeof vi.fn>;
}) {
  const [sel, setSel] = useState<DraftOrchSelection>(initial);
  const [uiStore] = useState(() => createUiStore(null));

  return (
    <I18nProvider i18n={createI18n(locale)}>
      <OverlayProvider>
        <HarnessInner
          sel={sel}
          setSel={setSel}
          uiStore={uiStore}
          workspaceDefault={workspaceDefault}
          onChangeSpy={onChangeSpy}
          onSelectStarterSpy={onSelectStarterSpy}
          onPinWorkspaceDefault={onPinWorkspaceDefault}
          onClearWorkspaceDefault={onClearWorkspaceDefault}
          previewSuiteSpy={previewSuiteSpy}
          goSpy={goSpy}
        />
      </OverlayProvider>
    </I18nProvider>
  );
}

describe("DraftOrchPickers state resolution", () => {
  it("resolves reference-first Suites with empty profiles[] from profileCatalog", () => {
    const refSuite: SuitePackage = {
      kind: "suite",
      name: "parallel-fanout",
      source: "builtin",
      category: "delivery",
      version: "1.0.0",
      digest: DIGEST,
      description: "Divide and conquer.",
      entryMarkdown: "# Parallel Fan-Out",
      orchestration: {
        schemaVersion: 1,
        mode: "worktree-fanout",
        entryProfile: "coordinator",
        worktreePolicy: "parallel-writes-require-worktree",
        delegationRules: [
          {
            fromProfile: "coordinator",
            toProfiles: ["researcher", "builder", "writer", "reviewer"],
            allowedScopes: ["same-workspace", "sibling-worktree"],
            defaultGate: "auto",
            requireExplicitReport: true,
          },
        ],
        acceptanceGates: [],
      },
      profiles: [],
      requiresProfiles: ["coordinator", "researcher", "builder", "writer", "reviewer"],
      sharedSkills: [],
      references: {},
      templates: {},
      readOnly: true,
    };
    const resolved = resolveSuiteChoices(
      [refSuite],
      [],
      [
        {
          kind: "profile",
          name: "coordinator",
          source: "builtin",
          category: "delivery",
          version: "1.0.0",
          digest: DIGEST,
          description: "Lead",
          entryMarkdown: "# Coordinator",
          references: {},
          bundledSkills: [],
          bundledMcp: [],
          optionalLibrarySkills: [],
          optionalLibraryMcp: [],
          access: "workspace",
          archetype: "planner",
          nativeSubagentEligible: false,
          readOnly: true,
        },
        {
          kind: "profile",
          name: "writer",
          source: "builtin",
          category: "knowledge",
          version: "1.0.0",
          digest: DIGEST,
          description: "Writer & Editor",
          entryMarkdown: "# Writer",
          references: {},
          bundledSkills: [],
          bundledMcp: [],
          optionalLibrarySkills: [],
          optionalLibraryMcp: [],
          access: "workspace",
          archetype: "chronicler",
          nativeSubagentEligible: true,
          readOnly: true,
        },
      ],
    );
    expect(resolved[0]?.profiles.map((p) => p.name)).toEqual([
      "coordinator",
      "researcher",
      "builder",
      "writer",
      "reviewer",
    ]);
    expect(resolved[0]?.profiles.find((p) => p.name === "writer")?.archetype).toBe("chronicler");
    expect(resolved[0]?.profiles.find((p) => p.name === "coordinator")?.isEntry).toBe(true);
  });

  it("cascades Suite → entryProfile faithfully and exposes profile access mode", () => {
    const suites = resolveSuiteChoices(SAMPLE_SUITES, SAMPLE_LIBRARY);
    const fanoutSuite = suites.find((s) => s.name === "parallel-fanout") ?? null;
    const profiles = resolveProfileChoices({
      activeSuite: fanoutSuite,
      catalog: SAMPLE_PROFILES,
      library: SAMPLE_LIBRARY,
    });

    // Suite picked with no explicit profile: inherits coordinator (workspace access)
    const inherited = resolveDraftOrchState({
      selection: { suite: "parallel-fanout", profile: null },
      suites,
      profiles,
    });
    expect(inherited.effectiveProfileName).toBe("coordinator");
    expect(inherited.profileInherited).toBe(true);
    expect(inherited.effectiveProfile?.access).toBe("workspace");
    expect(inherited.isCustomized).toBe(true);

    // Explicit reviewer pick resolves read-only access
    const reviewer = resolveDraftOrchState({
      selection: { suite: "parallel-fanout", profile: "reviewer" },
      suites,
      profiles,
    });
    expect(reviewer.effectiveProfileName).toBe("reviewer");
    expect(reviewer.profileInherited).toBe(false);
    expect(reviewer.effectiveProfile?.access).toBe("read-only");
  });

  it("resolves standalone read-only profiles like researcher", () => {
    const suites = resolveSuiteChoices(SAMPLE_SUITES, SAMPLE_LIBRARY);
    const profiles = resolveProfileChoices({ activeSuite: null, catalog: SAMPLE_PROFILES, library: SAMPLE_LIBRARY });
    const state = resolveDraftOrchState({
      selection: { suite: null, profile: "researcher" },
      suites,
      profiles,
    });
    expect(state.effectiveProfile?.access).toBe("read-only");
  });
});

describe("<DraftOrchBar> & Unified 2-Tab Session Setup Studio", () => {
  it("renders a quiet compact dock in default mode, supports continuous 2-tab Suite/Profile flow, and resets in one click", async () => {
    const onChangeSpy = vi.fn();
    render(<Harness onChangeSpy={onChangeSpy} />);

    // Default state: compact single-pill dock (Default), no Grant pill or Reset button
    const suiteBtn = screen.getByRole("button", { name: /协作 Suite:/ });
    expect(suiteBtn.textContent).toContain("默认");
    expect(suiteBtn.textContent).not.toContain("单 Agent");
    expect(screen.queryByRole("button", { name: /授权档位/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /角色 Profile:/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "重置协作与角色配置" })).toBeNull();

    // Open Unified Studio Popover on Suite tab: 2 tabs only (Suites, Profiles) with gliding thumb
    fireEvent.click(suiteBtn);
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected unified Session Setup studio popover");
    expect(studio.getAttribute("data-align")).toBe("start");
    expect(await within(studio).findAllByRole("tab")).toHaveLength(2);
    expect(studio.querySelector(".orch-studio-tabs")?.getAttribute("data-active-index")).toBe("0");
    expect(studio.querySelector(".orch-studio-tab-thumb")).toBeTruthy();
    expect(studio.querySelector(".orch-studio-foot .orch-launch-seg")).toBeTruthy();
    expect(studio.querySelector(".orch-studio-body + .orch-launch-mode-row")).toBeNull();
    expect(studio.textContent).toContain("3 个角色");

    // Vanilla row displays "默认" with revised concise copy and no duplicate "默认" badge
    const suiteVanilla = studio.querySelector<HTMLButtonElement>(".op-row.is-vanilla");
    if (!suiteVanilla) throw new Error("expected Suite vanilla row");
    expect(suiteVanilla.querySelector("b")?.textContent).toBe("默认");
    expect(suiteVanilla.querySelector(".op-pill")).toBeNull();
    expect(suiteVanilla.querySelector(".op-row-desc")?.textContent).toBe("不套用预设编排，具备完整工作区能力。");

    // Profile tab vanilla row (when no Suite is selected) also uses "默认" without duplicate badge
    fireEvent.click(within(studio).getByRole("tab", { name: /角色 Profile/ }));
    const profileVanilla = studio.querySelector<HTMLButtonElement>(".op-row.is-vanilla");
    if (!profileVanilla) throw new Error("expected Profile vanilla row");
    expect(profileVanilla.querySelector("b")?.textContent).toBe("默认");
    expect(profileVanilla.querySelector(".op-pill")).toBeNull();
    expect(profileVanilla.querySelector(".op-row-desc")?.textContent).toBe("不叠加角色人设，使用通用默认配置。");
    fireEvent.click(within(studio).getByRole("tab", { name: /协作 Suite/ }));

    // Explicit expand chevron peeks live inline drawer without closing the popover
    const fanoutWrap = studio.querySelector<HTMLElement>('.suite-row-wrap[data-suite="parallel-fanout"]');
    if (!fanoutWrap) throw new Error("expected parallel-fanout row wrap");
    fireEvent.click(within(fanoutWrap).getByRole("button", { name: "实时组队名单" }));
    expect(studio.textContent).toContain("Worktree 并行扇出");
    expect(studio.textContent).toContain("入口 coordinator");
    expect(studio.querySelector(".suite-drawer-collapse.collapsible")).toBeTruthy();

    // Pick "parallel-fanout" suite -> applies live and auto-closes cleanly in single-click flow
    const fanoutRow = studio.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]');
    if (!fanoutRow) throw new Error("expected parallel-fanout row");
    fireEvent.click(fanoutRow);

    expect(onChangeSpy).toHaveBeenLastCalledWith({ suite: "parallel-fanout", profile: null });
    expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();
    const activeSuiteBtn = screen.getByRole("button", { name: /协作 Suite: parallel-fanout/ });
    expect(activeSuiteBtn.textContent).toContain("并行分治");

    // Re-open studio and switch seamlessly to Profile tab: gliding thumb moves to index 1, pane slides from right
    fireEvent.click(activeSuiteBtn);
    const studio2 = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio2) throw new Error("expected unified studio popover on reopen");
    fireEvent.click(within(studio2).getByRole("tab", { name: /角色 Profile/ }));
    expect(studio2.querySelector(".orch-studio-tabs")?.getAttribute("data-active-index")).toBe("1");
    expect(studio2.querySelector(".orch-studio-pane")?.getAttribute("data-slide")).toBe("from-right");
    expect(studio2.textContent).toContain("parallel-fanout 套件角色");
    expect(studio2.textContent).toContain("自定义 Profiles");
    expect(studio2.textContent).toContain("内置 Profiles");
    expect(studio2.querySelector(".op-row.is-vanilla")).toBeNull();

    // Pick reviewer -> shows subtle 只读 tag, updates selection, and auto-closes cleanly
    const reviewerRow = within(studio2).getByText("reviewer").closest("button");
    if (!reviewerRow) throw new Error("expected reviewer row");
    expect(reviewerRow.textContent).toContain("只读");
    fireEvent.click(reviewerRow);
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      suite: "parallel-fanout",
      profile: "reviewer",
    });
    expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();
    expect(screen.getByRole("button", { name: /协作 Suite: parallel-fanout · reviewer/ })).toBeTruthy();

    // Reset all in one click back to compact default
    const resetAllBtn = screen.getByRole("button", { name: "重置协作与角色配置" });
    fireEvent.click(resetAllBtn);
    expect(onChangeSpy).toHaveBeenLastCalledWith({ suite: null, profile: null });
    expect(screen.queryByRole("button", { name: "重置协作与角色配置" })).toBeNull();
    expect(screen.queryByRole("button", { name: /角色 Profile:/ })).toBeNull();
  });

  it("supports search filtering, keyboard navigation, and Library deep-link in English locale", async () => {
    const goSpy = vi.fn();
    render(<Harness locale="en" initial={{ suite: "parallel-fanout", profile: null }} goSpy={goSpy} />);

    // English button accessible name matches /Suite:/
    const suiteBtn = screen.getByRole("button", { name: /Suite: parallel-fanout/ });
    expect(suiteBtn).toBeTruthy();

    // Open Studio and switch to Profile tab (6 roles total >= SEARCH_THRESHOLD=5 -> search box renders)
    fireEvent.click(suiteBtn);
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected unified studio popover");
    fireEvent.click(await within(studio).findByRole("tab", { name: /Profiles/ }));
    const searchInput = within(studio).getByPlaceholderText("Search roles…");
    fireEvent.change(searchInput, { target: { value: "release" } });
    expect(within(studio).getByText("release-checker")).toBeTruthy();
    expect(within(studio).queryByText("writer")).toBeNull();

    // Pressing Enter selects the highlighted search result and auto-closes cleanly
    fireEvent.keyDown(searchInput, { key: "Enter" });
    const updatedBtn = screen.getByRole("button", { name: /Suite: parallel-fanout · release-checker/ });
    expect(updatedBtn).toBeTruthy();
    expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();

    // Re-open studio on Suites tab and click "Manage Suites"
    fireEvent.click(updatedBtn);
    const studio2 = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio2) throw new Error("expected reopened unified studio popover");
    fireEvent.click(within(studio2).getByRole("tab", { name: /Suites/ }));
    fireEvent.click(within(studio2).getByRole("button", { name: "Manage Suites" }));
    expect(goSpy).toHaveBeenCalledWith("library");
  });

  it("displays read-only badge on read-only profiles inside the Profile tab", async () => {
    render(<Harness locale="en" initial={{ suite: null, profile: "researcher" }} />);
    const profileBtn = screen.getByRole("button", { name: /Profile: researcher/ });
    fireEvent.click(profileBtn);
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected unified studio popover");
    const researcherRow = (await within(studio).findByText("researcher")).closest("button");
    expect(researcherRow?.getAttribute("aria-checked")).toBe("true");
    expect(researcherRow?.textContent).toContain("Read-only");
  });

  it("supports pinning and clearing workspace default Suite/Profile live from studio footer", async () => {
    const onPin = vi.fn();
    const onClear = vi.fn();
    const sel: DraftOrchSelection = { suite: "parallel-fanout", profile: "worker" };
    const { rerender } = render(
      <Harness
        initial={sel}
        workspaceDefault={{ suite: null, profile: null, isPinned: false }}
        onPinWorkspaceDefault={onPin}
        onClearWorkspaceDefault={onClear}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /协作 Suite: parallel-fanout/ }));
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected unified studio popover");
    fireEvent.click(await within(studio).findByRole("button", { name: "固定为工作区默认" }));
    expect(onPin).toHaveBeenCalledTimes(1);
    expect(onPin).toHaveBeenCalledWith(sel);

    // Clear button appears immediately inside the live studio footer
    fireEvent.click(within(studio).getByRole("button", { name: "清除本工作区默认" }));
    expect(onClear).toHaveBeenCalledTimes(1);

    fireEvent.click(within(studio).getByRole("button", { name: "完成" }));

    rerender(
      <Harness
        initial={sel}
        workspaceDefault={{ ...sel, isPinned: true }}
        onPinWorkspaceDefault={onPin}
        onClearWorkspaceDefault={onClear}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /协作 Suite: parallel-fanout/ }));
    const studio2 = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio2) throw new Error("expected unified studio popover");
    fireEvent.click(within(studio2).getByRole("button", { name: "清除本工作区默认" }));
    expect(onClear).toHaveBeenCalledTimes(2);
  });

  it("supports category filtering, live SuitePreview, starter prompt selection, and Adjust Role Routing navigation", async () => {
    const goSpy = vi.fn();
    const onSelectStarterSpy = vi.fn();
    const onChangeSpy = vi.fn();
    const previewSuiteSpy = vi.fn(
      async (name: string): Promise<SuitePreview> => ({
        suite: name,
        category: "delivery",
        mode: "worktree-fanout",
        entryProfile: "coordinator",
        workspaceId: "w1",
        parentExecutor: "codex",
        readyExecutorCount: 2,
        roles: [
          {
            role: "coordinator",
            description: "Leads",
            access: "workspace",
            archetype: "planner",
            isEntry: true,
            resolvedExecutor: "claude",
            resolvedModel: null,
            resolvedEffort: null,
            routingSource: "capability-slot",
            routingReason: "Capability slot (planner)",
            heterogeneousWith: null,
            degradedReason: null,
            ready: true,
            requiredHostTags: [],
          },
          {
            role: "reviewer",
            description: "Reviews",
            access: "read-only",
            archetype: "critic",
            isEntry: false,
            resolvedExecutor: "claude",
            resolvedModel: null,
            resolvedEffort: null,
            routingSource: "heterogeneous-review",
            routingReason: "Heterogeneous review avoiding worker (codex)",
            heterogeneousWith: "worker",
            degradedReason: null,
            ready: true,
            requiredHostTags: [],
          },
        ],
      }),
    );

    const { rerender } = render(
      <Harness
        locale="en"
        initial={{ suite: null, profile: null }}
        onChangeSpy={onChangeSpy}
        onSelectStarterSpy={onSelectStarterSpy}
        previewSuiteSpy={previewSuiteSpy}
        goSpy={goSpy}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Suite:/ }));
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected unified studio popover");

    // Compact category rail renders concise labels while preserving full accessible aria-labels
    await waitFor(() => expect(studio.querySelector(".suite-cat-bar")).toBeTruthy());
    const catBar = studio.querySelector<HTMLElement>(".suite-cat-bar");
    if (!catBar) throw new Error("expected .suite-cat-bar");
    const knowledgeCat = within(catBar).getByRole("button", { name: "Research & Knowledge" });
    expect(knowledgeCat.textContent).toBe("Research");
    fireEvent.click(knowledgeCat);
    expect(studio.querySelector('.suite-row-wrap[data-suite="parallel-fanout"]')).toBeNull();
    expect(within(studio).getByText("Council")).toBeTruthy();

    // Switch back to All: English row stays free of redundant kebab slug, and expanding unfolds live roster & starters
    fireEvent.click(within(catBar).getByRole("button", { name: "All" }));
    const fanoutWrap = studio.querySelector<HTMLElement>('.suite-row-wrap[data-suite="parallel-fanout"]');
    if (!fanoutWrap) throw new Error("expected parallel-fanout row wrap");
    expect(fanoutWrap.querySelector(".op-slug")).toBeNull();
    fireEvent.click(within(fanoutWrap).getByRole("button", { name: "Live team roster" }));
    await waitFor(() => {
      expect(previewSuiteSpy).toHaveBeenCalledWith("parallel-fanout", expect.anything(), expect.anything());
      expect(within(studio).getByText("Heterogeneous")).toBeTruthy();
    });
    expect(
      within(studio).getByText(
        "Multi-part features, cross-module refactors, or multi-track deliverables that split cleanly into independent parallel work streams.",
      ),
    ).toBeTruthy();

    // Clicking starter awaits parallel-fanout suite apply, invokes onSelectStarterSpy, and closes studio
    const starterBtn = within(studio).getByRole("button", { name: /Deliver multi-track feature/ });
    fireEvent.click(starterBtn);
    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenLastCalledWith({ suite: "parallel-fanout", profile: null });
      expect(onSelectStarterSpy).toHaveBeenCalledWith(
        "parallel-fanout",
        "Map the scope with researcher, split independent implementation tracks into isolated sibling worktrees for builder, run independent review, check merge conflicts, and summarize.",
      );
      expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();
    });

    // Re-open (already selected -> inline preview auto-expanded) and click "Adjust routing" -> navigates to Library > routing
    rerender(
      <Harness
        locale="en"
        initial={{ suite: "parallel-fanout", profile: null }}
        previewSuiteSpy={previewSuiteSpy}
        goSpy={goSpy}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Suite: parallel-fanout/ }));
    const studio2 = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio2) throw new Error("expected unified studio popover");
    fireEvent.click(within(studio2).getByRole("button", { name: "Adjust routing" }));
    expect(goSpy).toHaveBeenCalledWith("library");
  });

  it("unlocks dispatchPeers for non-read-only drafts without needing any grant preset", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    const origListSuites = client.listSuites!.bind(client);
    client.snapshot = async () => {
      const snap = await origSnap();
      return {
        ...snap,
        peerHosts: [
          {
            hostId: "peer-1",
            dataEpoch: "epoch-1",
            name: "Tablet ARM64",
            alias: "Tablet ARM64",
            enabled: true,
            paired: true,
            connection: "live",
            activeRoute: "lan",
            paths: ["lan"],
            capabilities: ["read", "operate", "dispatch"],
            scope: "all_workspaces",
            allowedWorkspaceIds: ["w-peer-1"],
            delegationWorkspaceIds: ["w-peer-1"],
            expiresAt: Date.now() + 86_400_000,
            capacity: null,
            error: null,
          },
        ],
      };
    };
    let suitesResolved = false;
    client.listSuites = async () => {
      const base = await origListSuites();
      suitesResolved = true;
      return [
        ...base,
        {
          kind: "suite",
          name: "cross-host-offload",
          source: "builtin",
          category: "multi-host",
          version: "1.0.0",
          digest: DIGEST,
          description: "Cross-host hybrid suite.",
          whenToUse: "Offload heavy checks to paired peer Host.",
          starters: [{ label: "Offload tests", prompt: "Run heavy tests on paired peer Host." }],
          entryMarkdown: "# Cross-Host",
          orchestration: {
            schemaVersion: 1,
            mode: "cross-host-hybrid",
            entryProfile: "local-orchestrator",
            worktreePolicy: "optional",
            delegationRules: [],
            acceptanceGates: [],
          },
          profiles: [
            {
              kind: "profile",
              name: "local-orchestrator",
              source: "suite",
              category: "multi-host",
              version: "1.0.0",
              digest: DIGEST,
              description: "Local coordinator.",
              archetype: "planner",
              entryMarkdown: "# Local Orchestrator",
              references: {},
              bundledSkills: [],
              bundledMcp: [],
              optionalLibrarySkills: [],
              optionalLibraryMcp: [],
              access: "workspace",
              nativeSubagentEligible: false,
              readOnly: true,
            },
          ],
          sharedSkills: [],
          references: {},
          templates: {},
          readOnly: true,
        },
      ];
    };
    const store = createHostStore(client);
    await store.start();
    await waitFor(() => expect(store.getState().workspaces.length).toBeGreaterThan(0), { timeout: 5000 });
    const wsId = store.getState().workspaces[0]!.id;
    const hostApi = Object.create(store, { isLocalWorkspace: { value: () => true } });
    const platform = webPlatform();
    const enI18n = createI18n("en");
    function DraftHarness() {
      const [uiStore] = useState(() => createUiStore(null));
      function DraftInner() {
        const overlays = useOverlays();
        return (
          <ShellContext.Provider
            value={
              {
                overlays,
                host: hostApi,
                ui: uiStore,
                go: vi.fn(),
                platform,
                t: enI18n.t,
                dests: { workbench: { Single: true } },
                scope: () => "workbench",
                group: () => createGroup([]),
              } as never
            }
          >
            <NewAgentDraft tabKey={`new:${wsId}`} />
            <OverlayLayer />
          </ShellContext.Provider>
        );
      }
      return (
        <HostProvider store={store}>
          <UiContext.Provider value={uiStore}>
            <I18nProvider i18n={enI18n}>
              <OverlayProvider>
                <DraftInner />
              </OverlayProvider>
            </I18nProvider>
          </UiContext.Provider>
        </HostProvider>
      );
    }
    try {
      render(<DraftHarness />);
      await waitFor(() => expect(suitesResolved).toBe(true), { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 20));

      // Open Suite picker in NewAgentDraft
      const suiteBtn = await screen.findByRole("button", { name: /Suite:/ }, { timeout: 5000 });
      fireEvent.click(suiteBtn);
      const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
      if (!studio) throw new Error("expected unified studio popover");
      const leftPane = studio.querySelector<HTMLElement>(".suite-popover-left") ?? studio;
      const crossHostRow = await within(leftPane).findByText("cross-host-offload", {}, { timeout: 5000 });
      fireEvent.click(crossHostRow.closest("button")!);

      // Even though grantOverride is null, effectiveGrant === "coordinator" unlocks the Peer Host picker button
      await waitFor(
        () => {
          expect(screen.getByRole("button", { name: /Allow cross-Host dispatch/ })).toBeTruthy();
        },
        { timeout: 5000 },
      );
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("renders a minimal compact dock in default mode and shows role count badge when active", () => {
    const onChangeSpy = vi.fn();
    const openPopoverSpy = vi.fn();

    const { container } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <OverlayProvider>
          <ShellContext.Provider value={{ overlays: { popover: openPopoverSpy }, go: vi.fn() } as never}>
            <DraftOrchBar
              suite={null}
              profile={null}
              suitesCatalog={SAMPLE_SUITES}
              profilesCatalog={SAMPLE_PROFILES}
              library={SAMPLE_LIBRARY}
              onChange={onChangeSpy}
            />
          </ShellContext.Provider>
        </OverlayProvider>
      </I18nProvider>,
    );

    // Default state shows whisper-quiet compact dock without extra quick-playbook clutter
    expect(container.querySelector(".new-orch-dock.is-compact")).toBeTruthy();
    expect(container.querySelectorAll(".orch-dock-bar").length).toBe(0);
    expect(container.querySelector(".orch-quick-strip")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /协作 Suite:/ }));
    expect(openPopoverSpy).toHaveBeenCalledTimes(1);

    // Active Suite state stays compact single-row popover-first with friendly title & active semantic styling
    cleanup();
    const active = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <OverlayProvider>
          <ShellContext.Provider value={{ overlays: { popover: openPopoverSpy }, go: vi.fn() } as never}>
            <DraftOrchBar
              suite="parallel-fanout"
              profile={null}
              suitesCatalog={SAMPLE_SUITES}
              profilesCatalog={SAMPLE_PROFILES}
              library={SAMPLE_LIBRARY}
              onChange={onChangeSpy}
            />
          </ShellContext.Provider>
        </OverlayProvider>
      </I18nProvider>,
    );
    expect(active.container.querySelector(".new-orch-dock.is-compact.is-suite-active")).toBeTruthy();
    expect(active.container.querySelectorAll(".orch-chain-arrow").length).toBe(0);
    expect(screen.getByRole("button", { name: /协作 Suite: parallel-fanout/ }).textContent).toContain("并行分治");
    expect(screen.queryByRole("button", { name: /授权档位/ })).toBeNull();
  });

  it("renders English Default label and revised copy with no duplicate Default badge", async () => {
    render(<Harness locale="en" initial={{ suite: null, profile: null }} />);
    const suiteBtn = screen.getByRole("button", { name: /Suite: Default/ });
    expect(suiteBtn.textContent).toContain("Default");
    expect(suiteBtn.textContent).not.toContain("Single Agent");

    fireEvent.click(suiteBtn);
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected unified studio popover");
    await within(studio).findAllByRole("tab");

    const suiteVanilla = studio.querySelector<HTMLButtonElement>(".op-row.is-vanilla");
    if (!suiteVanilla) throw new Error("expected Suite vanilla row");
    expect(suiteVanilla.querySelector("b")?.textContent).toBe("Default");
    expect(suiteVanilla.querySelector(".op-pill")).toBeNull();
    expect(suiteVanilla.querySelector(".op-row-desc")?.textContent).toBe("No preset workflow — full workspace access.");

    fireEvent.click(within(studio).getByRole("tab", { name: /Profiles/ }));
    const profileVanilla = studio.querySelector<HTMLButtonElement>(".op-row.is-vanilla");
    if (!profileVanilla) throw new Error("expected Profile vanilla row");
    expect(profileVanilla.querySelector("b")?.textContent).toBe("Default");
    expect(profileVanilla.querySelector(".op-pill")).toBeNull();
    expect(profileVanilla.querySelector(".op-row-desc")?.textContent).toBe(
      "No role override — general-purpose default.",
    );
  });

  it("exposes localized short titles and emblem icons for goal-driven and spec-driven built-in Suites", () => {
    const enI18n = createI18n("en");
    const zhI18n = createI18n("zh-CN");
    const enT = ((k: string) => enI18n.t(k as never)) as never;
    const zhT = ((k: string) => zhI18n.t(k as never)) as never;

    expect(suiteShortTitle(enT, "goal-driven")).toBe("Goal-Driven");
    expect(suiteShortTitle(zhT, "goal-driven")).toBe("目标驱动");
    expect(suiteShortTitle(enT, "spec-driven")).toBe("Spec-Driven");
    expect(suiteShortTitle(zhT, "spec-driven")).toBe("规格驱动");
    expect(suiteShortTitle(zhT, "pipeline")).toBe("阶段流水");

    expect(suiteEmblemIcon({ name: "goal-driven", mode: "hub-spoke", category: "delivery" })).toBe("goal");
    expect(suiteEmblemIcon({ name: "spec-driven", mode: "pipeline-dag", category: "delivery" })).toBe("spec");
  });
});

describe("<ComposerOrchChip> & active-conversation Suite/Profile switching", () => {
  it("normalizes an active Suite's entryProfile to null while preserving explicit role overrides", () => {
    const suites = resolveSuiteChoices(SAMPLE_SUITES, SAMPLE_LIBRARY, SAMPLE_PROFILES);
    expect(normalizeAgentOrchSelection("parallel-fanout", "coordinator", suites)).toEqual({
      suite: "parallel-fanout",
      profile: null,
    });
    expect(normalizeAgentOrchSelection("parallel-fanout", "reviewer", suites)).toEqual({
      suite: "parallel-fanout",
      profile: "reviewer",
    });
    expect(normalizeAgentOrchSelection(null, "researcher", suites)).toEqual({
      suite: null,
      profile: "researcher",
    });
    expect(normalizeAgentOrchSelection(null, null, suites)).toEqual({ suite: null, profile: null });
  });

  it("rolls back studio selection when async onChange rejects with an error", async () => {
    const onChangeSpy = vi.fn().mockResolvedValue("Host rejected update");
    const ui = createUiStore(null);
    function ChipHarness() {
      const overlays = useOverlays();
      return (
        <ShellContext.Provider value={{ overlays, ui, platform: webPlatform, go: vi.fn() } as never}>
          <ComposerOrchChip
            suite={null}
            profile={null}
            suitesCatalog={SAMPLE_SUITES}
            profilesCatalog={SAMPLE_PROFILES}
            library={SAMPLE_LIBRARY}
            onChange={onChangeSpy}
          />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <ChipHarness />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const chip = screen.getByRole("button", { name: /Suite: Default/ });
    fireEvent.click(chip);
    const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
    if (!studio) throw new Error("expected studio popover");
    const fanoutRow = await waitFor(() => {
      const row = studio.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]');
      if (!row) throw new Error("waiting for parallel-fanout row");
      return row;
    });
    fireEvent.click(fanoutRow);
    expect(onChangeSpy).toHaveBeenCalledWith({ suite: "parallel-fanout", profile: null });
    await waitFor(() => {
      expect(studio.querySelector(".op-row.is-vanilla")?.getAttribute("aria-checked")).toBe("true");
    });
  });

  it("switches Suite and Profile inside an already-started Conversation via agent.configure and restores permission mode on reset", async () => {
    const client = createFixtureClient({ script: false });
    const host = createHostStore(client);
    const ui = createUiStore(null);
    const commands: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const origCmd = client.command.bind(client);
    client.command = (async (type: string, input: Record<string, unknown>) => {
      commands.push({ type, payload: input });
      return origCmd(type as never, input as never);
    }) as typeof client.command;

    host.start();
    const targetAgent = await waitFor(() => {
      const hit = host
        .getState()
        .agents.find((a) => !a.archived && !a.nativeSubagent && a.state === "idle" && !a.suite && !a.profile);
      if (!hit) throw new Error("waiting for idle default fixture agent");
      return hit;
    });
    const initialPerm = targetAgent.permissionMode;

    function ConvHarness() {
      const overlays = useOverlays();
      const api = {
        host,
        ui,
        group: () => createGroup([`agent:${targetAgent.id}`]),
        overlays,
        platform: webPlatform,
        openTab: vi.fn(),
        replaceKey: vi.fn(),
        closeTab: vi.fn(),
        go: vi.fn(),
        openSettings: vi.fn(),
        actions: {},
      };
      return (
        <ShellContext.Provider value={api as never}>
          <Conversation agentId={targetAgent!.id} paneId="p1" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    try {
      render(
        <I18nProvider i18n={createI18n("en")}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <ConvHarness />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      // Keep the default action icon-only while preserving its accessible name and tooltip.
      const orchChip = await screen.findByRole("button", { name: /Suite: Default/ });
      expect(orchChip.textContent).toBe("");
      expect(orchChip.getAttribute("data-tip")).toContain("Default");
      expect(orchChip.querySelector('[data-ic="sparkles"]')).toBeTruthy();
      expect(orchChip.querySelector('[data-ic="down"]')).toBeNull();

      // Open 2-tab Studio popover and switch to "parallel-fanout" Suite
      fireEvent.click(orchChip);
      const studio = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
      if (!studio) throw new Error("expected studio popover in conversation");
      const fanoutRow = await waitFor(() => {
        const row = studio.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]');
        if (!row) throw new Error("waiting for parallel-fanout row");
        return row;
      });
      fireEvent.click(fanoutRow);

      await waitFor(() => {
        const a = host.getState().agents.find((x) => x.id === targetAgent.id);
        expect(a?.suite).toBe("parallel-fanout");
        expect(a?.profile).toBe("coordinator");
      });
      expect(commands.at(-1)).toMatchObject({
        type: "agent.configure",
        payload: {
          agentId: targetAgent.id,
          suite: "parallel-fanout",
          profile: null,
        },
      });
      // Entry profile collapses cleanly on the composer chip; studio auto-closed on pick
      const suiteChip = screen.getByRole("button", { name: /Suite: parallel-fanout/ });
      expect(suiteChip.classList.contains("is-active")).toBe(true);
      expect(suiteChip.textContent).toContain("Parallel Fan-Out");
      expect(suiteChip.querySelector('[data-ic="down"]')).toBeTruthy();
      expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();

      // Re-open studio, switch to Profiles tab and select read-only "reviewer"
      fireEvent.click(suiteChip);
      const studio2 = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
      if (!studio2) throw new Error("expected reopened studio popover in conversation");
      fireEvent.click(within(studio2).getByRole("tab", { name: /Profiles/ }));
      const reviewerRow = within(studio2).getByText("reviewer").closest("button");
      if (!reviewerRow) throw new Error("expected reviewer row");
      fireEvent.click(reviewerRow);

      await waitFor(() => {
        const a = host.getState().agents.find((x) => x.id === targetAgent.id);
        expect(a?.suite).toBe("parallel-fanout");
        expect(a?.profile).toBe("reviewer");
        expect(a?.permissionMode).toBe("read-only");
      });

      // Re-open studio and reset back to Default from studio footer -> clears suite/profile and restores prior permission mode
      fireEvent.click(screen.getByRole("button", { name: /Suite: parallel-fanout · reviewer/ }));
      const studio3 = document.querySelector<HTMLElement>('.pop.orch-studio-pop[role="dialog"]');
      if (!studio3) throw new Error("expected studio popover for reset");
      fireEvent.click(within(studio3).getByRole("button", { name: "Reset" }));
      await waitFor(() => {
        const a = host.getState().agents.find((x) => x.id === targetAgent.id);
        expect(a?.suite).toBeNull();
        expect(a?.profile).toBeNull();
        expect(a?.permissionMode).toBe(initialPerm);
        expect(screen.getByRole("button", { name: /Suite: Default/ }).textContent).toBe("");
      });
    } finally {
      host.stop();
      client.dispose();
    }
  }, 20_000);
});
