// @vitest-environment happy-dom
import { createHostStore, type HostClient, HostRequestError } from "@ramulus/client";
import { NativeCliId, type NativeCliReport, type SystemDoctorReport } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import type { T } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import * as platformIO from "../platform-io.ts";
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

async function openSystemSettings(page = "环境与诊断") {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /设置/ }));
  await vi.dynamicImportSettled();
  const dlg = await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
  const sysBtn = within(dlg).getAllByRole("button", { name: page === "环境与诊断" ? page : /原生 CLI 工具/ })[0];
  if (!sysBtn) throw new Error("Expected Environment & diagnostics nav button");
  fireEvent.click(sysBtn);
  await vi.dynamicImportSettled();
  await within(dlg).findByRole("heading", { name: page }, { timeout: 5_000 });
  return dlg;
}

describe("SystemDoctorPage & Settings › System", () => {
  it("indexes system doctor page and items in Settings search", () => {
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    const ctx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };

    for (const [query, id] of [
      ["github", "gh"],
      ["adb", "adb"],
      ["ios", "simctl"],
      ["axe", "axe"],
      ["xcode", "devicectl"],
      ["android", "android"],
      ["emulator", "emulator"],
    ] as const) {
      expect(
        searchSettings(query, ctx).some((hit) => hit.page === "nativeCli" && hit.target === `nativeCli.${id}`),
      ).toBe(true);
    }
    expect(searchSettings("ffmpeg", ctx).some((h) => h.page === "system")).toBe(true);
    expect(searchSettings("环境医生", ctx).some((h) => h.target === "sys.checks.section")).toBe(true);
    expect(searchSettings("镜像", ctx).some((h) => h.target === "sys.mirror.label")).toBe(true);
    expect(searchSettings("dpapi", ctx).some((h) => h.target === "sys.env.section")).toBe(true);
    expect(searchSettings("诊断包", ctx).some((h) => h.target === "sys.diag.section")).toBe(true);
    expect(searchSettings("命令行", ctx).some((h) => h.target === "sys.cli.section")).toBe(true);
    expect(searchSettings("ramulus-computer", ctx).some((h) => h.target === "sys.cli.section")).toBe(true);
  });

  it("installs only on explicit request, recovers the original receipt and clears the setup reminder", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const report: NativeCliReport = {
      instance: "test",
      tools: [
        { id: "android", status: "missing", skills: [] },
        { id: "emulator", status: "missing", skills: [] },
      ],
      plans: [{ id: "androidKit", method: "google", packages: ["android", "emulator"] }],
    };
    const getNativeCliTools = vi
      .fn<NonNullable<HostClient["getNativeCliTools"]>>()
      .mockResolvedValueOnce(report)
      .mockResolvedValue({ ...report, plans: [], tools: report.tools.map((row) => ({ ...row, status: "found" })) });
    const perform = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["perform"]>()
      .mockRejectedValue(new Error("response lost"));
    const result = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["result"]>()
      .mockImplementation(async (key) => ({ ...key, state: "ok" }));
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools,
      nativeDevices: { list: vi.fn(), screen: vi.fn(), logs: vi.fn(), perform, result },
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      const button = await within(dlg).findByRole("button", { name: "一键补齐 Android 工具" });
      expect(perform).not.toHaveBeenCalled();
      const stableLabel = button.firstElementChild;
      expect(button.getAttribute("aria-busy")).toBe("false");
      fireEvent.click(button);
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(button.firstElementChild).toBe(stableLabel);
      expect(button.hasAttribute("disabled")).toBe(true);
      await within(dlg).findByText("已安装并验证命令。", {}, { timeout: 4000 });
      expect(perform).toHaveBeenCalledTimes(1);
      const input = perform.mock.calls[0]?.[0];
      expect(input?.action).toEqual({ kind: "install", id: "androidKit" });
      expect(result.mock.calls[0]?.[0]).toEqual({ instance: "test", commandId: input?.commandId });
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
      expect(within(dlg).queryByText("2 项待配置")).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("resumes an install by its original receipt when Settings reopens without resubmission", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const key = { instance: crypto.randomUUID(), commandId: `c-${crypto.randomUUID()}` };
    const getNativeCliTools = vi
      .fn<NonNullable<HostClient["getNativeCliTools"]>>()
      .mockResolvedValueOnce({
        instance: key.instance,
        tools: [{ id: "emulator", status: "missing", skills: [] }],
        plans: [{ id: "emulator", method: "sdk", packages: ["emulator"] }],
        installation: { ...key, state: "running", component: "emulator", installing: "androidKit" },
      })
      .mockResolvedValue({ instance: key.instance, tools: [{ id: "emulator", status: "found", skills: [] }] });
    const perform = vi.fn(),
      result = vi.fn().mockResolvedValue({ ...key, state: "ok" });
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools,
      nativeDevices: { list: vi.fn(), logs: vi.fn(), screen: vi.fn(), perform, result },
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      await within(dlg).findByText(/正在安装… Android Emulator/);
      expect(within(dlg).getByRole("button", { name: "安装 · Android Emulator" }).hasAttribute("disabled")).toBe(true);
      await within(dlg).findByText("已安装并验证命令。", {}, { timeout: 4000 });
      expect(result.mock.calls[0]?.[0]).toEqual(key);
      expect(perform).not.toHaveBeenCalled();
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("shares tool discovery with the badge, distinguishes SDK and unsupported, and refreshes after setup", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const first: NativeCliReport = {
      tools: [
        { id: "gh", status: "missing", skills: ["ramulus-worktree"] },
        { id: "adb", status: "sdk", skills: ["ramulus-native-cli"] },
        { id: "android", status: "found", skills: [] },
        { id: "simctl", status: "unsupported", skills: [] },
        { id: "devicectl", status: "unsupported", skills: [] },
      ],
    };
    const getNativeCliTools = vi
      .fn<NonNullable<HostClient["getNativeCliTools"]>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValue({
        tools: first.tools.map((tool) => (tool.status === "unsupported" ? tool : { ...tool, status: "found" })),
      });
    const openExternal = vi.fn();
    const writeClipboardText = vi.fn(async () => {});
    const app = mountWithClient({ ...fixture, getNativeCliTools }, { openExternal, device: { writeClipboardText } });
    try {
      expect(getNativeCliTools).not.toHaveBeenCalled();
      const dlg = await openSystemSettings("原生 CLI 工具");
      await within(dlg).findByText("2 项待配置");
      expect(within(dlg).getByRole("img", { name: "2 项待配置" })).toBeTruthy();
      expect(within(dlg).getAllByText("仅限 macOS")).toHaveLength(2);
      expect(within(dlg).getByText(/加入 Host 的 PATH/)).toBeTruthy();
      const pending = within(dlg).getByRole("button", { name: "2 项待配置" });
      fireEvent.click(pending);
      expect(pending.getAttribute("aria-pressed")).toBe("true");
      expect(dlg.querySelectorAll(".native-cli-row")).toHaveLength(2);
      expect(within(dlg).queryByText("仅限 macOS")).toBeNull();
      expect(within(dlg).getByText(/加入 Host 的 PATH/)).toBeTruthy();
      fireEvent.click(pending);
      expect(within(dlg).getAllByText("仅限 macOS")).toHaveLength(2);
      fireEvent.click(pending);
      expect(getNativeCliTools).toHaveBeenCalledTimes(1);
      const github = within(dlg).getByRole("group", { name: "GitHub CLI" });
      fireEvent.click(within(github).getByRole("button", { name: "官方下载" }));
      expect(openExternal).toHaveBeenCalledWith("https://cli.github.com/");
      const copy = within(dlg).getByRole("button", { name: "复制命令 · gh auth status" });
      const clipboard = vi.spyOn(platformIO, "copyClientText").mockResolvedValueOnce(false);
      try {
        fireEvent.click(copy);
        await screen.findByText("复制失败");
        expect(document.getSelection()?.toString()).toBe("gh auth status");
        expect(writeClipboardText).not.toHaveBeenCalled();
        fireEvent.click(copy);
        await waitFor(() => expect(copy.dataset.tip).toBe("已复制"));
        expect(writeClipboardText).toHaveBeenCalledWith("gh auth status");
      } finally {
        clipboard.mockRestore();
        document.getSelection()?.removeAllRanges();
      }
      fireEvent.click(within(dlg).getByRole("button", { name: "刷新检测" }));
      await within(dlg).findByText("已找到 3 项");
      expect(within(dlg).getAllByText("仅限 macOS")).toHaveLength(2);
      expect(within(dlg).queryByText("2 项待配置")).toBeNull();
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("switches devices from the preview without reloading the list or starting a saved device", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const list = vi.fn<NonNullable<HostClient["nativeDevices"]>["list"]>().mockResolvedValue({
      instance: "test",
      devices: [
        { id: "sim:A", kind: "simulator", name: "Test Phone", detail: "iOS", state: "ready" },
        { id: "avd:B", kind: "avd", name: "Test Tablet", detail: "android-36", state: "stopped" },
      ],
      issues: [],
    });
    const devices = { list, screen: vi.fn(async () => new Blob()), logs: vi.fn(), perform: vi.fn(), result: vi.fn() };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      const phone = await screen.findByRole("button", { name: /Test Phone/ });
      expect(devices.screen).not.toHaveBeenCalled();
      fireEvent.click(phone);
      await screen.findByAltText("Test Phone");
      expect(screen.queryByText("选择一台设备")).toBeNull();
      const toolbar = within(screen.getByRole("region", { name: "Test Phone" }));
      expect(toolbar.getByRole("button", { name: "沉浸全屏" })).toBeTruthy();
      expect(toolbar.queryByRole("button", { name: "近期日志" })).toBeNull();
      fireEvent.click(toolbar.getByRole("button", { name: /设备列表 · Test Phone · 已连接/ }));
      expect((await screen.findByRole("menuitemradio", { name: /Test Phone/ })).getAttribute("aria-checked")).toBe(
        "true",
      );
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Test Tablet/ }));
      await screen.findByRole("button", { name: "启动" });
      expect(screen.queryByAltText("Test Phone")).toBeNull();
      const switcher = screen.getByRole("button", { name: /设备列表 · Test Tablet · 已关机/ });
      expect(document.activeElement).toBe(switcher);
      fireEvent.click(switcher);
      fireEvent.click(await screen.findByRole("menuitem", { name: "设备列表" }));
      await screen.findByText("选择一台设备");
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /Test Tablet/ }));
      expect(list).toHaveBeenCalledTimes(1);
      expect(devices.perform).not.toHaveBeenCalled();
      expect(devices.logs).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("keeps official links usable on older and restricted Hosts", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const getNativeCliTools = vi
      .fn()
      .mockRejectedValueOnce(new HostRequestError(403, "operator_required", "restricted"))
      .mockRejectedValueOnce(new HostRequestError(404, "not_found", "missing"));
    const app = mountWithClient({ ...fixture, getNativeCliTools });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      await within(dlg).findByText(/当前会话无权查看或修改/);
      fireEvent.click(within(dlg).getByRole("button", { name: "刷新检测" }));
      await within(dlg).findByText(/此 Host 暂不支持检测/);
      expect(within(dlg).getAllByRole("button", { name: "官方指南" })).toHaveLength(NativeCliId.options.length);
    } finally {
      app.dispose();
      fixture.dispose();
    }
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
