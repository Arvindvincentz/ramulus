import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore } from "@ramulus/client";
import type { ExecutorInfo } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import type { T } from "../i18n.tsx";
import { needsPreferenceReview, resolvePreferencesSyncTarget } from "../model/use-prefs-sync.ts";
import { webPlatform } from "../platform.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { clearWorkbenchCustomBackdrop, loadWorkbenchCustomBackdrop } from "../state/ambient-backdrop.ts";
import { OUTBOX_STORAGE_KEY, outboxStore, setOutboxStorageKey } from "../state/outbox-store.ts";
import { defaultShortcutPrefs, formatChordText } from "../state/shortcuts.ts";
import {
  ACCENT_SWATCHES,
  applyRailPreset,
  applySyncedPrefs,
  createUiStore,
  defaultBrowserSettings,
  defaultBrowserTab,
  defaultPrefs,
  detectRailPreset,
  exportPreferencesBundle,
  extractSyncedPrefs,
  parsePreferencesBundle,
  sanitizeRailPrefs,
  syncedPrefsEqual,
} from "../state/ui-store.ts";
import { isAchromaticHex, preloadSettings, Workbench } from "../Workbench.tsx";
import { SETTING_GROUPS, SETTING_PAGE_BY_ID, searchSettings, visibleSettingPages } from "./registry.ts";
// These interaction tests exercise the rendered settings pages. Compile the four
// destinations with the suite so Vite's first transform is outside each interaction.
import "./EditorTerminalPage.tsx";
import "./KeysPage.tsx";
import "./PreferencePages.tsx";
import "./Settings.tsx";
import "./TypographyPage.tsx";

beforeAll(() => preloadSettings(), 30_000);

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-appearance");
  document.documentElement.removeAttribute("data-accent-custom");
  document.documentElement.removeAttribute("data-accent-mono");
  document.documentElement.removeAttribute("data-custom-theme");
  document.documentElement.removeAttribute("data-custom-theme-rev");
  document.documentElement.removeAttribute("data-density");
  document.documentElement.removeAttribute("data-reading-width");
  document.getElementById("ramulus-custom-theme")?.remove();
  localStorage.clear();
});

function makeExecutor(id: string, name: string, models: ExecutorInfo["readiness"]["models"]): ExecutorInfo {
  return {
    id,
    name,
    kind: "external",
    protocol: "acp",
    readiness: {
      status: "ready",
      version: "1.0.0",
      binary: `/usr/local/bin/${id}`,
      message: null,
      loginCommand: null,
      models,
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
      modelCatalog: true,
      compact: true,
      nativeSessions: true,
      imageInput: true,
      fileAttachment: true,
      subagents: true,
      slashCommands: true,
    },
  };
}

function mountWorkbench(storageKey: string | null = null, platform = webPlatform()) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const rendered = render(<Workbench store={store} platform={platform} storageKey={storageKey} />);
  return {
    ...rendered,
    store,
    client,
    dispose() {
      rendered.unmount();
      store.stop();
      client.dispose();
    },
  };
}

async function openGeneralSettings() {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^设置/ }));
  return screen.findByRole("dialog", { name: "设置" });
}

async function openAppearanceSettings() {
  const dialog = await openGeneralSettings();
  fireEvent.click(within(dialog).getByRole("button", { name: "外观" }));
  await within(dialog).findByRole("heading", { name: "外观" });
  return dialog;
}

describe("Setting Registry, Sync & Cross-Tab Storage", () => {
  it("organizes Settings into four clear balanced groups across Preferences, AI, Devices, and Data & system", () => {
    expect(SETTING_GROUPS).toEqual([
      {
        g: "set.group.prefs",
        pages: ["account", "general", "notifications", "appearance", "typography", "editor", "keys"],
      },
      { g: "set.group.ai", pages: ["agents", "providers", "permissions", "usage", "voice", "computer"] },
      { g: "set.group.device", pages: ["host", "peers", "systemPermissions"] },
      { g: "set.group.system", pages: ["data", "nativeCli", "system", "about"] },
    ]);

    const flattened = SETTING_GROUPS.flatMap((group) => group.pages);
    const allVisible = visibleSettingPages(false, { remoteOnly: false, hasSystemPermissions: true });
    expect(allVisible.map((p) => p.id)).toEqual(flattened);

    for (const group of SETTING_GROUPS) {
      for (const pageId of group.pages) {
        expect(SETTING_PAGE_BY_ID[pageId].group).toBe(group.g);
      }
    }

    const en = createI18n("en");
    const zh = createI18n("zh-CN");
    expect(SETTING_GROUPS.map((g) => translate(en, g.g))).toEqual([
      "Preferences",
      "AI & capabilities",
      "Devices & hosts",
      "Data & system",
    ]);
    expect(SETTING_GROUPS.map((g) => translate(zh, g.g))).toEqual([
      "偏好与界面",
      "AI 与能力",
      "设备与连接",
      "数据与系统",
    ]);
  });

  it("indexes previously missing settings and deduplicates multi-Host executors", () => {
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    const executors = [
      makeExecutor("codex", "Codex", []),
      makeExecutor("remote-host~codex", "Codex", []),
      makeExecutor("claude", "Claude Code", []),
    ];
    const baseCtx = { t, isVirtualKb: false, isTouch: false, executors, shortcuts: defaultShortcutPrefs() };

    expect(searchSettings("发送键", baseCtx).some((h) => h.target === "set.general.sendKey")).toBe(true);
    expect(searchSettings("伙伴", baseCtx).some((h) => h.target === "set.notify.section")).toBe(true);
    expect(searchSettings("伙伴", baseCtx).some((h) => h.target?.startsWith("set.companion."))).toBe(false);
    expect(searchSettings("vault", baseCtx).some((h) => h.page === "providers")).toBe(true);
    expect(searchSettings("黑名单", baseCtx).some((h) => h.target === "computer.settings.safety.blocklist")).toBe(true);
    expect(searchSettings("紧急停止", baseCtx).some((h) => h.target === "computer.settings.live")).toBe(true);
    expect(searchSettings("hevc", baseCtx).some((h) => h.page === "computer")).toBe(false);
    expect(searchSettings("nerd font", baseCtx).some((h) => h.target === "set.typo.nerdFallback")).toBe(false);
    expect(searchSettings("终端", baseCtx).some((h) => h.page === "editor")).toBe(true);
    expect(
      searchSettings("界面密度", baseCtx).some(
        (h) => h.page === "typography" && h.target === "set.appearance.density" && h.scope === "device",
      ),
    ).toBe(true);
    expect(
      searchSettings("对话阅读列宽", baseCtx).some(
        (h) => h.page === "typography" && h.target === "set.appearance.readingWidth" && h.scope === "device",
      ),
    ).toBe(true);
    expect(
      searchSettings("编程连字", baseCtx).some(
        (h) => h.page === "typography" && h.target === "set.typo.ligatures" && h.scope === "synced",
      ),
    ).toBe(true);
    expect(
      searchSettings("免打扰", baseCtx).some((h) => h.id === "row:general.notifyDnd" && h.scope === "device"),
    ).toBe(true);
    expect(
      searchSettings("简体中文", baseCtx).some((h) => h.id === "row:general.language" && h.scope === "device"),
    ).toBe(true);
    expect(searchSettings("快捷键", baseCtx).some((h) => h.page === "keys" && h.scope === "synced")).toBe(false);
    expect(searchSettings("断联", baseCtx).some((h) => h.id === "row:host.autoResume" && h.scope === "host")).toBe(
      true,
    );
    expect(searchSettings("默认模型", baseCtx)).toHaveLength(0);

    const codexHits = searchSettings("codex", baseCtx).filter((h) => h.id.startsWith("agent:"));
    expect(codexHits).toHaveLength(1);
    expect(codexHits[0]?.target).toBe("agents.codex");
  });

  it("defaults sendBusy to steer and preference sync to off", () => {
    const prefs = defaultPrefs();
    expect(prefs.sendBusy).toBe("steer");
    expect(prefs.syncEnabled).toBe(false);
    expect(prefs).not.toHaveProperty("draftSyncEnabled");
  });

  it("extracts/applies strictly portable preferences while keeping device-local appearance, locale, notifications, layout, and input settings isolated", () => {
    const local = {
      ...defaultPrefs(),
      appearance: "dark" as const,
      locale: "zh-CN" as const,
      zoom: 1.5,
      stageScale: 1.2,
      glass: 65,
      darkGlass: 15,
      stageGlass: 40,
      darkStageGlass: 0,
      openMode: "split" as const,
      sendKey: "mod-enter" as const,
      theme: "ramulus" as const,
      notifications: {
        ...defaultPrefs().notifications,
        enabled: false,
        dndUntil: 99_999_999,
        quietHours: { enabled: true, start: "22:00", end: "07:00", allowUrgent: true },
      },
      typography: {
        ...defaultPrefs().typography,
        density: "comfortable" as const,
        readingWidth: "narrow" as const,
        proseSize: 16,
      },
      rail: {
        ...defaultPrefs().rail,
        visible: true,
        showGuide: false,
      },
      editor: {
        ...defaultPrefs().editor,
        fontSize: 15,
        diffLayout: "unified" as const,
      },
      terminal: {
        ...defaultPrefs().terminal,
        fontSize: 16,
        macOptionIsMeta: true,
        scrollback: 10000,
      },
    };
    const remoteSource = {
      ...defaultPrefs(),
      appearance: "light" as const,
      locale: "en" as const,
      theme: "iris" as const,
      darkTheme: "slate" as const,
      accentColor: "#5b5bd6",
      openMode: "tab" as const,
      sendKey: "enter" as const,
      notifications: {
        ...defaultPrefs().notifications,
        enabled: true,
        dndUntil: null,
        quietHours: { enabled: false, start: "23:00", end: "08:00", allowUrgent: false },
      },
      typography: {
        ...defaultPrefs().typography,
        uiFont: "inter" as const,
        proseFont: "editorial-serif" as const,
        codeFont: "jetbrains-mono" as const,
        codeLigatures: false,
        density: "compact" as const,
        readingWidth: "wide" as const,
        proseSize: 12,
      },
      rail: {
        ...defaultPrefs().rail,
        visible: false,
        showGuide: true,
        showCompanion: false,
        hidden: ["spec"] as ("spec" | "plans" | "library" | "computer")[],
      },
      editor: {
        ...defaultPrefs().editor,
        indent: "tab" as const,
        wordWrap: true,
        fontSize: 11,
        diffLayout: "split" as const,
      },
      terminal: {
        ...defaultPrefs().terminal,
        cursorStyle: "block" as const,
        cursorBlink: false,
        fontSize: 11,
        macOptionIsMeta: false,
        scrollback: 2000,
      },
      zoom: 0.9,
      stageScale: 0.85,
      glass: 10,
      darkGlass: 45,
      stageGlass: 25,
      darkStageGlass: 30,
      prefsUpdatedAt: 2000,
    };

    const doc = extractSyncedPrefs(remoteSource, 2000);
    // Non-portable top-level keys must never enter synced payload
    for (const key of [
      "appearance",
      "locale",
      "notifications",
      "shortcuts",
      "openMode",
      "sendKey",
      "zoom",
      "stageScale",
      "glass",
      "darkGlass",
      "stageGlass",
      "darkStageGlass",
      "textScale",
      "cornerFit",
      "fontSmoothing",
      "hapticsEnabled",
      "scrollDismissKeyboard",
      "showConnectionTips",
      "tabRows",
      "workbenchView",
      "mobileWorkbenchView",
      "permissions",
      "legacyPermissions",
    ]) {
      expect(doc.data).not.toHaveProperty(key);
    }

    const merged = applySyncedPrefs(local, doc);
    // Portable keys apply cleanly
    expect(merged.theme).toBe("iris");
    expect(merged.darkTheme).toBe("slate");
    expect(merged.accentColor).toBe("#5b5bd6");
    expect(merged.typography.uiFont).toBe("inter");
    expect(merged.typography.proseFont).toBe("editorial-serif");
    expect(merged.typography.codeFont).toBe("jetbrains-mono");
    expect(merged.typography.codeLigatures).toBe(false);
    expect(merged.rail.showCompanion).toBe(false);
    expect(merged.rail.hidden).toEqual(["spec"]);
    expect(merged.editor.indent).toBe("tab");
    expect(merged.editor.wordWrap).toBe(true);
    expect(merged.terminal.cursorStyle).toBe("block");
    expect(merged.terminal.cursorBlink).toBe(false);

    // Device-local keys remain untouched (owner-confirmed isolation boundaries)
    expect(merged.appearance).toBe("dark");
    expect(merged.locale).toBe("zh-CN");
    expect(merged.notifications.enabled).toBe(false);
    expect(merged.notifications.dndUntil).toBe(99_999_999);
    expect(merged.notifications.quietHours).toEqual({ enabled: true, start: "22:00", end: "07:00", allowUrgent: true });
    expect(merged.openMode).toBe("split");
    expect(merged.sendKey).toBe("mod-enter");
    expect(merged.zoom).toBe(1.5);
    expect(merged.stageScale).toBe(1.2);
    expect(merged.glass).toBe(65);
    expect(merged.darkGlass).toBe(15);
    expect(merged.stageGlass).toBe(40);
    expect(merged.darkStageGlass).toBe(0);
    expect(merged.typography.density).toBe("comfortable");
    expect(merged.typography.readingWidth).toBe("narrow");
    expect(merged.typography.proseSize).toBe(16);
    expect(merged.rail.visible).toBe(true);
    expect(merged.rail.showGuide).toBe(false);
    expect(merged.editor.fontSize).toBe(15);
    expect(merged.editor.diffLayout).toBe("unified");
    expect(merged.terminal.fontSize).toBe(16);
    expect(merged.terminal.macOptionIsMeta).toBe(true);
    expect(merged.terminal.scrollback).toBe(10000);

    // Mutating device-local fields must NOT mark synced prefs dirty or bump prefsUpdatedAt
    expect(
      syncedPrefsEqual(local, {
        ...local,
        appearance: "light",
        locale: "en",
        zoom: 1.1,
        notifications: { ...local.notifications, dndUntil: null },
        typography: { ...local.typography, density: "compact", readingWidth: "wide" },
      }),
    ).toBe(true);

    const bundle = exportPreferencesBundle(remoteSource, {
      ...defaultBrowserSettings(),
      searchEngine: "duckduckgo",
      discoverLocalServers: false,
      defaultZoom: 1.25,
      defaultAppearance: "dark",
    });
    const parsed = parsePreferencesBundle(JSON.stringify(bundle), local);
    expect(parsed).not.toBeNull();
    expect(parsed?.prefs.theme).toBe("iris");
    expect(parsed?.prefs.darkTheme).toBe("slate");
    expect(parsed?.browserSettings?.searchEngine).toBe("duckduckgo");
    expect(parsed?.browserSettings?.defaultZoom).toBe(1.25);
    expect(parsed?.browserSettings?.defaultAppearance).toBe("dark");
    expect(parsed?.prefs.zoom).toBe(1.5);

    const inheritedTab = defaultBrowserTab("default", parsed?.browserSettings ?? undefined);
    expect(inheritedTab.zoom).toBe(1.25);
    expect(inheritedTab.appearance).toBe("dark");
  });

  it("normalizes multi-Host scoped IDs on push/pull and preserves foreign Hosts' local entries", () => {
    const prefs = {
      ...defaultPrefs(),
      composer: {
        ...defaultPrefs().composer,
        byWorkspace: {
          "mac~ws-alpha": {
            executor: "codex",
            byExecutor: { codex: { model: "gpt-5", effort: null, fast: false, updatedAt: 10 } },
            updatedAt: 10,
          },
          "linux~ws-beta": {
            executor: "claude",
            byExecutor: { claude: { model: "sonnet", effort: null, fast: false, updatedAt: 20 } },
            updatedAt: 20,
          },
        },
        orchByWorkspace: {
          "mac~ws-alpha": { suite: "coding", profile: null, updatedAt: 10 },
          "linux~ws-beta": { suite: "review", profile: null, updatedAt: 20 },
        },
      },
      sidebarOrder: {
        projects: ["mac~proj-1", "linux~proj-9"],
        workspaces: {
          "mac~proj-1": ["mac~ws-alpha"],
          "linux~proj-9": ["linux~ws-beta"],
        },
        agents: {
          "w:mac~ws-alpha": ["mac~a-1"],
          "w:linux~ws-beta": ["linux~a-9"],
        },
      },
    };

    // Push scoped to `mac` strips `mac~` prefix and excludes `linux~` entries entirely
    const pushed = extractSyncedPrefs(prefs, 5000, { hostPrefix: "mac" });
    expect(pushed.data).not.toHaveProperty("permissions");
    expect(pushed.data.composer).toMatchObject({
      byWorkspace: {
        "ws-alpha": {
          executor: "codex",
          byExecutor: { codex: { model: "gpt-5", effort: null, fast: false, updatedAt: 10 } },
          updatedAt: 10,
        },
      },
      orchByWorkspace: { "ws-alpha": { suite: "coding", profile: null, updatedAt: 10 } },
    });
    expect(pushed.data.sidebarOrder).toEqual({
      projects: ["proj-1"],
      workspaces: { "proj-1": ["ws-alpha"] },
      agents: { "w:ws-alpha": ["a-1"] },
    });

    // Pulling a doc from `mac` re-qualifies `mac~` entries while preserving local `linux~` entries untouched
    const incomingFromMac = {
      version: 1 as const,
      revision: 3,
      updatedAt: 6000,
      data: {
        permissions: {
          defaultMode: "auto",
          byWorkspace: {
            "ws-alpha": { mode: "full", updatedAt: 50 },
            "ws/slash": { mode: "ask", updatedAt: 60 },
          },
        },
        composer: {
          byWorkspace: {
            "ws-alpha": { executor: "claude", byExecutor: { claude: { model: "opus", updatedAt: 50 } }, updatedAt: 50 },
          },
          orchByWorkspace: {
            "ws-alpha": { suite: "architect", profile: null, updatedAt: 50 },
          },
        },
        sidebarOrder: {
          projects: ["proj-1", "proj-2"],
          workspaces: { "proj-1": ["ws-alpha"] },
          agents: { "w:ws-alpha": ["a-1", "a-2"] },
        },
      },
    };
    const merged = applySyncedPrefs(prefs, incomingFromMac, { hostPrefix: "mac" });
    expect(merged).not.toHaveProperty("permissions");
    expect(merged.composer.byWorkspace["linux~ws-beta"]?.executor).toBe("claude");
    expect(merged.composer.byWorkspace["mac~ws-alpha"]?.executor).toBe("claude");
    expect(merged.composer.byWorkspace["mac~ws-alpha"]?.byExecutor?.claude?.model).toBe("opus");
    expect(merged.composer.orchByWorkspace["linux~ws-beta"]?.suite).toBe("review");
    expect(merged.composer.orchByWorkspace["mac~ws-alpha"]?.suite).toBe("architect");
    expect(merged.sidebarOrder.projects).toContain("linux~proj-9");
    expect(merged.sidebarOrder.projects).toContain("mac~proj-2");
    expect(merged.sidebarOrder.workspaces["linux~proj-9"]).toEqual(["linux~ws-beta"]);
    expect(merged.sidebarOrder.workspaces["mac~proj-1"]).toEqual(["mac~ws-alpha"]);
    expect(merged.sidebarOrder.agents["w:linux~ws-beta"]).toEqual(["linux~a-9"]);
    expect(merged.sidebarOrder.agents["w:mac~ws-alpha"]).toEqual(["mac~a-1", "mac~a-2"]);
  });

  it("pins preference sync to one Host and pauses instead of failing over to another Host when offline", () => {
    const macSource = {
      key: "remote:mac",
      reference: "mac",
      name: "Mac Studio",
      local: false,
      enabled: true,
      connection: "offline" as const,
      host: { id: "host-mac", name: "Mac Studio" } as never,
    };
    const linuxSource = {
      key: "remote:linux",
      reference: "linux",
      name: "Linux Box",
      local: false,
      enabled: true,
      connection: "live" as const,
      host: { id: "host-linux", name: "Linux Box" } as never,
    };

    const pinnedOffline = resolvePreferencesSyncTarget(
      {
        connection: "live",
        host: linuxSource.host,
        hostSources: [macSource, linuxSource] as never,
        userPreferences: { version: 1, revision: 9, updatedAt: 9000, data: { theme: "rose" } },
        userPreferencesByHost: {
          "host-linux": { version: 1, revision: 9, updatedAt: 9000, data: { theme: "rose" } },
        },
      },
      "host-mac",
    );
    expect(pinnedOffline.hostId).toBe("host-mac");
    expect(pinnedOffline.live).toBe(false);
    expect(pinnedOffline.scope.hostPrefix).toBe("mac");
    expect(pinnedOffline.remotePrefs).toBeNull();

    // When a local Host is present, sync always anchors to local Host regardless of syncHostId
    const localSource = {
      key: "local",
      reference: null,
      name: "This Mac",
      local: true,
      enabled: true,
      connection: "live" as const,
      host: { id: "host-local", name: "This Mac" } as never,
    };
    const localAnchored = resolvePreferencesSyncTarget(
      {
        connection: "live",
        host: localSource.host,
        hostSources: [localSource, linuxSource] as never,
        userPreferences: { version: 1, revision: 2, updatedAt: 2000, data: { theme: "iris" } },
        userPreferencesByHost: {
          "host-local": { version: 1, revision: 2, updatedAt: 2000, data: { theme: "iris" } },
          "host-linux": { version: 1, revision: 9, updatedAt: 9000, data: { theme: "rose" } },
        },
      },
      "host-linux",
    );
    expect(localAnchored.hostId).toBe("host-local");
    expect(localAnchored.live).toBe(true);
    expect(localAnchored.scope.hostPrefix).toBeNull();
    expect(localAnchored.remotePrefs?.data.theme).toBe("iris");

    const mixed = {
      connection: "live" as const,
      host: localSource.host,
      hostSources: [localSource, linuxSource] as never,
      userPreferencesByHost: {
        "host-linux": { version: 1 as const, revision: 9, updatedAt: 9000, data: { theme: "rose" } },
      },
    };
    const chosen = resolvePreferencesSyncTarget(mixed, "host-linux", true);
    expect(chosen.hostId).toBe("host-linux");
    expect(chosen.scope.hostPrefix).toBe(linuxSource.reference);
    expect(chosen.remotePrefs?.data.theme).toBe("rose");
    for (const hostSources of [[localSource], []]) {
      const disconnected = resolvePreferencesSyncTarget(
        { ...mixed, hostSources: hostSources as never },
        "host-linux",
        true,
      );
      expect(disconnected).toMatchObject({
        hostId: "host-linux",
        live: false,
        supportsContinuousSync: false,
        remotePrefs: null,
      });
    }
  });

  it("keeps official preference sync compatible while Nightly requires preferences-v1", () => {
    const host = { id: "host-v1", name: "Host" } as never;
    const state = { connection: "live" as const, host };
    const official = resolvePreferencesSyncTarget(state, null);
    const nightlyLegacy = resolvePreferencesSyncTarget(state, null, true);
    const nightlySupported = resolvePreferencesSyncTarget(
      {
        ...state,
        host: {
          id: "host-v1",
          name: "Host",
          compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] },
        } as never,
      },
      null,
      true,
    );

    const nightlyRemoteLegacy = resolvePreferencesSyncTarget(
      {
        connection: "live",
        host: null,
        hostSources: [
          {
            key: "remote:legacy",
            reference: "legacy",
            name: "Legacy Host",
            local: false,
            enabled: true,
            connection: "live",
            host: { id: "host-legacy", name: "Legacy Host" },
          },
        ] as never,
      },
      null,
      true,
    );
    const nightlyRemoteSupported = resolvePreferencesSyncTarget(
      {
        connection: "live",
        host: null,
        hostSources: [
          {
            key: "remote:v1",
            reference: "v1",
            name: "Compatible Host",
            local: false,
            enabled: true,
            connection: "live",
            host: {
              id: "host-v1",
              name: "Compatible Host",
              compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] },
            },
          },
        ] as never,
      },
      null,
      true,
    );

    expect(official.supportsContinuousSync).toBe(true);
    expect(nightlyLegacy.supportsContinuousSync).toBe(false);
    expect(nightlySupported.supportsContinuousSync).toBe(true);
    expect(nightlyRemoteLegacy.supportsContinuousSync).toBe(false);
    expect(nightlyRemoteSupported.supportsContinuousSync).toBe(true);
    const incompatible = resolvePreferencesSyncTarget(
      {
        ...state,
        host: {
          id: "host-v1",
          compatibility: { protocol: 2, minClientProtocol: 2, features: ["preferences-v1"] },
        } as never,
      },
      null,
      true,
    );
    expect(incompatible.supportsContinuousSync).toBe(false);
    const readOnly = resolvePreferencesSyncTarget(
      {
        ...state,
        hostSources: [
          {
            local: false,
            enabled: true,
            connection: "live",
            key: "other",
            capabilities: ["read"],
            host: { id: "other", compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] } },
          },
        ] as never,
      },
      null,
      true,
    );
    expect(readOnly.supportsContinuousSync).toBe(false);
  });

  it("protects pending local edits when a paired Host advances while offline", () => {
    const local = { ...defaultPrefs(), prefsUpdatedAt: 200, prefsSyncAcknowledgedAt: 100 };
    const incoming = { version: 1 as const, revision: 7, updatedAt: 300, data: { theme: "iris" } };
    const scope = { hostPrefix: null };
    expect(needsPreferenceReview(local, incoming, scope)).toBe(true);
    expect(needsPreferenceReview({ ...local, prefsSyncAcknowledgedAt: 200 }, incoming, scope)).toBe(false);
    expect(needsPreferenceReview({ ...local, theme: "iris" }, incoming, scope)).toBe(false);
  });

  it("persists only edited preferences across windows, including edits pending during a storage event", () => {
    const key = "ramulus.test.glass-tabs";
    const a = createUiStore(key);
    const b = createUiStore(key);
    try {
      a.getState().set((s) => ({
        prefs: { ...s.prefs, darkGlass: 65, darkStageGlass: 25, zoom: 1.1, backdropBlur: 10 },
      }));
      b.getState().set((s) => ({ prefs: { ...s.prefs, backdropBlur: 32 } }));
      a.dispose();
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
      expect(b.getState().prefs).toMatchObject({ darkGlass: 0, darkStageGlass: null, zoom: 1, backdropBlur: 32 });
      b.dispose();
      const restored = createUiStore(key);
      try {
        expect(restored.getState().prefs).toMatchObject({
          darkGlass: 65,
          darkStageGlass: 25,
          zoom: 1.1,
          backdropBlur: 32,
        });
      } finally {
        restored.dispose();
      }
    } finally {
      a.dispose();
      b.dispose();
      localStorage.removeItem(key);
    }
  });

  it("merges dirty keys per tab on flush and isolates per-window layout/zoom across storage events", () => {
    const key = "ramulus.test.sync";
    const tabA = createUiStore(key);
    const tabB = createUiStore(key);
    try {
      // Tab A changes sidebar width and flushes to localStorage
      tabA.getState().set(() => ({ sbw: 440 }));
      tabA.dispose();

      // Tab B (loaded earlier with sbw=296) mutates ONLY `open` and flushes -> must NOT clobber Tab A's sbw=440
      tabB.getState().set((s) => ({ open: { ...s.open, "proj-1": true } }));
      tabB.dispose();

      const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as {
        state?: { sbw?: number; open?: Record<string, boolean> };
      };
      expect(saved.state?.sbw).toBe(440);
      expect(saved.state?.open?.["proj-1"]).toBe(true);

      // Re-open Tab A and verify cross-tab storage event propagates theme while isolating zoom/rail.visible/sbw
      const store = createUiStore(key);
      try {
        store.getState().set((s) => ({
          sbw: 410,
          prefs: {
            ...s.prefs,
            zoom: 1.25,
            openMode: "split",
            rail: { ...s.prefs.rail, visible: true },
          },
        }));
        const externalPayload = JSON.stringify({
          version: 1,
          state: {
            sbw: 260,
            prefs: {
              ...defaultPrefs(),
              theme: "rose",
              zoom: 0.85,
              openMode: "tab",
              rail: { ...defaultPrefs().rail, visible: false },
              typography: { ...defaultPrefs().typography, density: "compact" },
            },
          },
        });
        window.dispatchEvent(new StorageEvent("storage", { key, newValue: externalPayload }));
        expect(store.getState().prefs.theme).toBe("rose");
        expect(store.getState().prefs.typography.density).toBe("compact");
        // Per-window properties stay strictly isolated
        expect(store.getState().sbw).toBe(410);
        expect(store.getState().prefs.zoom).toBe(1.25);
        expect(store.getState().prefs.openMode).toBe("split");
        expect(store.getState().prefs.rail.visible).toBe(true);
      } finally {
        store.dispose();
      }
    } finally {
      tabA.dispose();
      tabB.dispose();
    }
  });

  it("scopes offline outbox storage per environment", () => {
    // Memory-only outbox key (fixtures/tests) must never write into shared localStorage key
    localStorage.removeItem(OUTBOX_STORAGE_KEY);
    setOutboxStorageKey(null);
    try {
      outboxStore.getState().enqueue({ agentId: "a-fixture", text: "isolated msg", mentions: [] });
      expect(localStorage.getItem(OUTBOX_STORAGE_KEY)).toBeNull();
    } finally {
      outboxStore.getState().clearAll();
      setOutboxStorageKey(OUTBOX_STORAGE_KEY);
    }
  });
});

describe("Settings, Customization & Shortcuts UI Integration", () => {
  it("opens Shortcut Cheatsheet on ⌘/ and dismisses cleanly on Escape", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      // Wait for an active conversation tab so ShortcutCheatsheet renders the context-scoped section.
      await waitFor(() => expect(document.querySelector('[data-tab-panel^="agent:"]')).toBeTruthy());
      fireEvent.keyDown(window, { key: "/", code: "Slash", ...primaryModifier() });
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      const sheet = await screen.findByRole("dialog", { name: "快捷键速查" });
      expect(sheet).toBeTruthy();
      expect(within(sheet).getByText("当前上下文可用")).toBeTruthy();

      fireEvent.keyDown(window, { key: "/", code: "Slash", ...primaryModifier(), altKey: true });
      expect(screen.getByRole("dialog", { name: "快捷键速查" })).toBe(sheet);
      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
      expect(screen.getByRole("dialog", { name: "快捷键速查" })).toBe(sheet);
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "快捷键速查" })).toBeNull());
    } finally {
      app.dispose();
    }
  });

  it("switches the busy send behavior and its explanation", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openGeneralSettings();

      // General page defaults "运行中发送消息" to 引导 (steer) and updates copy when toggled to 追加
      const busySeg = await within(dlg).findByRole("group", { name: "运行中发送消息" });
      expect(within(busySeg).getByRole("button", { name: "引导" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(busySeg).getByRole("button", { name: "追加" }).getAttribute("aria-pressed")).toBe("false");
      expect(within(dlg).getByText("Enter 在 Agent 支持时引导当前回合，否则追加。⌘Enter 始终追加。")).toBeTruthy();
      fireEvent.click(within(busySeg).getByRole("button", { name: "追加" }));
      expect(within(busySeg).getByRole("button", { name: "追加" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(dlg).getByText("Enter 追加：当前回合结束后按序发送。⌘Enter 在 Agent 支持时引导。")).toBeTruthy();
      fireEvent.click(within(busySeg).getByRole("button", { name: "引导" }));
    } finally {
      app.dispose();
    }
  });

  it("applies only the last selected preference groups when a switch and Apply arrive together", async () => {
    const app = mountWorkbench();
    try {
      const dialog = await openGeneralSettings();
      fireEvent.click(within(dialog).getByRole("button", { name: "同步与数据" }));
      await within(dialog).findByRole("heading", { name: "同步与数据" });
      const input = dialog.querySelector<HTMLInputElement>('input[accept=".json,application/json"]');
      if (!input) throw new Error("missing file picker");
      fireEvent.change(input, {
        target: {
          files: [
            {
              name: "portable.json",
              text: async () =>
                JSON.stringify({
                  format: "ramulus-preferences",
                  version: 1,
                  prefs: { theme: "iris", editor: { wordWrap: true }, unknownField: "skip" },
                }),
            },
          ],
        },
      });
      const preview = await within(dialog).findByRole("region", { name: "核对偏好设置" });
      expect(within(preview).getByText(/unknownField/)).toBeTruthy();
      const toggle = within(preview).getByRole("switch", { name: "外观" });
      const apply = within(preview).getByRole("button", { name: "导入并应用" });
      act(() => {
        toggle.click();
        apply.click();
      });
      expect(await within(dialog).findByText("撤销上次导入")).toBeTruthy();
      expect(document.documentElement.dataset.theme).toBe("neutral");
    } finally {
      app.dispose();
    }
  });

  it("reveals Sync now only when preference sync is enabled", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    await client.updatePreferences!({
      version: 1,
      updatedAt: Date.now() + 5000,
      data: { theme: "iris" },
    });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const rendered = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      // Default syncEnabled=false must NOT pull remote theme automatically
      expect(document.documentElement.dataset.theme).toBe("neutral");

      const dlg = await openGeneralSettings();
      // Header shows 3-level breadcrumb with parent group and active page
      expect(dlg.querySelector(".set-hd .crumb")?.textContent).toContain("偏好与界面");
      expect(dlg.querySelector(".set-hd .crumb")?.textContent).toContain("通用");

      // Sync & data has its own dedicated page under Data & system
      const nav = dlg.querySelector<HTMLElement>(".set-nav")!;
      fireEvent.click(within(nav).getByRole("button", { name: "同步与数据" }));
      await within(dlg).findByRole("heading", { name: "同步与数据" }, { timeout: 4_000 });

      const prefSwitch = await within(dlg).findByRole("switch", { name: "随 Host 同步个人偏好" });
      expect(within(dlg).queryByRole("switch", { name: "跨设备同步未发送草稿" })).toBeNull();
      expect(prefSwitch.getAttribute("aria-checked")).toBe("false");
      expect(within(dlg).queryByRole("button", { name: "立即同步" })).toBeNull();
      expect(within(dlg).queryByText(/已连接 Host，更改自动同步/)).toBeNull();

      // Turning preference sync ON reveals "立即同步" and pulls the newer Host theme
      fireEvent.click(prefSwitch);
      expect(prefSwitch.getAttribute("aria-checked")).toBe("true");
      expect(within(dlg).getByRole("button", { name: "立即同步" })).toBeTruthy();
      await waitFor(() => expect(document.documentElement.dataset.theme).toBe("iris"));

      // Dedicated Notifications page exposes alert events directly and surfaces DND status in the sidebar
      fireEvent.click(within(nav).getByRole("button", { name: "通知" }));
      await within(dlg).findByRole("heading", { name: "通知" }, { timeout: 4_000 });
      expect(within(dlg).getByText("提醒事件")).toBeTruthy();
      expect(within(dlg).getByText("应用图标")).toBeTruthy();
      expect(within(dlg).getByText("后台推送与邮件")).toBeTruthy();
      const dndGroup = within(dlg).getByRole("group", { name: "免打扰模式" });
      fireEvent.click(within(dndGroup).getByRole("button", { name: "1 小时" }));
      expect(within(nav).getByText("免打扰")).toBeTruthy();

      // Instant search returns matching items cleanly without noisy scope badges
      const searchInput = within(nav).getByRole("textbox", { name: "搜索设置" });
      fireEvent.change(searchInput, { target: { value: "免打扰" } });
      const hits = dlg.querySelectorAll<HTMLButtonElement>(".set-main .set-row.hit");
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]?.querySelector(".set-scope-badge")).toBeNull();
    } finally {
      rendered.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("persists Host auto-resume policy directly to Host independent of client preference sync", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openGeneralSettings();
      fireEvent.click(within(dlg).getByRole("button", { name: "权限与默认" }));
      await within(dlg).findByRole("heading", { name: "权限与默认" }, { timeout: 4_000 });

      expect(dlg.querySelector(".set-scope")).toBeNull();
      expect(dlg.querySelector(".set-scope-badge")).toBeNull();
      const modeGroup = within(dlg).getByRole("group", { name: "恢复策略" });
      fireEvent.click(within(modeGroup).getByRole("button", { name: "关闭" }));

      await waitFor(() => {
        expect(app.store.getState().autoResumeSettings?.mode).toBe("off");
      });
      // Must NOT create or pollute userPreferences
      expect(app.store.getState().userPreferences).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("switches dual palettes and custom accent colors live", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();

      // Enable Dual Palette and switch to Dark appearance
      fireEvent.click(within(dlg).getByRole("switch", { name: "浅色与深色分别配色" }));
      fireEvent.click(within(dlg).getByRole("button", { name: "深色" }));
      await waitFor(() => expect(document.documentElement.dataset.appearance).toBe("dark"));

      // Pick chromatic accent swatch -> custom accent without monochrome underline flag
      fireEvent.click(within(dlg).getByRole("button", { name: "iris" }));
      await waitFor(() => expect(document.documentElement.dataset.accentCustom).toBe("true"));
      expect(document.documentElement.dataset.accentMono).toBeUndefined();

      // Pick monochrome custom accent color -> sets data-accent-mono so links stay distinguishable
      const colorInput = within(dlg).getByLabelText("自定义色");
      fireEvent.change(colorInput, { target: { value: "#32343a" } });
      await waitFor(() => expect(document.documentElement.dataset.accentMono).toBe("true"));

      // Reset to palette default clears both custom accent flags
      fireEvent.click(within(dlg).getByRole("button", { name: "随色板默认" }));
      await waitFor(() => expect(document.documentElement.dataset.accentCustom).toBeUndefined());
      expect(document.documentElement.dataset.accentMono).toBeUndefined();

      // Typography & density moved to Editor & Terminal, no longer rendered on Appearance
      expect(within(dlg).queryByText("排版与密度")).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("previews color samples locally until a native selection, pause or blur", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();
      const root = document.documentElement;
      const color = within(dlg).getByLabelText("自定义色") as HTMLInputElement;
      for (const value of ["#334457", "#883367", "#666666"]) fireEvent.input(color, { target: { value } });
      expect(color.value).toBe("#666666");
      expect(root.dataset.accentCustom).toBeUndefined();
      fireEvent.change(color);
      expect(root.style.getPropertyValue("--accent-custom")).toBe("#666666");
      expect(root.dataset.accentMono).toBe("true");
      fireEvent.input(color, { target: { value: "#226b54" } });
      await waitFor(() => expect(root.style.getPropertyValue("--accent-custom")).toBe("#226b54"));
      expect(root.dataset.accentMono).toBeUndefined();

      fireEvent.click(within(dlg).getByRole("button", { name: "松玉" }));
      const base = dlg.querySelector<HTMLInputElement>(".cts-editor input[type=color]")!;
      const hex = dlg.querySelector<HTMLInputElement>(".cts-hex-input")!;
      const rev = root.dataset.customThemeRev;
      fireEvent.input(base, { target: { value: "#87aa46" } });
      fireEvent.input(base, { target: { value: "#4563ca" } });
      expect(hex.value).toBe("#4563ca");
      expect(root.dataset.customThemeRev).toBe(rev);
      fireEvent.blur(base);
      expect(root.dataset.customThemeRev).not.toBe(rev);
      expect(hex.value).toBe("#4563ca");

      const slider = within(dlg).getByLabelText("对比度与层次");
      const prev = root.dataset.customThemeRev;
      fireEvent.pointerDown(slider, { pointerId: 1, button: 0 });
      fireEvent.input(slider, { target: { value: "88" } });
      expect(slider.getAttribute("aria-valuetext")).toBe("88%");
      expect(root.dataset.customThemeRev).toBe(prev);
      fireEvent.pointerUp(slider, { pointerId: 1 });
      expect(root.dataset.customThemeRev).not.toBe(prev);
    } finally {
      app.dispose();
    }
  });

  it("leaves short hex values editable and only creates overrides for actual color edits", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();
      fireEvent.click(within(dlg).getByRole("button", { name: "松玉" }));
      fireEvent.click(within(dlg).getByText(/高级槽位微调/));
      const hex = within(dlg).getByLabelText("主画布 十六进制色值") as HTMLInputElement;
      const tuned = () => dlg.querySelectorAll(".cts-slot.is-tuned").length;
      fireEvent.blur(hex);
      expect(tuned()).toBe(0);
      for (const value of ["#", "#1", "#16", "#167", "#167b", "#167ba"]) {
        fireEvent.change(hex, { target: { value } });
        expect(hex.value).toBe(value);
        expect(tuned()).toBe(0);
      }
      fireEvent.change(hex, { target: { value: "#167ba3" } });
      expect(tuned()).toBe(1);
      expect(document.getElementById("ramulus-custom-theme")?.textContent).toContain("--surface:#167ba3");
      fireEvent.change(hex, { target: { value: "#abc" } });
      fireEvent.keyDown(hex, { key: "Enter" });
      expect(hex.value).toBe("#aabbcc");
      fireEvent.change(hex, { target: { value: "#aa12" } });
      fireEvent.blur(hex);
      expect(hex.value).toBe("#aabbcc");
    } finally {
      app.dispose();
    }
  });

  it("changes the native material only across the opaque boundary, including stage-only and reduced transparency", async () => {
    const setTranslucency = vi.fn(async (enabled: boolean) => enabled);
    const app = mountWorkbench(null, { ...webPlatform(), window: { translucency: true, setTranslucency } });
    const root = document.documentElement;
    const reduce = (on: boolean) => {
      if (on) root.dataset.nativeReducedTransparency = "true";
      else delete root.dataset.nativeReducedTransparency;
      act(() => {
        window.dispatchEvent(new Event("ramulus:reduced-transparency-change"));
      });
    };
    try {
      const dlg = await openAppearanceSettings();
      const slide = (name: string, value: number) =>
        fireEvent.change(within(dlg).getByRole("slider", { name }), { target: { value: String(value) } });
      slide("透明度", 0);
      expect(root.hasAttribute("data-native-translucency")).toBe(false);
      slide("主区透明度", 80);
      expect(root.style.getPropertyValue("--tl")).toBe("0");
      expect(root.style.getPropertyValue("--stage-tl")).toBe("0.8");
      expect(root.hasAttribute("data-native-translucency")).toBe(true);
      slide("透明度", 55);
      slide("透明度", 100);
      slide("主区透明度", 0);
      expect(root.dataset.stageGlass).toBe("off");
      expect(root.style.getPropertyValue("--tl")).toBe("1");
      reduce(true);
      expect(within(dlg).getByText(/系统已开启「降低透明度」/)).toBeTruthy();
      expect(dlg.querySelector(".disp-prev-desk")).toBeNull();
      expect(root.hasAttribute("data-native-translucency")).toBe(false);
      expect(root.style.getPropertyValue("--tl")).toBe("0");
      reduce(false);
      expect(dlg.querySelector(".disp-prev-desk")).toBeTruthy();
      expect(root.style.getPropertyValue("--tl")).toBe("1");
      expect(setTranslucency.mock.calls.map(([enabled]) => enabled)).toEqual([false, true, false, true]);
    } finally {
      delete root.dataset.nativeReducedTransparency;
      app.dispose();
    }
  });

  it("starts with a solid canvas and keeps palette mist available as an explicit choice", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();
      const root = document.documentElement;
      const choices = within(within(dlg).getByRole("group", { name: "氛围底布" }));
      const solid = choices.getByRole("button", { name: "纯色" });
      expect(choices.queryByRole("button", { name: "Mica" })).toBeNull();
      expect(solid.getAttribute("aria-pressed")).toBe("true");
      expect(root.dataset.backdrop).toBe("none");
      expect(root.dataset.backdropActive).toBeUndefined();
      fireEvent.click(choices.getByRole("button", { name: "色板柔雾" }));
      expect(root.dataset.backdropActive).toBeUndefined();
      expect(within(dlg).getByText("调高透明度即可看到背景。")).toBeTruthy();
      fireEvent.click(within(dlg).getByRole("button", { name: "轻透 · 50% / 10%" }));
      expect(root.style.getPropertyValue("--glass-surface")).toBe("0.5");
      expect(root.style.getPropertyValue("--stage-tl")).toBe("0.1");
      fireEvent.change(within(dlg).getByRole("slider", { name: "透明度" }), { target: { value: "55" } });
      await waitFor(() => expect(root.dataset.backdropActive).toBe("true"));
      expect(root.dataset.backdrop).toBe("palette");
      fireEvent.click(solid);
      await waitFor(() => expect(root.dataset.backdropActive).toBeUndefined());
      expect(root.dataset.backdrop).toBe("none");
    } finally {
      app.dispose();
    }
  });

  it("only exposes Mica after native confirmation and ignores a superseded request", async () => {
    let confirm!: (enabled: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const setMica = vi.fn(async (enabled: boolean) => enabled);
    const app = mountWorkbench(null, { ...webPlatform(), kind: "desktop", window: { setMica } });
    const root = document.documentElement;
    try {
      const dlg = await openAppearanceSettings();
      const choices = within(dlg).getByRole("group", { name: "氛围底布" });
      const mica = within(choices).getByRole("button", { name: "Mica" });
      const solid = within(choices).getByRole("button", { name: "纯色" });
      expect(solid.getAttribute("aria-pressed")).toBe("true");
      fireEvent.change(within(dlg).getByRole("slider", { name: "透明度" }), { target: { value: "60" } });
      setMica.mockReturnValueOnce(pending);
      fireEvent.click(mica);
      expect(root.hasAttribute("data-mica")).toBe(false);
      fireEvent.click(solid);
      await act(async () => confirm(true));
      expect(root.hasAttribute("data-mica")).toBe(false);
      fireEvent.click(mica);
      await waitFor(() => expect(root.hasAttribute("data-mica")).toBe(true));
      expect(root.hasAttribute("data-native-translucency")).toBe(false);
      expect(dlg.querySelector(".disp-prev-desk")?.getAttribute("data-backdrop-preview")).toBe("mica");
      fireEvent.change(within(dlg).getByRole("slider", { name: "透明度" }), { target: { value: "0" } });
      await waitFor(() => expect(root.hasAttribute("data-mica")).toBe(false));
      expect(setMica).toHaveBeenLastCalledWith(false, expect.any(String));
    } finally {
      app.dispose();
    }
  });

  it("keeps the macOS desktop visible while switching optional ambient tints", async () => {
    const app = mountWorkbench(null, { ...webPlatform(), window: { translucency: true } });
    try {
      const dlg = await openAppearanceSettings();
      const root = document.documentElement;
      const choices = within(dlg).getByRole("group", { name: "氛围底布" });
      fireEvent.change(within(dlg).getByRole("slider", { name: "透明度" }), { target: { value: "60" } });
      const desktop = within(choices).getByRole("button", { name: "系统桌面" });
      expect(desktop.getAttribute("aria-pressed")).toBe("true");
      expect(within(choices).getAllByRole("button")).toHaveLength(6);
      fireEvent.click(within(choices).getByRole("button", { name: "晨雾极光" }));
      await waitFor(() => expect(root.dataset.backdrop).toBe("aurora"));
      expect(root.hasAttribute("data-native-translucency")).toBe(true);
      expect(root.dataset.backdropActive).toBeUndefined();
      expect(dlg.querySelector(".disp-prev-desk")?.getAttribute("data-backdrop-preview")).toBe("native");
      fireEvent.click(desktop);
      await waitFor(() => expect(root.dataset.backdrop).toBe("none"));
    } finally {
      app.dispose();
    }
  });

  it("blends a local photo with native vibrancy, shares the preview, and restores the desktop on removal", async () => {
    const app = mountWorkbench(null, { ...webPlatform(), window: { translucency: true } });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    let seq = 0;
    URL.createObjectURL = vi.fn(() => `blob:photo-${++seq}`);
    URL.revokeObjectURL = vi.fn();
    try {
      const dlg = await openAppearanceSettings();
      const root = document.documentElement;
      const choices = within(dlg).getByRole("group", { name: "氛围底布" });
      fireEvent.change(within(dlg).getByRole("slider", { name: "透明度" }), { target: { value: "60" } });
      const photo = within(choices).getByRole("button", { name: "自定义" });
      const input = dlg.querySelector<HTMLInputElement>('.set-row-backdrop input[type="file"]')!;
      const pick = vi.spyOn(input, "click").mockImplementation(() => {});
      await waitFor(() => expect(photo.hasAttribute("disabled")).toBe(false));
      fireEvent.click(photo);
      expect(pick).toHaveBeenCalledOnce();
      expect(root.dataset.backdrop).toBe("none");
      const upload = () =>
        fireEvent.change(input, { target: { files: [new File(["photo"], "a.jpg", { type: "image/jpeg" })] } });
      upload();
      const slider = (name: string) => within(dlg).getByRole("slider", { name }) as HTMLInputElement;
      await waitFor(() => expect(root.dataset.backdrop).toBe("custom"));
      const canvas = () => document.querySelector<HTMLElement>(".rm-backdrop-img");
      const preview = () => dlg.querySelector<HTMLElement>(".disp-prev-desk > .rm-backdrop-img");
      expect(root.dataset.backdropActive).toBeUndefined();
      expect(root.hasAttribute("data-native-translucency")).toBe(true);
      expect(canvas()?.style.backgroundImage).toContain("blob:photo-1");
      expect(preview()?.style.backgroundImage).toBe(canvas()?.style.backgroundImage);
      expect(slider("图片不透明度").value).toBe("70");
      expect(slider("图片模糊度").value).toBe("20");
      const margins = () => [canvas(), preview()].map((el) => el?.style.getPropertyValue("--photo-bleed"));
      const initialMargins = margins();
      expect(initialMargins).toEqual(["80px", "20px"]);
      fireEvent.change(slider("图片不透明度"), { target: { value: "45" } });
      fireEvent.change(slider("图片模糊度"), { target: { value: "12" } });
      expect(margins()).toEqual(initialMargins);
      await waitFor(() => {
        expect(canvas()?.style.opacity).toBe("0.45");
        expect(preview()?.style.opacity).toBe("0.45");
        expect(canvas()?.style.getPropertyValue("--photo-blur")).toBe("12px");
        expect(preview()?.style.getPropertyValue("--photo-blur")).toBe("3px");
      });
      fireEvent.change(slider("透明度"), { target: { value: "0" } });
      await waitFor(() => expect(canvas()).toBeNull());
      fireEvent.change(slider("透明度"), { target: { value: "30" } });
      await waitFor(() => expect(canvas()).not.toBeNull());
      fireEvent.click(within(choices).getByRole("button", { name: "系统桌面" }));
      expect(canvas()).toBeNull();
      fireEvent.click(photo);
      expect(pick).toHaveBeenCalledOnce();
      expect(canvas()?.style.opacity).toBe("0.45");
      upload();
      await waitFor(() => expect(canvas()?.style.backgroundImage).toContain("blob:photo-2"));
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:photo-1");
      fireEvent.click(within(dlg).getByRole("button", { name: "恢复默认 · 图片不透明度" }));
      expect(canvas()?.style.opacity).toBe("0.7");
      fireEvent.click(within(dlg).getByRole("button", { name: "移除" }));
      await waitFor(() => expect(root.dataset.backdrop).toBe("none"));
      expect(canvas()).toBeNull();
      expect(await loadWorkbenchCustomBackdrop()).toBeNull();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:photo-2");
    } finally {
      app.dispose();
      await clearWorkbenchCustomBackdrop();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      decode.mockRestore();
    }
  });

  it("keeps photo adjustments device-local", () => {
    const prefs = { ...defaultPrefs(), backdrop: "custom" as const, backdropOpacity: 0, backdropBlur: 0 };
    const exported = extractSyncedPrefs(prefs);
    expect(exported.data).not.toHaveProperty("backdrop");
    expect(exported.data).not.toHaveProperty("backdropOpacity");
    expect(exported.data).not.toHaveProperty("backdropBlur");
    expect(applySyncedPrefs(prefs, exported)).toMatchObject({
      backdrop: "custom",
      backdropOpacity: 0,
      backdropBlur: 0,
    });
  });

  it("keeps translucency drags local until a pause or release and applies keyboard edits immediately", async () => {
    const app = mountWorkbench();
    try {
      const dialog = await openAppearanceSettings();
      const frame = within(dialog).getByRole("slider", { name: "透明度" });
      const stage = within(dialog).getByRole("slider", { name: "主区透明度" });
      const style = document.documentElement.style;
      const tints = () => [style.getPropertyValue("--glass-surface"), style.getPropertyValue("--stage-tl")];
      const pointer = { pointerId: 3, button: 0 };
      fireEvent.pointerDown(frame, pointer);
      for (const value of ["25", "40", "75"]) fireEvent.input(frame, { target: { value } });
      expect(frame.getAttribute("aria-valuetext")).toBe("75%");
      expect(frame.closest(".sl")?.querySelector("output")?.textContent).toBe("75%");
      expect(tints()).toEqual(["0", "0"]);
      fireEvent.pointerUp(frame, pointer);
      expect(tints()).toEqual(["0.75", "0.4"]);

      fireEvent.pointerDown(stage, pointer);
      fireEvent.input(stage, { target: { value: "60" } });
      expect(tints()).toEqual(["0.75", "0.4"]);
      await waitFor(() => expect(tints()).toEqual(["0.75", "0.6"]));
      fireEvent.input(stage, { target: { value: "0" } });
      expect(tints()).toEqual(["0.75", "0.6"]);
      fireEvent.pointerCancel(stage, pointer);
      expect(tints()).toEqual(["0.75", "0"]);
      fireEvent.change(stage, { target: { value: "5" } });
      expect(tints()).toEqual(["0.75", "0.05"]);
    } finally {
      app.dispose();
    }
  });

  it("keeps theme boot storage untouched during slider changes and distinguishes zoom from translucency", async () => {
    const key = "ramulus.test.glass-cache";
    const app = mountWorkbench(key);
    try {
      const dlg = await openAppearanceSettings();
      const remove = vi.spyOn(Storage.prototype, "removeItem");
      const write = vi.spyOn(Storage.prototype, "setItem");
      try {
        const slider = within(dlg).getByRole("slider", { name: "透明度" });
        for (const value of ["60", "80", "100"]) fireEvent.change(slider, { target: { value } });
        expect(dlg.querySelector(".disp-prev-badges")?.textContent).toContain("主区透明度 55% · 跟随");
        expect(dlg.querySelector(".disp-prev-badges")?.textContent).toContain("缩放 · 整窗 100%");
        expect(remove).not.toHaveBeenCalledWith("ramulus.custom-theme.boot.v1");
        expect(write).not.toHaveBeenCalledWith("ramulus.custom-theme.boot.v1", expect.any(String));
      } finally {
        remove.mockRestore();
        write.mockRestore();
      }
    } finally {
      app.dispose();
      localStorage.removeItem(key);
    }
  });

  it("restores the active macOS pair without changing the other appearance or Auto", async () => {
    const app = mountWorkbench(null, { ...webPlatform(), kind: "desktop", window: { translucency: true } });
    try {
      const dlg = await openAppearanceSettings();
      const get = (name: string) => within(dlg).getByRole("slider", { name }) as HTMLInputElement;
      const values = () => [get("透明度").value, get("主区透明度").value];
      expect(values()).toEqual(["50", "10"]);
      fireEvent.change(get("主区透明度"), { target: { value: "65" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "深色" }));
      await waitFor(() => expect(values()).toEqual(["25", "5"]));
      fireEvent.change(get("透明度"), { target: { value: "90" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "恢复默认 · 透明度" }));
      expect(values()).toEqual(["25", "5"]);
      fireEvent.click(within(dlg).getByRole("button", { name: "浅色" }));
      await waitFor(() => expect(values()).toEqual(["50", "65"]));
      fireEvent.click(within(dlg).getByRole("button", { name: "恢复默认 · 透明度" }));
      expect(values()).toEqual(["50", "10"]);
    } finally {
      app.dispose();
    }
  });

  it("defaults both appearances to opaque and resets each separately", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();
      const slider = within(dlg).getByRole("slider", { name: "透明度" }) as HTMLInputElement;
      const resetBtn = within(dlg).getByRole("button", { name: "恢复默认 · 透明度" }) as HTMLButtonElement;
      const expectGlass = (value: number) => {
        expect(slider.value).toBe(String(value));
        expect(document.documentElement.style.getPropertyValue("--glass-surface")).toBe(String(value / 100));
        expect(resetBtn.disabled).toBe(value === 0);
      };

      expectGlass(0);
      fireEvent.change(slider, { target: { value: "75" } });
      await waitFor(() => expectGlass(75));
      fireEvent.click(within(dlg).getByRole("button", { name: "深色" }));
      await waitFor(() => expectGlass(0));
      fireEvent.change(slider, { target: { value: "20" } });
      await waitFor(() => expectGlass(20));
      fireEvent.click(resetBtn);
      await waitFor(() => expectGlass(0));
      fireEvent.click(within(dlg).getByRole("button", { name: "浅色" }));
      await waitFor(() => expectGlass(75));
      fireEvent.click(resetBtn);
      await waitFor(() => expectGlass(0));
    } finally {
      app.dispose();
    }
  });

  it("applies rail presets, toggles individual items and restores defaults", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();
      // Configure Navigation rail: Focused preset -> Companion toggle -> Hide rail -> Reset
      expect(document.querySelector(".rail")).toBeNull();
      fireEvent.click(within(dlg).getByRole("radio", { name: /完整导航/ }));
      expect(document.querySelector(".rail .ritem[data-dest='spec']")).toBeTruthy();
      fireEvent.click(within(dlg).getByRole("radio", { name: /精简常用/ }));
      await waitFor(() => expect(document.querySelector(".rail .ritem[data-dest='spec']")).toBeNull());
      expect(document.querySelector(".rail .ritem[data-dest='plans']")).toBeTruthy();

      // Hide Companion from rail independently
      fireEvent.click(within(dlg).getByRole("switch", { name: /桌面伙伴/ }));
      await waitFor(() => expect(document.querySelector(".rail .ritem.companion")).toBeNull());

      // Turn entire rail OFF -> rail unmounts & notice displays in Settings
      fireEvent.click(within(dlg).getByRole("switch", { name: "显示左侧导航栏" }));
      await waitFor(() => expect(document.querySelector(".rail")).toBeNull());
      expect(within(dlg).getByText(/当前已隐藏左侧导航栏/)).toBeTruthy();

      // Reset hides the rail and restores its default entries for the next opt-in.
      fireEvent.click(within(dlg).getByRole("button", { name: "恢复默认" }));
      expect(document.querySelector(".rail")).toBeNull();
      fireEvent.click(within(dlg).getByRole("switch", { name: "显示左侧导航栏" }));
      await waitFor(() => expect(document.querySelector(".rail .ritem[data-dest='spec']")).toBeTruthy());
      expect(document.querySelector(".rail .ritem.companion")).toBeTruthy();
    } finally {
      app.dispose();
    }
  });

  it("applies a browser-safe shortcut preset and a terminal-first key policy", async () => {
    const app = mountWorkbench();
    try {
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "快捷键" }));
      const dlg = await screen.findByRole("dialog", { name: "设置" });

      // Apply Web-safe preset from the Keymap preset segmented control inside the behavior disclosure
      await within(dlg).findByRole("heading", { name: "快捷键" }, { timeout: 4_000 });
      fireEvent.click(within(dlg).getByRole("button", { name: "浏览器安全" }));
      expect(
        within(dlg).getByRole("button", { name: `修改「关闭标签」的快捷键 ${formatChordText("⌥⌘W")}` }),
      ).toBeTruthy();

      // Switch to Terminal-first policy and toggle an allowlist chip
      fireEvent.click(within(dlg).getByRole("button", { name: "终端优先" }));
      expect(within(dlg).getByText("终端优先时仍由应用接管的快捷键")).toBeTruthy();
    } finally {
      app.dispose();
    }
  });

  it("reflects typography density and reading width on the root and restores them", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openGeneralSettings();
      fireEvent.click(within(dlg).getByRole("button", { name: "字体与排版" }));
      await within(dlg).findByRole("heading", { name: "字体与排版" }, { timeout: 4_000 });
      const densityGroup = within(dlg).getByRole("group", { name: "界面密度" });
      fireEvent.click(within(densityGroup).getByRole("button", { name: "紧凑" }));
      expect(document.documentElement.dataset.density).toBe("compact");
      fireEvent.click(within(dlg).getByRole("button", { name: "宽幅 (980px)" }));
      expect(document.documentElement.dataset.readingWidth).toBe("wide");
      fireEvent.click(within(dlg).getByRole("button", { name: "恢复默认" }));
      expect(document.documentElement.dataset.density).toBe("standard");
      expect(document.documentElement.dataset.readingWidth).toBe("standard");
    } finally {
      app.dispose();
    }
  });

  it("renders and updates editor, terminal and browser settings cleanly from Settings", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openGeneralSettings();
      fireEvent.click(within(dlg).getByRole("button", { name: "代码与工具" }));
      await within(dlg).findByRole("heading", { name: "代码与工具" }, { timeout: 4_000 });
      const main = dlg.querySelector<HTMLElement>(".set-main") ?? dlg;
      expect(main.querySelector(".set-scope")).toBeNull();
      expect(main.querySelector(".set-related")).toBeNull();
      expect(within(dlg).getByText("代码与差异视图")).toBeTruthy();
      expect(within(dlg).queryByRole("button", { name: "默认模型" })).toBeNull();
      expect(within(dlg).queryByRole("button", { name: "伙伴" })).toBeNull();

      // Code editor controls persist cleanly
      const tabBtn = within(dlg).getByRole("button", { name: "Tab" });
      fireEvent.click(tabBtn);
      expect(tabBtn.getAttribute("aria-pressed")).toBe("true");
      const wrapSwitch = within(dlg).getByRole("switch", { name: "默认自动换行" });
      fireEvent.click(wrapSwitch);
      expect(wrapSwitch.getAttribute("aria-checked")).toBe("true");
      const unifiedBtn = within(dlg).getByRole("button", { name: "单栏合并" });
      fireEvent.click(unifiedBtn);
      expect(unifiedBtn.getAttribute("aria-pressed")).toBe("true");

      // Terminal controls persist cleanly
      const blockBtn = within(dlg).getByRole("button", { name: "方块" });
      fireEvent.click(blockBtn);
      expect(blockBtn.getAttribute("aria-pressed")).toBe("true");

      // Embedded browser controls persist cleanly
      const ddgBtn = within(dlg).getByRole("button", { name: "DuckDuckGo" });
      fireEvent.click(ddgBtn);
      expect(ddgBtn.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(within(dlg).getByRole("button", { name: "放大" }));
      expect(within(dlg).getByText("110%")).toBeTruthy();
      const darkBtn = within(dlg).getByRole("button", { name: "深色" });
      fireEvent.click(darkBtn);
      expect(darkBtn.getAttribute("aria-pressed")).toBe("true");

      // Page-level reset restores defaults cleanly
      fireEvent.click(within(main).getAllByRole("button", { name: "恢复默认" })[0]!);
      expect(within(dlg).getByRole("button", { name: "Google" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(dlg).getByText("100%")).toBeTruthy();
      expect(within(dlg).getByRole("button", { name: "跟随系统" }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      app.dispose();
    }
  });

  it("sanitizes legacy rail preferences, preserves custom items across none preset, and detects rail backup summary", () => {
    const legacy = sanitizeRailPrefs({ hidden: ["spec", "design", "workbench"], order: ["library", "plans"] });
    expect(legacy.visible).toBe(false);
    expect(sanitizeRailPrefs({ visible: true }).visible).toBe(true);
    expect(legacy.showCompanion).toBe(true);
    expect(legacy.showGuide).toBe(true);
    expect(legacy.hidden).toEqual(["spec"]);
    expect(legacy.order[0]).toBe("workbench");
    expect(legacy.order[1]).toBe("library");

    const custom = { ...legacy, showCompanion: false };
    const hiddenRail = applyRailPreset("none", custom);
    expect(hiddenRail.visible).toBe(false);
    expect(hiddenRail.showCompanion).toBe(false);
    expect(hiddenRail.hidden).toEqual(["spec"]);
    expect(detectRailPreset(hiddenRail)).toBe("none");

    const focused = applyRailPreset("focused", hiddenRail);
    expect(detectRailPreset(focused)).toBe("focused");

    const exported = exportPreferencesBundle({ ...defaultPrefs(), rail: hiddenRail });
    const parsed = parsePreferencesBundle(JSON.stringify(exported), defaultPrefs());
    expect(parsed?.summary.hasRailCustomization).toBe(true);
    expect(parsed?.prefs.rail.visible).toBe(false);
    expect(parsed?.prefs.rail.showCompanion).toBe(false);
  });

  it("creates, tunes, imports via share code, syncs and clears custom themes end-to-end in Settings", async () => {
    const app = mountWorkbench();
    try {
      const dlg = await openAppearanceSettings();
      // Start from a 1-click starter template
      fireEvent.click(within(dlg).getByRole("button", { name: "松玉" }));

      await waitFor(() => {
        expect(document.documentElement.dataset.customTheme).toBe("true");
        expect(document.getElementById("ramulus-custom-theme")?.textContent).toContain("--surface:");
      });

      // Rename the theme & tweak contrast slider
      const nameInput = within(dlg).getByLabelText("主题名称") as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: "深林定制" } });
      expect(nameInput.value).toBe("深林定制");

      const contrastSlider = within(dlg).getByLabelText("对比度与层次") as HTMLInputElement;
      fireEvent.change(contrastSlider, { target: { value: "72" } });
      expect(contrastSlider.value).toBe("72");

      // Expand collapsible advanced slot overrides (using shared Disclosure)
      fireEvent.click(within(dlg).getByText(/高级槽位微调/));
      const surfaceHex = within(dlg).getByLabelText("主画布 十六进制色值") as HTMLInputElement;
      fireEvent.change(surfaceHex, { target: { value: "#f5faf7" } });
      await waitFor(() => {
        expect(document.getElementById("ramulus-custom-theme")?.textContent).toContain("--surface:#f5faf7");
      });

      // Close editor and verify switching back to a built-in palette clears custom theme cleanly
      fireEvent.click(within(dlg).getByRole("button", { name: "完成" }));
      fireEvent.click(within(dlg).getByRole("radio", { name: /纸感/ }));
      await waitFor(() => {
        expect(document.documentElement.dataset.customTheme).toBeUndefined();
        expect(document.documentElement.dataset.theme).toBe("paper");
      });

      // Import a second theme via inline share-code importer
      fireEvent.click(within(dlg).getByRole("button", { name: "导入分享码" }));
      const importInput = within(dlg).getByLabelText("导入自定义主题") as HTMLInputElement;
      fireEvent.change(importInput, {
        target: {
          value: JSON.stringify({
            name: "极夜导入",
            light: { base: "#f2f6fc", accent: "#27599c", contrast: 55 },
            dark: { base: "#131926", accent: "#84b7ff", contrast: 58 },
          }),
        },
      });
      fireEvent.click(within(dlg).getByRole("button", { name: "导入并启用" }));
      await waitFor(() => {
        expect(document.documentElement.dataset.customTheme).toBe("true");
        expect(within(dlg).getByText("极夜导入")).toBeTruthy();
      });
    } finally {
      app.dispose();
    }
  });

  it("syncs and exports/imports custom themes through portable preferences while pruning dangling active IDs", () => {
    const local = defaultPrefs();
    const custom = {
      id: "ct-midnight",
      name: "Midnight Studio",
      light: { base: "#f2f6fc", accent: "#27599c", contrast: 55 },
      dark: { base: "#131926", accent: "#84b7ff", contrast: 58, overrides: { sidebar: "#0f141f" } },
      updatedAt: 1000,
    };
    const remoteSource = {
      ...defaultPrefs(),
      customThemes: [custom],
      customThemeId: custom.id,
      darkCustomThemeId: custom.id,
      prefsUpdatedAt: 3000,
    };
    const doc = extractSyncedPrefs(remoteSource, 3000);
    const merged = applySyncedPrefs(local, doc);
    expect(merged.customThemes).toHaveLength(1);
    expect(merged.customThemeId).toBe(custom.id);
    expect(merged.customThemes[0]?.dark.overrides?.sidebar).toBe("#0f141f");

    const bundle = exportPreferencesBundle(remoteSource);
    const parsed = parsePreferencesBundle(JSON.stringify(bundle), local);
    expect(parsed?.summary.customThemesCount).toBe(1);
    expect(parsed?.prefs.customThemeId).toBe(custom.id);

    // Dangling customThemeId (not found in customThemes) is cleanly pruned to null.
    const sanitized = applySyncedPrefs(local, {
      version: 1,
      updatedAt: 4000,
      data: { customThemes: [], customThemeId: "ct-deleted", darkCustomThemeId: "ct-deleted" },
    });
    expect(sanitized.customThemeId).toBeNull();
    expect(sanitized.darkCustomThemeId).toBeNull();
  });

  it("classifies achromatic vs chromatic custom accent colors accurately", () => {
    for (const hex of ["#000000", "#1d1e21", "#32343a", "#686a71", "#d5d9e2", "#ffffff"]) {
      expect(isAchromaticHex(hex), hex).toBe(true);
    }
    for (const swatch of ACCENT_SWATCHES) {
      if (swatch.hex) {
        expect(isAchromaticHex(swatch.hex), swatch.id).toBe(false);
      }
    }
  });

  it("exposes live display preview, stage translucency follow/override, and stage content size in Settings & Account menu", async () => {
    const app = mountWorkbench();
    try {
      // The account menu groups both controls in its Display & scale submenu.
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "显示与缩放" }));
      await waitFor(() => {
        expect(document.querySelector(".stage-scale-ctl")).toBeTruthy();
      });
      const menuStagePlus = document.querySelector<HTMLButtonElement>(
        '.stage-scale-ctl button[aria-label="放大主区内容"]',
      );
      expect(menuStagePlus).toBeTruthy();
      fireEvent.click(menuStagePlus!);
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue("--stage-scale")).toBe("1.05");
      });

      // Open Settings › Appearance and verify live preview + follow/override stage translucency + stage scale.
      fireEvent.click(screen.getByRole("menuitem", { name: "更多外观设置" }));
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      const dlg = await screen.findByRole("dialog", { name: "设置" });
      await within(dlg).findByRole("heading", { name: "外观" });
      expect(dlg.querySelector(".disp-prev-desk")).toBeTruthy();
      expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0");
      fireEvent.change(within(dlg).getByRole("slider", { name: "透明度" }), { target: { value: "75" } });
      expect(within(dlg).getByText("自动跟随")).toBeTruthy();
      expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.4");

      // Dragging the Stage translucency slider overrides follow mode and shows Restore Follow button.
      const stageSlider = within(dlg).getByLabelText("主区透明度") as HTMLInputElement;
      const follow = within(dlg).getByRole("button", { name: /自动跟随/ }) as HTMLButtonElement;
      expect(follow.disabled).toBe(true);
      const reservedLabels = () =>
        Array.from(dlg.querySelectorAll(".set-sub .glass-label"), (label) =>
          [label.textContent, label.getAttribute("data-reserve")].sort(),
        );
      const initialLabels = reservedLabels();
      expect(initialLabels).toHaveLength(2);
      expect(dlg.querySelector(".disp-prev-badges .glass-label")?.getAttribute("data-reserve")).toContain("100%");
      fireEvent.change(stageSlider, { target: { value: "60" } });
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.6");
        expect(within(dlg).getByRole("button", { name: /恢复跟随/ })).toBe(follow);
        expect(follow.disabled).toBe(false);
        expect(within(dlg).getByLabelText("主区透明度")).toBe(stageSlider);
        expect(reservedLabels()).toEqual(initialLabels);
        expect(within(dlg).getByText("调节窗口外围的透明度。主区单独设置。")).toBeTruthy();
      });

      // Setting Stage translucency to 0% makes the stage solid opaque while keeping master translucency intact.
      fireEvent.change(stageSlider, { target: { value: "0" } });
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0");
        expect(document.documentElement.dataset.stageGlass).toBe("off");
        expect(document.documentElement.dataset.glass).toBeUndefined();
      });

      // Restoring follow returns to gentle follow (75% master -> 40% stage).
      fireEvent.click(within(dlg).getByRole("button", { name: /恢复跟随/ }));
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.4");
        expect(document.documentElement.dataset.stageGlass).toBeUndefined();
        expect(within(dlg).getByText("自动跟随")).toBeTruthy();
        expect(within(dlg).queryByText("调节窗口外围的透明度。主区单独设置。")).toBeNull();
      });

      // Toggling overlay check in the live preview adds/removes the mock popover.
      expect(dlg.querySelector(".disp-prev-pop")).toBeTruthy();
      fireEvent.click(within(dlg).getByRole("button", { name: "浮层预览" }));
      expect(dlg.querySelector(".disp-prev-pop")).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("occludes underlying shell panels and suppresses visibility/pointer bleed-through while Settings or Onboarding is open", async () => {
    const shellCss = readFileSync(resolve(import.meta.dirname, "../styles/shell.css"), "utf8");

    expect(shellCss).toMatch(
      /\.app\[data-settings="on"\]\s*>\s*:is\([^)]*\.sb[^)]*\)[\s\S]*?opacity:\s*0\s*!important;[\s\S]*?visibility:\s*hidden\s*!important;[\s\S]*?pointer-events:\s*none\s*!important;/,
    );
    expect(shellCss).toMatch(
      /\.app\[data-settings="on"\]\s*>\s*:is\([^)]*\.sb[^)]*\)\s*\*[\s\S]*?visibility:\s*hidden\s*!important;[\s\S]*?pointer-events:\s*none\s*!important;/,
    );
    expect(shellCss).toMatch(
      /\.app\[data-onboarding="on"\]\s*\{[\s\S]*?opacity:\s*0\s*!important;[\s\S]*?visibility:\s*hidden\s*!important;[\s\S]*?pointer-events:\s*none\s*!important;/,
    );
    expect(shellCss).toMatch(
      /\.app\[data-onboarding="on"\]\s*\*\s*\{[\s\S]*?visibility:\s*hidden\s*!important;[\s\S]*?pointer-events:\s*none\s*!important;/,
    );

    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const sb = document.querySelector<HTMLElement>(".sb");
      const stage = document.querySelector<HTMLElement>(".stage");
      const topbar = document.querySelector<HTMLElement>(".topbar");
      expect(sb).toBeTruthy();
      expect(stage).toBeTruthy();
      expect(topbar).toBeTruthy();
      expect(sb?.hasAttribute("inert")).toBe(false);
      expect(stage?.hasAttribute("inert")).toBe(false);
      expect(topbar?.hasAttribute("inert")).toBe(false);

      const dlg = await openGeneralSettings();
      expect(document.querySelector<HTMLElement>(".app")?.dataset.settings).toBe("on");
      expect(sb?.hasAttribute("inert")).toBe(true);
      expect(sb?.getAttribute("aria-hidden")).toBe("true");
      expect(stage?.hasAttribute("inert")).toBe(true);
      expect(stage?.getAttribute("aria-hidden")).toBe("true");
      expect(topbar?.hasAttribute("inert")).toBe(true);
      expect(topbar?.getAttribute("aria-hidden")).toBe("true");

      fireEvent.click(within(dlg).getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(document.querySelector<HTMLElement>(".app")?.dataset.settings).toBeUndefined());
      expect(sb?.hasAttribute("inert")).toBe(false);
      expect(sb?.getAttribute("aria-hidden")).toBeNull();
      expect(stage?.hasAttribute("inert")).toBe(false);
      expect(stage?.getAttribute("aria-hidden")).toBeNull();
      expect(topbar?.hasAttribute("inert")).toBe(false);
      expect(topbar?.getAttribute("aria-hidden")).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("keeps mobile Settings root sticky search unpadded on the scroller, resets scroll on search focus, and preserves absolute clear button positioning", async () => {
    const settingsCss = readFileSync(resolve(import.meta.dirname, "../styles/settings.css"), "utf8");
    const touchCss = readFileSync(resolve(import.meta.dirname, "../styles/touch.css"), "utf8");

    expect(settingsCss).toMatch(/\.set-root\s*\{[\s\S]*?padding:\s*0;/);
    expect(settingsCss).toMatch(
      /:root\[data-tier="mobile"\]\s+\.set-veil\[data-seat="push"\]\s+\.set-root\s*\{\s*padding:\s*0;\s*\}/,
    );
    expect(settingsCss).toMatch(
      /:root\[data-tier="mobile"\]\s+\.set-veil\[data-seat="push"\]\s+\.set-root-in\s*\{[\s\S]*?--kb-inset/,
    );
    expect(touchCss).not.toMatch(/\.set-search-clear\s*\{[^}]*position:\s*relative;/);

    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
    window.dispatchEvent(new Event("resize"));

    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const moreBtn = screen.getByRole("button", { name: "更多" });
      fireEvent.click(moreBtn);
      const settingsBtn = await screen.findByRole("button", { name: /设置/ });
      fireEvent.click(settingsBtn);
      const dlg = await screen.findByRole("dialog", { name: "设置" });

      const rootEl = dlg.querySelector<HTMLElement>(".set-root");
      const innerEl = rootEl?.querySelector<HTMLElement>(":scope > .set-root-in");
      const searchInput = innerEl?.querySelector<HTMLInputElement>(".set-root-search .set-search input");
      expect(rootEl).toBeTruthy();
      expect(innerEl).toBeTruthy();
      expect(searchInput).toBeTruthy();

      rootEl!.scrollTop = 240;
      fireEvent.scroll(rootEl!);
      await waitFor(() => expect(dlg.dataset.titled).toBe("true"));

      fireEvent.focus(searchInput!);
      await waitFor(() => {
        expect(rootEl!.scrollTop).toBe(0);
        expect(dlg.dataset.titled).toBe("false");
      });
    } finally {
      app.dispose();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("keeps mobile Settings top-bar buttons right-aligned and icon-only across all mobile widths, avoids sticky search overlap, and exposes a scrolled quick-search button", async () => {
    const settingsCss = readFileSync(resolve(import.meta.dirname, "../styles/settings.css"), "utf8");

    expect(settingsCss).toMatch(/\.set-hd \[data-act="set-close"\]\s*\{[\s\S]*?margin-inline-start:\s*auto;/);
    expect(settingsCss).toMatch(
      /:root\[data-tier="mobile"\][\s\S]*?\.set-hd[\s\S]*?:is\(\[data-act="set-close"\],\s*\.set-back\)\s+\.set-hd-btn-label\s*\{\s*display:\s*none;\s*\}/,
    );
    expect(settingsCss).toMatch(
      /:root\[data-tier="mobile"\]\s+\.set-veil\[data-seat="push"\]\s+\.set-root-search\s*\{[\s\S]*?position:\s*static;/,
    );
    expect(settingsCss).not.toMatch(/@media \(max-height:\s*500px\)[\s\S]*?\.set-page\s*\{\s*padding-top:\s*8px;\s*\}/);

    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 430 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 932 });
    window.dispatchEvent(new Event("resize"));

    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const moreBtn = screen.getByRole("button", { name: "更多" });
      fireEvent.click(moreBtn);
      const settingsBtn = await screen.findByRole("button", { name: /设置/ });
      fireEvent.click(settingsBtn);
      const dlg = await screen.findByRole("dialog", { name: "设置" });

      const closeBtn = dlg.querySelector<HTMLButtonElement>('.set-hd [data-act="set-close"]');
      const backBtn = dlg.querySelector<HTMLButtonElement>(".set-hd .set-back");
      const quickSearchBtn = dlg.querySelector<HTMLButtonElement>('.set-hd [data-act="set-search"]');
      const rootEl = dlg.querySelector<HTMLElement>(".set-root");
      const searchInput = dlg.querySelector<HTMLInputElement>(".set-root-search .set-search input");

      expect(closeBtn?.querySelector(".set-hd-btn-label")).toBeTruthy();
      expect(backBtn?.querySelector(".set-hd-btn-label")).toBeTruthy();
      expect(quickSearchBtn).toBeTruthy();
      expect(quickSearchBtn?.tabIndex).toBe(-1);

      rootEl!.scrollTop = 180;
      fireEvent.scroll(rootEl!);
      await waitFor(() => {
        expect(dlg.dataset.titled).toBe("true");
        expect(quickSearchBtn?.tabIndex).toBe(0);
      });

      fireEvent.click(quickSearchBtn!);
      await waitFor(() => {
        expect(rootEl!.scrollTop).toBe(0);
        expect(dlg.dataset.titled).toBe("false");
        expect(document.activeElement).toBe(searchInput);
      });
    } finally {
      app.dispose();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
      window.dispatchEvent(new Event("resize"));
    }
  });
});
