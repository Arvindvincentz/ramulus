// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import {
  type LocalNetworkTestResult,
  type SystemPermissionEntry,
  type SystemPermissionGuideOpenOptions,
  type SystemPermissionGuideState,
  type SystemPermissionId,
  type SystemPermissionsSnapshot,
  type WorkbenchPlatform,
  type WorkbenchSystemPermissionsAdapter,
  webPlatform,
} from "../platform.ts";
import { Workbench } from "../Workbench.tsx";

afterEach(cleanup);

function createMockSystemPermissions(initial?: Partial<Record<SystemPermissionId, SystemPermissionEntry["status"]>>) {
  let entries: SystemPermissionEntry[] = [
    {
      id: "microphone",
      status: initial?.microphone ?? "granted",
      canRequest: (initial?.microphone ?? "granted") === "not_determined",
      canOpenSettings: true,
    },
    {
      id: "camera",
      status: initial?.camera ?? "not_determined",
      canRequest: (initial?.camera ?? "not_determined") === "not_determined",
      canOpenSettings: true,
    },
    {
      id: "screen_recording",
      status: initial?.screen_recording ?? "granted",
      canRequest: (initial?.screen_recording ?? "granted") !== "granted",
      canOpenSettings: true,
    },
    {
      id: "accessibility",
      status: initial?.accessibility ?? "not_determined",
      canRequest: (initial?.accessibility ?? "not_determined") !== "granted",
      canOpenSettings: true,
    },
    {
      id: "full_disk_access",
      status: initial?.full_disk_access ?? "granted",
      canRequest: false,
      canOpenSettings: true,
      detail: (initial?.full_disk_access ?? "granted") === "granted" ? "app_granted" : null,
    },
    {
      id: "automation",
      status: "check_manually",
      canRequest: true,
      canOpenSettings: true,
      detail: null,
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
  let lastLocalNetworkTest: LocalNetworkTestResult | null = null;

  const setStatus = (id: SystemPermissionId, status: SystemPermissionEntry["status"]) => {
    entries = entries.map((e) => (e.id === id ? { ...e, status, canRequest: status === "not_determined" } : e));
  };

  const inspect = vi.fn(async () => ({
    platform: "darwin" as const,
    checkedAt: Date.now(),
    inheritsPrivacyEnvelope: true,
    canRelaunch: true,
    permissions: entries.map((e) => ({ ...e })),
    lastLocalNetworkTest,
    dragTarget: {
      bundleName: "Ramulus.app",
      isPackaged: true,
      supportedPermissions: ["accessibility", "screen_recording", "full_disk_access"] as SystemPermissionId[],
    },
  }));

  const request = vi.fn(async (id: SystemPermissionId) => {
    if (id === "camera") {
      setStatus("camera", "granted");
      return { id, action: "request" as const, triggered: true, status: "granted" as const, message: null };
    }
    if (id === "accessibility") {
      return {
        id,
        action: "open_settings" as const,
        triggered: true,
        status: "not_determined" as const,
        message: null,
      };
    }
    if (id === "automation") {
      return {
        id,
        action: "request" as const,
        triggered: true,
        status: "check_manually" as const,
        message: "system_events_ok",
      };
    }
    return { id, action: "request" as const, triggered: true, status: "managed_by_os" as const, message: null };
  });

  const openSettings = vi.fn(async (_id: SystemPermissionId) => true);
  const testLocalNetwork = vi.fn(async (target?: string | null) => {
    const clean = target?.trim() || "mDNS (224.0.0.251:5353)";
    if (clean.includes("8.8.8.8")) {
      return { ok: false, target: clean, latencyMs: null, checkedAt: Date.now(), message: "non_lan_target" };
    }
    const res: LocalNetworkTestResult = { ok: true, target: clean, latencyMs: 8, checkedAt: Date.now(), message: null };
    lastLocalNetworkTest = res;
    return res;
  });
  const relaunchApp = vi.fn(async () => true);
  let guideState: SystemPermissionGuideState = { active: false, pane: null, phase: "idle", queue: [] };
  const guideListeners = new Set<(state: SystemPermissionGuideState) => void>();
  const permListeners = new Set<(snapshot: SystemPermissionsSnapshot) => void>();
  const emitGuide = (next: SystemPermissionGuideState) => {
    guideState = { ...next, queue: [...next.queue] };
    for (const fn of guideListeners) fn({ ...guideState, queue: [...guideState.queue] });
  };
  const openDragGuide = vi.fn(async (opts: SystemPermissionGuideOpenOptions) => {
    emitGuide({
      active: true,
      pane: opts.pane,
      phase: "ready",
      queue: [...(opts.queue ?? [opts.pane])],
    });
    return true;
  });
  const closeDragGuide = vi.fn(async () => {
    emitGuide({ active: false, pane: null, phase: "idle", queue: [] });
    return true;
  });
  const getDragGuideState = vi.fn(async () => ({ ...guideState, queue: [...guideState.queue] }));
  const onDragGuideChange = (listener: (state: typeof guideState) => void) => {
    guideListeners.add(listener);
    return () => {
      guideListeners.delete(listener);
    };
  };
  const onPermissionsChanged = (listener: (snapshot: SystemPermissionsSnapshot) => void) => {
    permListeners.add(listener);
    return () => {
      permListeners.delete(listener);
    };
  };
  const pushPermissions = async () => {
    const snap = await inspect();
    for (const fn of permListeners) fn(snap);
  };
  const revealAppBundle = vi.fn(async () => true);

  const adapter: WorkbenchSystemPermissionsAdapter = {
    inspect,
    request,
    openSettings,
    testLocalNetwork,
    relaunchApp,
    openDragGuide,
    closeDragGuide,
    getDragGuideState,
    onDragGuideChange,
    onPermissionsChanged,
    revealAppBundle,
  };

  return {
    adapter,
    setStatus,
    emitGuide,
    pushPermissions,
    inspect,
    request,
    openSettings,
    testLocalNetwork,
    relaunchApp,
    openDragGuide,
    closeDragGuide,
    revealAppBundle,
  };
}

function mountWorkbench(platformOverrides?: Partial<WorkbenchPlatform>) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const platform: WorkbenchPlatform = {
    ...webPlatform(),
    ...platformOverrides,
  };
  const rendered = render(<Workbench store={store} platform={platform} storageKey={null} />);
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

async function openSettingsDialog() {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^设置/ }));
  return screen.findByRole("dialog", { name: "设置" });
}

describe("Settings › System Permissions (macOS Permissions)", () => {
  it("hides the System permissions page on Web platforms without a native systemPermissions adapter", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      expect(within(nav).queryByRole("button", { name: "系统权限" })).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("renders all 8 macOS permissions, runs one-click guided setup, auto-refreshes on focus, tests Local Network and confirms relaunch", async () => {
    const sys = createMockSystemPermissions();
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
      openSystemPrivacySettings: sys.openSettings,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;

      // Navigate directly from the Settings sidebar to System Permissions
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));

      // Lands on dedicated macOS Permissions page
      await within(dlg).findByRole("heading", { name: "macOS 权限" });
      await waitFor(() => expect(within(dlg).getByText("已授权 3 / 5 项可检测权限")).toBeTruthy());

      // All 8 permission rows present inside the active System Permissions panel
      const panel = dlg.querySelector<HTMLElement>('[data-keep-alive-panel="systemPermissions"]') ?? dlg;
      for (const label of [
        "麦克风",
        "摄像头",
        "屏幕录制",
        "辅助功能",
        "完全磁盘访问权限",
        "自动化",
        "本地网络",
        "通知",
      ]) {
        expect(within(panel).getAllByText(label).length).toBeGreaterThanOrEqual(1);
      }

      // Click one-click guided setup for remaining 2 verifiable items (camera -> accessibility)
      fireEvent.click(within(dlg).getByRole("button", { name: "一键配置剩余项 (2)" }));
      // Camera auto-grants via direct prompt and advances smoothly to Accessibility (step 2/2),
      // handing Accessibility off to the native floating drag guide.
      await waitFor(() => expect(sys.request).toHaveBeenCalledWith("camera"));
      await waitFor(() =>
        expect(sys.openDragGuide).toHaveBeenCalledWith(
          expect.objectContaining({
            pane: "accessibility",
            queue: ["accessibility"],
          }),
        ),
      );
      await waitFor(() => expect(within(dlg).getByText("一键连续配置 · 第 2 / 2 项")).toBeTruthy());

      // Simulate user granting Accessibility in System Settings and switching focus back to Ramulus
      sys.setStatus("accessibility", "granted");
      // Wait briefly past focus cooldown and dispatch window focus
      await new Promise((r) => setTimeout(r, 380));
      fireEvent(window, new Event("focus"));
      await waitFor(() => expect(within(dlg).getByText("全部可检测权限已就绪")).toBeTruthy());
      fireEvent.click(within(dlg).getByRole("button", { name: "完成" }));

      // Trigger Automation prompt -> inline confirmation appears
      fireEvent.click(within(dlg).getByRole("button", { name: "触发授权弹窗" }));
      await waitFor(() => expect(sys.request).toHaveBeenCalledWith("automation"));
      await waitFor(() =>
        expect(within(dlg).getByText("已通过 System Events 验证；其他目标应用请在系统设置中核对。")).toBeTruthy(),
      );

      // Expand Local Network Test connection disclosure -> test invalid public IP then valid LAN IP
      const localNetSummary = within(dlg).getByText("测试局域网连通性").closest("summary");
      expect(localNetSummary).toBeTruthy();
      fireEvent.click(localNetSummary!);
      const lanInput = within(dlg).getByRole("textbox", { name: "测试局域网连通性" });
      fireEvent.change(lanInput, { target: { value: "8.8.8.8:53" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "测试连接" }));
      await waitFor(() => expect(within(dlg).getByText("仅支持局域网私有 IP 或 .local 主机地址。")).toBeTruthy());

      fireEvent.change(lanInput, { target: { value: "192.168.1.42:4317" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "测试连接" }));
      await waitFor(() => expect(within(dlg).getByText("已连通 192.168.1.42:4317（8 ms）")).toBeTruthy());
      expect(within(dlg).getByText("上次测试成功 · 192.168.1.42:4317（8 ms）")).toBeTruthy();

      // Open Full Disk Access settings -> relaunch banner appears -> confirm relaunch
      const fdaRow = dlg.querySelector<HTMLElement>('[data-perm-id="full_disk_access"]');
      expect(fdaRow).toBeTruthy();
      fireEvent.click(within(fdaRow!).getByRole("button", { name: "打开设置" }));
      await waitFor(() => expect(sys.openSettings).toHaveBeenCalledWith("full_disk_access"));
      const relaunchBtn = await within(dlg).findByRole("button", { name: "退出并重新打开" });
      fireEvent.click(relaunchBtn);
      const confirmDlg = await screen.findByRole("dialog", { name: "退出并重新打开 Ramulus？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "退出并重新打开" }));
      await waitFor(() => expect(sys.relaunchApp).toHaveBeenCalledTimes(1));
    } finally {
      app.dispose();
    }
  });

  it("supports Settings search jumping straight to a specific macOS permission row", async () => {
    const sys = createMockSystemPermissions();
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      const searchInput = within(nav).getByRole("textbox", { name: "搜索设置" });
      fireEvent.change(searchInput, { target: { value: "完全磁盘访问" } });
      const stage = dlg.querySelector<HTMLElement>(".set-main") ?? dlg;
      fireEvent.click(await within(stage).findByRole("button", { name: /完全磁盘访问\s*权限/ }));
      await within(stage).findByRole("heading", { name: "macOS 权限" });
      await waitFor(() => expect(stage.querySelector('[data-setting="sysPerm.full_disk_access"]')).toBeTruthy());
    } finally {
      app.dispose();
    }
  });

  it("automatically launches the native floating drag guide from row actions, tracks live drop & TCC updates, and keeps a single primary CTA", async () => {
    const sys = createMockSystemPermissions({
      accessibility: "not_determined",
      screen_recording: "not_determined",
      full_disk_access: "granted",
    });
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
      openSystemPrivacySettings: sys.openSettings,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));
      await within(dlg).findByRole("heading", { name: "macOS 权限" });

      // No competing launcher card or duplicate drag-guide CTA — only the unified readiness CTA
      await within(dlg).findByRole("button", { name: "一键配置剩余项 (3)" });
      expect(within(dlg).queryByRole("button", { name: "打开拖拽引导" })).toBeNull();

      // Clicking Authorize directly on Accessibility launches the native floating drag guide with remaining drag queue
      const accRow = dlg.querySelector<HTMLElement>('[data-perm-id="accessibility"]');
      expect(accRow).toBeTruthy();
      fireEvent.click(within(accRow!).getByRole("button", { name: "请求权限" }));
      await waitFor(() =>
        expect(sys.openDragGuide).toHaveBeenCalledWith(
          expect.objectContaining({
            pane: "accessibility",
            queue: ["accessibility", "screen_recording"],
            copy: expect.objectContaining({
              paneLabels: expect.objectContaining({ accessibility: "辅助功能" }),
            }),
          }),
        ),
      );

      // Single inline live strip inside the readiness card reflects floating panel, Finder fallback, drop + live TCC push
      await within(dlg).findByText("拖拽引导浮窗已停靠在系统设置下方 · 等待开启「辅助功能」");
      fireEvent.click(within(dlg).getByRole("button", { name: "在访达中显示" }));
      await waitFor(() => expect(sys.revealAppBundle).toHaveBeenCalledTimes(1));

      sys.emitGuide({
        active: true,
        pane: "accessibility",
        phase: "dropped",
        queue: ["accessibility", "screen_recording"],
      });
      await within(dlg).findByText("Ramulus.app 已拖入列表 · 请在系统设置中完成 Touch ID 或密码验证");

      // Push live TCC grant from Main -> UI updates immediately without manual reload
      sys.setStatus("accessibility", "granted");
      await sys.pushPermissions();
      await waitFor(() => expect(within(dlg).getByText("已授权 3 / 5 项可检测权限")).toBeTruthy());

      // Closing guide hides live strip
      fireEvent.click(within(dlg).getByRole("button", { name: "关闭浮窗" }));
      await waitFor(() => expect(sys.closeDragGuide).toHaveBeenCalledTimes(1));
    } finally {
      app.dispose();
    }
  });

  it("keeps a quiet re-authorize footer inside the readiness card when all drag-capable permissions are granted", async () => {
    const sys = createMockSystemPermissions({
      accessibility: "granted",
      screen_recording: "granted",
      full_disk_access: "granted",
    });
    const app = mountWorkbench({
      kind: "desktop",
      systemPermissions: sys.adapter,
    });
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openSettingsDialog();
      const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
      fireEvent.click(within(nav).getByRole("button", { name: "系统权限" }));
      await within(dlg).findByRole("heading", { name: "macOS 权限" });

      await within(dlg).findByText("重装 Ramulus.app 后权限失效？");
      fireEvent.click(within(dlg).getByRole("button", { name: "重新拖入授权" }));
      await waitFor(() =>
        expect(sys.openDragGuide).toHaveBeenCalledWith(
          expect.objectContaining({
            pane: "accessibility",
            queue: ["accessibility", "screen_recording", "full_disk_access"],
          }),
        ),
      );
    } finally {
      app.dispose();
    }
  });
});
