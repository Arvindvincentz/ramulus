import { CommandOutcomeUnknownError, createHostStore, type HostClient } from "@ramulus/client";
import type { Receipt } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PairRoute, pairCodeFromLocation, reconnectPairedHost } from "./connection.tsx";
import { createFixtureClient } from "./fixtures/index.ts";
import { I18nProvider } from "./i18n.tsx";
import { webPlatform } from "./platform.ts";
import { chooseDestinationMenuItem, selectWorktrees } from "./shell/navigation.test-support.ts";
import { formatChordText } from "./state/shortcuts.ts";
import { preloadSettings, Workbench } from "./Workbench.tsx";

beforeAll(() => preloadSettings(), 30_000);

afterEach(() => cleanup());

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("ignores a malformed pairing fragment", () => {
  expect(pairCodeFromLocation({ pathname: "/pair", hash: "#%ZZ" })).toBeNull();
});

it("exchanges a one-time pairing code once under StrictMode", async () => {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const pair = vi.fn(async () => {});
  const onDone = vi.fn();
  const client = { ...fixture, pair };
  render(
    <StrictMode>
      <I18nProvider i18n={createI18n()}>
        <PairRoute client={client} code="one-time-code" onDone={onDone} />
      </I18nProvider>
    </StrictMode>,
  );
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(pair).toHaveBeenCalledExactlyOnceWith("one-time-code");
  fixture.dispose();
});

it("offers manual pairing fallback button when PairRoute fails to exchange a code", async () => {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const onFallbackManual = vi.fn();
  const client = {
    ...fixture,
    pair: vi.fn(async () => {
      throw new Error("expired code");
    }),
  };
  render(
    <I18nProvider i18n={createI18n("zh-CN")}>
      <PairRoute client={client} code="bad-code-1234" onDone={vi.fn()} onFallbackManual={onFallbackManual} />
    </I18nProvider>,
  );
  const manualBtn = await screen.findByRole("button", { name: "改用配对码手动连接" });
  fireEvent.click(manualBtn);
  expect(onFallbackManual).toHaveBeenCalledOnce();
  fixture.dispose();
});

it("starts a deferred first observation after pairing without rechecking it", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client);
  const start = vi.spyOn(store, "start").mockImplementation(() => {});
  const recheck = vi.spyOn(store, "recheck").mockResolvedValue(undefined);
  await reconnectPairedHost(store);
  expect(start).toHaveBeenCalledOnce();
  expect(recheck).not.toHaveBeenCalled();
  store.dispose?.();
  client.dispose();
});

it("restarts a stopped unauthorized Host observation after pairing", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client);
  vi.spyOn(store, "getState").mockReturnValue({ ...store.getState(), connection: "unauthorized" });
  const stop = vi.spyOn(store, "stop").mockImplementation(() => {});
  const start = vi.spyOn(store, "start").mockImplementation(() => {});
  const recheck = vi.spyOn(store, "recheck").mockResolvedValue(undefined);
  await reconnectPairedHost(store);
  expect(stop).toHaveBeenCalledBefore(start);
  expect(start).toHaveBeenCalledBefore(recheck);
  vi.restoreAllMocks();
  client.dispose();
});

describe("<Workbench> with the fixture client", () => {
  it("keeps the shell in the viewport while the Nightly setup dialog module loads", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      const { container } = render(
        <Workbench
          store={store}
          platform={{ ...webPlatform(), distribution: "nightly" }}
          storageKey={null}
          manageStore={false}
        />,
      );
      expect(container.querySelector(".app")).toBeTruthy();
      expect(container.querySelector(".surface-pending ~ .app")).toBeNull();
    } finally {
      cleanup();
      store.dispose?.();
      client.dispose();
    }
  });

  it("keeps motion active across a long blur and resumes on visibility without focus", () => {
    vi.useFakeTimers();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const root = document.documentElement.dataset;
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} manageStore={false} />);
      fireEvent(window, new Event("blur"));
      act(() => vi.advanceTimersByTime(30_000));
      expect(root.windowInactive).toBeUndefined();
      expect(root.pageHidden).toBeUndefined();

      hidden.mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      expect(root.pageHidden).toBe("true");
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      expect(root.pageHidden).toBeUndefined();
      expect(root.windowInactive).toBeUndefined();
    } finally {
      cleanup();
      hidden.mockRestore();
      focused.mockRestore();
      store.dispose?.();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("opens PWA installation on first launch and waits for a click before requesting the browser prompt", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const prompt = vi.fn(async () => {});
    const connectToWebApp = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
    const platform = {
      ...webPlatform(),
      webApp: { getState: () => "ready" as const, subscribe: () => () => {}, prompt, connectToWebApp },
    };
    const win = window as Window & { __ramulusPendingLaunchIntent?: { shortcut: string } };
    win.__ramulusPendingLaunchIntent = { shortcut: "install" };
    try {
      render(<Workbench store={store} platform={platform} storageKey={null} autoOnboard />);
      const row = await waitFor(
        () => {
          const target = document.querySelector<HTMLElement>('[role="dialog"] [data-setting="webApp.install"]');
          expect(target).toBeTruthy();
          return target as HTMLElement;
        },
        { timeout: 10_000 },
      );
      const install = within(row).getByRole("button", { name: "安装" });
      expect(win.__ramulusPendingLaunchIntent).toBeUndefined();
      expect(prompt).not.toHaveBeenCalled();
      fireEvent.click(install);
      expect(prompt).toHaveBeenCalledOnce();
      const t = createI18n("zh-CN").t;
      const connect = document.querySelector<HTMLButtonElement>('[data-act="connect-web-app"]')!;
      expect(connectToWebApp).not.toHaveBeenCalled();
      fireEvent.click(connect);
      const cancel = await screen.findByRole("button", { name: t("common.cancel") });
      expect(screen.getByText(t("webApp.connectReview"))).toBeTruthy();
      fireEvent.click(cancel);
      await waitFor(() => expect(connect.disabled).toBe(false));
      expect(connectToWebApp).not.toHaveBeenCalled();
      for (const count of [1, 2]) {
        fireEvent.click(connect);
        fireEvent.click(await screen.findByRole("button", { name: t("webApp.connectContinue") }));
        await waitFor(() => expect(connectToWebApp).toHaveBeenCalledTimes(count));
        if (count === 1) {
          expect(await screen.findByText(t("webApp.connectError"))).toBeTruthy();
          expect(connect.textContent).toContain(t("common.retry"));
        }
      }
      await waitFor(() => expect(screen.queryByText(t("webApp.connectError"))).toBeNull());
    } finally {
      delete win.__ramulusPendingLaunchIntent;
      store.stop();
      client.dispose();
    }
  });

  it("opens Ramulus Workspace History instantly from the New Agent draft and switches cleanly into Local Session Import with receipt recovery", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const command = vi.fn(fixture.command);
    const listNativeSpy = vi.spyOn(fixture, "listNativeSessions");
    let importReceipt: Receipt | null = null;
    const getReceipt = vi.fn(async (commandId: string) =>
      importReceipt?.commandId === commandId ? importReceipt : null,
    );
    const store = createHostStore({
      ...fixture,
      listNativeSessions: listNativeSpy,
      getReceipt,
      async command(type, input, commandId) {
        const receipt = await command(type, input, commandId);
        if (type === "agent.importNativeSession" && commandId) {
          importReceipt = receipt;
          throw new CommandOutcomeUnknownError(commandId, new Error("response dropped"));
        }
        return receipt;
      },
    });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    await selectWorktrees();
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByRole("button", { name: `新建 Agent ${formatChordText("⌘T")}` }));
      fireEvent.click(await screen.findByRole("button", { name: "历史对话" }));

      // Opens fast Ramulus Workspace History dialog without spawning external CLI native-session discovery!
      const historyDialog = within(await screen.findByRole("dialog", { name: "历史对话" }));
      expect(await historyDialog.findByRole("button", { name: /在历史页查看/ })).toBeTruthy();
      await waitFor(() => expect(historyDialog.getAllByRole("listitem").length).toBeGreaterThan(0));
      expect(listNativeSpy).not.toHaveBeenCalled();

      // Clicking "导入本地会话" switches cleanly into the Local Session Importer dialog with durable receipt recovery.
      fireEvent.click(historyDialog.getByRole("button", { name: "导入本地会话" }));
      const importDialog = within(await screen.findByRole("dialog", { name: "导入本地会话" }));
      fireEvent.click(await importDialog.findByRole("radio", { name: /CLI 排查 SQLite WAL/ }));
      fireEvent.click(importDialog.getByRole("button", { name: "导入并继续" }));
      const recover = await importDialog.findByRole<HTMLButtonElement>("button", { name: "检查导入结果" });
      await waitFor(() => expect(recover.disabled).toBe(false));
      fireEvent.click(recover);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "导入本地会话" })).toBeNull());
      const imports = command.mock.calls.filter(([type]) => type === "agent.importNativeSession");
      expect(imports).toHaveLength(1);
      expect(imports[0]?.[1]).toMatchObject({ workspaceId: "w-main", nativeRef: { nativeId: "claude-cli-91a4" } });
      expect(getReceipt.mock.calls[0]?.[0]).toBe(imports[0]?.[2]);
      expect(await screen.findByRole("tab", { name: /CLI 排查 SQLite WAL/, selected: true })).toBeTruthy();
      expect(screen.getByRole("tab", { name: /新建 Agent/ })).toBeTruthy();
    } finally {
      store.stop();
      fixture.dispose();
    }
  });

  it("keeps the first prompt visible from submit through the delayed conversation projection", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const command = deferred();
    const projection = deferred();
    const row = deferred();
    const submitted = deferred<string>();
    const client: HostClient = {
      ...fixture,
      async command(type, input, id) {
        if (type === "agent.create") await command.promise;
        const receipt = await fixture.command(type, input, id);
        if (type === "agent.create" && receipt.result?.agentId) submitted.resolve(receipt.result.agentId);
        return receipt;
      },
      async *observe(...args) {
        for await (const event of fixture.observe(...args)) {
          if (event.type === "agent.upserted") await row.promise;
          yield event;
        }
      },
      async conversation(...args) {
        await projection.promise;
        return fixture.conversation(...args);
      },
    };
    const store = createHostStore(client);
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    const text = "Keep this first message visible";
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByRole("button", { name: `开始新对话 ${formatChordText("⌘T")}` }));
      fireEvent(
        await screen.findByRole("textbox", { name: "消息输入" }),
        new CustomEvent("ramulus:set-value", { detail: text }),
      );
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      expect(container.querySelector('.conv .col .m.user[data-optimistic="true"]')?.textContent).toContain(text);
      expect(container.querySelectorAll(".conv .live")).toHaveLength(1);

      const draft = container.querySelector<HTMLElement>(".conv .composer-editor")!;
      act(() => draft.focus());
      command.resolve();
      const agentId = await act(async () => submitted.promise);
      expect(container.querySelector(".conv .composer-editor")).toBe(draft);
      row.resolve();
      const panel = `[data-tab-panel="agent:${agentId}"]`;
      await waitFor(() => expect(container.querySelector(`${panel} .m.user`)?.textContent).toContain(text));
      const bubble = container.querySelector(`${panel} .m.user`);
      expect(bubble?.getAttribute("data-optimistic")).toBe("true");
      await waitFor(() => expect(document.activeElement).toBe(container.querySelector(`${panel} .composer-editor`)));

      projection.resolve();
      await waitFor(() => expect(bubble?.hasAttribute("data-optimistic")).toBe(false));
      expect(container.querySelector(`${panel} .m.user`)).toBe(bubble);
      expect(bubble?.closest(".scroll")?.hasAttribute("data-align-tail")).toBe(false);
      expect(container.querySelectorAll(`${panel} .m.user`)).toHaveLength(1);
    } finally {
      command.resolve();
      row.resolve();
      projection.resolve();
      store.stop();
      fixture.dispose();
    }
  });

  it("recovers the original draft command after remount and keeps edits made while waiting", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const submissions: { id: string; input: object }[] = [];
    let accepted: Receipt | null = null;
    const release = deferred();
    const lookup = vi.fn(async (id: string) => {
      if (!accepted || accepted.commandId !== id) return null;
      await release.promise;
      return accepted;
    });
    const client: HostClient = {
      ...fixture,
      getReceipt: lookup,
      async command(type, input, id) {
        const receipt = await fixture.command(type, input, id);
        if (type === "agent.create" && id) {
          submissions.push({ id, input });
          accepted = receipt;
          throw new CommandOutcomeUnknownError(id, new Error("response dropped"));
        }
        return receipt;
      },
    };
    const storageKey = "ramulus.test.recover-draft";
    const mount = () => {
      const store = createHostStore(client);
      return { store, ...render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} />) };
    };
    try {
      const first = mount();
      await waitFor(() => expect(first.store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByRole("button", { name: `开始新对话 ${formatChordText("⌘T")}` }));
      const input = await screen.findByRole("textbox", { name: "消息输入" });
      fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "Original first send" }));
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
      window.dispatchEvent(new Event("pagehide"));
      first.unmount();
      first.store.stop();

      const second = mount();
      await waitFor(() => expect(second.store.getState().connection).toBe("live"));
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
      expect(screen.getByText("正在确认是否已发送")).toBeTruthy();
      fireEvent(
        screen.getByRole("textbox", { name: "消息输入" }),
        new CustomEvent("ramulus:set-value", { detail: "Next local draft" }),
      );
      await act(async () => release.resolve());
      await waitFor(() => expect(screen.queryByText("正在确认是否已发送")).toBeNull());
      expect(submissions).toHaveLength(1);
      expect(lookup.mock.calls.map(([id]) => id)).toEqual([submissions[0]?.id, submissions[0]?.id]);
      expect(screen.getByRole("textbox", { name: "消息输入" }).textContent).toBe("Next local draft");
    } finally {
      cleanup();
      localStorage.removeItem(storageKey);
      localStorage.removeItem(`${storageKey}.drafts`);
      fixture.dispose();
    }
  });

  it("keeps the follow-up bubble mounted when running state and the turn arrive before the input", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const text = "Keep this follow-up visible";
    const allowInput = deferred();
    const observedTurn = deferred();
    const allowReceipt = deferred();
    const client: HostClient = {
      ...fixture,
      async command(type, input, id) {
        const receipt = await fixture.command(type, input, id);
        if (type === "agent.send") await allowReceipt.promise;
        return receipt;
      },
      async *observe(...args) {
        for await (const event of fixture.observe(...args)) {
          if (event.type === "item.upserted" && event.item.kind === "user_message" && event.item.text === text) {
            observedTurn.resolve();
            await allowInput.promise;
          }
          yield event;
        }
      },
    };
    const store = createHostStore(client);
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    try {
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台 · 另一版/ }));
      await waitFor(() => expect(store.getState().conversations["a-fork"]?.status).toBe("ready"));
      fireEvent(
        await screen.findByRole("textbox", { name: "消息输入" }),
        new CustomEvent("ramulus:set-value", { detail: text }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "发送" }));
      const panel = container.querySelector('[data-tab-panel="agent:a-fork"]');
      const bubble = panel?.querySelector('.m.user[data-optimistic="true"]');
      expect(bubble?.textContent).toContain(text);
      await act(async () => observedTurn.promise);
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-fork")?.state).toBe("running"));
      expect(panel?.querySelector('.m.user[data-optimistic="true"]')).toBe(bubble);
      expect(panel?.querySelectorAll(".live")).toHaveLength(1);

      allowInput.resolve();
      await waitFor(() => expect(bubble?.hasAttribute("data-optimistic")).toBe(false));
      allowReceipt.resolve();
      expect([...panel!.querySelectorAll(".m.user")].find((row) => row.textContent?.includes(text))).toBe(bubble);
    } finally {
      allowInput.resolve();
      allowReceipt.resolve();
      store.stop();
      fixture.dispose();
    }
  });

  it.each(["local", "remote", "restored"])("leaves sibling messages in the thread after a %s skip", async (source) => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const receipt = deferred<Receipt>();
    const answer = vi.fn((_input: unknown) => receipt.promise);
    const skip = {
      agentId: "a-wiki",
      requestId: "req-wiki-legacy",
      answer: { kind: "question" as const, answers: null },
    };
    const store = createHostStore({
      ...fixture,
      async *observe(...args) {
        for await (const event of fixture.observe(...args)) {
          if (
            event.type === "item.upserted" &&
            event.item.kind === "question" &&
            event.item.requestId === skip.requestId
          ) {
            yield { ...event, item: { ...event.item, mode: "message" as const } };
          } else yield event;
        }
      },
      async conversation(agentId, options) {
        const conv = await fixture.conversation(agentId, options);
        const first = conv.items.find((it) => it.kind === "question" && it.status === "pending");
        if (first?.kind !== "question") return conv;
        first.mode = "message";
        for (const prompt of ["Second?", "Third?"]) {
          conv.items.push({
            ...first,
            id: prompt,
            requestId: prompt,
            order: conv.items.length + 1,
            questions: [{ ...first.questions[0]!, prompt }],
          });
        }
        if (source === "restored") {
          first.status = "cancelled";
          first.skipped = true;
        }
        return conv;
      },
      command(type, input, id) {
        return type === "agent.answer" ? answer(input) : fixture.command(type, input, id);
      },
    });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
      if (source !== "restored") {
        await screen.findByRole("button", { name: "收起问题卡" });
        if (source === "remote") {
          // Only the Host event reaches this window. It has no local disclosure or pending submission.
          await act(async () => {
            await fixture.command("agent.answer", skip, "skip-on-another-device");
          });
        } else {
          fireEvent.click(document.querySelector(".qdock-close")!);
          expect(answer).toHaveBeenCalledExactlyOnceWith(skip);
        }
      }
      const third = await screen.findByRole("button", { name: "Third?" });
      expect(document.querySelector(".qdock")).toBeNull();
      expect(document.querySelectorAll(".q-placeholder")).toHaveLength(2);
      fireEvent.click(third);
      // A late receipt for the first request must not take focus from the selected one.
      await act(async () => {
        receipt.resolve({ commandId: "skip-first", status: "accepted", at: Date.now(), error: null, result: null });
      });
      expect(document.querySelector(".qdock-prompt")?.textContent).toBe("Third?");
      fireEvent.change(document.querySelector(".qdock-other-input")!, { target: { value: "Keep my draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Second?" }));
      expect(document.querySelector(".qdock-prompt")?.textContent).toBe("Second?");
      fireEvent.click(screen.getByRole("button", { name: "Third?" }));
      expect(screen.getByDisplayValue("Keep my draft")).toBeTruthy();
      expect(answer).toHaveBeenCalledTimes(source === "local" ? 1 : 0);
    } finally {
      store.stop();
      fixture.dispose();
    }
  });

  it("quietly dismisses a collapsed question when another client already handled it", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const reply = deferred<Receipt>();
    const store = createHostStore({
      ...fixture,
      command(type, input, id) {
        if (type === "agent.answer") return reply.promise;
        return fixture.command(type, input, id);
      },
    });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
      fireEvent.click(await screen.findByRole("button", { name: "收起问题卡" }));
      fireEvent.click(within(document.querySelector<HTMLElement>(".qdock")!).getByRole("button", { name: "取消" }));
      expect(document.querySelector(".qdock")).toBeNull();
      const message = "This request has already been handled or closed";
      await act(async () => {
        reply.resolve({
          commandId: "closed-question",
          status: "rejected",
          error: { code: "request_closed", message },
          at: Date.now(),
          result: null,
        });
      });
      expect(document.querySelector(".qdock")).toBeNull();
      expect(screen.queryByText(message)).toBeNull();
    } finally {
      store.stop();
      fixture.dispose();
    }
  });

  it("renders the shell, the project tree and a conversation from the fixture", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    // Header navigation, synthetic badge and the Workbench tree
    expect(screen.getByRole("button", { name: "伙伴" })).toBeTruthy();
    expect(screen.getByText("合成数据")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("主检出").length).toBeGreaterThan(0));
    const row = await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });
    await act(async () => {
      fireEvent.click(row);
    });
    // the conversation loads: a pending risk-tiered approval with the Agent's own options and the question dock
    await waitFor(() => expect(screen.getAllByRole("button", { name: "允许一次" }).length).toBeGreaterThan(0));
    expect(document.querySelector(".approval-risk-badge")).toBeTruthy();
    expect(document.querySelector(".qdock")).toBeTruthy();
    const activePanel = document.querySelector('[data-tab-panel="agent:a-wiki"]');
    expect(activePanel).toBeTruthy();
    expect(activePanel?.querySelectorAll(".qdock-prompt")).toHaveLength(1);
    expect(activePanel?.querySelector(".q-placeholder")).toBeNull();
    expect(activePanel?.querySelector('.live[data-kind="question"] .live-detail')).toBeNull();
    expect(within(activePanel as HTMLElement).getAllByText(/有 3 条引用指向已删除的/)).toHaveLength(1);
    // Codex can be steered: while running the send key action follows the preference (default 跟随)
    expect(activePanel?.querySelector(".stopb")).toBeTruthy();
    store.stop();
    client.dispose();
  });

  it("shows the pairing screen when the Host rejects the browser", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const denied = {
      ...client,
      snapshot: async () => {
        const { HostRequestError } = await import("@ramulus/client");
        throw new HostRequestError(401, "unauthorized", "需要配对");
      },
    };
    const store = createHostStore(denied, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    await waitFor(() => expect(store.getState().connection).toBe("unauthorized"));
    // The pairing screen loads lazily after the connection changes.
    await screen.findByRole("heading", { name: "连接这台 Host" }, { timeout: 10_000 });
    expect(screen.getByText("ramulus host pair")).toBeTruthy();
    store.stop();
    client.dispose();
  });

  it("closes Settings when navigating via the left rail or back button in dock and sheet layouts", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const prevWidth = window.innerWidth;
    const prevHeight = window.innerHeight;
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
      window.dispatchEvent(new Event("resize"));
    };
    const openSettings = async () => {
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /设置/ }));
      expect(await screen.findByRole("dialog", { name: "设置" })).toBeTruthy();
    };
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.leftSeat).toBe("dock");

      chooseDestinationMenuItem("显示左侧导航栏");

      // Docked layout: clicking another rail destination closes Settings and switches destination
      await openSettings();
      const historyButton = screen.getByRole("button", { name: "历史" });
      historyButton.focus();
      fireEvent.click(historyButton);
      expect(app?.dataset.settings).toBeUndefined();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
      expect(historyButton.getAttribute("aria-current")).toBe("page");
      expect(document.activeElement).toBe(historyButton);

      // Docked layout: clicking the current destination on the rail also closes Settings
      await openSettings();
      historyButton.focus();
      fireEvent.click(historyButton);
      expect(app?.dataset.settings).toBeUndefined();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
      expect(historyButton.getAttribute("aria-current")).toBe("page");

      // Back button in the header also closes Settings while navigating history
      await openSettings();
      fireEvent.click(screen.getByRole("button", { name: "后退" }));
      expect(app?.dataset.settings).toBeUndefined();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
      expect(screen.getByRole("button", { name: "工作台" }).getAttribute("aria-current")).toBe("page");

      // Sheet layout (tablet width): clicking the rail from Settings navigates directly instead of opening a sheet over Settings
      await act(async () => {
        setViewport(820, 1180);
      });
      expect(app?.dataset.leftSeat).toBe("sheet");
      expect(app?.dataset.compact).toBe("false");
      await openSettings();
      fireEvent.click(screen.getByRole("button", { name: "计划" }));
      expect(app?.dataset.settings).toBeUndefined();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
      expect(app?.dataset.sheet).toBe("off");
      expect(screen.getByRole("button", { name: "计划" }).getAttribute("aria-current")).toBe("page");
    } finally {
      setViewport(prevWidth, prevHeight);
      store.stop();
      client.dispose();
    }
  });
});
