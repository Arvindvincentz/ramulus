// @vitest-environment happy-dom
import { createHostStore, type HostClient, HostRequestError } from "@ramulus/client";
import type { SystemDoctorReport } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import type { T } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { defaultShortcutPrefs } from "../state/shortcuts.ts";
import { Workbench } from "../Workbench.tsx";
import { searchSettings } from "./registry.ts";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function mountWithClient(client: HostClient, platformOverrides?: Partial<WorkbenchPlatform>) {
  const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
  const platform: WorkbenchPlatform = { ...webPlatform(), ...platformOverrides };
  const rendered = render(<Workbench store={store} platform={platform} storageKey={null} />);
  return {
    ...rendered,
    store,
    dispose() {
      rendered.unmount();
      store.stop();
    },
  };
}

async function openSystemSettings() {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /设置/ }));
  await vi.dynamicImportSettled();
  const dlg = await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
  const sysBtn = within(dlg).getAllByRole("button", { name: "环境与诊断" })[0];
  if (!sysBtn) throw new Error("Expected Environment & diagnostics nav button");
  fireEvent.click(sysBtn);
  await vi.dynamicImportSettled();
  await within(dlg).findByRole("heading", { name: "环境与诊断" }, { timeout: 5_000 });
  return dlg;
}

describe("SystemDoctorPage & Settings › System", () => {
  it("indexes system doctor page and items in Settings search", () => {
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    const ctx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };

    expect(searchSettings("ffmpeg", ctx).some((h) => h.page === "system")).toBe(true);
    expect(searchSettings("环境医生", ctx).some((h) => h.target === "sys.checks.section")).toBe(true);
    expect(searchSettings("镜像", ctx).some((h) => h.target === "sys.mirror.label")).toBe(true);
    expect(searchSettings("dpapi", ctx).some((h) => h.target === "sys.env.section")).toBe(true);
    expect(searchSettings("诊断包", ctx).some((h) => h.target === "sys.diag.section")).toBe(true);
    expect(searchSettings("命令行", ctx).some((h) => h.target === "sys.cli.section")).toBe(true);
    expect(searchSettings("ramulus-computer", ctx).some((h) => h.target === "sys.cli.section")).toBe(true);
  });

  it("loads doctor report, switches mirror preset, installs missing runtime, and displays Windows DPAPI level", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const installSpy = vi.fn(fixture.installManagedRuntime.bind(fixture));
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(signal) {
        const base = await fixture.getSystemDoctor(signal);
        return {
          ...base,
          platform: "win32",
          arch: "x64",
          vaultSecurityLevel: "os_dpapi",
        };
      },
      installManagedRuntime: installSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();

      // Wait for all 5 runtimes and environment facts to render
      await within(dlg).findByText("Windows DPAPI 保护");
      expect(within(dlg).getByText("Electron 内置 Node")).toBeTruthy();
      expect(within(dlg).getByText("120.0 GB")).toBeTruthy();

      for (const id of ["bun", "uv", "rg", "git", "ffmpeg"]) {
        expect(dlg.querySelector(`[data-runtime="${id}"]`)).not.toBeNull();
      }

      // Switch mirror to China Mirror
      fireEvent.click(within(dlg).getByRole("button", { name: "中国镜像" }));
      expect(localStorage.getItem("ramulus.runtimeMirror")).toBe("cn");

      // Click 1-click Install on missing ffmpeg row
      const ffmpegRow = dlg.querySelector<HTMLElement>('[data-runtime="ffmpeg"]');
      if (!ffmpegRow) throw new Error("Expected ffmpeg runtime row");
      fireEvent.click(within(ffmpegRow).getByRole("button", { name: "一键安装" }));

      await waitFor(() => {
        expect(installSpy).toHaveBeenCalledWith({ runtimeId: "ffmpeg", mirror: "cn" });
        expect(within(ffmpegRow).getByText("就绪")).toBeTruthy();
        expect(within(ffmpegRow).getByText("托管安装")).toBeTruthy();
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows a calm read-only notice on HTTP 403", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      getSystemDoctor: () => Promise.reject(new HostRequestError(403, "operator_required", "Operator required")),
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      await within(dlg).findByText(/当前会话无权查看或修改该 Host 的系统环境/);
      expect(dlg.querySelector(".sys-readonly")).not.toBeNull();
      expect(dlg.querySelector(".sys-error-banner")).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows Retry on transient error and recovers on click", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    let attempts = 0;
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(signal): Promise<SystemDoctorReport> {
        attempts++;
        if (attempts === 1) throw new TypeError("Failed to fetch");
        return fixture.getSystemDoctor(signal);
      },
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      const retryBtn = await within(dlg).findByRole("button", { name: "重试" });
      fireEvent.click(retryBtn);
      await within(dlg).findByText("Bun");
      expect(attempts).toBeGreaterThanOrEqual(2);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("exports diagnostics bundle on Desktop with confirmation toast and path summary", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const exportDiagnostics = vi.fn(async () => ({
      savedPath: "/tmp/ramulus-diagnostics-2026.zip",
      filesIncluded: 12,
    }));
    const revealPath = vi.fn();

    const app = mountWithClient(fixture, {
      kind: "desktop",
      revealPath,
      desktop: {
        getPreferences: vi.fn(async () => ({
          closeToTray: true,
          launchAtLogin: false,
          quickEntryShortcut: "Alt+Space",
          updateChannel: "stable" as const,
        })),
        setPreferences: vi.fn(async () => ({
          prefs: {
            closeToTray: true,
            launchAtLogin: false,
            quickEntryShortcut: "Alt+Space",
            updateChannel: "stable" as const,
          },
        })),
        captureScreen: vi.fn(async () => null),
        openQuickEntry: vi.fn(async () => {}),
        exportDiagnostics,
        updater: {
          status: vi.fn(async () => ({
            state: "idle" as const,
            currentVersion: "0.9.0",
            channel: "stable" as const,
          })),
          check: vi.fn(async () => ({
            state: "not_available" as const,
            currentVersion: "0.9.0",
            channel: "stable" as const,
          })),
          install: vi.fn(async () => true),
          onStatus: vi.fn(() => () => {}),
        },
      },
    });
    try {
      const dlg = await openSystemSettings();
      const exportBtn = await within(dlg).findByRole("button", { name: "导出诊断包 (.zip)" });
      fireEvent.click(exportBtn);

      await waitFor(() => expect(exportDiagnostics).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          screen.getAllByText(/已保存至 \/tmp\/ramulus-diagnostics-2026\.zip（共 12 个文件）/).length,
        ).toBeGreaterThan(0),
      );
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("renders CLI & Built-in Capabilities card with built-in-ready guidance and installs/removes CLI cleanly", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const app = mountWithClient(fixture);
    try {
      const dlg = await openSystemSettings();
      const cliSection = await waitFor(() => {
        const el = dlg.querySelector<HTMLElement>('[data-setting="sys.cli.section"]');
        if (!el) throw new Error("CLI section not mounted yet");
        return el;
      });
      const cliRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus"]');
      const compRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus-computer"]');
      const builtinsRow = cliSection.querySelector<HTMLElement>('[data-cli="builtins"]');
      if (!cliRow || !compRow || !builtinsRow) throw new Error("Expected CLI, Computer, and Builtins rows");

      // Reassuring built-in-ready banner + neutral "Not in PATH" status (no scary warning)
      expect(within(cliSection).getByText("应用内已内置就绪，无需手动安装")).toBeTruthy();
      expect(within(cliRow).getByText("应用内已内置")).toBeTruthy();
      expect(within(cliRow).getByText("未加入 PATH")).toBeTruthy();
      expect(within(compRow).getByText("应用内已内置")).toBeTruthy();
      expect(within(compRow).getByText("未加入 PATH")).toBeTruthy();
      expect(within(builtinsRow).getByText("应用内自动加载")).toBeTruthy();
      // PATH hint stays hidden before install
      expect(cliSection.querySelector('[data-cli-path-hint="true"]')).toBeNull();

      // Single unified Install to PATH button installs both ramulus and ramulus-computer
      fireEvent.click(within(cliSection).getByRole("button", { name: "安装到 PATH" }));
      await waitFor(() => {
        expect(within(cliSection).getByText("全局终端命令已就绪")).toBeTruthy();
        expect(within(cliRow).getByText("已加入 PATH")).toBeTruthy();
        expect(within(compRow).getByText("已加入 PATH")).toBeTruthy();
        expect(within(cliSection).getByRole("button", { name: "卸载" })).toBeTruthy();
      });

      fireEvent.click(within(cliSection).getByRole("button", { name: "卸载" }));
      await waitFor(() => {
        expect(within(cliRow).getByText("未加入 PATH")).toBeTruthy();
        expect(within(compRow).getByText("未加入 PATH")).toBeTruthy();
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("uses the selected Host's Nightly commands for diagnostics and clipboard actions", async () => {
    const writeClipboardText = vi.fn(async () => {});
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const base = await fixture.getSystemDoctor(opts);
        if (!base.cli) throw new Error("Expected CLI status in the doctor report");
        return {
          ...base,
          cli: {
            ...base.cli,
            ramulus: { ...base.cli.ramulus, status: "installed", command: "ramulus-nightly" },
            computer: {
              ...base.cli.computer,
              command: "ramulus-computer-nightly",
              status: "installed",
              targetPath: "/tmp/ramulus-nightly/bin/ramulus-computer-nightly",
              resolvedPath: "/tmp/ramulus-nightly/bin/ramulus-computer-nightly",
              managedByRamulus: true,
              onPath: true,
            },
          },
        };
      },
    };

    const app = mountWithClient(client, { device: { writeClipboardText } });
    try {
      const dlg = await openSystemSettings();
      const nightlyComputer = await waitFor(() => {
        const row = dlg.querySelector<HTMLElement>('[data-cli="ramulus-computer-nightly"]');
        if (!row) throw new Error("Nightly Computer command was not displayed");
        return row;
      });
      expect(nightlyComputer.textContent).toContain("ramulus-computer-nightly");
      expect(dlg.querySelector(".sys-cli-banner-copy")?.textContent).toContain("ramulus-computer-nightly");
      expect(dlg.textContent).toContain("ramulus-nightly host status --json");
      fireEvent.click(within(dlg).getByRole("button", { name: "复制 ramulus-nightly doctor" }));
      expect(writeClipboardText).toHaveBeenCalledWith("ramulus-nightly doctor");
      expect(dlg.querySelector('[data-cli="ramulus-computer"]')).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows Step 2 PATH command only after install when installDir is off PATH, and surfaces recovery hint when ramulus-computer is not bundled", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const base = await fixture.getSystemDoctor(opts);
        if (!base.cli) return base;
        return {
          ...base,
          cli: {
            ...base.cli,
            installDirOnPath: false,
            pathHint: 'export PATH="$HOME/.local/bin:$PATH"',
            ramulus: {
              ...base.cli.ramulus,
              status: "installed",
              managedByRamulus: true,
              onPath: false,
            },
            computer: {
              ...base.cli.computer,
              status: "unavailable",
              sourcePath: null,
              onPath: false,
              detail: "Native ramulus-computer driver binary is not bundled in this build",
            },
          },
        };
      },
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      const cliSection = await waitFor(() => {
        const el = dlg.querySelector<HTMLElement>('[data-setting="sys.cli.section"]');
        if (!el) throw new Error("CLI section not mounted yet");
        return el;
      });
      const cliRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus"]');
      const compRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus-computer"]');
      if (!cliRow || !compRow) throw new Error("Expected CLI rows");

      expect(within(cliSection).getByText("第 1 步已完成 — 还差将目录加入 shell PATH")).toBeTruthy();
      expect(cliSection.querySelector('[data-cli-path-hint="true"]')).not.toBeNull();
      expect(within(cliSection).getByText('export PATH="$HOME/.local/bin:$PATH"')).toBeTruthy();
      expect(within(cliRow).getByText("已写入（待配 PATH）")).toBeTruthy();
      expect(within(compRow).getByText("未内置")).toBeTruthy();
      expect(within(compRow).getByText(/pnpm computer:build/)).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("localizes Host resilience & storage checks, sends fresh=true on Refresh, and passes force=true when repairing runtime errors", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const doctorCalls: Array<{ fresh?: boolean }> = [];
    const installSpy = vi.fn(fixture.installManagedRuntime.bind(fixture));
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const isSignal = opts && typeof (opts as AbortSignal).aborted === "boolean";
        doctorCalls.push({ fresh: !isSignal && Boolean((opts as { fresh?: boolean } | undefined)?.fresh) });
        const base = await fixture.getSystemDoctor(opts);
        return {
          ...base,
          runtimes: base.runtimes.map((rt) =>
            rt.id === "bun" ? { ...rt, status: "error" as const, error: "Self-referencing runtime shim" } : rt,
          ),
          checks: [
            {
              id: "runtime.bun",
              category: "runtime",
              status: "error",
              code: "runtime.error",
              detail: "Self-referencing runtime shim",
              action: "install_runtime",
              runtimeId: "bun",
            },
            {
              id: "host.storage_resilience",
              category: "storage",
              status: "warn",
              code: "host.storage.degraded",
              detail: "corrupt_host_connections(x1): Invalid option",
              action: "refresh",
              runtimeId: null,
            },
            {
              id: "security.vault",
              category: "security",
              status: "ok",
              code: "security.vault.protected",
              detail: "os_keychain",
              action: null,
              runtimeId: null,
            },
            {
              id: "storage.disk_free",
              category: "storage",
              status: "ok",
              code: "storage.disk_ok",
              detail: "120 GB free",
              action: null,
              runtimeId: null,
            },
          ],
        };
      },
      installManagedRuntime: installSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();

      // Localized check titles (never raw dotted "Host.Storage.Degraded")
      await within(dlg).findByText("Host 存储状态降级");
      expect(within(dlg).queryByText("Host.Storage.Degraded")).toBeNull();

      // Repair button on runtime.error passes force: true
      const repairBtn = within(dlg).getByRole("button", { name: "修复 Bun" });
      fireEvent.click(repairBtn);
      await waitFor(() => {
        expect(installSpy).toHaveBeenCalledWith({ runtimeId: "bun", mirror: "official", force: true });
      });

      // Explicit Refresh bypasses Host cache with fresh: true
      const refreshBtn = within(dlg).getAllByRole("button", { name: "刷新检测" })[0];
      if (!refreshBtn) throw new Error("Expected Refresh button");
      fireEvent.click(refreshBtn);
      await waitFor(() => {
        expect(doctorCalls.some((c) => c.fresh === true)).toBe(true);
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("hides Repair on healthy bundled/system runtimes, uses quiet Reinstall only on managed runtimes, and guides PATH precedence without a looping Repair CLI button when shadowed", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const base = await fixture.getSystemDoctor(opts);
        return {
          ...base,
          runtimes: base.runtimes.map((rt) =>
            rt.id === "bun"
              ? { ...rt, status: "ready" as const, source: "system" as const, installable: true }
              : rt.id === "uv"
                ? { ...rt, status: "ready" as const, source: "bundled" as const, installable: true }
                : rt.id === "rg"
                  ? { ...rt, status: "ready" as const, source: "managed" as const, installable: true }
                  : rt,
          ),
          cli: base.cli
            ? {
                ...base.cli,
                installDirOnPath: true,
                pathHint: 'export PATH="$HOME/.local/bin:$PATH"',
                ramulus: {
                  ...base.cli.ramulus,
                  status: "shadowed",
                  managedByRamulus: true,
                  resolvedPath: "/usr/local/bin/ramulus",
                  detail: "Shadowed by /usr/local/bin/ramulus earlier on PATH",
                },
              }
            : undefined,
          checks: [
            ...base.checks.filter((c) => c.id !== "cli.ramulus"),
            {
              id: "cli.ramulus",
              category: "cli",
              status: "warn",
              code: "cli_shadowed",
              detail: "Shadowed by /usr/local/bin/ramulus earlier on PATH",
              action: null,
              runtimeId: null,
            },
          ],
        };
      },
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      await within(dlg).findByText("PATH 中存在更高优先级的同名命令");

      // Healthy system (bun) and bundled (uv) runtimes show NO Repair / Reinstall button at all
      const bunRow = dlg.querySelector<HTMLElement>('[data-runtime="bun"]');
      const uvRow = dlg.querySelector<HTMLElement>('[data-runtime="uv"]');
      const rgRow = dlg.querySelector<HTMLElement>('[data-runtime="rg"]');
      if (!bunRow || !uvRow || !rgRow) throw new Error("Expected bun, uv, and rg rows");

      expect(within(bunRow).queryByRole("button")).toBeNull();
      expect(within(uvRow).queryByRole("button")).toBeNull();

      // Healthy managed runtime (rg) shows quiet "重新安装" instead of scary "修复"
      expect(within(rgRow).getByRole("button", { name: "重新安装" })).toBeTruthy();
      expect(within(rgRow).queryByRole("button", { name: "修复" })).toBeNull();

      // Shadowed CLI shows actionable PATH precedence hint, NEVER a looping "修复 CLI" button
      const cliSection = dlg.querySelector<HTMLElement>('[data-setting="sys.cli.section"]');
      if (!cliSection) throw new Error("Expected CLI section");
      expect(within(cliSection).getByText("PATH 被遮蔽")).toBeTruthy();
      expect(within(cliSection).queryByRole("button", { name: "修复 CLI" })).toBeNull();
      expect(cliSection.querySelector('[data-cli-path-hint="true"]')).not.toBeNull();
      expect(within(cliSection).getByText('export PATH="$HOME/.local/bin:$PATH"')).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
});
