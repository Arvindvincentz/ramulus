import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { createGroup } from "../state/layout.ts";
import { answerScope, outboxStore } from "../state/outbox-store.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import { createUiStore } from "../state/ui-store.ts";
import { resolveTransfer, snapshotTransfer, stageSource } from "../state/window-transfer.ts";
import { Workbench } from "../Workbench.tsx";
import { type DesktopWindows, type WindowEvent, windowStorageKey } from "../windows.ts";
import { dropTabMention, previewTabMention, registerComposerDropSink } from "./touch-drag.ts";

function pressNewWindowShortcut() {
  return fireEvent.keyDown(window, {
    key: "n",
    code: "KeyN",
    ...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true }),
  });
}

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const stop of stops.splice(0)) stop();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function mount(kind: "float" | "workbench" | "web") {
  const store = createHostStore(createFixtureClient());
  const events = new Set<(event: WindowEvent) => void>();
  const send = vi.fn<DesktopWindows["send"]>(async () => undefined);
  const platform: WorkbenchPlatform = webPlatform();
  let storageKey = "test-workbench";
  if (kind !== "web") {
    const windows: DesktopWindows = {
      identity: { id: "test", kind, pinned: false, compact: kind === "float" },
      send,
      listen(handler) {
        events.add(handler);
        return () => events.delete(handler);
      },
    };
    storageKey = windowStorageKey(windows.identity.id);
    platform.kind = "desktop";
    platform.desktop = { windows } as NonNullable<WorkbenchPlatform["desktop"]>;
  }
  stops.push(() => store.stop());
  const result = render(
    <Workbench platform={platform} store={store} storageKey={storageKey} i18n={createI18n("en")} synthetic />,
  );
  await waitFor(() => expect(document.querySelector(".app")).toBeTruthy());
  return {
    send,
    store,
    events,
    result,
    emit: (event: WindowEvent) =>
      act(() => {
        for (const handler of events) handler(event);
      }),
  };
}
describe("Desktop window commands", () => {
  it.each(["escape", "blur", "cancel", "decline", "confirm", "other-window"])(
    "keeps ownership until the pointer transfer is committed (%s)",
    async (action) => {
      const { send, store, emit } = await mount("workbench");
      await waitFor(() => expect(document.querySelector('.stage .tab[data-key^="new:"]')).toBeTruthy());
      const tab = document.querySelector<HTMLElement>('.stage .tab[data-key^="new:"]')!;
      const key = tab.dataset.key;
      Object.assign(store, { scopeForResource: () => ({ hostId: "host", dataEpoch: "epoch", grantId: "grant" }) });
      send.mockImplementation(async (event) =>
        event.type === "list" && action === "other-window"
          ? { windows: [], dropTarget: "existing", recent: false, restore: "all" }
          : undefined,
      );
      const pointer = { pointerType: "mouse", pointerId: 17, button: 0, buttons: 1 };
      const outside = { ...pointer, clientX: -30, clientY: 80, screenX: -50, screenY: 120 };
      fireEvent.pointerDown(tab, { ...pointer, clientX: 150, clientY: 55 });
      fireEvent.pointerMove(window, outside);
      expect(send).toHaveBeenCalledWith({ type: "hover", point: { x: -50, y: 120 } });
      if (action === "escape") fireEvent.keyDown(window, { key: "Escape" });
      if (action === "blur") fireEvent.blur(window);
      if (action === "cancel") fireEvent.pointerCancel(window, outside);
      await act(async () => {
        fireEvent.pointerUp(window, { ...outside, buttons: 0 });
      });
      expect(send).toHaveBeenCalledWith({ type: "hover" });
      if (action === "decline" || action === "confirm") {
        await waitFor(() => expect(document.querySelector(".dlg.confirm")).toBeTruthy());
        expect(send.mock.calls.some(([event]) => event.type === "offer")).toBe(false);
        if (action === "decline") fireEvent.click(document.querySelector(".dlg.confirm .btn.ghost")!);
        else fireEvent.click(document.querySelector(".dlg.confirm .primary")!);
      }
      if (action === "other-window" || action === "confirm") {
        await waitFor(() => expect(send.mock.calls.some(([event]) => event.type === "offer")).toBe(true));
        const offer = send.mock.calls.map(([event]) => event).find((event) => event.type === "offer")!;
        expect(offer).toMatchObject({
          target: action === "confirm" ? "float" : "drop",
          point: { x: -50, y: 120 },
          ...(action === "other-window" ? { id: "existing" } : {}),
        });
        await emit({ type: "abort", token: offer.token });
      } else expect(send.mock.calls.some(([event]) => event.type === "offer")).toBe(false);
      expect(send.mock.calls.some(([event]) => event.type === "commit" || event.type === "permit-close")).toBe(false);
      expect(document.querySelector('.stage .tab[data-key^="new:"]')?.getAttribute("data-key")).toBe(key);
      expect(document.documentElement.classList.contains("tab-dragging")).toBe(false);
    },
  );
  it("starts a fresh window on a draft even when the workspace has existing conversations", async () => {
    const { send, store } = await mount("workbench");
    await waitFor(() => {
      const report = send.mock.calls.map(([action]) => action).findLast((action) => action.type === "report");
      if (report?.type !== "report") throw Error("Waiting for window state");
      const ws = report.summary.workspace;
      expect(ws).toBeTruthy();
      expect(store.getState().agents.some((agent) => agent.workspaceId === ws && !agent.archived)).toBe(true);
      expect(report.summary.tabs.filter((tab) => tab.visible).map((tab) => tab.key)).toEqual([`new:${ws}:initial`]);
    });
  });
  it("checks an interrupted answer even after a second view has cleared the attention flag", async () => {
    const { store } = await mount("workbench");
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    const agent = store.getState().agents.find((item) => item.attention === null);
    if (!agent) throw Error("Expected an idle fixture agent");
    const recoverReceipt = vi.fn().mockResolvedValue({ status: "accepted" });
    const command = vi.spyOn(store, "command");
    Object.assign(store, {
      scopeForResource: () => ({ hostId: "local", dataEpoch: "epoch", grantId: "grant" }),
      recoverReceipt,
    });
    await act(async () => {
      outboxStore.getState().enqueueAnswer({
        agentId: agent.id,
        id: "unique",
        requestId: "question",
        scopeKey: answerScope(store, agent.id),
        answer: { kind: "question", answers: null },
        summaryLabel: "Question",
        receiptOnly: true,
      });
    });
    await waitFor(() => expect(recoverReceipt).toHaveBeenCalledTimes(1));
    expect(recoverReceipt).toHaveBeenCalledWith(expect.objectContaining({ commandId: "unique", agentId: agent.id }));
    expect(command.mock.calls.some(([type]) => type === "agent.answer")).toBe(false);
    expect(outboxStore.getState().listAnswersForAgent(agent.id)).toEqual([]);
  });
  it.each([true, false])(
    "routes a pointer offer to a composer without moving the source, same grant %s",
    async (sameGrant) => {
      const { send, store, emit } = await mount("workbench");
      await waitFor(() => expect(send).toHaveBeenCalledWith({ type: "ready" }));
      const source = createUiStore(null);
      stops.push(() => source.dispose());
      const key = "file:ws-1:src/example.ts";
      const scope = "workbench@ws-1";
      const group = createGroup([key]);
      source.setState({ groups: { [scope]: group } });
      const identity = { id: "source", kind: "workbench" as const, compact: false, pinned: false };
      const token = crypto.randomUUID();
      const hostScope = { hostId: "host", dataEpoch: "epoch", grantId: "original" };
      const origin = { ...store, scopeForResource: () => hostScope };
      const packet = snapshotTransfer(source, origin, identity, scope, group, false, "ws-1");
      stageSource(token, packet);
      Object.assign(store, { scopeForResource: () => (sameGrant ? hostScope : { ...hostScope, grantId: "new" }) });
      const box = document.createElement("div");
      box.className = "composer";
      const editor = box.appendChild(document.createElement("textarea"));
      document.body.appendChild(box);
      stops.push(() => box.remove());
      vi.spyOn(box, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 80));
      vi.spyOn(document, "elementFromPoint").mockReturnValue(editor);
      const onDrop = vi.fn(() => true);
      stops.push(registerComposerDropSink({ target: "draft", getElement: () => box, onDrop }));
      const point = { x: 12, y: 20 };
      await emit({ type: "hover", point });
      await emit({ type: "offer", token, point });
      await waitFor(() => expect(send).toHaveBeenCalledWith({ type: sameGrant ? "referenced" : "abort", token }));
      expect(onDrop).toHaveBeenCalledTimes(sameGrant ? 1 : 0);
      expect(send).not.toHaveBeenCalledWith({ type: "prepared", token });
      await emit({ type: sameGrant ? "done" : "abort", token });
      expect(resolveTransfer(source, identity.id, token, origin)).toBe(false);
      expect(source.getState().groups[scope]).toEqual(group);
    },
  );
  it("previews and inserts references only in the hit composer, leaving covered and hidden inputs alone", () => {
    const box = document.createElement("div");
    const editor = box.appendChild(document.createElement("textarea"));
    document.body.appendChild(box);
    stops.push(() => box.remove());
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 80));
    const previewMention = vi.fn();
    const onDrop = vi.fn(() => true);
    stops.push(registerComposerDropSink({ target: "draft", getElement: () => box, previewMention, onDrop }));
    const store = createHostStore(createFixtureClient());
    stops.push(() => store.stop());
    previewTabMention(editor);
    expect(previewMention).toHaveBeenCalledWith(true);
    expect(dropTabMention(editor, "file:ws:src/name.ts", store.getState())).toBe(true);
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ kind: "file", ref: "src/name.ts" }));
    previewTabMention(null);
    expect(previewMention).toHaveBeenLastCalledWith(false);
    expect(dropTabMention(document.body, "agent:abc", store.getState())).toBe(false);
    expect(dropTabMention(editor, "new:ws:initial", store.getState())).toBe(false);
    box.setAttribute("data-stage-active", "false");
    expect(dropTabMention(editor, "agent:abc", store.getState())).toBe(false);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });
  it("keeps an existing empty float open after an expired transfer", async () => {
    const { send, emit } = await mount("float");
    const token = crypto.randomUUID();
    await emit({ type: "offer", token });
    await waitFor(() => expect(send).toHaveBeenCalledWith({ type: "abort", token }));
    expect(send).not.toHaveBeenCalledWith({ type: "permit-close" });
  });
  it("dispatches one new window and flushes before confirming close", async () => {
    const { send, events, emit, result } = await mount("workbench");
    await waitFor(() => expect(send).toHaveBeenCalledWith({ type: "ready" }));
    expect(pressNewWindowShortcut()).toBe(false);
    expect(send.mock.calls.filter(([action]) => action.type === "new")).toHaveLength(1);
    await emit({ type: "close" });
    expect(send).toHaveBeenCalledWith({ type: "permit-close" });
    result.unmount();
    expect(events.size).toBe(0);
  });
  it("keeps a 400px float out of mobile navigation and exposes keyboard-accessible controls", async () => {
    vi.stubGlobal("innerWidth", 400);
    vi.stubGlobal("innerHeight", 700);
    const { send } = await mount("float");
    expect(document.querySelector('.app[data-floating="compact"][data-compact="false"]')).toBeTruthy();
    expect(document.querySelector(".mob-bottom-nav,.rail,.hd-left")).toBeNull();
    expect(screen.getByRole("button", { name: /Move Back to Workbench|移回工作台/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Always on Top|窗口置顶/ }));
    fireEvent.click(screen.getByRole("button", { name: /Compact Mode|紧凑模式/ }));
    expect(send).toHaveBeenCalledWith({ type: "configure", pinned: true });
    expect(send).toHaveBeenCalledWith({ type: "configure", compact: false });
  });
  it("leaves the browser shortcut available without a desktop adapter", async () => {
    await mount("web");
    expect(pressNewWindowShortcut()).toBe(true);
    expect(document.querySelector(".float-header")).toBeNull();
  });
});
