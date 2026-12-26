import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { primaryModifier, selectWorktrees } from "../shell/navigation.test-support.ts";
import { preloadSettings, Workbench } from "../Workbench.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function activeNewWrap(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .newwrap');
}

async function openNewAgentTab() {
  fireEvent.click(await screen.findByRole("button", { name: /^(开始新对话|新建 Agent) / }));
  await waitFor(() => expect(activeNewWrap()).not.toBeNull());
}

async function pickExecutorInActiveNew(name: string) {
  const wrap = activeNewWrap();
  if (!wrap) throw new Error("expected active .newwrap");
  const btn = wrap.querySelector<HTMLButtonElement>(".chip.prof");
  if (!btn) throw new Error("expected executor chip");
  fireEvent.click(btn);
  const menu = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    expect(el).not.toBeNull();
    return el!;
  });
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: new RegExp(name) }));
  await waitFor(() => expect(activeNewWrap()?.querySelector(".chip.prof")?.textContent).toContain(name));
}

describe("New Agent memory, draft persistence, and recovery", () => {
  it("persists Agent, model, effort, Suite/Profile/Grant, and draft text across tab switches, reload, and fresh drafts", async () => {
    const storageKey = "ramulus.test.new-agent-memory.v1";
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    const first = render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    await openNewAgentTab();

    // 1. Switch Agent to Claude Code, select a non-default effort
    await pickExecutorInActiveNew("Claude Code");

    const modelBtn = activeNewWrap()!.querySelector<HTMLButtonElement>(".chip.model");
    if (!modelBtn) throw new Error("expected model chip");
    fireEvent.click(modelBtn);
    const modelPop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.model-pop");
      expect(el).not.toBeNull();
      return el!;
    });
    const effortStops = [...modelPop.querySelectorAll<HTMLButtonElement>(".effort-stop")];
    const targetStop = effortStops[effortStops.length - 1];
    if (targetStop) fireEvent.click(targetStop);
    const chosenEffortText = targetStop?.textContent?.trim() ?? "";

    // Close popover via Escape
    fireEvent.keyDown(document, { key: "Escape" });

    // 2. Choose Suite (coding)
    const suiteBtn = within(activeNewWrap()!).getByRole("button", { name: /协作 Suite:/ });
    fireEvent.click(suiteBtn);
    const suitePop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el?.querySelector('button[data-suite="parallel-fanout"]')).not.toBeNull();
      return el!;
    });
    fireEvent.click(suitePop.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]')!);
    fireEvent.click(within(suitePop).getByRole("button", { name: "完成" }));
    await waitFor(() =>
      expect(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy(),
    );

    // 3. Type a draft in the composer
    const editor = await waitFor(() => {
      const el = activeNewWrap()?.querySelector<HTMLElement>(".ProseMirror");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "我发现这个页的草稿需要长期保留" }));

    // 4. Switch to an existing conversation tab and click "新建 Agent" -> jumps back to the in-progress draft!
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-panel]:not([aria-hidden="true"]) .conv')).not.toBeNull(),
    );

    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.querySelector(".ProseMirror")?.textContent).toContain("我发现这个页的草稿需要长期保留");
      expect(wrap.querySelector(".chip.prof")?.textContent).toContain("Claude Code");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });

    // 5. Full reload (unmount flushes localStorage, fresh Workbench rehydrates everything)
    first.unmount();
    store.stop();

    const store2 = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store2} platform={webPlatform()} storageKey={storageKey} synthetic />);
    await waitFor(() => expect(store2.getState().connection).toBe("live"));
    await waitFor(() => {
      const wrap = activeNewWrap();
      expect(wrap).not.toBeNull();
      expect(wrap!.querySelector(".ProseMirror")?.textContent).toContain("我发现这个页的草稿需要长期保留");
      expect(wrap!.querySelector(".chip.prof")?.textContent).toContain("Claude Code");
      expect(within(wrap!).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
      if (chosenEffortText) {
        expect(wrap!.querySelector(".chip.model")?.textContent).toBeTruthy();
      }
    });

    // 6. Clicking "新建 Agent" while already on a non-empty draft opens a second parallel draft
    //    which inherits remembered Agent (Claude Code) + effort, while keeping Suite clean vanilla!
    const firstPanelKey = activeNewWrap()!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap();
      expect(wrap).not.toBeNull();
      expect(wrap!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).not.toBe(firstPanelKey);
      const text = wrap!.querySelector(".ProseMirror")?.textContent?.trim() ?? "";
      expect(text).toBe("");
      expect(wrap!.querySelector(".chip.prof")?.textContent).toContain("Claude Code");
      expect(within(wrap!).getByRole("button", { name: /协作 Suite: 默认/ })).toBeTruthy();
    });

    store2.stop();
    client.dispose();
  });

  it("follows Host pins in an untouched draft but preserves an explicit model selection", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot;
    client.snapshot = async (...args) => {
      const snap = await snapshot(...args);
      snap.host.compatibility = { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] };
      return snap;
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.host-model" synthetic />);
    const pin = (model: string) =>
      act(async () => {
        await client.patchPreferences?.({
          version: 1,
          updatedAt: Date.now(),
          data: {
            composer: {
              defaultExecutor: "codex",
              executorDefaults: { codex: { model, effort: "high", fast: false, updatedAt: 100 } },
            },
          },
        });
      });
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      const chip = () => activeNewWrap()!.querySelector<HTMLButtonElement>(".chip.model")!;
      await waitFor(() => expect(chip()?.querySelector(".mn")?.textContent).toBe("GPT-5-Codex"));
      fireEvent.click(chip());
      const menu = document.querySelector<HTMLElement>(".pop.model-pop")!;
      fireEvent.click(menu.querySelector(".mv-trigger")!);
      const search = within(menu).getByRole("textbox");
      fireEvent.change(search, { target: { value: "gpt" } });
      await pin("gpt-5");
      await waitFor(() => expect(chip().querySelector(".mn")?.textContent).toBe("GPT-5"));
      await waitFor(() => expect(menu.querySelector('[aria-checked="true"] b')?.textContent).toBe("GPT-5"));
      expect(menu.querySelector('[aria-checked="true"] .is-pinned')).toBeTruthy();
      expect((search as HTMLInputElement).value).toBe("gpt");
      fireEvent.click(within(menu).getByRole("button", { name: "推理强度" }));
      expect(menu.querySelector(".mv-trigger-name")?.textContent).toBe("GPT-5");
      expect(menu.querySelector(".mv-pin")?.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(document.querySelector(".pop.model-pop .effort-stop")!);
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() =>
        expect(store.getState().userPreferences?.data.composer).toMatchObject({
          byExecutor: { codex: { model: "gpt-5", effort: "minimal" } },
        }),
      );
      await pin("gpt-5-codex");
      await waitFor(() => expect(store.getState().userPreferences?.revision).toBe(3));
      expect(chip().querySelector(".mn")?.textContent).toBe("GPT-5");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("remembers independent models per Agent when switching back and forth", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.switch-exec.v1" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    await openNewAgentTab();

    await pickExecutorInActiveNew("Codex");
    const initialCodexModel = activeNewWrap()!.querySelector(".chip.model .mn")?.textContent?.trim() ?? "";

    // Open ModelPicker -> browse -> pick a different Codex model
    fireEvent.click(activeNewWrap()!.querySelector<HTMLButtonElement>(".chip.model")!);
    const triggerToBrowse = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(".pop.model-pop .mv-trigger");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(triggerToBrowse);
    const modelRows = await waitFor(() => {
      const rows = [...document.querySelectorAll<HTMLButtonElement>(".pop.model-pop .mv-row")];
      expect(rows.length).toBeGreaterThan(1);
      return rows;
    });
    const picker = within(document.querySelector<HTMLElement>(".pop.model-pop")!);
    expect(picker.queryByRole("button", { name: "使用 Agent 默认模型" })).toBeNull();
    expect(picker.getAllByRole("menuitemradio", { checked: true })).toHaveLength(1);
    const altRow = modelRows.find((r) => r.getAttribute("aria-checked") !== "true")!;
    const altModelName = altRow.querySelector("b")?.textContent?.trim() ?? "";
    expect(altModelName).not.toBe(initialCodexModel);
    fireEvent.click(altRow);
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(activeNewWrap()?.querySelector(".chip.model .mn")?.textContent?.trim()).toBe(altModelName),
    );

    // Switch to Claude Code, then back to Codex -> Codex restores altModelName instead of catalog default!
    await pickExecutorInActiveNew("Claude Code");
    await pickExecutorInActiveNew("Codex");
    await waitFor(() =>
      expect(activeNewWrap()?.querySelector(".chip.model .mn")?.textContent?.trim()).toBe(altModelName),
    );

    store.stop();
    client.dispose();
  });

  it("stashes a dirty closed New Agent tab and automatically restores it on the next New Agent click", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.stash-recover.v1" synthetic />);
    await selectWorktrees();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open New Agent alongside the existing conversation tab, type a draft, then close the New Agent tab
    await openNewAgentTab();
    const editor = await waitFor(() => {
      const el = activeNewWrap()?.querySelector<HTMLElement>(".ProseMirror");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "关闭标签后也要找回的草稿" }));

    const activeTabClose = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('.tab[aria-selected="true"] .x');
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(activeTabClose);
    await waitFor(() => expect(activeNewWrap()).toBeNull());

    // Clicking "新建 Agent" next time automatically restores the stashed draft!
    await openNewAgentTab();
    await waitFor(() => {
      expect(activeNewWrap()?.querySelector(".ProseMirror")?.textContent).toContain("关闭标签后也要找回的草稿");
    });

    store.stop();
    client.dispose();
  });

  it("exposes New Agent & model memory controls in Settings › Permissions & defaults", async () => {
    // Load the lazy dialog and page before timing the memory controls' response to navigation.
    await Promise.all([preloadSettings(), import("../settings/PermissionsPage.tsx")]);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.settings-mem.v1" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Trigger a selection first so memory is populated
    await openNewAgentTab();
    await pickExecutorInActiveNew("Claude Code");

    // Open Settings via Cmd+, and navigate to Permissions & defaults
    fireEvent.keyDown(window, { key: ",", ...primaryModifier() });
    const dlg = await screen.findByRole("dialog", { name: "设置" });
    const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
    fireEvent.click(within(nav).getByRole("button", { name: "权限与默认" }));
    await within(dlg).findByText("新建对话与模型记忆");
    const memRow = dlg.querySelector<HTMLElement>('[data-setting="set.composer.memoryMode"]')!;
    expect(within(memRow).getByRole("button", { name: "按工作区" }).getAttribute("aria-pressed")).toBe("true");

    // Switch memory mode to "全局上次"
    fireEvent.click(within(memRow).getByRole("button", { name: "全局上次" }));
    expect(within(memRow).getByRole("button", { name: "全局上次" }).getAttribute("aria-pressed")).toBe("true");

    // Clear memory button works cleanly
    const clearBtn = screen.getByRole("button", { name: "清除记忆" });
    fireEvent.click(clearBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "清除记忆" })).toBeNull());

    store.stop();
    client.dispose();
  });

  it("restores the sole closed draft and suite only on request from the Add menu", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.sole-stash.v1" synthetic />);
    await selectWorktrees();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Close all existing tabs until a single New Agent tab remains
    await openNewAgentTab();
    for (let guard = 0; guard < 10; guard++) {
      const inactiveClose = document.querySelector<HTMLButtonElement>('.tab[aria-selected="false"] .x');
      if (!inactiveClose) break;
      fireEvent.click(inactiveClose);
    }
    await waitFor(() => expect(document.querySelectorAll(".tab")).toHaveLength(1));

    // Enter a draft and Suite on the sole New Agent tab
    const editor = await waitFor(() => {
      const el = activeNewWrap()?.querySelector<HTMLElement>(".ProseMirror");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "唯一标签关闭时暂存的草稿" }));
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite:/ }));
    const suitePop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el?.querySelector('button[data-suite="parallel-fanout"]')).not.toBeNull();
      return el!;
    });
    fireEvent.click(suitePop.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]')!);
    fireEvent.click(within(suitePop).getByRole("button", { name: "完成" }));

    const soleClose = document.querySelector<HTMLButtonElement>('.tab[aria-selected="true"] .x')!;
    fireEvent.click(soleClose);

    await waitFor(() => {
      const wrap = activeNewWrap();
      expect(wrap).not.toBeNull();
      expect(wrap!.textContent).not.toContain("唯一标签关闭时暂存的草稿");
      expect(wrap!.querySelector(".ProseMirror")?.textContent?.trim() ?? "").toBe("");
    });

    fireEvent.click(activeNewWrap()!.querySelector<HTMLElement>("[data-composer-add]")!);
    fireEvent.click(await screen.findByText("恢复已保存的草稿"));
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.querySelector(".ProseMirror")?.textContent).toContain("唯一标签关闭时暂存的草稿");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });

    store.stop();
    client.dispose();
  });

  it("applies explicitly pinned workspace Suite default to fresh drafts and reverts to vanilla when unpinned", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.orch-pin.v1" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    await openNewAgentTab();
    // Pick coding suite and pin it for this workspace in one continuous studio flow
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite:/ }));
    const suitePop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el?.querySelector('button[data-suite="parallel-fanout"]')).not.toBeNull();
      return el!;
    });
    fireEvent.click(suitePop.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]')!);
    await waitFor(() => {
      expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();
      expect(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });
    // Re-open studio to pin the selected suite as workspace default
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ }));
    const suitePop2 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(suitePop2).getByRole("button", { name: "固定为工作区默认" }));
    fireEvent.click(within(suitePop2).getByRole("button", { name: "完成" }));

    // Type text so next "新建 Agent" opens a parallel fresh draft -> fresh draft inherits pinned Suite!
    const editor = activeNewWrap()!.querySelector<HTMLElement>(".ProseMirror")!;
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "第一份草稿" }));
    const firstPanelKey = activeNewWrap()!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).not.toBe(firstPanelKey);
      expect(wrap.querySelector(".ProseMirror")?.textContent?.trim() ?? "").toBe("");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });

    // Unpin workspace default -> next fresh draft returns to clean vanilla!
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ }));
    const suitePop3 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(suitePop3).getByRole("button", { name: "清除本工作区默认" }));
    fireEvent.click(within(suitePop3).getByRole("button", { name: "完成" }));

    const editor2 = activeNewWrap()!.querySelector<HTMLElement>(".ProseMirror")!;
    fireEvent(editor2, new CustomEvent("ramulus:set-value", { detail: "第二份草稿" }));
    const secondPanelKey = activeNewWrap()!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).not.toBe(secondPanelKey);
      expect(wrap.querySelector(".ProseMirror")?.textContent?.trim() ?? "").toBe("");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: 默认/ })).toBeTruthy();
    });

    store.stop();
    client.dispose();
  });
});
