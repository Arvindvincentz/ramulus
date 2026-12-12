// @vitest-environment happy-dom
// Comprehensive Pet v2.0 UI integration tests:
// PetAvatar SVG engine, Unified Marketplace (fuzzy search, categories, icons, preflight/conflict, install, export, drag-drop),
// Plans All/Workbench/Pet source filter, Pet list, right sidebar panel,
// Outbox & 1.2s reconnect grace, PetStream virtualizer & progress retirement, and Settings registry boundaries.
import type { PetOutboxItem, PetSyncedDraft } from "@ramulus/client";
import { createHostStore } from "@ramulus/client";
import { DEFAULT_PET_APPEARANCE, type PetPublicMessage } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { PET_ACCESSORIES, PET_SPECIES } from "@ramulus/pet";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { livePetDestination as petDestination } from "../destinations/pet.tsx";
import { plansDestination } from "../destinations/plans.tsx";
import { createFixtureClient, type FixtureClient } from "../fixtures/index.ts";
import { HostProvider, useHostTree } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import { isSettingPageId, searchSettings } from "../settings/registry.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createGroup } from "../state/layout.ts";
import { defaultShortcutPrefs } from "../state/shortcuts.ts";
import { createUiStore, UiContext, useUi } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { resolvePetDisplayStatus } from "./display-status.ts";
import { fuzzyMarketScore } from "./MarketCard.tsx";
import { BrandSvg, normalizeBrandSlug } from "./MarketIcons.tsx";
import { PetAvatar } from "./PetAvatar.tsx";
import { PetComposer } from "./PetComposer.tsx";
import { PetList } from "./PetList.tsx";
import { PetMarketView } from "./PetMarketView.tsx";
import { PetPanel } from "./PetPanel.tsx";
import { PetSettingsView } from "./PetSettingsView.tsx";
import { filterVisibleStreamMessages, PetStream } from "./PetStream.tsx";
import { PetTurnDetailView } from "./PetTurnDetailView.tsx";
import { normalizePetTraceEntries } from "./pet-trace.ts";
import { usePetStream, usePetVoice } from "./use-pet.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  while (disposers.length) disposers.pop()?.();
});

function mountWithShell(
  renderBody: (ctx: {
    host: ReturnType<typeof createHostStore>;
    ui: ReturnType<typeof createUiStore>;
    api: ShellApi;
  }) => ReactNode,
  locale: "en" | "zh-CN" = "zh-CN",
  prepare?: (fixture: FixtureClient) => void,
) {
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  prepare?.(fixture);
  const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
  host.start();
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ prefs: { ...s.prefs, locale } }));
  const i18n = createI18n(locale);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();
  const openSettings = vi.fn();
  const openExternal = vi.fn();

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web", openExternal },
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
      openSettings,
      activeKey: () => "plans:overview",
      group: () => createGroup([]),
      dests: { workbench: {}, pet: petDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        {renderBody({ host, ui, api })}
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

  return { ...utils, host, ui, fixture, go, openTab, openExternal };
}

describe("Pet executor settings", () => {
  it("saves a worker model independently and restores its inherited selection", async () => {
    const { host } = mountWithShell(() => <PetSettingsView />, "en");
    const worker = await screen.findByRole("group", { name: "New matters executor" });
    const model = await within(worker).findByRole("button", { name: /GPT-5-Codex/ });
    await waitFor(() => expect(model.matches(":disabled")).toBe(false));
    fireEvent.click(model);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^GPT-5 gpt-5$/i }));
    const config = () => host.getState().petConfigs?.["pet-ramulus"];
    await waitFor(() =>
      expect(config()?.workerExec).toMatchObject({ mode: "override", executor: "codex", model: "gpt-5" }),
    );
    expect(config()?.mainExec.mode).toBe("inherit");
    expect(host.getState().petDefaults?.workerModel).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    const reset = within(worker).getByRole("button", { name: "Inherit Host default" });
    await waitFor(() => expect(reset.matches(":disabled")).toBe(false));
    fireEvent.click(reset);
    await waitFor(() =>
      expect(config()?.workerExec).toMatchObject({ mode: "inherit", executor: null, model: null, effort: null }),
    );
    expect(within(worker).getByRole("button", { name: /GPT-5-Codex/ })).toBeTruthy();
  });
});

describe("PetAvatar layered SVG engine", () => {
  it("renders animated head SVG for Ramulus by default and across all 17 animal species with colorways and accessories", () => {
    const { container, rerender } = render(<PetAvatar appearance={DEFAULT_PET_APPEARANCE} state="idle" size={64} />);
    expect(container.querySelector(".pet-avatar.is-svg")?.getAttribute("data-species")).toBe("ramulus");
    expect(container.querySelector("svg.pet-svg")).not.toBeNull();

    for (const species of PET_SPECIES) {
      rerender(
        <PetAvatar
          appearance={{
            ...DEFAULT_PET_APPEARANCE,
            speciesId: species.id,
            colorwayId: species.colorways[1]?.id ?? species.defaultColorwayId,
            accessoryId: PET_ACCESSORIES[2]?.id ?? "tangerine",
          }}
          state="wave"
          size={80}
          glow
        />,
      );
      const svg = container.querySelector("svg.pet-svg");
      expect(svg).not.toBeNull();
      expect(container.querySelector(".pet-avatar.is-svg")?.getAttribute("data-species")).toBe(species.id);
    }
  });
});

describe("MarketIcons & fuzzy search helpers", () => {
  it("renders brand SVGs for curated MCP entries and matches subsequence fuzzy queries", () => {
    const brands = [
      "github",
      "notion",
      "linear",
      "google-drive",
      "google-calendar",
      "slack",
      "figma",
      "sentry",
      "postgres",
    ] as const;
    for (const slug of brands) {
      const normalized = normalizeBrandSlug(slug);
      expect(normalized).toBe(slug);
      if (!normalized) throw new Error(`Expected brand slug: ${slug}`);
      const { container } = render(<BrandSvg slug={normalized} />);
      expect(container.querySelector("svg.mkt-tile-svg")).not.toBeNull();
      cleanup();
    }

    expect(fuzzyMarketScore(["GitHub MCP", "GitHub", "github"], "ghub")).toBeGreaterThan(0);
    expect(fuzzyMarketScore(["Daily Companion", "日常贴心伙伴"], "贴心")).toBeGreaterThan(0);
    expect(fuzzyMarketScore(["Daily Companion"], "zzzzz")).toBe(0);
  });
});

describe("Unified Pet Marketplace View (PetMarketView)", () => {
  it("renders rich icons, category pills, instant fuzzy search, preflight conflict detection, install, and export", async () => {
    const onAdopted = vi.fn();
    const onExportedTemplate = vi.fn();

    const ctx = mountWithShell(
      () => (
        <PetMarketView
          hostId="local"
          petId="pet-ramulus"
          petName="Ramulus"
          onAdopted={onAdopted}
          onExportedTemplate={onExportedTemplate}
        />
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await screen.findByText(/正在为 Ramulus 装配能力|pet\.market\.contextAssembling/);

    // Brand SVGs, live PetAvatar thumbnails, and concentric tiles all render cleanly
    await waitFor(() => {
      expect(document.querySelectorAll(".mkt-card").length).toBeGreaterThanOrEqual(8);
      expect(document.querySelector(".mkt-tile.is-avatar .pet-avatar.is-svg")).not.toBeNull();
      expect(document.querySelector(".mkt-tile.is-brand svg.mkt-tile-svg")).not.toBeNull();
    });

    // Fuzzy search filters instantly across Chinese/English titles & tags
    const searchInput = screen.getByPlaceholderText("搜索 Pet 模板、触发器、MCP、Skills 或形象…");
    fireEvent.change(searchInput, { target: { value: "抹茶" } });
    expect(screen.getByText("水豚 · 抹茶团子外观")).toBeTruthy();
    expect(screen.queryByText("Linear")).toBeNull();

    // Clear search and test category pill filtering ("Updates")
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("tab", { name: /可更新|pet\.market\.cat\.updates/ }));
    expect(screen.getByText("深度研究搭档")).toBeTruthy();
    expect(screen.queryByText("Linear")).toBeNull();

    // Switch to Triggers and verify preflight detects existing trigger slug conflict
    fireEvent.click(screen.getByRole("tab", { name: /触发预设/ }));
    const morningCard = document.querySelector<HTMLElement>('[data-market-slug="morning-brief"]');
    if (!morningCard) throw new Error("Expected morning-brief market card");
    fireEvent.click(within(morningCard).getByRole("button", { name: /^已安装$/ }));

    const preflightDialog = await screen.findByRole("dialog", { name: "安装前预检" });
    await within(preflightDialog).findByText("请先解决冲突后再安装。");
    const confirmInstallBtn = within(preflightDialog).getByRole("button", { name: "安装" }) as HTMLButtonElement;
    expect(confirmInstallBtn.disabled).toBe(true);
    fireEvent.click(within(preflightDialog).getByRole("button", { name: "取消" }));

    // Switch scope to "全部 Pet 共享" and verify 1-click instant install for zero-config Skill (no modal interruption)
    fireEvent.click(screen.getByRole("button", { name: "全部 Pet 共享" }));
    fireEvent.click(screen.getByRole("tab", { name: /Skills/ }));
    const skillCard = document.querySelector<HTMLElement>('[data-market-slug="frontend-design"]');
    if (!skillCard) throw new Error("Expected frontend-design skill card");
    fireEvent.click(within(skillCard).getByRole("button", { name: /^安装$/ }));

    await waitFor(() =>
      expect(onAdopted).toHaveBeenCalledWith(expect.objectContaining({ slug: "frontend-design" }), "host_shared"),
    );
    expect(screen.queryByRole("dialog", { name: "安装前预检" })).toBeNull();

    // Export sanitized Pet template
    fireEvent.click(screen.getByRole("button", { name: "导出模板" }));
    const exportDialog = await screen.findByRole("dialog", { name: "导出脱敏 Pet 模板" });
    fireEvent.click(within(exportDialog).getByRole("button", { name: "导出模板" }));
    await within(exportDialog).findByText("已导出脱敏模板");
    expect(onExportedTemplate).toHaveBeenCalledTimes(1);
    fireEvent.click(within(exportDialog).getByRole("button", { name: "完成" }));
  });

  it("runs drag-drop preflight for .ramulus-pet-pack.json and blocks packs containing secrets", async () => {
    const ctx = mountWithShell(() => <PetMarketView hostId="local" petId="pet-ramulus" petName="Ramulus" />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    const dropzone = await screen.findByLabelText("Drop .ramulus-pet-pack.json or Skill .md");
    const secretPack = {
      id: "mkt_bad_1",
      category: "skill",
      slug: "bad-secret-skill",
      title: "Leaked Key Skill",
      description: "Contains accidental secret",
      author: "External",
      version: "1.0.0",
      tags: ["skill"],
      iconKind: "tile",
      iconRef: "sparkles",
      installedTarget: "none",
      hasUpdate: false,
      payload: { token: "sk-proj-1234567890abcdefghij1234567890" },
    };
    const file = new File([JSON.stringify(secretPack)], "bad.ramulus-pet-pack.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => JSON.stringify(secretPack) });

    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
    const dlg = await screen.findByRole("dialog", { name: "Install preflight" });
    await within(dlg).findByText(/Potential credential detected/);
    expect((within(dlg).getByRole("button", { name: "Install" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("surfaces rejected Host command receipts as errors during local drop install and uses valid PetTriggerRuleInput fallback", async () => {
    const ctx = mountWithShell(() => <PetMarketView hostId="local" petId="pet-ramulus" petName="Ramulus" />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    const cmdSpy = vi.spyOn(ctx.host, "command").mockResolvedValueOnce({
      commandId: "cmd-rej-1",
      status: "rejected",
      result: null,
      error: { code: "quota_exceeded", message: "Trigger quota exceeded on Host" },
      at: Date.now(),
    });

    const dropzone = await screen.findByLabelText("Drop .ramulus-pet-pack.json or Skill .md");
    const triggerPack = {
      id: "mkt_drop_trig_1",
      category: "triggerPreset",
      slug: "custom-daily-digest",
      title: "Custom Daily Digest",
      description: "Summarize repo activity every morning",
      author: "Community",
      version: "1.0.0",
      tags: ["trigger"],
      iconKind: "tile",
      iconRef: "calendarClock",
      installedTarget: "none",
      hasUpdate: false,
      payload: {},
    };
    const file = new File([JSON.stringify(triggerPack)], "digest.ramulus-pet-pack.json", {
      type: "application/json",
    });
    Object.defineProperty(file, "text", { value: async () => JSON.stringify(triggerPack) });

    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
    const dlg = await screen.findByRole("dialog", { name: "Install preflight" });
    fireEvent.click(within(dlg).getByRole("button", { name: "Install" }));

    await within(dlg).findByText("Trigger quota exceeded on Host");
    expect(within(dlg).queryByText(/Installed/)).toBeNull();
    expect(cmdSpy).toHaveBeenCalledWith(
      "pet.trigger.upsert",
      expect.objectContaining({
        petId: "pet-ramulus",
        trigger: expect.objectContaining({
          slug: "custom-daily-digest",
          title: "Custom Daily Digest",
          enabled: true,
          instructionBrief: "Summarize repo activity every morning",
          source: expect.objectContaining({
            type: "schedule",
            cadence: { kind: "daily", hour: 9, minute: 0 },
          }),
        }),
      }),
    );
  });
});

describe("Plans destination All / Workbench / Pet source filter", () => {
  it("renders Pet schedules and filters between All, Workbench, and Pet cleanly", async () => {
    const SidebarBody = plansDestination.SidebarBody;
    const OverviewRender = plansDestination.tabs?.Render;
    if (!SidebarBody || !OverviewRender) throw new Error("Expected plansDestination views");

    const ctx = mountWithShell(
      () => (
        <div>
          <aside data-testid="plans-sidebar">
            <SidebarBody />
          </aside>
          <main data-testid="plans-main">
            <OverviewRender tabKey="plans:overview" paneId="p1" />
          </main>
        </div>
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().schedules.length).toBeGreaterThanOrEqual(2));
    const main = screen.getByTestId("plans-main");
    await waitFor(() => expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy());
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();

    // Filter to Pet only
    fireEvent.click(within(main).getByRole("button", { name: "Pet" }));
    expect(ctx.ui.getState().plansSourceFilter).toBe("pet");
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();
    expect(within(main).queryByText("夜间主分支回归巡检")).toBeNull();

    // Filter to Workbench only
    fireEvent.click(within(main).getByRole("button", { name: "工作台" }));
    expect(ctx.ui.getState().plansSourceFilter).toBe("workbench");
    expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy();
    expect(within(main).queryByText("Ramulus 每日晨报简报")).toBeNull();

    // Reset to All
    fireEvent.click(within(main).getByRole("button", { name: "全部" }));
    expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy();
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();
  });
});

describe("Pet status, list, header, right sidebar panel & Settings search anchors", () => {
  it("resolves one consistent status tone, announcement flag, and avatar pose across every Pet state", () => {
    const base = {
      petId: "p1",
      hostId: "h1",
      dataEpoch: "e1",
      slug: "ramulus",
      name: "Ramulus",
      isPrimary: true,
      pinned: false,
      status: "active" as const,
      nativeSessionState: "dormant" as const,
      hasNativeSession: false,
      lastReadSeq: 0,
      appearance: DEFAULT_PET_APPEARANCE,
      workspacePath: "~/.ramulus/pets/ramulus",
      isCustomDirectory: false,
      workspaceUnavailableReason: null,
      workspaceRevision: null,
      activeWorkerCount: 0,
      activeDelegationCount: 0,
      unreadCount: 0,
      blockingCount: 0,
      latestActivityAt: null,
      latestMessage: null,
      updatedAt: 0,
    };

    expect(resolvePetDisplayStatus(base)).toMatchObject({ tone: "ready", announce: false, pose: "idle" });
    expect(resolvePetDisplayStatus(base, { quiet: true })).toMatchObject({
      tone: "ready",
      announce: false,
      pose: "sleeping",
    });
    expect(resolvePetDisplayStatus(base, { online: false })).toMatchObject({
      tone: "offline",
      announce: true,
      pose: "sleeping",
    });
    expect(resolvePetDisplayStatus({ ...base, status: "workspace_unavailable" })).toMatchObject({
      tone: "error",
      announce: true,
      pose: "failed",
    });
    expect(resolvePetDisplayStatus({ ...base, status: "paused" })).toMatchObject({
      tone: "attention",
      announce: true,
      pose: "sleeping",
    });
    expect(resolvePetDisplayStatus({ ...base, blockingCount: 2, activeWorkerCount: 1 })).toMatchObject({
      tone: "attention",
      announce: true,
      live: true,
      pose: "waiting",
    });
    expect(resolvePetDisplayStatus({ ...base, activeWorkerCount: 2 })).toMatchObject({
      tone: "working",
      announce: true,
      live: true,
      pose: "running",
      labelValues: { n: 2 },
    });
  });

  it("lists Pets by Host with status and previews, switches Pets, renders Workbench-native Crumb/TopActions, and reuses Workbench FilesPanel in PetPanel", async () => {
    const Crumb = petDestination.Crumb;
    const TopActions = petDestination.TopActions;
    function Harness() {
      const tab = useUi((s) => s.rtab.pet ?? "activity");
      const pets = useHostTree((s) => s.pets);
      const selectedRef = useUi((s) => s.selectedPetRef);
      const active = pets.find((p) => p.petId === selectedRef?.petId) ?? pets[0] ?? null;
      const activeTabKey = active ? `pet-talk:${active.petId}` : null;
      return (
        <div>
          <div className="sbb">
            <PetList />
          </div>
          <Crumb tabKey={activeTabKey} />
          {TopActions ? <TopActions tabKey={activeTabKey} /> : null}
          <PetPanel tab={tab} activeKey={activeTabKey} seat="dock" />
        </div>
      );
    }
    const ctx = mountWithShell(() => <Harness />, "zh-CN");

    await waitFor(() => expect(ctx.host.getState().pets.length).toBeGreaterThanOrEqual(3));

    // Pinned Pets render in the top portrait showcase; unpinned Pets render as Host rows with 1-click Pin & More triggers.
    const pinnedTile = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
    expect(pinnedTile).toBeTruthy();
    expect(document.querySelector(".pet-pin-shelf")).not.toBeNull();
    const owlRow = await screen.findByRole("button", { name: "Owl · 代码审阅 · 处理中" });
    expect(owlRow.querySelector(".pet-row-preview-text")?.textContent?.trim()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Otter · 值守官" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Owl · 代码审阅 · 更多操作" }).length).toBeGreaterThanOrEqual(1);

    // 1-click pinning promotes any Pet into the top showcase; Primary Pet can also unpin freely.
    fireEvent.click(screen.getByRole("button", { name: "Owl · 代码审阅 · 置顶伙伴" }));
    await waitFor(() => expect(document.querySelectorAll(".pet-pin-item")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 取消置顶" }));
    await waitFor(() => expect(document.querySelectorAll(".pet-pin-item")).toHaveLength(1));
    // Re-pin Ramulus and unpin Owl to verify round-trip stability
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 置顶伙伴" }));
    await waitFor(() => expect(document.querySelectorAll(".pet-pin-item")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Owl · 代码审阅 · 取消置顶" }));
    await waitFor(() => expect(document.querySelectorAll(".pet-pin-item")).toHaveLength(1));

    // Switching Pets clears stale peeked turn IDs.
    const owlRowAgain = await screen.findByRole("button", { name: "Owl · 代码审阅 · 处理中" });
    const pinnedRamulus = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
    ctx.ui.getState().set(() => ({ petPeekRunId: "pt-ram-1" }));
    fireEvent.click(owlRowAgain);
    await waitFor(() => expect(ctx.ui.getState().selectedPetRef?.petId).toBe("pet-owl"));
    expect(ctx.ui.getState().petPeekRunId).toBeNull();
    expect(owlRowAgain.getAttribute("aria-current")).toBe("page");
    fireEvent.click(pinnedRamulus);
    await waitFor(() => expect(ctx.ui.getState().selectedPetRef?.petId).toBe("pet-ramulus"));

    // TopActions open Look Studio and Settings as real Pet Stage tabs.
    const studioBtn = screen.getAllByRole("button", { name: "形象工坊" })[0]!;
    fireEvent.click(studioBtn);
    expect(ctx.openTab).toHaveBeenCalledWith("pet-studio:pet-ramulus", { dest: "pet", beside: true });

    // Right sidebar exposes 4 tabs (Activity, Workspaces, Files, Computer).
    expect(petDestination.right?.tabs.map((tab) => tab.id)).toEqual(["activity", "workspaces", "files", "computer"]);

    // Activity: Needs you leads, then In progress with Workers.
    await screen.findByText("需要你");
    await screen.findByText("审阅发布前中英文文档对齐");
    expect(await screen.findByText("E2E 日志分诊")).toBeTruthy();

    // Files: reuses Workbench `<FilesPanel>` directly on virtual `petfs_<petId>` and opens files into Pet Stage tabs.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, pet: "files" } }));
    await screen.findByText("AGENTS.md");
    await screen.findByText("SOUL.md");
    const filterInput = screen.getByLabelText("搜索工作区");
    fireEvent.change(filterInput, { target: { value: "SOUL" } });
    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: "SOUL.md" })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: "AGENTS.md" })).toBeNull();
    });
    fireEvent.change(filterInput, { target: { value: "" } });
    const agentsRow = await screen.findByRole("treeitem", { name: "AGENTS.md" });
    fireEvent.click(agentsRow);
    expect(ctx.openTab).toHaveBeenCalledWith(
      "file:petfs_pet-ramulus:AGENTS.md",
      expect.objectContaining({ dest: "pet" }),
    );

    // Computer tab: session-first visual thumbnails, single switch toggle, and zero static rate-limit clutter.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, pet: "computer" } }));
    const compSwitch = await screen.findByRole("switch", { name: /电脑操控/ });
    expect(document.querySelector(".pet-comp-thumb")).not.toBeNull();
    fireEvent.click(compSwitch);
    await waitFor(() => expect(compSwitch.getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByText(/次\/分/)).toBeNull();

    // Legacy persisted `capabilities` tab falls back cleanly to Activity without exposing workspace grant clutter.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, pet: "capabilities" } }));
    await screen.findByText("需要你");
    expect(screen.queryByText("ramulus-pet-main")).toBeNull();
    expect(screen.queryByText("工作区访问权限")).toBeNull();
  });

  it("omits the redundant bottom New Pet button in the sidebar and allows deleting any Pet (including Default Pet) with auto-succession and 0-Pet empty state", async () => {
    const ctx = mountWithShell(
      () => (
        <div className="sbb">
          <PetList />
        </div>
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().pets.length).toBeGreaterThanOrEqual(3));

    // Sidebar list should not render the redundant bottom `+ 创建新 Pet` button (header `+` and Host section `+` already exist).
    expect(document.querySelector(".pet-list-add-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "创建新 Pet" })).toBeNull();

    // Default Pet (Ramulus) menu allows direct deletion without blocking.
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 更多操作" }));
    const defaultDeleteItem = await screen.findByRole("menuitem", { name: "删除" });
    expect(defaultDeleteItem.getAttribute("aria-disabled")).toBeNull();
    ctx.ui.getState().set((s) => ({
      selectedPetRef: { hostId: "local", dataEpoch: "epoch-fixture", petId: "pet-ramulus" },
      groups: { ...s.groups, "pet@pet-ramulus": createGroup(["pet-talk:pet-ramulus"]) },
    }));
    fireEvent.click(defaultDeleteItem);

    // Confirmation dialog explains auto-transfer of Default Pet status and deletes on confirm.
    const defaultDialog = await screen.findByRole("dialog", { name: "删除「Ramulus」？" });
    expect(defaultDialog.textContent).toContain("默认 Pet 身份将自动顺延");
    fireEvent.click(within(defaultDialog).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(ctx.host.getState().pets.some((p) => p.petId === "pet-ramulus")).toBe(false));
    expect(ctx.host.getState().primaryPetId).toBe("pet-owl");
    expect(ctx.ui.getState().selectedPetRef?.petId).toBe("pet-owl");
    expect(ctx.ui.getState().groups["pet@pet-ramulus"]).toBeUndefined();
    expect(await screen.findByText("已删除「Ramulus」")).toBeTruthy();

    // Delete remaining Pets down to 0 -> primaryPetId and selectedPetRef both clear cleanly.
    for (const remaining of [...ctx.host.getState().pets]) {
      const menuBtn = screen.getAllByRole("button", { name: `${remaining.name} · 更多操作` })[0]!;
      fireEvent.click(menuBtn);
      const delItem = await screen.findByRole("menuitem", { name: "删除" });
      fireEvent.click(delItem);
      const dlg = await screen.findByRole("dialog", { name: `删除「${remaining.name}」？` });
      fireEvent.click(within(dlg).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(ctx.host.getState().pets.some((p) => p.petId === remaining.petId)).toBe(false));
    }
    expect(ctx.host.getState().pets).toEqual([]);
    expect(ctx.host.getState().primaryPetId).toBeNull();
    expect(ctx.ui.getState().selectedPetRef).toBeNull();
  });

  it("does not expose a redundant global Settings Pet tab or legacy set.pet.* search anchors", () => {
    const zhI18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(zhI18n, key, values);
    const baseCtx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };
    expect(isSettingPageId("pet")).toBe(false);
    const petHits = searchSettings("pet", baseCtx);
    expect(petHits.some((h) => h.target?.startsWith("set.pet."))).toBe(false);
    expect(petHits.some((h) => h.target === "set.notify.section")).toBe(true);
    expect(petHits.some((h) => h.target === "set.rail.section")).toBe(true);
  });
});

describe("PetStream virtualizer, progress retirement & Outbox / 1.2s reconnect grace", () => {
  it("renders virtualized public rows, retires superseded progress updates cleanly, and displays Outbox & 1.2s reconnect grace banner", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");

    HTMLElement.prototype.getBoundingClientRect = function getRectMock() {
      return {
        width: 640,
        height: this.classList?.contains("pet-stream-scroll") ? 600 : 120,
        top: 0,
        left: 0,
        right: 640,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 120 });

    const onReconcile = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const onDismiss = vi.fn().mockResolvedValue(undefined);

    try {
      const baseMessages: PetPublicMessage[] = [
        {
          messageId: "pm-1",
          petId: "pet-ramulus",
          hostId: "local",
          seq: 1,
          role: "user",
          intent: null,
          urgency: "normal",
          matterId: null,
          turnId: null,
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "Summarize today's CI checks",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 20_000,
        },
        {
          messageId: "pm-prog-1",
          petId: "pet-ramulus",
          hostId: "local",
          seq: 2,
          role: "pet",
          intent: "progress",
          urgency: "normal",
          matterId: null,
          turnId: "pt-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "Collected 14 test suites from CI runner",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 15_000,
        },
        {
          messageId: "pm-ans-1",
          petId: "pet-ramulus",
          hostId: "local",
          seq: 3,
          role: "pet",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "pt-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "All 14 suites passed cleanly.",
          choices: [],
          artifacts: [],
          refs: [{ kind: "file", workspaceId: "w-main", path: "README.md" }],
          execSummary: {
            durationMs: 420,
            toolCount: 2,
            workerCount: 0,
            delegationCount: 0,
            publicDelivery: "published",
          },
          createdAt: Date.now() - 10_000,
        },
      ];

      const outboxItems: PetOutboxItem[] = [
        {
          commandId: "cmd-outbox-1",
          petId: "pet-ramulus",
          commandType: "pet.send",
          createdAt: Date.now() - 2_000,
          updatedAt: Date.now() - 1_000,
          payload: { text: "Queued follow-up check" },
          status: "unconfirmed",
          attemptCount: 2,
          errorCode: null,
          errorMessage: "Connection interrupted",
          receipt: null,
          reconciledAt: null,
          canExplicitRetry: true,
        },
      ];

      const phase = {
        type: "pet.phase",
        petId: "pet-ramulus",
        turnId: "pt-active",
        phase: "working",
        startedAt: Date.now(),
      } as const;
      function StreamHarness() {
        const stream = usePetStream("pet-ramulus");
        const voice = usePetVoice();
        const summary = useHostTree((s) => s.pets.find((p) => p.petId === "pet-ramulus") ?? null);
        const [showDisconnect, setShowDisconnect] = useState(false);
        const pets = stream.messages.length > 0 ? stream.messages : baseMessages;
        if (!summary) return null;
        return (
          <div>
            <button type="button" onClick={() => setShowDisconnect(true)}>
              trigger-reconnect-notice
            </button>
            <PetStream
              hostId="local"
              pet={summary}
              messages={pets}
              status="ready"
              error={null}
              hasOlder={false}
              hasNewer={false}
              loadingOlder={false}
              loadingNewer={false}
              loadOlder={stream.loadOlder}
              loadNewer={stream.loadNewer}
              reload={stream.reload}
              scrollAnchorSeq={null}
              setScrollAnchorSeq={stream.setScrollAnchorSeq}
              phase={phase}
              phaseLive={!showDisconnect}
              outbox={outboxItems}
              disconnectNoticeVisible={showDisconnect}
              voice={voice}
              onAnswerChoice={stream.answerChoice}
              onCancelTurn={stream.cancelTurn}
              onReconcileOutbox={onReconcile}
              onRetryOutbox={onRetry}
              onDismissOutbox={onDismiss}
              onUsePrompt={() => {}}
            />
          </div>
        );
      }

      const ctx = mountWithShell(() => <StreamHarness />, "en");
      await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

      // Virtualized public rows render cleanly & superseded progress updates are retired without milestone pills
      await waitFor(() => expect(document.querySelectorAll(".pet-vrow").length).toBeGreaterThanOrEqual(2));
      expect(document.querySelector(".pet-milestones")).toBeNull();
      expect(document.querySelector(".pet-milestones-toggle")).toBeNull();
      expect(document.querySelector('[data-row-key="pm-ram-2"]')).toBeNull();
      expect(document.querySelector('[data-row-key="pm-ram-3"]')).toBeNull();
      expect(screen.getByText(/已完成主工作区巡检|Workspace looks clean/)).toBeTruthy();
      for (const selector of [".pet-msg-user-bubble", ".pet-msg-body"]) {
        const message = document.querySelector(selector)!;
        const press = new PointerEvent("contextmenu", { bubbles: true, cancelable: true, pointerType: "touch" });
        expect(fireEvent(message, press)).toBe(true);
        expect(screen.queryByRole("menu")).toBeNull();
      }

      // filterVisibleStreamMessages retires settled progress updates while keeping only the latest live progress
      const filtered = filterVisibleStreamMessages([
        ...baseMessages,
        { ...baseMessages[1]!, messageId: "m-live-1", seq: 4, turnId: "t-live", text: "Step 1…" },
        { ...baseMessages[1]!, messageId: "m-live-2", seq: 5, turnId: "t-live", text: "Step 2…" },
      ]);
      expect(filtered.map((m) => m.messageId)).toEqual(["pm-1", "pm-ans-1", "m-live-2"]);

      // Outbox card exposes Reconcile, Retry, and Dismiss actions
      expect(screen.getByText("Queued follow-up check")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
      expect(onReconcile).toHaveBeenCalledWith("cmd-outbox-1");
      fireEvent.click(screen.getByRole("button", { name: "Retry send" }));
      expect(onRetry).toHaveBeenCalledWith("cmd-outbox-1");
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(onDismiss).toHaveBeenCalledWith("cmd-outbox-1");

      // 1.2s reconnect grace: hidden during brief disconnect, shown when disconnectNoticeVisible becomes true
      expect(screen.queryByText("Reconnecting to Host… showing cached messages")).toBeNull();
      expect(typeof ctx.host.getState().silentReconnectGrace).toBe("boolean");
      expect(document.querySelector('.pet-phase-bar[data-tone="working"] .shine')).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "trigger-reconnect-notice" }));
      expect(screen.getByText("Reconnecting to Host… showing cached messages")).toBeTruthy();
      expect(document.querySelector(".pet-phase-bar .shine")).toBeNull();
      expect(document.querySelector('.pet-phase-dot[data-tone="idle"]')).toBeTruthy();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
    }
  });

  it("shows cross-device SyncedDraftBanner in PetComposer and keeps new input across a delayed send", async () => {
    let confirm!: () => void;
    const delayed = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const onSend = vi.fn(() => delayed);

    function PetComposerHarness() {
      const summary = useHostTree((s) => s.pets.find((p) => p.petId === "pet-ramulus") ?? null);
      const pets = useHostTree((s) => s.pets);
      const voice = usePetVoice();
      const [draft, setDraftState] = useState<PetSyncedDraft | null>(null);
      if (!summary) return null;
      return (
        <PetComposer
          pet={summary}
          pets={pets}
          matters={[]}
          activeMatter={null}
          draft={draft}
          setDraft={(text, opts) =>
            setDraftState({
              petId: "pet-ramulus",
              text,
              matterId: opts?.matterId ?? null,
              mode: opts?.mode ?? "queue",
              updatedAt: Date.now(),
              deviceId: null,
            })
          }
          clearDraft={async () => setDraftState(null)}
          voice={voice}
          onClearMatter={() => {}}
          onSend={onSend}
        />
      );
    }

    const ctx = mountWithShell(() => <PetComposerHarness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".composer .composer-editor")).not.toBeNull());

    // Save a remote Pet draft on Host → live SSE pushes it straight into PetComposer
    await ctx.fixture.saveSyncedDraft!("pet", "pet-ramulus", {
      text: "帮我整理一下今天的待办事项",
      deviceId: "dev-iphone-pet",
      deviceName: "iPhone 16 Pro",
      devicePlatform: "mobile",
    });

    const banner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".continuity-draft");
      if (!el) throw new Error("Expected Pet SyncedDraftBanner");
      return el;
    });
    expect(within(banner).getByText(/来自 iPhone 16 Pro 的草稿/)).toBeTruthy();
    expect(within(banner).getByText("帮我整理一下今天的待办事项")).toBeTruthy();

    // Restore puts text into the shared ComposerEditor
    fireEvent.click(within(banner).getByRole("button", { name: "填入" }));
    await waitFor(() => {
      const editor = document.querySelector<HTMLElement>(".composer .composer-editor");
      expect(editor?.textContent).toBe("帮我整理一下今天的待办事项");
    });

    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ syncedDraftRevision: 1 })));
    const editor = document.querySelector<HTMLElement>(".composer .composer-editor")!;
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "下一条消息" }));
    confirm();
    await waitFor(() => expect(document.querySelector(".composer .send.morph .spin")).toBeNull());
    expect(editor.textContent).toBe("下一条消息");

    // Save another remote Pet draft and click Discard → deletes from Host
    await ctx.fixture.saveSyncedDraft!("pet", "pet-ramulus", {
      text: "不要的另一条 Pet 草稿",
      deviceId: "dev-ipad-pet",
      deviceName: "iPad Air",
      devicePlatform: "web",
    });
    const nextBanner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".continuity-draft");
      if (!el || !el.textContent?.includes("iPad Air")) throw new Error("Expected iPad Pet draft banner");
      return el;
    });
    fireEvent.click(within(nextBanner).getByRole("button", { name: /丢弃|取消/ }));
    await waitFor(async () => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(await ctx.fixture.getSyncedDraft!("pet", "pet-ramulus")).toBeNull();
    });
  });

  it("reuses Workbench ComposerEditor, ComposerTriggerPop, Exec/Model chips, and running send-split + stopb", async () => {
    const onSend = vi.fn(async () => true);
    const onStop = vi.fn(async () => true);
    const onConfigureExec = vi.fn(async () => true);

    function Harness() {
      const summary = useHostTree((s) => s.pets.find((p) => p.petId === "pet-ramulus") ?? null);
      const pets = useHostTree((s) => s.pets);
      const voice = usePetVoice();
      const [running, setRunning] = useState(false);
      if (!summary) return null;
      return (
        <div>
          <button type="button" onClick={() => setRunning((v) => !v)}>
            toggle-running
          </button>
          <PetComposer
            pet={summary}
            pets={pets}
            matters={[
              {
                matterId: "mat-release",
                petId: summary.petId,
                slug: "release-check",
                title: "发布巡检",
                status: "active",
                coordinationId: null,
                linkedWorkerIds: [],
                linkedAgentRefs: [],
                linkedDelegationIds: [],
                fileRelPath: "matters/release-check.md",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]}
            activeMatter={null}
            running={running}
            onStop={onStop}
            onConfigureExec={onConfigureExec}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={onSend}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <Harness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".dock.pet-composer-dock .composer")).not.toBeNull());

    // Idle state: circular .send.morph (no always-visible queue/steer segmented toggle) + ExecChip + ModelChip
    expect(document.querySelector(".composer .send.morph")).not.toBeNull();
    expect(document.querySelector(".composer .send-split")).toBeNull();
    expect(document.querySelector(".composer .stopb")).toBeNull();
    expect(document.querySelector(".composer .chip.prof")).not.toBeNull();
    expect(document.querySelector(".composer .chip.model")).not.toBeNull();

    // Clicking @ opens shared ComposerTriggerPop with Matters, Workspaces & sibling Pets
    fireEvent.click(document.querySelector(".composer .chip.mention-toggle")!);
    const pop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".composer .pop.mention-pop.trigger-pop");
      if (!el) throw new Error("Expected shared ComposerTriggerPop");
      return el;
    });
    expect(within(pop).getByText("发布巡检")).toBeTruthy();

    // Selecting a Matter inserts an atomic inline token and sends structured PetMessageRef
    fireEvent.click(within(pop).getByText("发布巡检"));
    await waitFor(() => {
      expect(document.querySelector('.composer .inline-material[data-token-ref="matter:mat-release"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "queue",
        refs: [expect.objectContaining({ kind: "matter", matterId: "mat-release", slug: "release-check" })],
      }),
    );

    // Running state: empty shows .stopb (no .send-split); typing reveals .send-split.has-alt (steer + queue)
    fireEvent.click(screen.getByRole("button", { name: "toggle-running" }));
    await waitFor(() => expect(document.querySelector(".composer .stopb")).not.toBeNull());
    expect(document.querySelector(".composer .send-split")).toBeNull();

    const editor = document.querySelector<HTMLElement>(".composer .composer-editor")!;
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "先聚焦移动端断点" }));
    await waitFor(() => {
      expect(document.querySelector(".composer .send-split.has-alt")).not.toBeNull();
      expect(document.querySelector('.composer .send.queue-send[data-how="steer"]')).not.toBeNull();
      expect(document.querySelector('.composer .send-alt[data-how="queue"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('.composer .send.queue-send[data-how="steer"]')!);
    await waitFor(() =>
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ text: "先聚焦移动端断点", mode: "steer" })),
    );
    fireEvent.click(document.querySelector(".composer .stopb")!);
    await waitFor(() => expect(onStop).toHaveBeenCalledTimes(1));
  });

  it("defaults PetComposer to resting capsule across empty, active-matter, split-context, draft, and Pet switches, blooming on focus and folding on Escape", async () => {
    function CapsuleHarness() {
      const pets = useHostTree((s) => s.pets);
      const [petIdx, setPetIdx] = useState(0);
      const [isEmpty, setIsEmpty] = useState(true);
      const pet = pets[petIdx] ?? pets[0] ?? null;
      const voice = usePetVoice();
      if (!pet) return null;
      return (
        <div>
          <button type="button" onClick={() => setIsEmpty((v) => !v)}>
            toggle-empty
          </button>
          <button type="button" onClick={() => setPetIdx((i) => (i + 1) % Math.max(1, pets.length))}>
            switch-pet
          </button>
          <PetComposer
            pet={pet}
            pets={pets}
            matters={[
              {
                matterId: "mat-cap",
                petId: pet.petId,
                slug: "capsule-check",
                title: "胶囊形态巡检",
                status: "active",
                coordinationId: null,
                linkedWorkerIds: [],
                linkedAgentRefs: [],
                linkedDelegationIds: [],
                fileRelPath: "matters/capsule-check.md",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]}
            activeMatter={{
              matterId: "mat-cap",
              petId: pet.petId,
              slug: "capsule-check",
              title: "胶囊形态巡检",
              status: "active",
              coordinationId: null,
              linkedWorkerIds: [],
              linkedAgentRefs: [],
              linkedDelegationIds: [],
              fileRelPath: "matters/capsule-check.md",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }}
            stageContext={{
              key: "file:w-1:README.md",
              tabKey: "file:w-1:README.md",
              label: "README.md",
              icon: "file",
              ref: { kind: "file", workspaceId: "w-1", path: "README.md" },
            }}
            isEmpty={isEmpty}
            draft={{
              petId: pet.petId,
              text: "Unfocused draft stays capsule",
              matterId: "mat-cap",
              mode: "queue",
              updatedAt: 1000,
              deviceId: null,
            }}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={async () => true}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <CapsuleHarness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".composer.pet-composer");
      if (!el) throw new Error("Expected .composer.pet-composer");
      return el;
    });

    // Empty chat with activeMatter + passive stageContext + unfocused saved draft still defaults to capsule!
    expect(composer.dataset.petCapsule).toBe("true");
    expect(composer.dataset.petExpanded).toBeUndefined();
    expect(composer.dataset.empty).toBe("true");
    expect(composer.dataset.hasDraft).toBe("true");
    expect(composer.dataset.hasMaterials).toBeUndefined();
    expect(composer.querySelector(".composer-surface")).not.toBeNull();

    // Non-empty chat also defaults to capsule
    fireEvent.click(screen.getByRole("button", { name: "toggle-empty" }));
    await waitFor(() => expect(composer.dataset.empty).toBeUndefined());
    expect(composer.dataset.petCapsule).toBe("true");
    expect(composer.dataset.petExpanded).toBeUndefined();

    // Focusing the editor blooms the capsule
    const editor = composer.querySelector<HTMLElement>(".composer-editor")!;
    fireEvent.focusIn(editor);
    await waitFor(() => expect(composer.dataset.petExpanded).toBe("true"));

    // Pressing Escape blurs and folds back to the resting capsule even with draft text present
    fireEvent.focus(editor);
    fireEvent.keyDown(composer, { key: "Escape" });
    fireEvent.focusOut(composer);
    await waitFor(() => expect(composer.dataset.petExpanded).toBeUndefined());

    // Clicking Send directly on the resting capsule does not prematurely jolt/expand it
    const sendBtn = composer.querySelector<HTMLElement>(".send.morph")!;
    fireEvent.focusIn(sendBtn);
    expect(composer.dataset.petExpanded).toBeUndefined();
  });
});

describe("Pet mode UX overhaul regressions", () => {
  it("coalesces fragmented trace deltas, pairs tool calls, aggregates tokens, filters semantically, and gates Raw JSON behind toggle", async () => {
    const normalized = normalizePetTraceEntries([
      { ts: 1000, type: "reasoning.delta", key: "r1", delta: "Checking " },
      { ts: 1010, type: "reasoning.delta", key: "r1", delta: "workspace files." },
      {
        ts: 1020,
        type: "tool.started",
        callId: "c1",
        toolKind: "read",
        title: "Read SOUL.md",
        input: { path: "SOUL.md" },
      },
      { ts: 1250, type: "tool.done", callId: "c1", status: "ok", output: "# Soul notes" },
      { ts: 1300, type: "text.delta", key: "t1", delta: "Everything looks " },
      { ts: 1320, type: "text.delta", key: "t1", delta: "healthy." },
      { ts: 1330, type: "text.done", key: "t1", text: "Everything looks healthy." },
      { ts: 1340, type: "error", code: "warn", message: "Non-fatal cache notice" },
      { ts: 1350, type: "usage", inputTokens: 420, outputTokens: 180, cachedTokens: 100, costUsd: 0.0024 },
    ]);

    expect(normalized.steps.map((s) => s.kind)).toEqual(["thinking", "tool", "reply", "error"]);
    const toolStep = normalized.steps[1];
    expect(toolStep?.kind).toBe("tool");
    if (toolStep?.kind === "tool") {
      expect(toolStep.durationMs).toBe(230);
      expect(toolStep.title).toBe("Read SOUL.md");
      expect(toolStep.outputText).toContain("# Soul notes");
    }
    expect(normalized.usage?.inputTokens).toBe(420);
    expect(normalized.usage?.outputTokens).toBe(180);

    // Semantic trace cleanup: `cat <abs>/SOUL.md` becomes a readable `read` tool entry with clean relative title;
    // `"$RAMULUS_CLI_BIN" ...` collapses into `ramulus ...`.
    const { buildPetTurnThreadEntries } = await import("./pet-trace.ts");
    const semanticNorm = normalizePetTraceEntries([
      {
        ts: 1000,
        type: "tool.started",
        callId: "c-cat",
        toolKind: "execute",
        title: "cat /Users/dev/.ramulus/pets/shiba/SOUL.md",
      },
      { ts: 1200, type: "tool.done", callId: "c-cat", status: "completed", output: "# Shiba" },
      {
        ts: 1300,
        type: "tool.started",
        callId: "c-cli",
        name: "bash",
        input: { command: '"$RAMULUS_CLI_BIN" pet status --json' },
      },
      { ts: 1600, type: "tool.done", callId: "c-cli", status: "completed", output: "{}" },
    ]);
    const built = buildPetTurnThreadEntries({
      turn: {
        turnId: "turn-sem",
        petId: "pet-shiba",
        priority: "P0",
        sourceKind: "chat",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: null,
        status: "completed",
        publicDelivery: "published",
        silenceReason: null,
        executor: "codex",
        model: null,
        nativeSessionId: null,
        sessionResetReason: null,
        workspaceRevision: null,
        inputPreview: "hello",
        traceRelPath: null,
        toolCount: 2,
        error: null,
        queuedAt: 900,
        startedAt: 950,
        endedAt: 1700,
      },
      steps: semanticNorm.steps,
      usage: semanticNorm.usage,
      petWorkspacePath: "/Users/dev/.ramulus/pets/shiba",
      includePrompt: true,
      isLive: false,
    });
    const toolEntries = built.flatMap((e) => (e.k === "tools" ? e.items : []));
    expect(toolEntries[0]?.toolKind).toBe("read");
    expect(toolEntries[0]?.title).toBe("SOUL.md");
    expect(toolEntries[0]?.locations?.[0]?.path).toBe("SOUL.md");
    expect(toolEntries[1]?.title).toBe("ramulus pet status --json");

    // Mount PetTurnDetailView against fixture client (turn-1)
    const ctx = mountWithShell(
      () => (
        <PetTurnDetailView
          petId="pet-ramulus"
          turn={{
            turnId: "turn-1",
            petId: "pet-ramulus",
            priority: "P0",
            sourceKind: "chat",
            triggerId: null,
            triggerRunId: null,
            untrustedSource: false,
            grantCap: null,
            status: "completed",
            publicDelivery: "published",
            silenceReason: null,
            executor: "claude",
            model: "claude-sonnet-4-6",
            nativeSessionId: null,
            sessionResetReason: null,
            workspaceRevision: null,
            inputPreview: "请巡检发布前文档对齐情况",
            traceRelPath: null,
            toolCount: 2,
            error: null,
            queuedAt: Date.now() - 4000,
            startedAt: Date.now() - 3900,
            endedAt: Date.now() - 1200,
          }}
        />
      ),
      "en",
    );
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    const streamRegion = await screen.findByRole("region", { name: "Execution trace" });
    expect(streamRegion.classList.contains("conv")).toBe(true);
    await waitFor(() => {
      expect(streamRegion.querySelector(".m.user")).not.toBeNull();
      expect(streamRegion.querySelector(".tool-wrap, .act-line, .m.prose")).not.toBeNull();
    });

    // Raw JSON is off by default
    expect(screen.queryByRole("region", { name: "Raw JSON" })).toBeNull();

    // Filtering to Tools focuses strictly on tool activity (hiding user prompt & prose replies)
    fireEvent.click(screen.getByRole("button", { name: /^Tools/ }));
    await waitFor(() => {
      expect(streamRegion.querySelector(".m.user")).toBeNull();
      expect(streamRegion.querySelector(".m.prose")).toBeNull();
      expect(streamRegion.querySelector(".tool-wrap, .act-line")).not.toBeNull();
    });

    // Toggling Raw JSON reveals raw events cleanly
    fireEvent.click(screen.getByRole("button", { name: /Raw JSON/ }));
    expect(await screen.findByRole("region", { name: "Raw JSON" })).toBeTruthy();
  });

  it("hides settled Accepted outbox duplicates and restricts Received receipt to the trailing unanswered user turn", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    HTMLElement.prototype.getBoundingClientRect = () => ({
      width: 640,
      height: 480,
      top: 0,
      left: 0,
      bottom: 480,
      right: 640,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 480 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 64 });

    try {
      const messages: PetPublicMessage[] = [
        {
          messageId: "m-user-1",
          petId: "pet-ramulus",
          hostId: "local",
          seq: 1,
          role: "user",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "t-1",
          clientCommandId: "cmd-hello-1",
          sourceKind: "chat",
          sourceLabel: null,
          text: "hello",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 86_400_000,
        },
        {
          messageId: "m-pet-1",
          petId: "pet-ramulus",
          hostId: "local",
          seq: 2,
          role: "pet",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "t-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "汪！我是小柴，今天有什么想一起搞定的？",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 86_399_000,
        },
      ];
      const staleAcceptedOutbox: PetOutboxItem[] = [
        {
          commandId: "cmd-hello-1",
          petId: "pet-ramulus",
          commandType: "pet.send",
          payload: { text: "hello", mode: "queue" },
          status: "accepted",
          attemptCount: 1,
          errorCode: null,
          errorMessage: null,
          createdAt: Date.now() - 86_400_000,
          updatedAt: Date.now() - 86_400_000,
          receipt: {
            commandId: "cmd-hello-1",
            status: "accepted",
            result: { messageId: "m-user-1" },
            error: null,
            at: 1,
          },
          reconciledAt: null,
          canExplicitRetry: false,
        },
        {
          commandId: "cmd-pending-2",
          petId: "pet-ramulus",
          commandType: "pet.send",
          payload: { text: "still sending now", mode: "queue" },
          status: "sending",
          attemptCount: 1,
          errorCode: null,
          errorMessage: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          receipt: null,
          reconciledAt: null,
          canExplicitRetry: false,
        },
      ];

      function Harness() {
        const summary = useHostTree((s) => s.pets.find((p) => p.petId === "pet-ramulus") ?? null);
        const stream = usePetStream("pet-ramulus");
        const voice = usePetVoice();
        if (!summary) return null;
        return (
          <PetStream
            hostId="local"
            pet={summary}
            messages={messages}
            status="ready"
            error={null}
            hasOlder={false}
            hasNewer={false}
            loadingOlder={false}
            loadingNewer={false}
            loadOlder={stream.loadOlder}
            loadNewer={stream.loadNewer}
            reload={stream.reload}
            scrollAnchorSeq={null}
            setScrollAnchorSeq={stream.setScrollAnchorSeq}
            phase={null}
            phaseLive={false}
            outbox={staleAcceptedOutbox}
            disconnectNoticeVisible={false}
            voice={voice}
            onAnswerChoice={stream.answerChoice}
            onCancelTurn={stream.cancelTurn}
            onReconcileOutbox={stream.reconcileOutbox}
            onRetryOutbox={stream.retryOutbox}
            onDismissOutbox={stream.dismissOutbox}
            onUsePrompt={() => {}}
          />
        );
      }

      const ctx = mountWithShell(() => <Harness />, "en");
      await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getByText("汪！我是小柴，今天有什么想一起搞定的？")).toBeTruthy());

      // Stale "Accepted" duplicate for "hello" MUST be pruned; only ONE "hello" appears, and no dangling "Received"
      expect(screen.getAllByText("hello")).toHaveLength(1);
      expect(screen.queryByText("Received")).toBeNull();
      expect(document.querySelector(".pet-outbox-card")).toBeNull();

      // Active sending outbox renders as a unified right-aligned user bubble
      expect(screen.getByText("still sending now")).toBeTruthy();
      expect(document.querySelector(".pet-msg.is-user.pet-outbox-entry")).not.toBeNull();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
    }
  });

  it("renders redesigned PetPanel Hero + 2x2 Bento + inline Recent Turns and redesigned PetSettingsView with tone presets, standing rules, resolved grants, and Host Defaults switches", async () => {
    const ctx = mountWithShell(() => <PetPanel tab="activity" />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    // Companion Hero Card + 2x2 Bento workspace grid + Recent Turns card
    expect(document.querySelector(".pet-hero-card")).not.toBeNull();
    expect(document.querySelectorAll(".pet-bento-tile")).toHaveLength(4);
    expect(document.querySelector(".pet-turns-card")).not.toBeNull();

    cleanup();

    // Hold the configuration behind a retry so a fast edit cannot be overwritten by initial hydration.
    let releaseConfig!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const settingsCtx = mountWithShell(
      () => <PetSettingsView />,
      "en",
      (fixture) => {
        const pet = fixture.pet!;
        const get = pet.get.bind(pet);
        vi.spyOn(pet, "get")
          .mockRejectedValueOnce(new Error("Pet config interrupted"))
          .mockImplementationOnce(async (...args) => {
            await pending;
            return get(...args);
          });
      },
    );
    await waitFor(() => expect(settingsCtx.host.getState().connection).toBe("live"));
    const configError = await screen.findByRole("alert");
    expect(configError.textContent).toContain("Pet config interrupted");
    expect(document.querySelector(".pet-cfg-preset-chip")).toBeNull();
    fireEvent.click(within(configError).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(document.querySelector(".pet-cfg-preset-chip")).toBeNull();
    releaseConfig();
    await waitFor(() => expect(document.querySelector(".pet-cfg-hero")).not.toBeNull());

    // Streamlined Pet Settings: no 6-pill jump bar, no duplicated Session Reset rows, and one-click Workspace access card
    expect(document.querySelectorAll(".pet-cfg-nav-pill")).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Reset session" })).toHaveLength(1);
    expect(screen.getByText("Workspace access")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow all workspaces" })).toBeTruthy();

    // Reuses shared PermissionModeCards radio group (read-only / ask / auto / full)
    const permGroup = screen.getByRole("radiogroup", { name: "Default permission mode" });
    expect(within(permGroup).getAllByRole("radio")).toHaveLength(4);

    // Clicking a Tone preset activates dirty Save state
    const presetChip = document.querySelector<HTMLButtonElement>(".pet-cfg-preset-chip");
    if (!presetChip) throw new Error("Expected tone preset chip");
    fireEvent.click(presetChip);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    // Adding a Standing Rule appends a new interactive rule row
    const beforeRules = document.querySelectorAll(".pet-rule-item").length;
    const ruleInput = screen.getByPlaceholderText("One clear rule to follow across conversations.");
    fireEvent.change(ruleInput, { target: { value: "Prefer concrete examples" } });
    fireEvent.click(screen.getByRole("button", { name: "Add a rule" }));
    expect(document.querySelectorAll(".pet-rule-item")).toHaveLength(beforeRules + 1);

    // Switch to Host Defaults tab: default executors, shared permission mode cards, and 3-way workspace policy
    fireEvent.click(screen.getAllByRole("button", { name: "Host defaults" })[0]!);
    await waitFor(() => {
      const hostPermGroup = screen.getByRole("radiogroup", { name: "Default permission mode" });
      expect(within(hostPermGroup).getAllByRole("radio")).toHaveLength(4);
    });
    expect(screen.getByText("Default workspace access")).toBeTruthy();
    expect(screen.getByRole("button", { name: "All workspaces" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "5 min" })).toBeNull();
  });

  it("reuses shared PermChip in PetComposer and shared ApprovalRequestCard in PetPermissionCard", async () => {
    const onConfigPerm = vi.fn().mockResolvedValue(undefined);
    const onAnswerPerm = vi.fn().mockResolvedValue(undefined);
    const { PetPermissionCard } = await import("./PetPermissionCard.tsx");
    const { PetComposer } = await import("./PetComposer.tsx");

    function Harness() {
      const pets = useHostTree((s) => s.pets);
      const pet = pets[0];
      const petDefaults = useHostTree((s) => s.petDefaults);
      const voice = usePetVoice();
      if (!pet) return null;
      return (
        <div>
          <PetPermissionCard
            permission={{
              requestId: "req-1",
              petId: pet.petId,
              turnId: "turn-1",
              action: "Run pnpm test",
              toolName: "shell",
              command: "pnpm test",
              detail: "Execute test runner",
              allowAlways: true,
              createdAt: Date.now(),
            }}
            onAnswer={onAnswerPerm}
          />
          <PetComposer
            pet={pet}
            pets={pets}
            matters={[]}
            activeMatter={null}
            hostDefaults={petDefaults}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onConfigurePermission={onConfigPerm}
            onClearMatter={() => {}}
            onSend={async () => {}}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <Harness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    // Shared ApprovalRequestCard renders unified `.card.ask.approval-card` with Disclosure technical detail
    const card = document.querySelector<HTMLElement>(".card.ask.approval-card");
    expect(card).not.toBeNull();
    expect(card?.querySelector("details.approval-tech")).not.toBeNull();
    fireEvent.click(within(card!).getByRole("button", { name: "仅允许本次" }));
    await waitFor(() => expect(onAnswerPerm).toHaveBeenCalledWith("turn-1", "req-1", "allow"));

    // Shared icon-only PermChip renders inside PetComposer and triggers onConfigurePermission
    const permChip = await screen.findByRole("button", { name: /^权限：/ });
    expect(permChip.classList.contains("icon")).toBe(true);
    fireEvent.click(permChip);
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /自动判断/ }));
    await waitFor(() => expect(onConfigPerm).toHaveBeenCalledWith("auto"));
  });

  it("omits the floating top-right search/export toolbar in PetTalkView while preserving Cmd+F search", async () => {
    const { PetTalkView } = await import("./PetTalkView.tsx");
    const ctx = mountWithShell(() => <PetTalkView />, "zh-CN");

    await waitFor(() => expect(ctx.host.getState().pets.length).toBeGreaterThan(0));
    await waitFor(() => {
      const petId = ctx.host.getState().pets[0]?.petId;
      expect(petId && (ctx.host.getState().petConversations?.[petId]?.messages.length ?? 0)).toBeGreaterThan(0);
    });

    expect(document.querySelector(".pet-talk-stage")).not.toBeNull();
    expect(document.querySelector(".pet-talk-tools-float")).toBeNull();
    expect(document.querySelector(".pet-talk-tools-pill")).toBeNull();
    expect(document.querySelector(".pet-talk-tool-btn")).toBeNull();

    // Keyboard Cmd+F still opens the in-conversation search bar cleanly.
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    await waitFor(() => expect(document.querySelector(".pet-search-bar")).not.toBeNull());
  });

  it("places turn footer on the published Pet reply instead of pre-tool commentary, prevents duplicate tool-arg previews, and handles multi-step usage & keyless deltas", async () => {
    const { buildPetTurnThreadEntries } = await import("./pet-trace.ts");
    const { toolInputPreview } = await import("../workbench/model/entries.ts");

    // Replay the exact Codex dual-plane trace sequence: pre-tool narration -> 4 shell calls -> empty text.done -> 5 usage snapshots.
    const rawTrace: Record<string, unknown>[] = [
      { ts: 1000, type: "text.delta", key: "msg_1", delta: "I'm checking the pet's reply " },
      { ts: 1020, type: "text.done", key: "msg_1", text: "I'm checking the pet's reply and publishing instructions." },
      {
        ts: 1100,
        type: "tool.started",
        callId: "c1",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Users/dev/.ramulus/pets/pet-apii/.agents/skills/ramulus-pet-main/SKILL.md && cat SOUL.md'",
      },
      { ts: 1300, type: "tool.done", callId: "c1", status: "completed", exitCode: 0, output: "# Skill" },
      { ts: 1310, type: "usage", inputTokens: 26443, outputTokens: 254, cacheReadTokens: 24000, costUsd: null },
      { ts: 1400, type: "reasoning.delta", key: "rs_1", delta: "**Checking operation context**" },
      { ts: 1450, type: "reasoning.done", key: "rs_1", text: "**Checking operation context**" },
      {
        ts: 1500,
        type: "tool.started",
        callId: "c2",
        toolKind: "execute",
        title: "/bin/zsh -lc '\"$RAMULUS_CLI_BIN\" pet turn context --json'",
      },
      { ts: 1700, type: "tool.done", callId: "c2", status: "completed", exitCode: 0, output: '{"ok":true}' },
      { ts: 1710, type: "usage", scope: "context", inputTokens: 27657, outputTokens: 0 },
      {
        ts: 1800,
        type: "tool.started",
        callId: "c3",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Users/dev/.ramulus/pets/pet-apii/.agents/skills/ramulus-pet-main/references/publication-and-turns.md'",
      },
      { ts: 2100, type: "tool.done", callId: "c3", status: "completed", exitCode: 0, output: "# Pub" },
      {
        ts: 2200,
        type: "tool.started",
        callId: "c4",
        toolKind: "execute",
        title: '/bin/zsh -lc \'"$RAMULUS_CLI_BIN" pet publish --id hello-1 --intent answer "汪！我是小柴"\'',
      },
      {
        ts: 2500,
        type: "tool.done",
        callId: "c4",
        status: "completed",
        exitCode: 0,
        output: "Published answer (pmsg-1)",
      },
      { ts: 2600, type: "text.done", key: "msg_2", text: "" },
      { ts: 2610, type: "usage", inputTokens: 29578, outputTokens: 442, cacheReadTokens: 28000, costUsd: null },
      { ts: 2620, type: "turn.done", status: "completed", message: null },
    ];

    const norm = normalizePetTraceEntries(rawTrace);
    // Latest non-context usage wins (no 5x prompt summation, context-only ignored once turn/both arrives).
    expect(norm.usage).toEqual({
      inputTokens: 29578,
      outputTokens: 442,
      cachedTokens: 28000,
      costUsd: null,
    });

    const baseTurn = {
      turnId: "pturn-oiwwxx",
      petId: "pet-apii",
      priority: "P0" as const,
      sourceKind: "chat" as const,
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: "standard" as const,
      status: "completed" as const,
      publicDelivery: "published" as const,
      silenceReason: null,
      executor: "codex" as const,
      model: null,
      nativeSessionId: null,
      sessionResetReason: null,
      workspaceRevision: null,
      inputPreview: "hello",
      traceRelPath: null,
      toolCount: 4,
      error: null,
      queuedAt: 900,
      startedAt: 950,
      endedAt: 2620,
    };

    // 1. Without publishedMessages: pre-tool commentary MUST NOT carry the turn footer above tools.
    const withoutPub = buildPetTurnThreadEntries({
      turn: baseTurn,
      steps: norm.steps,
      usage: norm.usage,
      petWorkspacePath: "/Users/dev/.ramulus/pets/pet-apii",
    });
    const preToolProse = withoutPub.find((e) => e.k === "prose");
    expect(preToolProse?.k).toBe("prose");
    if (preToolProse?.k === "prose") {
      expect(preToolProse.foot).toBeNull();
    }

    // 2. Every shell tool call avoids duplicating the raw command into `toolInputPreview`.
    const toolItems = withoutPub.flatMap((e) => (e.k === "tools" ? e.items : []));
    expect(toolItems).toHaveLength(4);
    for (const tool of toolItems) {
      expect(toolInputPreview(tool), `expected no duplicated arg preview for ${tool.title}`).toBeNull();
    }
    expect(toolItems[2]?.toolKind).toBe("read");
    expect(toolItems[2]?.title).toBe(".agents/skills/ramulus-pet-main/references/publication-and-turns.md");

    // 3. With publishedMessages: published Pet reply appears AFTER all tools and carries the closing foot + cached usage.
    const pubMsg: PetPublicMessage = {
      messageId: "pmsg-1",
      petId: "pet-apii",
      hostId: "local",
      seq: 2,
      role: "pet",
      intent: "answer",
      urgency: "normal",
      matterId: null,
      turnId: "pturn-oiwwxx",
      clientCommandId: null,
      sourceKind: "chat",
      sourceLabel: null,
      text: "汪！我是小柴，今天有什么想一起搞定的？交给我就好！",
      choices: [],
      artifacts: [],
      refs: [],
      execSummary: null,
      createdAt: 2550,
    };
    const withPub = buildPetTurnThreadEntries({
      turn: baseTurn,
      steps: norm.steps,
      publishedMessages: [pubMsg],
      usage: norm.usage,
      petWorkspacePath: "/Users/dev/.ramulus/pets/pet-apii",
    });
    const lastEntry = withPub.at(-1);
    expect(lastEntry?.k).toBe("prose");
    if (lastEntry?.k === "prose") {
      expect(lastEntry.item.text).toContain("汪！我是小柴");
      expect(lastEntry.foot?.usage?.inputTokens).toBe(29578);
      expect(lastEntry.foot?.usage?.cacheReadTokens).toBe(28000);
    }
    const firstProse = withPub.find((e) => e.k === "prose");
    if (firstProse?.k === "prose") {
      expect(firstProse.foot).toBeNull();
    }

    // 4. Keyless deltas across tool boundaries must produce separate reply steps rather than coalescing backwards.
    const keyless = normalizePetTraceEntries([
      { ts: 100, type: "text.delta", delta: "Before tool" },
      { ts: 200, type: "tool.started", callId: "tk1", toolKind: "execute", title: "echo hi" },
      { ts: 300, type: "tool.done", callId: "tk1", status: "completed", exitCode: 0, output: "hi" },
      { ts: 400, type: "text.delta", delta: "After tool" },
    ]);
    expect(keyless.steps.map((s) => s.kind)).toEqual(["reply", "tool", "reply"]);
    expect(keyless.steps[0]?.text).toBe("Before tool");
    expect(keyless.steps[2]?.text).toBe("After tool");

    // 5. Non-/Users workspace paths containing "/home/" must relativize cleanly instead of corrupting mid-path with "~/".
    const extWsNorm = normalizePetTraceEntries([
      {
        ts: 100,
        type: "tool.started",
        callId: "ext1",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Volumes/Data/dev/home/pets/ramulus/.agents/skills/ramulus-pet-main/SKILL.md && cat SOUL.md'",
      },
      { ts: 200, type: "tool.done", callId: "ext1", status: "completed", exitCode: 0, output: "ok" },
    ]);
    const extEntries = buildPetTurnThreadEntries({
      turn: baseTurn,
      steps: extWsNorm.steps,
      petWorkspacePath: "/Volumes/Data/dev/home/pets/ramulus",
    });
    const extTools = extEntries.flatMap((e) => (e.k === "tools" ? e.items : []));
    expect(extTools[0]?.title).toBe("cat .agents/skills/ramulus-pet-main/SKILL.md && cat SOUL.md");
  });
});
