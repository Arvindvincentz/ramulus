// Fixture entry (fixtures.html): the real Workbench over an in-memory fake HostClient with SYNTHETIC data.
// Nothing here talks to a Host; the title bar shows a 合成数据 badge.
import { createHostStore } from "@ramulus/client";
import { loadCatalog, resolveSavedLocale } from "@ramulus/i18n/runtime";
import {
  type DesktopShellPreferences,
  type DesktopUpdateStatus,
  type LocalNetworkTestResult,
  mountWorkbench,
  type SystemPermissionEntry,
  type SystemPermissionId,
  type WorkbenchBrowserAdapter,
  type WorkbenchPlatform,
  type WorkbenchSystemPermissionsAdapter,
  webPlatform,
} from "@ramulus/workbench-ui";
import { createFixtureClient } from "@ramulus/workbench-ui/fixtures";
import "@ramulus/workbench-ui/styles.css";
import { applyDevBootParams, hasAnyDevBootOverride, parseDevBootParams } from "./dev-boot-params.ts";
import { createWebAppInstallation } from "./install.ts";

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
const params = new URLSearchParams(location.search);
const client = createFixtureClient({ script: params.get("script") !== "0" });
const store = createHostStore(client, { reconnectDelayMs: 500 });

const fixtureBrowser: WorkbenchBrowserAdapter = {
  nativeWebview: false,
  async discoverServers() {
    return [
      {
        url: "http://127.0.0.1:5173",
        host: "127.0.0.1",
        port: 5173,
        process: "node",
        title: "Ramulus Workbench",
        favicon: null,
        workspaceMatch: true,
        framework: "Vite",
        projectName: "apps/web",
        kind: "web",
      },
      {
        url: "http://127.0.0.1:8787",
        host: "127.0.0.1",
        port: 8787,
        process: "node",
        title: "apps/api · Hono",
        favicon: null,
        workspaceMatch: true,
        framework: "Hono",
        projectName: "apps/api",
        kind: "api",
      },
      {
        url: "http://127.0.0.1:6006",
        host: "127.0.0.1",
        port: 6006,
        process: "node",
        title: "Design System",
        favicon: null,
        workspaceMatch: false,
        framework: "Storybook",
        projectName: "design-system",
        kind: "web",
      },
    ];
  },
  async capturePage() {
    return { dataUrl: "data:image/png;base64,", width: 1, height: 1 };
  },
  async copyImage() {},
  async saveImage() {
    return null;
  },
  async inspectAt() {
    return null;
  },
  async sendWheel() {},
  async setAppearance() {},
  async devTools() {
    return false;
  },
  async findInPage() {},
  async stopFindInPage() {},
  async importCookies(_profileId, rawText) {
    const trimmed = rawText.trim();
    return { imported: trimmed ? 2 : 0, skipped: 0, errors: [] };
  },
  async detectLocalBrowsers() {
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        family: "chromium",
        requiresKeychain: true,
        profiles: [
          {
            id: "Default",
            name: "Personal",
            email: "dev@ramulus.app",
            hasCookies: true,
            hasBookmarks: true,
            bookmarkCount: 42,
          },
          {
            id: "Profile 1",
            name: "Work",
            email: "eng@acme.dev",
            hasCookies: true,
            hasBookmarks: true,
            bookmarkCount: 19,
          },
        ],
      },
      {
        id: "arc",
        name: "Arc",
        family: "chromium",
        requiresKeychain: true,
        profiles: [
          {
            id: "Default",
            name: "Default",
            hasCookies: true,
            hasBookmarks: true,
            bookmarkCount: 14,
          },
        ],
      },
      {
        id: "dia",
        name: "Dia",
        family: "chromium",
        requiresKeychain: true,
        profiles: [
          {
            id: "Default",
            name: "Default",
            hasCookies: true,
            hasBookmarks: false,
          },
        ],
      },
      {
        id: "firefox",
        name: "Firefox",
        family: "firefox",
        requiresKeychain: false,
        profiles: [
          {
            id: "abcd.default-release",
            name: "default-release",
            hasCookies: true,
            hasBookmarks: true,
            bookmarkCount: 11,
          },
        ],
      },
    ];
  },
  async importFromLocalBrowser(req) {
    return {
      cookiesImported: req.importCookies ? (req.domains?.length ? 6 : 38) : 0,
      cookiesSkipped: 1,
      bookmarks: req.importBookmarks
        ? [
            { url: "https://github.com/anomalyco/opencode", title: "anomalyco/opencode" },
            { url: "https://linear.app", title: "Linear" },
          ]
        : [],
      warnings: [],
      error: null,
    };
  },
  async pickImportFile() {
    return null;
  },
  async clearProfileData() {},
  async listExtensions() {
    return [];
  },
  async loadExtension() {
    return null;
  },
  async removeExtension() {},
  onOpenTab: () => () => {},
  onFoundInPage: () => () => {},
};

const fixtureOverrides = parseDevBootParams(location.search);
const freshWithOverrides = params.has("fresh") && hasAnyDevBootOverride(fixtureOverrides);
const storageKey = freshWithOverrides
  ? "ramulus.workbench.fixture.fresh.v1"
  : params.has("fresh")
    ? null
    : "ramulus.workbench.fixture.v1";
if (freshWithOverrides && storageKey) {
  localStorage.removeItem(storageKey);
}
if (storageKey && !freshWithOverrides && !localStorage.getItem(storageKey)) {
  const now = Date.now();
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      state: {
        browserData: {
          profiles: [{ id: "default", name: "Default" }],
          activeProfileId: "default",
          history: [
            {
              url: "https://github.com/anomalyco/opencode",
              title: "GitHub - anomalyco/opencode",
              favicon: null,
              visitedAt: now - 300_000,
              visits: 6,
            },
            {
              url: "http://127.0.0.1:4317/",
              title: "Ramulus Host",
              favicon: null,
              visitedAt: now - 900_000,
              visits: 4,
            },
            {
              url: "https://react.dev/reference/react",
              title: "React Reference",
              favicon: null,
              visitedAt: now - 3_600_000,
              visits: 3,
            },
            {
              url: "https://www.electronjs.org/docs/latest",
              title: "Electron Docs",
              favicon: null,
              visitedAt: now - 7_200_000,
              visits: 2,
            },
          ],
          bookmarks: [],
          dismissedSuggested: [],
          settings: { searchEngine: "google", discoverLocalServers: true },
        },
      },
      version: 1,
    }),
  );
}

const localHostParam = params.get("localHost");
const createFixtureLocalHost = (
  mode: string,
): {
  isDown: () => boolean;
  subscribeDown: (listener: () => void) => () => void;
  manager: NonNullable<WorkbenchPlatform["localHost"]>;
} => {
  const activeAgentSummaries = [
    { id: "a-agy-1", title: "Ramulus Codex Issue Troubleshooting", executor: "agy", state: "running" as const },
    { id: "a-codex-2", title: "API Schema Migration Review", executor: "codex", state: "waiting" as const },
    { id: "a-claude-3", title: "Queued Background Sync", executor: "claude", state: "pending" as const },
  ];
  let deferred: NonNullable<
    Awaited<ReturnType<NonNullable<WorkbenchPlatform["localHost"]>["status"]>>["deferredRestart"]
  > | null =
    mode === "deferred" || mode === "auto_deferred"
      ? {
          id: "00000000-0000-4000-8000-0000000000d1",
          requestedAt: Date.now() - 12_000,
          reason: "build_outdated",
          ...(mode === "auto_deferred" ? { trigger: "auto" as const, busyJobs: 2 } : {}),
          targetBuild: {
            entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
            revision: "sha256:9f2a4c71",
          },
          activeAgents: 3,
          pendingAgents: 1,
          activeAgentSummaries,
        }
      : null;
  let dismissedRevision: string | null = null;
  const failedRevision = mode === "auto_failed" ? "sha256:9f2a4c71" : null;
  let downMode =
    mode === "crashed" || mode === "blocked" || mode === "storage_full" || mode === "pending" ? mode : null;
  const downListeners = new Set<() => void>();
  const setRecovered = () => {
    if (!downMode) return;
    downMode = null;
    for (const l of downListeners) l();
  };

  const makeStatus = (): Awaited<ReturnType<NonNullable<WorkbenchPlatform["localHost"]>["status"]>> => {
    if (mode === "healthy") {
      return {
        state: "running",
        startup: "allowed",
        connection: "connected",
        home: "/Users/demo/.ramulus",
        baseUrl: "http://127.0.0.1:4317",
        observedAt: Date.now(),
        instance: {
          id: "186a8d33-247d-4ebd-bd50-dbc5b783ff59",
          hostId: "b735dbd3-c7e9-47ca-9c0a-eb82c66bb9fb",
          version: "0.0.1",
          pid: 68799,
          startedAt: Date.now() - 600_000,
          managed: true,
          entryRevision: "sha256:9f2a4c71",
        },
        candidate: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:9f2a4c71" },
        actions: ["restart", "stop"],
        operation: {
          id: "5e133cca-9820-4a8e-9b21-1f8e7a6d5c4b",
          action: "start",
          createdAt: Date.now() - 602_000,
          updatedAt: Date.now() - 600_000,
          settled: true,
          outcome: "complete",
          steps: [
            { action: "start", state: "ready", instanceId: "186a8d33-247d-4ebd-bd50-dbc5b783ff59", message: null },
          ],
        },
        message: null,
        deferredRestart: null,
        diagnostics: {
          issue: "none",
          checkedAt: Date.now(),
          port: 4317,
          defaultPort: 4317,
          portPinnedByEnv: false,
          autoFallbackFromPort: null,
          occupant: null,
          suggestedPort: null,
          buildOutdated: false,
          recentLogs: ["[host] Ready on http://127.0.0.1:4317 (v0.0.1)", "[supervisor] Health probe passed (14ms)"],
          recoveryOptions: [],
          summary: null,
        },
      };
    }
    if (downMode === "pending") {
      return {
        state: "starting",
        startup: "allowed",
        connection: "unreachable",
        home: "/Users/demo/.ramulus",
        baseUrl: "http://127.0.0.1:4317",
        observedAt: Date.now(),
        instance: null,
        candidate: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:9f2a4c71" },
        actions: [],
        operation: {
          id: "7a41b2e9-9820-4a8e-9b21-1f8e7a6d5c4b",
          action: "restart",
          createdAt: Date.now() - 8_000,
          updatedAt: Date.now() - 1_000,
          settled: false,
          outcome: "pending",
          steps: [
            { action: "stop", state: "closed", instanceId: "0cd3bf7a-2216-4690-8c59-9edb0e139f05", message: null },
            {
              action: "start",
              state: "starting",
              instanceId: "186a8d33-247d-4ebd-bd50-dbc5b783ff59",
              message: "Backing up database before migrating v17 -> v18",
              migration: { phase: "committed", completed: 4, total: 12 },
            },
          ],
        },
        message: null,
        deferredRestart: null,
        diagnostics: {
          issue: "none",
          checkedAt: Date.now(),
          port: 4317,
          defaultPort: 4317,
          portPinnedByEnv: false,
          autoFallbackFromPort: null,
          occupant: null,
          suggestedPort: null,
          buildOutdated: false,
          recentLogs: [],
          recoveryOptions: [],
          summary: null,
        },
      };
    }
    if (downMode === "crashed" || downMode === "storage_full") {
      return {
        state: "closed",
        startup: "allowed",
        connection: "unreachable",
        home: "/Users/demo/.ramulus",
        baseUrl: "http://127.0.0.1:4317",
        observedAt: Date.now(),
        instance: null,
        candidate: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:9f2a4c71" },
        actions: ["start"],
        operation: {
          id: "00000000-0000-4000-8000-0000000000f1",
          action: "restart",
          createdAt: Date.now() - 25_000,
          updatedAt: Date.now() - 2_000,
          settled: true,
          outcome: "failed",
          steps: [
            { action: "stop", state: "closed", instanceId: "0cd3bf7a-2216-4690-8c59-9edb0e139f05", message: null },
            {
              action: "start",
              state: "failed",
              instanceId: "11111111-2216-4690-8c59-9edb0e139f05",
              ...(downMode === "storage_full"
                ? { failure: "storage_full" as const, space: { requiredMiB: 4200, availableMiB: 3600 } }
                : {}),
              message:
                downMode === "storage_full"
                  ? "Insufficient disk space for SQLite migration"
                  : "The replacement Host exited before it was confirmed ready",
            },
          ],
        },
        message: null,
        diagnostics: {
          issue: "none",
          checkedAt: Date.now(),
          port: 4317,
          defaultPort: 4317,
          portPinnedByEnv: false,
          autoFallbackFromPort: null,
          occupant: null,
          suggestedPort: null,
          buildOutdated: false,
          recentLogs: [
            "[host:db] Backup completed: host.db.pre-v17.bak (27.2s)",
            "[host:db] Migration v17 -> v24 completed cleanly",
            "[host] Received supervisor request, closing Agent sessions...",
            "[supervisor] startTimeout exceeded (20000ms); operation settled as failed",
          ],
          recoveryOptions: [],
          summary: null,
        },
      };
    }
    if (downMode === "blocked") {
      return {
        state: "unconfirmed",
        startup: "allowed",
        connection: "unreachable",
        home: "/Users/demo/.ramulus",
        baseUrl: "http://127.0.0.1:4317",
        observedAt: Date.now(),
        instance: null,
        candidate: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:9f2a4c71" },
        actions: [],
        operation: null,
        message: "The service at this address could not be authenticated with this product home",
        diagnostics: {
          issue: "port_conflict_ramulus",
          checkedAt: Date.now(),
          port: 4317,
          defaultPort: 4317,
          portPinnedByEnv: false,
          autoFallbackFromPort: null,
          occupant: {
            pid: 54037,
            processName: "node",
            command: "node host.mjs --port 4317",
            isRamulusHost: true,
            ramulusHome: "/Users/demo/.ramulus-dev",
            supervisorPid: 53534,
            sameHome: false,
            sameUser: true,
          },
          suggestedPort: 4318,
          buildOutdated: false,
          recentLogs: ["[host] EADDRINUSE 127.0.0.1:4317"],
          recoveryOptions: [
            { strategy: "switch_port", recommended: true, port: 4318 },
            { strategy: "takeover_port", requiresConfirm: true, targetPid: 53534 },
          ],
          summary: "Port 4317 is used by another Ramulus Host (/Users/demo/.ramulus-dev) PID 54037.",
        },
      };
    }
    return {
      state: "running",
      startup: "allowed",
      connection: "connected",
      home: "/Users/demo/.ramulus",
      baseUrl: "http://127.0.0.1:4317",
      observedAt: Date.now(),
      instance: {
        id: "0cd3bf7a-2216-4690-8c59-9edb0e139f05",
        hostId: "b735dbd3-c7e9-47ca-9c0a-eb82c66bb9fb",
        version: "0.0.1",
        pid: 68799,
        startedAt: Date.now() - 600_000,
        managed: true,
        entryRevision: "sha256:1a2b3c4d",
      },
      candidate: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:9f2a4c71" },
      actions: ["restart", "stop"],
      operation: null,
      message: null,
      deferredRestart: deferred,
      ...(failedRevision || dismissedRevision
        ? {
            autoUpgrade: {
              attemptedRevision: failedRevision,
              failedRevision,
              failedMessage: failedRevision ? "Host exited before readiness" : null,
              dismissedRevision,
              updatedAt: Date.now(),
            },
          }
        : {}),
      diagnostics: {
        issue: "build_outdated",
        checkedAt: Date.now(),
        port: 4317,
        defaultPort: 4317,
        portPinnedByEnv: false,
        autoFallbackFromPort: null,
        occupant: null,
        suggestedPort: null,
        buildOutdated: true,
        recentLogs: [],
        recoveryOptions: [],
        summary: "A newer local Host build is available",
      },
    };
  };

  return {
    isDown: () => downMode !== null,
    subscribeDown: (listener: () => void) => {
      downListeners.add(listener);
      return () => {
        downListeners.delete(listener);
      };
    },
    manager: {
      async status() {
        return makeStatus();
      },
      async diagnose() {
        return makeStatus();
      },
      async recover(req) {
        setRecovered();
        return {
          ok: true,
          strategy: req.strategy,
          baseUrl: req.port ? `http://127.0.0.1:${req.port}` : "http://127.0.0.1:4317",
          previousBaseUrl: "http://127.0.0.1:4317",
          operation: null,
          status: makeStatus(),
          message: null,
        };
      },
      async revealLog() {
        return true;
      },
      async review(action) {
        return {
          id: "00000000-0000-4000-8000-0000000000r1",
          action,
          createdAt: Date.now(),
          expiresAt: Date.now() + 90_000,
          target: makeStatus(),
          impact: {
            activeAgents: activeAgentSummaries.length,
            pendingAgents: 1,
            activeAgentSummaries,
            coverage: "partial",
          },
        };
      },
      async apply(review) {
        deferred = null;
        if (review.action === "start" || review.action === "restart") setRecovered();
        return {
          id: review.id,
          action: review.action,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          settled: true,
          outcome: "complete",
          steps: [
            { action: "stop", state: "closed", instanceId: "0cd3bf7a-2216-4690-8c59-9edb0e139f05", message: null },
            { action: "start", state: "ready", instanceId: "99999999-2216-4690-8c59-9edb0e139f05", message: null },
          ],
        };
      },
      async deferRestart(req) {
        deferred = {
          id: "00000000-0000-4000-8000-0000000000d1",
          requestedAt: Date.now(),
          reason: req?.reason ?? "operator",
          targetBuild: {
            entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
            revision: "sha256:9f2a4c71",
          },
          activeAgents: activeAgentSummaries.length,
          pendingAgents: 1,
          activeAgentSummaries,
        };
        return { mode: "deferred", status: makeStatus(), operation: null, deferred };
      },
      async cancelDeferredRestart() {
        if (deferred?.reason === "build_outdated") dismissedRevision = "sha256:9f2a4c71";
        deferred = null;
        return makeStatus();
      },
      async operation(id) {
        const cur = makeStatus().operation;
        return cur && cur.id === id ? cur : null;
      },
    } satisfies NonNullable<WorkbenchPlatform["localHost"]>,
  };
};

const createFixtureDesktop = (): NonNullable<WorkbenchPlatform["desktop"]> => {
  let prefs: DesktopShellPreferences = {
    closeToTray: true,
    launchAtLogin: false,
    quickEntryShortcut: "Alt+Space",
    updateChannel: "stable",
    updateMode: "auto",
    autoUpgradeLocalHost: true,
    silentHostPatches: true,
  };
  const requestedState = params.get("updateState");
  let updateStatus: DesktopUpdateStatus =
    requestedState === "available"
      ? {
          state: "available",
          currentVersion: "0.1.0",
          availableVersion: "0.1.1",
          channel: prefs.updateChannel,
          downloadBytes: 179844272,
          checkedAt: Date.now(),
          shouldNotify: true,
        }
      : requestedState === "downloading"
        ? {
            state: "downloading",
            currentVersion: "0.9.0",
            availableVersion: "1.0.0",
            progressPercent: 42,
            transfer: { transferred: 75600000, total: 180000000, bytesPerSecond: 4530000 },
            channel: prefs.updateChannel,
          }
        : requestedState === "downloaded"
          ? {
              state: "downloaded",
              currentVersion: "0.9.0",
              availableVersion: "1.0.0",
              channel: prefs.updateChannel,
            }
          : requestedState === "unsupported"
            ? {
                state: "unsupported",
                currentVersion: "0.0.0",
                channel: prefs.updateChannel,
              }
            : {
                state: "idle",
                currentVersion: "0.1.0",
                channel: prefs.updateChannel,
              };
  const listeners = new Set<(status: DesktopUpdateStatus) => void>();
  const emit = (next: DesktopUpdateStatus) => {
    updateStatus = next;
    for (const listener of listeners) listener(next);
  };
  return {
    async getPreferences() {
      return prefs;
    },
    async setPreferences(patch) {
      prefs = { ...prefs, ...patch };
      if (!prefs.autoUpgradeLocalHost) prefs.silentHostPatches = false;
      if (patch.updateChannel) emit({ ...updateStatus, channel: prefs.updateChannel });
      return { prefs, shortcutRegistered: true, shortcutError: null };
    },
    async captureScreen() {
      return null;
    },
    async openQuickEntry() {},
    async exportDiagnostics() {
      return { savedPath: "/tmp/ramulus-diagnostics-fixture.zip", filesIncluded: 6 };
    },
    updater: {
      async status() {
        return updateStatus;
      },
      async check() {
        emit({ ...updateStatus, state: "not_available" });
        return updateStatus;
      },
      async download(channel, version) {
        if (channel === updateStatus.channel && version === updateStatus.availableVersion)
          emit({ ...updateStatus, state: "downloaded" });
        return updateStatus;
      },
      async dismiss() {
        emit({ ...updateStatus, shouldNotify: false });
        return updateStatus;
      },
      async install() {
        return false;
      },
      onStatus(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
};

const createFixtureSystemPermissions = (): WorkbenchSystemPermissionsAdapter => {
  const mode = params.get("sysPerms");
  const allGranted = mode === "all-granted";
  const allMissing = mode === "missing";
  const updateDrift = mode === "update-drift";
  const signatureChanged = mode === "signature-changed";
  const restartNeeded = mode === "restart-needed";
  let entries: SystemPermissionEntry[] = [
    {
      id: "microphone",
      status: allMissing ? "not_determined" : "granted",
      canRequest: allMissing,
      canOpenSettings: true,
      canReset: true,
    },
    {
      id: "camera",
      status: allGranted || restartNeeded ? "granted" : "not_determined",
      canRequest: !(allGranted || restartNeeded),
      canOpenSettings: true,
      canReset: true,
    },
    {
      id: "screen_recording",
      status: allMissing || updateDrift || signatureChanged ? "not_determined" : "granted",
      canRequest: allMissing || updateDrift || signatureChanged,
      canOpenSettings: true,
      canReset: true,
      restartRecommended: restartNeeded,
      detail: restartNeeded ? "restart_required" : null,
    },
    {
      id: "accessibility",
      status: allGranted || restartNeeded ? "granted" : "not_determined",
      canRequest: !(allGranted || restartNeeded),
      canOpenSettings: true,
      canReset: true,
      restartRecommended: restartNeeded,
      detail: restartNeeded ? "restart_required" : null,
    },
    {
      id: "full_disk_access",
      status: allMissing ? "not_determined" : "granted",
      canRequest: false,
      canOpenSettings: true,
      canReset: true,
      restartRecommended: restartNeeded,
      detail: allMissing ? null : restartNeeded ? "restart_required" : "app_granted",
    },
    {
      id: "automation",
      status: allGranted ? "granted" : "check_manually",
      canRequest: true,
      canOpenSettings: true,
      canReset: true,
      detail: allGranted ? "system_events_ok" : null,
    },
    {
      id: "local_network",
      status: "managed_by_os",
      canRequest: true,
      canOpenSettings: true,
    },
    {
      id: "notifications",
      status: "managed_by_os",
      canRequest: true,
      canOpenSettings: true,
    },
  ];
  let lastLocalNetworkTest: LocalNetworkTestResult | null = allGranted
    ? { ok: true, target: "192.168.1.42:4317", latencyMs: 11, checkedAt: Date.now() - 45_000, message: null }
    : null;
  let lostAfterUpdate: SystemPermissionId[] = updateDrift ? ["accessibility", "screen_recording"] : [];
  let changedSinceLastLaunch = signatureChanged;

  const setStatus = (id: SystemPermissionId, status: SystemPermissionEntry["status"], detail?: string | null) => {
    entries = entries.map((e) =>
      e.id === id
        ? {
            ...e,
            status,
            canRequest:
              status === "not_determined" &&
              (id === "microphone" || id === "camera" || id === "accessibility" || id === "screen_recording"),
            restartRecommended: detail === "restart_required",
            ...(detail !== undefined ? { detail } : {}),
          }
        : e,
    );
    if (status === "granted") {
      lostAfterUpdate = lostAfterUpdate.filter((item) => item !== id);
    }
  };

  let guideState: {
    active: boolean;
    pane: SystemPermissionId | null;
    phase: "idle" | "waiting_settings" | "ready" | "dragging" | "dropped" | "granted";
    queue: SystemPermissionId[];
  } = { active: false, pane: null, phase: "idle", queue: [] };
  const guideListeners = new Set<(state: typeof guideState) => void>();
  const emitGuide = () => {
    const snap = { ...guideState, queue: [...guideState.queue] };
    for (const fn of guideListeners) fn(snap);
  };

  return {
    async inspect() {
      return {
        platform: "darwin",
        checkedAt: Date.now(),
        inheritsPrivacyEnvelope: true,
        canRelaunch: true,
        permissions: entries.map((e) => ({ ...e })),
        lastLocalNetworkTest,
        liveTccProbed: true,
        signature: {
          kind: "developer_id",
          identifier: "dev.ramulus.desktop",
          authority: "Developer ID Application: Ramulus (ABCDE12345)",
          teamId: "ABCDE12345",
          requirementHash: "a1b2c3d4e5f60718",
          changedSinceLastLaunch,
          previousKind: changedSinceLastLaunch ? "local_cert" : null,
          previousAuthority: changedSinceLastLaunch ? "Ramulus Local" : null,
          appVersionChanged: updateDrift,
          previousAppVersion: updateDrift ? "0.1.0" : null,
          currentAppVersion: "0.1.1",
          lostAfterUpdate: [...lostAfterUpdate],
        },
        dragTarget: {
          bundleName: "Ramulus.app",
          isPackaged: true,
          hasNativeGuide: true,
          supportedPermissions: ["accessibility", "screen_recording", "full_disk_access"],
        },
      };
    },
    async request(id) {
      if (id === "microphone" || id === "camera" || id === "accessibility" || id === "screen_recording") {
        setStatus(id, "granted", id === "screen_recording" ? "restart_required" : null);
        return { id, action: "request", triggered: true, status: "granted", message: null };
      }
      if (id === "full_disk_access") {
        setStatus(id, "granted", "app_granted");
        return { id, action: "request", triggered: true, status: "granted", message: null };
      }
      if (id === "automation") {
        setStatus(id, "granted", "system_events_ok");
        return { id, action: "request", triggered: true, status: "granted", message: "system_events_ok" };
      }
      if (id === "local_network" || id === "notifications") {
        return { id, action: "request", triggered: true, status: "managed_by_os", message: null };
      }
      return { id, action: "open_settings", triggered: true, status: "not_determined", message: null };
    },
    async resetPermission(id) {
      setStatus(id, "not_determined", null);
      lostAfterUpdate = lostAfterUpdate.filter((item) => item !== id);
      if (lostAfterUpdate.length === 0) changedSinceLastLaunch = false;
      return { id, ok: true, message: null };
    },
    async openSettings() {
      return true;
    },
    async openDragGuide(opts) {
      guideState = {
        active: true,
        pane: opts.pane,
        phase: "ready",
        queue: [...(opts.queue ?? [opts.pane])],
      };
      emitGuide();
      return true;
    },
    async closeDragGuide() {
      guideState = { active: false, pane: null, phase: "idle", queue: [] };
      emitGuide();
      return true;
    },
    async getDragGuideState() {
      return { ...guideState, queue: [...guideState.queue] };
    },
    onDragGuideChange(listener) {
      guideListeners.add(listener);
      return () => guideListeners.delete(listener);
    },
    async testLocalNetwork(target) {
      const clean = target?.trim() || "mDNS (224.0.0.251:5353)";
      if (clean.includes("127.0.0.1") || clean.includes("localhost")) {
        return { ok: false, target: clean, latencyMs: null, checkedAt: Date.now(), message: "loopback_disallowed" };
      }
      if (clean.includes("example.com") || clean.includes("8.8.8.8")) {
        return { ok: false, target: clean, latencyMs: null, checkedAt: Date.now(), message: "non_lan_target" };
      }
      const res: LocalNetworkTestResult = {
        ok: true,
        target: clean,
        latencyMs: 9,
        checkedAt: Date.now(),
        message: null,
      };
      lastLocalNetworkTest = res;
      return res;
    },
    async relaunchApp() {
      return true;
    },
    async revealAppBundle() {
      return true;
    },
  };
};

function nightlyDownloadFixture(): NonNullable<WorkbenchPlatform["mobileUpdates"]> {
  let state = { currentVersion: "0.1.0-nightly.1", channel: "nightly" as const, state: "current" as const };
  let enabled = true;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    autoDownload: () => enabled,
    setAutoDownload(next) {
      enabled = next;
      state = { ...state };
      for (const notify of listeners) notify();
    },
    check: async () => state,
    defer() {},
    openWebsite() {},
    async openUpdate() {},
  };
}

const platformParam = params.get("platform");
const fixtureLocalHostCtl = localHostParam ? createFixtureLocalHost(localHostParam) : undefined;
const fixtureLocalHost = fixtureLocalHostCtl?.manager;
const mountedStore = (() => {
  if (!fixtureLocalHostCtl) return store;
  let lastBase: ReturnType<typeof store.getState> | null = null;
  let lastDown = false;
  let lastProjected: ReturnType<typeof store.getState> | null = null;
  const project = () => {
    const base = store.getState();
    const down = fixtureLocalHostCtl.isDown();
    if (base === lastBase && down === lastDown && lastProjected) return lastProjected;
    lastBase = base;
    lastDown = down;
    lastProjected = down
      ? {
          ...base,
          connection: "reconnecting",
          connectionError: "local_host_unavailable",
        }
      : base;
    return lastProjected;
  };
  return {
    ...store,
    getState: project,
    connectionForWorkspace: () => project().connection,
    subscribe: (listener: () => void) => {
      const u1 = store.subscribe(listener);
      const u2 = fixtureLocalHostCtl.subscribeDown(listener);
      return () => {
        u1();
        u2();
      };
    },
    subscribeTree: (listener: () => void) => {
      const u1 = store.subscribeTree?.(listener);
      const u2 = fixtureLocalHostCtl.subscribeDown(listener);
      return () => {
        u1?.();
        u2();
      };
    },
  };
})();
const fixturePlatform =
  platformParam === "desktop"
    ? {
        ...webPlatform(),
        kind: "desktop" as const,
        pickFolder: async () => "/Users/demo/dev/ramulus",
        openSystemPrivacySettings: async () => true,
        systemPermissions: createFixtureSystemPermissions(),
        refreshComputerRuntime: async () => true,
        browser: { ...fixtureBrowser, nativeWebview: true },
        desktop: createFixtureDesktop(),
        ...(fixtureLocalHost ? { localHost: fixtureLocalHost } : {}),
        window: { trafficLights: true, translucency: true, draggableTitleBar: true },
      }
    : platformParam === "mobile"
      ? {
          ...webPlatform(),
          kind: "mobile" as const,
          ...(params.get("mobileUpdate") === "nightly"
            ? {
                mobileUpdates: nightlyDownloadFixture(),
                distribution: "nightly" as const,
                frontendPatches: {
                  status: async () => ({ enabled: true }),
                  setEnabled: async ({ enabled }: { enabled: boolean }) => ({ enabled }),
                },
              }
            : {}),
          browser: fixtureBrowser,
          ...(fixtureLocalHost ? { localHost: fixtureLocalHost } : {}),
        }
      : {
          ...webPlatform(),
          webApp: createWebAppInstallation(window),
          browser: fixtureBrowser,
          ...(fixtureLocalHost ? { localHost: fixtureLocalHost } : {}),
        };

if (storageKey) {
  applyDevBootParams(location.search, storageKey, { enabled: true });
}
void loadCatalog(resolveSavedLocale(storageKey ?? undefined))
  .catch(() => {})
  .finally(() => {
    mountWorkbench(root, {
      store: mountedStore,
      platform: fixturePlatform,
      synthetic: true,
      storageKey,
      autoOnboard: params.has("onboarding") && !fixtureOverrides.skipOnboarding,
    });
  });
