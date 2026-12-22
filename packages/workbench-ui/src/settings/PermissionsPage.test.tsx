// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { preloadSettings, Workbench } from "../Workbench.tsx";
import "./PermissionsPage.tsx";
import "./Settings.tsx";

beforeAll(() => preloadSettings(), 30_000);

afterEach(cleanup);

function mountWorkbench(storageKey: string | null = null) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const rendered = render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} />);
  return {
    ...rendered,
    store,
    dispose() {
      rendered.unmount();
      store.stop();
      client.dispose();
    },
  };
}

async function openPermissionsSettings() {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^设置/ }));
  const dlg = await screen.findByRole("dialog", { name: "设置" });
  const nav = dlg.querySelector<HTMLElement>(".set-nav");
  fireEvent.click(within(nav ?? dlg).getByRole("button", { name: "权限与默认" }));
  await screen.findByRole("heading", { name: "权限与默认" });
  return dlg;
}

function openNewDraft() {
  const btns = screen.getAllByRole("button", { name: "新建 Agent" });
  fireEvent.click(btns[0] as HTMLElement);
}

describe("Permissions settings tab, icon-only PermChip, and preference memory", () => {
  it("renders Full access PermChip as icon-only without displaying '完全访问' text, and links straight to Settings › Agent Permissions", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));

      // Open a new Agent draft via the New Agent button
      openNewDraft();
      const permBtn = await screen.findByRole("button", { name: /^权限：/ });
      expect(permBtn.classList.contains("icon")).toBe(true);
      expect(permBtn.textContent?.trim()).toBe("");

      // Switch to Full access (default confirm policy = always -> confirm dialog shown)
      fireEvent.click(permBtn);
      const menu = await screen.findByRole("menu");
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: /完全访问/ }));
      const confirmDlg = await screen.findByRole("dialog", { name: "允许完全访问？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "允许完全访问" }));

      await waitFor(() => {
        const updated = screen.getByRole("button", { name: "权限：完全访问" });
        expect(updated.classList.contains("icon")).toBe(true);
        expect(updated.classList.contains("perm-full")).toBe(true);
        expect(updated.getAttribute("data-perm")).toBe("full");
        // Must NOT display the four characters "完全访问" inside the toolbar chip
        expect(updated.textContent?.trim()).toBe("");
      });

      // Open PermChip menu and jump straight into Settings › Agent Permissions
      fireEvent.click(screen.getByRole("button", { name: "权限：完全访问" }));
      const menu2 = await screen.findByRole("menu");
      fireEvent.click(within(menu2).getByRole("menuitem", { name: "权限设置…" }));

      const dlg = await screen.findByRole("dialog", { name: "设置" });
      expect(await within(dlg).findByRole("heading", { name: "权限与默认" })).toBeTruthy();
      // The workspace choice was automatically remembered and appears in the remembered list!
      expect(within(dlg).getByText("已记住的工作区")).toBeTruthy();
      expect(within(dlg).getByRole("button", { name: "清除全部记忆" })).toBeTruthy();
    } finally {
      app.dispose();
    }
  });

  it("configures global default, full-access confirmation policy, workspace memory and reset in Settings › Agent Permissions", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openPermissionsSettings();

      // 1. Switch global default to 自动判断
      const defaultGroup = within(dlg).getByRole("radiogroup", { name: "新建 Agent 默认模式" });
      fireEvent.click(within(defaultGroup).getByRole("radio", { name: /自动判断/ }));
      await waitFor(() =>
        expect(within(defaultGroup).getByRole("radio", { name: /自动判断/, checked: true })).toBeTruthy(),
      );

      // 2. Switch full-access confirm policy to 不再弹窗 & Agent project scope to 仅当前项目
      const scopeSeg = within(dlg).getByRole("group", { name: "Agent 项目范围" });
      expect(within(scopeSeg).getByRole("button", { name: "全部项目", pressed: true })).toBeTruthy();
      fireEvent.click(within(scopeSeg).getByRole("button", { name: "仅当前项目" }));
      await waitFor(() =>
        expect(within(scopeSeg).getByRole("button", { name: "仅当前项目", pressed: true })).toBeTruthy(),
      );
      expect(app.store.getState().permissionSettings?.prefs.agentProjectScope).toBe("current_project");

      const confirmSeg = within(dlg).getByRole("group", { name: "切到「完全访问」时确认" });
      fireEvent.click(within(confirmSeg).getByRole("button", { name: "不再弹窗" }));
      await waitFor(() =>
        expect(within(confirmSeg).getByRole("button", { name: "不再弹窗", pressed: true })).toBeTruthy(),
      );

      // 3. Close settings and open a new draft -> inherits 自动判断 from global default!
      fireEvent.click(within(dlg).getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());

      openNewDraft();
      const permBtn = await screen.findByRole("button", { name: "权限：自动判断" });
      expect(permBtn.getAttribute("data-perm")).toBe("auto");

      // 4. Switch to 完全访问 -> skips confirmation dialog immediately because fullConfirm === "never"
      fireEvent.click(permBtn);
      const menu = await screen.findByRole("menu");
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: /完全访问/ }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "权限：完全访问" })).toBeTruthy();
      });
      expect(screen.queryByRole("dialog", { name: "允许完全访问？" })).toBeNull();

      // 5. Reopen Settings › Agent Permissions and reset all defaults
      const dlg2 = await openPermissionsSettings();
      fireEvent.click(within(dlg2).getByRole("button", { name: "恢复默认" }));
      const resetConfirm = await screen.findByRole("dialog", { name: "恢复全部默认权限配置？" });
      fireEvent.click(within(resetConfirm).getByRole("button", { name: "恢复默认" }));

      await waitFor(() => {
        const grp = within(dlg2).getByRole("radiogroup", { name: "新建 Agent 默认模式" });
        expect(
          within(grp)
            .getByRole("radio", { name: /始终询问/ })
            .getAttribute("aria-checked"),
        ).toBe("true");
      });
      expect(within(dlg2).queryByRole("button", { name: "恢复默认" })).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("supports Settings search jumping to Permissions rows and preserves desired permission across executor switches", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));

      // Open Settings and search for a Permissions setting
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /^设置/ }));
      const dlg = await screen.findByRole("dialog", { name: "设置" });
      const searchInput = within(dlg.querySelector<HTMLElement>(".set-nav") ?? dlg).getByRole("textbox", {
        name: "搜索设置",
      });
      fireEvent.change(searchInput, { target: { value: "记住权限偏好" } });
      const mainStage = dlg.querySelector<HTMLElement>(".set-main") ?? dlg;
      fireEvent.click(await within(mainStage).findByRole("button", { name: /记住权限偏好/ }));
      expect(await within(mainStage).findByRole("heading", { name: "权限与默认" })).toBeTruthy();

      // Set confirm policy to once per workspace, close settings
      const confirmSeg = within(dlg).getByRole("group", { name: "切到「完全访问」时确认" });
      fireEvent.click(within(confirmSeg).getByRole("button", { name: "每工作区首次" }));
      fireEvent.click(within(dlg).getByRole("button", { name: "关闭设置" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());

      // Open a new draft, switch to full (first time -> confirms once)
      openNewDraft();
      fireEvent.click(await screen.findByRole("button", { name: /^权限：/ }));
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: /完全访问/ }));
      const firstConfirm = await screen.findByRole("dialog", { name: "允许完全访问？" });
      fireEvent.click(within(firstConfirm).getByRole("button", { name: "允许完全访问" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "权限：完全访问" })).toBeTruthy());

      // Switch to ask, then back to full in the same workspace -> no second confirmation!
      fireEvent.click(screen.getByRole("button", { name: "权限：完全访问" }));
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: /始终询问/ }));
      await waitFor(() => expect(screen.getByRole("button", { name: "权限：始终询问" })).toBeTruthy());

      fireEvent.click(screen.getByRole("button", { name: "权限：始终询问" }));
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: /完全访问/ }));
      await waitFor(() => expect(screen.getByRole("button", { name: "权限：完全访问" })).toBeTruthy());
      expect(screen.queryByRole("dialog", { name: "允许完全访问？" })).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it("shows live immediate-effect badge, pending-approval hint, keyboard navigation, and immediate toast in an active conversation", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));

      // Open the seeded fixture agent that has a pending permission approval card (`a-wiki`)
      const approvalAgent = app.store.getState().agents.find((a) => a.attention === "approval");
      if (!approvalAgent) throw new Error("Expected approval agent in fixtures");

      const rowText = await screen.findByText(approvalAgent.title);
      fireEvent.click(rowText);

      // Wait for conversation snapshot to load so the approval card & live Composer are mounted
      await waitFor(() => {
        expect(document.querySelector(".approval-card")).toBeTruthy();
      });

      const permBtn = await screen.findByRole("button", { name: /^权限：/ });
      fireEvent.click(permBtn);
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByText("执行权限")).toBeTruthy();
      expect(within(menu).getByText("即时生效")).toBeTruthy();
      expect(within(menu).getByText(/切到「完全访问」将立即放行/)).toBeTruthy();

      // Switch to 完全访问 -> confirm -> immediately applies & auto-approves the pending approval!
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: /完全访问/ }));
      const confirmDlg = await screen.findByRole("dialog", { name: "允许完全访问？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "允许完全访问" }));

      await waitFor(
        () => {
          expect(document.querySelector(".approval-card")).toBeNull();
          expect(screen.getByRole("button", { name: "权限：完全访问" })).toBeTruthy();
          expect(screen.getByText(/已切到「完全访问」，并立即放行/)).toBeTruthy();
        },
        { timeout: 5_000 },
      );

      // Keyboard navigation inside PermPicker: ArrowUp back to 自动判断 + Enter applies immediately
      fireEvent.click(screen.getByRole("button", { name: "权限：完全访问" }));
      const menu2 = await screen.findByRole("menu");
      fireEvent.keyDown(menu2.querySelector(".pp-view") ?? menu2, { key: "ArrowUp" });
      fireEvent.keyDown(menu2.querySelector(".pp-view") ?? menu2, { key: "Enter" });
      await screen.findByRole("button", { name: "权限：自动判断" }, { timeout: 5_000 });
      expect(await screen.findByText("权限已立即生效：自动判断")).toBeTruthy();
    } finally {
      app.dispose();
    }
  });

  it("renders per-executor native mode controls accurately (3-mode ACP vs Pi single-mode)", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const dlg = await openPermissionsSettings();

      // Installed multi-mode external executors expose compact mode menu pills inside the disclosure
      for (const name of ["Codex", "Claude Code", "Gemini CLI"]) {
        const pill = within(dlg).getByRole("button", { name: `${name} · 按执行器覆盖默认` });
        fireEvent.click(pill);
        const menu = await screen.findByRole("menu");
        expect(within(menu).getByRole("menuitemradio", { name: /^始终询问/ })).toBeTruthy();
        expect(within(menu).getByRole("menuitemradio", { name: /^自动判断/ })).toBeTruthy();
        expect(within(menu).getByRole("menuitemradio", { name: /^完全访问/ })).toBeTruthy();
        fireEvent.keyDown(document, { key: "Escape" });
      }
      expect(within(dlg).queryByRole("button", { name: /Ramulus 内置引擎/ })).toBeNull();

      // Pi truly has no native permission modes -> rendered as fixed single-mode badge
      expect(within(dlg).queryByRole("button", { name: "Pi · 按执行器覆盖默认" })).toBeNull();
      expect(within(dlg).getByText("该执行器原生仅支持「自动判断」")).toBeTruthy();
    } finally {
      app.dispose();
    }
  });

  it("keeps the approval open when the Host rejects the global preset", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));
      const agent = app.store.getState().agents.find((a) => a.attention === "approval")!;
      const save = vi.spyOn(app.store.client, "updatePermissionSettings").mockRejectedValueOnce(new Error("conflict"));
      fireEvent.click(await screen.findByText(agent.title));
      fireEvent.click(await screen.findByRole("button", { name: /全开畅行.*全部项目/ }));
      const dialog = await screen.findByRole("dialog", { name: "开启「全开畅行」？" });
      fireEvent.click(within(dialog).getByRole("button", { name: "一键开启畅行" }));
      await waitFor(() => expect(document.querySelector(".approval-inline-err")).toBeTruthy());
      expect(save).toHaveBeenCalledTimes(1);
      expect(app.store.getState().permissionSettings?.revision).toBe(0);
      expect(app.store.getState().agents.find((a) => a.id === agent.id)).toMatchObject({
        permissionMode: "ask",
        attention: "approval",
      });
    } finally {
      app.dispose();
    }
  });

  it("applies Full autopilot from an approval to this Host’s existing Agents and defaults", async () => {
    const app = mountWorkbench();
    try {
      await waitFor(() => expect(app.store.getState().connection).toBe("live"));

      // Confirm the full Host scope even if the user previously confirmed access in one chat.
      const approvalAgent = app.store.getState().agents.find((a) => a.attention === "approval");
      if (!approvalAgent) throw new Error("Expected approval agent in fixtures");
      fireEvent.click(await screen.findByText(approvalAgent.title));

      await waitFor(() => {
        expect(document.querySelector(".approval-card")).toBeTruthy();
      });
      const upgradeBtn = await screen.findByRole("button", { name: /全开畅行.*全部项目/ });
      fireEvent.click(upgradeBtn);

      const cancel = await screen.findByRole("dialog", { name: "开启「全开畅行」？" });
      expect(cancel.textContent).toContain("全部项目");
      fireEvent.click(within(cancel).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(upgradeBtn.hasAttribute("disabled")).toBe(false));
      expect(app.store.getState().agents.find((a) => a.id === approvalAgent.id)?.permissionMode).toBe("ask");
      expect(app.store.getState().permissionSettings?.revision).toBe(0);
      fireEvent.click(upgradeBtn);
      const confirm = await screen.findByRole("dialog", { name: "开启「全开畅行」？" });
      fireEvent.click(within(confirm).getByRole("button", { name: "一键开启畅行" }));
      // The store can show the last batch optimistically before the fixture Host accepts it.
      const state = await waitFor(
        async () => {
          const snapshot = await app.store.client.snapshot();
          expect(snapshot.agents.find((agent) => agent.id === "a-ch3")?.permissionMode).toBe("full");
          return snapshot;
        },
        { timeout: 5_000 },
      );
      await waitFor(
        () => {
          expect(document.querySelector(".approval-card")).toBeNull();
          expect(screen.getByRole("button", { name: "权限：完全访问" })).toBeTruthy();
          expect(app.store.getState().agents.find((agent) => agent.id === "a-ch3")?.permissionMode).toBe("full");
          expect(app.store.getState().agents.find((agent) => agent.id === "a-cite")?.attention).not.toBe("approval");
        },
        { timeout: 5_000 },
      );

      expect(state.permissionSettings?.prefs).toMatchObject({
        defaultMode: "full",
        fullConfirm: "never",
        agentProjectScope: "all_projects",
        surfaceDefaults: { plans: "full" },
        autoDispatchPeers: true,
        byWorkspace: {},
        executorDefaults: {},
      });
      const mode = (id: string) => state.agents.find((a) => a.id === id)?.permissionMode;
      expect(mode("a-ch3")).toBe("full");
      expect(mode("a-scroll")).toBe("full");
      expect(mode("a-linux")).toBe("ask");
      expect(mode("a-sub2")).toBe("ask");
      expect(mode("a-old")).toBe("ask");
      const dlg = await openPermissionsSettings();
      const presetGroup = within(dlg).getByRole("radiogroup", { name: "一键权限方案" });
      await waitFor(() => {
        expect(
          within(presetGroup)
            .getByRole("radio", { name: /全开畅行/ })
            .getAttribute("aria-checked"),
        ).toBe("true");
        expect(app.store.getState().companionDefaults?.permissionMode).toBe("full");
        expect(app.store.getState().companionDefaults?.defaultWorkspacePolicy).toBe("all_workspaces");
      });
    } finally {
      app.dispose();
    }
  });
});
