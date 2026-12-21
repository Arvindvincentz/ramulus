import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { webPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { Workbench } from "../../Workbench.tsx";
import AuthorWithAgent from "./AuthorWithAgent.tsx";

afterEach(cleanup);

it("opens the Profile author from Library and hands a single request to a real draft submission", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { treeCacheKey: null });
  const command = vi.spyOn(store, "command");
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    chooseDestinationMenuItem(/^Library|^资料库/);
    fireEvent.click(await screen.findByText("角色 Profiles", {}, { timeout: 10000 }));
    expect(await screen.findByRole("button", { name: "新建 Profile" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "用 Agent 创建" }));
    const form = within(await screen.findByRole("dialog", { name: "用 Agent 创建" }));
    const field = await form.findByRole("textbox", { name: "这个角色负责什么？" });
    const send = form.getByRole("button", { name: "交给 Agent" });
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.change(field, { target: { value: "  只读检查移动端布局  " } });
    fireEvent.click(send);
    await waitFor(() => expect(command.mock.calls.some(([type]) => type === "agent.create")).toBe(true));
    const sends = command.mock.calls.filter(([type]) => type === "agent.create");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({
      text: expect.stringMatching(/ramulus-library[\s\S]*profile[\s\S]*只读检查移动端布局/),
      parentId: null,
      mentions: [],
    });
    expect(sends[0]?.[1]).not.toHaveProperty("profile");
    expect(sends[0]?.[1]).not.toHaveProperty("suite");
    expect(command.mock.calls.some(([type]) => type.startsWith("library."))).toBe(false);
    await waitFor(() => expect(document.querySelector(".lib-author")).toBeNull());
    await waitFor(
      () => expect(document.querySelector(".m.user .bubble")?.textContent).toContain("只读检查移动端布局"),
      {
        timeout: 5000,
      },
    );
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 20000);

async function setup(kind: "suite" | "skill") {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  ui.getState().set((s) => ({
    ws: "w-home",
    filter: { ...s.filter, "library:scope": "w-main", "library:agentFilter": "claude" },
    drafts: { "new:w-main:other": "keep me" },
  }));
  const openTab = vi.fn();
  const close = vi.fn();
  function Inner() {
    const api = { ui, host: store, openTab, overlays: useOverlays(), platform: webPlatform() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <AuthorWithAgent kind={kind} close={close} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  store.start();
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  render(
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  return {
    ui,
    store,
    openTab,
    close,
    dispose: () => {
      cleanup();
      store.stop();
      client.dispose();
    },
  };
}

it("recovers an uncertain Suite request without replaying or touching another draft", async () => {
  const { store, ui, openTab, dispose } = await setup("suite");
  try {
    const send = vi.spyOn(store, "command").mockImplementation(async (_type, _input, id) => {
      throw new CommandOutcomeUnknownError(id ?? "", new Error("Dropped response"));
    });
    const agent = store.getState().agents.find((a) => a.workspaceId === "w-main")!;
    const recover = vi.fn(async (cmd: { commandId: string }) => ({
      commandId: cmd.commandId,
      status: "accepted" as const,
      at: 1,
      result: { agentId: agent.id },
      error: null,
    }));
    store.recoverReceipt = recover;
    const field = screen.getByRole("textbox");
    const request = "Write and review {draft} in two stages.";
    fireEvent.change(field, { target: { value: request } });
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(openTab).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledOnce();
    const cmd = send.mock.calls[0];
    expect(cmd?.[1]).toMatchObject({ workspaceId: "w-main", text: expect.stringContaining(request) });
    expect(cmd?.[1]).toMatchObject({ text: expect.stringContaining("suite") });
    expect(recover).toHaveBeenCalledWith(expect.objectContaining({ type: "agent.create", commandId: cmd?.[2] }));
    expect(openTab).toHaveBeenCalledWith(`agent:${agent.id}`, expect.objectContaining({ dest: "workbench" }));
    expect(ui.getState().drafts).toEqual({ "new:w-main:other": "keep me" });
  } finally {
    dispose();
  }
});

it("restores the Skill request after a rejected send and blocks read-only authoring", async () => {
  const { store, openTab, dispose } = await setup("skill");
  try {
    const send = vi.spyOn(store, "command").mockImplementation(async (_type, _input, id) => ({
      commandId: id ?? "",
      status: "rejected",
      at: 1,
      result: null,
      error: { code: "invalid", message: "Rejected" },
    }));
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    const btn = screen.getByRole("button", { name: "Send to Agent" });
    fireEvent.change(field, { target: { value: "Weekly review" } });
    fireEvent.click(btn);
    await screen.findByRole("alert");
    expect(field.value).toBe("Weekly review");
    expect(send.mock.calls[0]?.[1]).toMatchObject({ text: expect.stringContaining("skill") });
    expect(openTab).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Permissions/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Read.only/i }));
    expect(await screen.findByText(/Read-only mode cannot save/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send to Agent" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });
    expect(send).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});
