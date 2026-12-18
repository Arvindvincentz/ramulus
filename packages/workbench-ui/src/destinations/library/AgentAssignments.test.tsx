import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

it("keeps search separate from selection and supports assigning the matching resources to a subset", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    chooseDestinationMenuItem(/^Library|^资料库/);
    const filter = await screen.findByRole("button", { name: "全部 Agent" }, { timeout: 20000 });
    fireEvent.click(filter);
    const pick = await screen.findByRole("searchbox", { name: "搜索 Agent" });
    const box = pick.closest(".lib-ac-filter");
    if (!box) throw Error("Missing Agent menu");
    const agents = store.getState().executors.filter((e) => e.kind === "external");
    expect(agents.some((e) => e.readiness.status === "not-installed")).toBe(true);
    for (const agent of agents) {
      const item = within(box as HTMLElement).getByText(agent.name);
      if (agent.readiness.status === "not-installed") expect(item.closest("button")?.textContent).toContain("未安装");
    }
    fireEvent.change(pick, { target: { value: "codex" } });
    expect(filter.textContent).toContain("全部 Agent");
    fireEvent.click(await within(box as HTMLElement).findByText(/^Codex · /));
    fireEvent.click(await screen.findByRole("button", { name: "显示未分配资源" }));
    fireEvent.click(await screen.findByRole("switch", { name: /^为 Codex · .*release-checklist/ }));
    await waitFor(() =>
      expect(
        store
          .getState()
          .library.find((e) => e.id === "lib-skill-1")
          ?.targets.filter((a) => a.workspaceId === null),
      ).toEqual([expect.objectContaining({ executor: expect.stringContaining("prof-codex-work") })]),
    );
    fireEvent.click(filter);
    fireEvent.click(await screen.findByText("全部 Agent"));
    const sidebar = document.getElementById("destination-sidebar");
    if (!sidebar) throw Error("Missing sidebar");
    fireEvent.click(within(sidebar).getByText(/^MCP/));
    const search = await screen.findByRole("searchbox", { name: "筛选 Library" });
    fireEvent.change(search, { target: { value: "context7" } });
    fireEvent.click(await screen.findByRole("button", { name: "批量分配" }));
    const sheet = await screen.findByRole("dialog", { name: "批量分配" });
    const controls = within(sheet);
    for (const name of ["Codex", "Claude Code"]) fireEvent.click(controls.getByRole("button", { name }));
    fireEvent.change(controls.getByRole("searchbox"), { target: { value: "Codex" } });
    expect(controls.getByRole("button", { name: "取消选择 Claude Code" })).toBeTruthy();
    expect(controls.getByRole("status").textContent).toContain("1 项资源 × 2 个 Agent");
    fireEvent.click(controls.getByRole("button", { name: "取消选择 Claude Code" }));
    expect(controls.getByRole("status").textContent).toContain("1 项资源 × 1 个 Agent");
    fireEvent.change(controls.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(controls.getByRole("button", { name: "Claude Code" }));
    fireEvent.click(controls.getByRole("button", { name: "启用" }));
    fireEvent.click(controls.getByRole("button", { name: "应用更改" }));
    await waitFor(() =>
      expect(
        store
          .getState()
          .library.find((e) => e.id === "lib-mcp-context7")
          ?.targets.filter((a) => a.workspaceId === null)
          .map((a) => a.executor),
      ).toEqual(["codex", "claude"]),
    );
    fireEvent.click(controls.getByRole("button", { name: /在 Claude Code 中停用/ }));
    await waitFor(() =>
      expect(
        store
          .getState()
          .library.find((e) => e.id === "lib-mcp-context7")
          ?.targets.filter((a) => a.workspaceId === null)
          .map((a) => a.executor),
      ).toEqual(["codex"]),
    );
    expect(store.getState().library.find((e) => e.id === "lib-composio")?.targets).toContainEqual(
      expect.objectContaining({ executor: "claude", workspaceId: null }),
    );
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 60000);

it("opens external use settings without a write and preserves other default kinds on the first change", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const sync = vi.spyOn(client, "libraryNativeSyncRun");
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    chooseDestinationMenuItem(/^Library|^资料库/);
    const builtin = await screen.findByText("内置能力 Skills", {}, { timeout: 15000 });
    expect(screen.queryByRole("button", { name: "同步" })).toBeNull();
    const previous = store.getState().librarySettings?.nativeSync;
    expect(previous?.includeBuiltinSkills).toBe(false);
    if (!screen.queryByRole("button", { name: "外部使用设置" })) fireEvent.click(builtin);
    fireEvent.click(await screen.findByRole("button", { name: "外部使用设置" }));
    const settings = within(await screen.findByRole("dialog", { name: "原生配置" }));
    expect(settings.getByText("自动写入原生配置")).toBeTruthy();
    const mcp = await settings.findByRole("button", { name: "Codex · MCP" });
    expect(mcp.getAttribute("aria-pressed")).toBe("true");
    expect(store.getState().librarySettings?.nativeSync).toEqual(previous);
    expect(sync).not.toHaveBeenCalled();
    fireEvent.click(mcp);
    await waitFor(() =>
      expect(store.getState().librarySettings?.nativeSync.executors.codex?.kinds).toEqual([
        "instruction",
        "skill",
        "hook",
        "profile",
      ]),
    );
    expect(store.getState().librarySettings?.nativeSync.includeBuiltinSkills).toBe(false);
    expect(sync).not.toHaveBeenCalled();
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 30000);

it("keeps Library text, native files and tool details separate for the selected Agent", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const writeClipboardText = vi.fn().mockResolvedValue(undefined);
  const effective = vi.spyOn(client, "libraryEffective").mockImplementation(async (workspaceId, executor) => ({
    workspaceId,
    executor,
    activeInstructionSetId: "default",
    instructions: "review\n\nupdated\n\nreview",
    instructionBlocks: [
      { source: "global_native_file", label: "AGENTS.md", bytes: 6, tokens: 2, text: "review" },
      { source: "global", label: "review-checks", bytes: 6, tokens: 2, text: "review" },
      { source: "global", label: "stale-record", bytes: 7, tokens: 2, text: "updated" },
      { source: "workspace", label: "local", bytes: 6, tokens: 2, text: "review" },
    ],
    skills: [],
    servers: [{ name: "example", transport: "stdio", routed: true, disabledTools: ["delete"] }],
    hooks: [{ id: "hook-1", name: "check-release", event: "UserPromptSubmit", nativeEvent: "UserPromptSubmit" }],
    subagents: [],
    deduplicatedByNativeSync: [
      { kind: "instruction", name: "review-checks" },
      { kind: "instruction", name: "stale-record" },
    ],
  }));
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    render(
      <Workbench
        store={store}
        platform={{ ...webPlatform(), device: { writeClipboardText } }}
        storageKey={null}
        synthetic
      />,
    );
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    chooseDestinationMenuItem(/^Library|^资料库/);
    fireEvent.click(await screen.findByRole("button", { name: "全部 Agent" }, { timeout: 15000 }));
    const menu = (await screen.findByRole("searchbox", { name: "搜索 Agent" })).closest(".lib-ac-filter");
    if (!menu) throw Error("Missing menu");
    fireEvent.click(within(menu as HTMLElement).getByText("Codex"));
    fireEvent.click(await screen.findByRole("button", { name: "生效预览" }));
    const modal = within(await screen.findByRole("dialog", { name: "生效预览" }));
    expect(await modal.findByText("AGENTS.md")).toBeTruthy();
    expect(modal.queryByRole("tablist")).toBeNull();
    expect(modal.getByText("review-checks")).toBeTruthy();
    expect(modal.getByText("stale-record")).toBeTruthy();
    expect(modal.getByText("local")).toBeTruthy();
    expect(effective.mock.calls.at(-1)?.[1]).toBe("codex");
    fireEvent.click(modal.getByRole("button", { name: "复制库内指令" }));
    await waitFor(() => expect(writeClipboardText).toHaveBeenLastCalledWith("review\n\nupdated\n\nreview"));
    fireEvent.click(modal.getByRole("button", { name: "AGENTS.md" }));
    expect(modal.queryByText("review-checks")).toBeNull();
    fireEvent.click(modal.getByRole("button", { name: "复制文件全文" }));
    await waitFor(() => expect(writeClipboardText).toHaveBeenLastCalledWith("review"));
    fireEvent.click(modal.getByRole("button", { name: "Hooks" }));
    expect(modal.getByText("check-release")).toBeTruthy();
    fireEvent.click(modal.getByRole("button", { name: "MCP" }));
    expect(modal.getByText("example")).toBeTruthy();
    expect(effective).toHaveBeenCalledTimes(1);
    effective.mockRejectedValueOnce(new Error("Preview unavailable"));
    fireEvent.click(modal.getByRole("button", { name: "刷新" }));
    expect((await modal.findByRole("alert")).textContent).toContain("Preview unavailable");
    fireEvent.click(modal.getByRole("button", { name: "重试" }));
    expect(await modal.findByText("example")).toBeTruthy();
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 30000);
