import type { ItemOf } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { QuestionDock, type QuestionDockProps, QuestionQueue } from "./QuestionDock.tsx";

function ShellHarness({ children, locale = "zh-CN" }: { children: React.ReactNode; locale?: "zh-CN" | "en" }) {
  const i18n = createI18n(locale);
  const ui = createUiStore(null);
  const api = { ui } as unknown as ShellApi;
  return (
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <ShellContext.Provider value={api}>{children}</ShellContext.Provider>
      </UiContext.Provider>
    </I18nProvider>
  );
}

function makeQuestionItem(questions: ItemOf<"question">["questions"], requestId = "req-1"): ItemOf<"question"> {
  return {
    id: `item-${requestId}`,
    agentId: "a-test",
    turnId: "t-1",
    order: 1,
    createdAt: Date.now(),
    kind: "question",
    requestId,
    questions,
    status: "pending",
    answers: null,
  };
}

function renderDock(
  props: Partial<QuestionDockProps> & { item: ItemOf<"question"> },
  locale: "zh-CN" | "en" = "zh-CN",
) {
  const onAnswer = props.onAnswer ?? vi.fn(async () => null);
  const res = render(
    <ShellHarness locale={locale}>
      <QuestionDock target="a-test" onAnswer={onAnswer} {...props} />
    </ShellHarness>,
  );
  return { ...res, onAnswer };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("QuestionDock", () => {
  const choice = {
    id: "target",
    header: null,
    prompt: "Where?",
    multiSelect: false,
    allowOther: true,
    required: true,
    options: [
      { label: "Staging", description: null },
      { label: "Local", description: null },
    ],
  };
  const input = { ...choice, id: "notes", prompt: "Notes?", options: [] };

  it("distinguishes collapse from an explicit skip and never sends a preselected option", async () => {
    const item = makeQuestionItem([choice]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    expect(screen.getByRole("radio", { name: /Staging/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse question" }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Show question/ }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(item, null);
  });

  it("shows one short skip label and keeps individual skips scoped to their prompt", async () => {
    const item = makeQuestionItem([choice, input]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const { container, onAnswer } = renderDock({ item });
    expect(screen.getAllByText("跳过")).toHaveLength(1);
    expect(screen.queryByText("跳过此题")).toBeNull();
    expect(screen.queryByText("全部跳过")).toBeNull();
    const skipGroup = screen.getByRole("button", { name: "跳过" });
    expect(skipGroup.getAttribute("aria-description")).toBe("全部跳过");
    const where = screen.getByRole("button", { name: "跳过此题", description: "Where?" });
    expect(where.textContent).toBe("");
    fireEvent.click(where);
    expect(screen.getByRole("button", { name: "恢复", description: "Where?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起问题卡" }));
    fireEvent.click(screen.getByRole("button", { name: /Notes\?.*展开回答/ }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Notes?" }));
    expect(container.querySelector('[data-qdock-focus="true"]')).toBe(screen.getByRole("textbox", { name: "Notes?" }));
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "跳过" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, null);
  });

  it("keeps a short stand-alone prompt in the header and one actionable skip", () => {
    const item = makeQuestionItem([input]);
    item.skipPolicy = "request";
    const { container } = renderDock({ item });
    expect(screen.getAllByText("Notes?")).toHaveLength(1);
    expect(container.querySelector(".qdock-top .qdock-prompt")?.textContent).toBe("Notes?");
    expect(screen.getAllByText("跳过")).toHaveLength(1);
    expect(screen.queryByText("Agent 的问题")).toBeNull();
    expect(screen.getByRole("button", { name: "收起问题卡" })).toBeTruthy();
  });

  it("keeps the active step and queue count distinct without repeating the question count", () => {
    const item = makeQuestionItem([choice, input]);
    item.skipPolicy = "individual";
    const { container } = renderDock({ item, queueCount: 3 });
    const top = container.querySelector(".qdock-top")!;
    expect(top.textContent).toContain("1 / 2");
    expect(top.textContent).toContain("+2 待回答");
    expect(top.querySelector(".qdock-eyebrow")).toBeNull();
    expect(screen.getAllByText("跳过")).toHaveLength(1);
  });

  it("allows skipping and restoring individual drafts, and sends only explicit answers on Ctrl+Enter", async () => {
    const item = makeQuestionItem([choice, input]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    const skipNotes = () => screen.getByRole("button", { name: "Skip this question", description: "Notes?" });
    const notes = () => screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement;
    fireEvent.change(notes(), { target: { value: "Keep this draft" } });
    fireEvent.click(skipNotes());
    expect(screen.queryByRole("textbox", { name: "Notes?" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo skip" }));
    expect(notes().value).toBe("Keep this draft");
    fireEvent.click(screen.getByRole("button", { name: "Skip this question", description: "Where?" }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(notes(), { key: "Enter", ctrlKey: true }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(item, { target: [], notes: ["Keep this draft"] });
  });

  it("advances past a skipped step, guards keyboard selection, and never submits before confirmation", async () => {
    const item = makeQuestionItem([choice, input]);
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("button", { name: "Skip this question" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Notes?" }));
    fireEvent.click(screen.getByRole("button", { name: /Where\?.*Skipped/ }));
    const undo = screen.getByRole("button", { name: "Undo skip" });
    fireEvent.keyDown(undo, { key: "1" });
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.keyDown(undo, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Skip this question" }));
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
    expect(onAnswer).toHaveBeenCalledWith(item, null);
  });

  it("keeps all-optional skipped prompts submittable and does not send hidden drafts", async () => {
    const item = makeQuestionItem([
      { ...input, required: false },
      { ...input, id: "extra", prompt: "Extra?", required: false },
    ]);
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item });
    fireEvent.change(screen.getByRole("textbox", { name: "Notes?" }), { target: { value: "omitted" } });
    for (const button of screen.getAllByRole("button", { name: "跳过此题" })) fireEvent.click(button);
    const skipAll = screen.getByRole("button", { name: "跳过" });
    expect(skipAll.getAttribute("aria-description")).toBe("全部跳过");
    expect(screen.queryByText("已跳过")).toBeNull();
    await act(async () => fireEvent.click(skipAll));
    expect(onAnswer).toHaveBeenCalledWith(item, null);
  });

  it("only offers whole-request skip on forms, disables duplicate sends and recovers on failure", async () => {
    const item = makeQuestionItem([input, { ...input, id: "extra", prompt: "Extra?" }]);
    item.skipPolicy = "request";
    let reject!: (err: Error) => void;
    const onAnswer = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue(null);
    renderDock({ item, onAnswer }, "en");
    const notes = screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement;
    fireEvent.change(notes, { target: { value: "private draft" } });
    expect(screen.queryByRole("button", { name: "Skip this question" })).toBeNull();
    const skip = screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement;
    expect(skip.getAttribute("aria-description")).toBe("Skip all");
    fireEvent.click(skip);
    fireEvent.click(skip);
    expect(skip.disabled).toBe(true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(item, null);
    await act(async () => reject(new Error("Unavailable")));
    expect(notes.value).toBe("private draft");
    expect(skip.disabled).toBe(false);
    await act(async () => fireEvent.click(skip));
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("disables skipping as soon as the browser goes offline, before the Host connection changes", () => {
    const item = makeQuestionItem([choice, input]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const initial = Object.getOwnPropertyDescriptor(navigator, "onLine");
    const network = (online: boolean) =>
      act(() => {
        Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
        window.dispatchEvent(new Event(online ? "online" : "offline"));
      });
    try {
      network(true);
      const { onAnswer } = renderDock({ item }, "en");
      const skip = screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement;
      const send = screen.getByRole("button", { name: /Send/ }) as HTMLButtonElement;
      const field = screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement;
      fireEvent.change(field, { target: { value: "Draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Skip this question", description: "Where?" }));
      network(false);
      expect(skip.disabled && send.disabled).toBe(true);
      fireEvent.click(skip);
      network(true);
      expect(skip.disabled || send.disabled).toBe(false);
      expect(field.value).toBe("Draft");
      expect(screen.getByRole("button", { name: "Undo skip" })).toBeTruthy();
      expect(onAnswer).not.toHaveBeenCalled();
    } finally {
      if (initial) Object.defineProperty(navigator, "onLine", initial);
      else Reflect.deleteProperty(navigator, "onLine");
      act(() => {
        window.dispatchEvent(new Event(navigator.onLine === false ? "offline" : "online"));
      });
    }
  });

  it("never offers an unsupported skip or skips an offline or already sending request", () => {
    const item = makeQuestionItem([input]);
    const onAnswer = vi.fn(async () => null);
    const dock = (next: typeof item, enabled: boolean) => (
      <ShellHarness locale="en">
        <QuestionDock item={next} onAnswer={onAnswer} canAnswer={enabled} />
      </ShellHarness>
    );
    const view = render(dock(item, true));
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
    for (const live of [false, true]) {
      view.rerender(dock({ ...item, skipPolicy: "request", replyPending: live }, live));
      const skip = screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement;
      expect(skip.disabled).toBe(true);
      fireEvent.click(skip);
    }
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("keeps drafts separate during blocking prompts and reconnects without submitting them", () => {
    const field = { id: "q1", header: null, prompt: "Which name?", multiSelect: false, allowOther: true, options: [] };
    const item = makeQuestionItem([field], "message");
    item.mode = "message";
    const block = makeQuestionItem([{ ...field, prompt: "Which folder?" }], "rpc");
    const onAnswer = vi.fn(async () => null);
    const queue = (items: ItemOf<"question">[], live = true) => (
      <ShellHarness locale="en">
        <QuestionQueue target="a-test" items={items} onAnswer={onAnswer} canAnswer={live} />
      </ShellHarness>
    );
    const view = render(queue([item]));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Aurora" } });
    view.rerender(queue([block, item]));
    expect(screen.queryByText("Which name?")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "reports" } });
    view.rerender(queue([item], false));
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
    view.rerender(queue([item]));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Aurora");
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("lets a user review or replace a message suggestion and never sends a preselection implicitly", async () => {
    const item = makeQuestionItem([
      {
        id: "q1",
        header: null,
        prompt: "Choose a color",
        multiSelect: false,
        allowOther: true,
        options: [
          { label: "Blue", description: null },
          { label: "Red", description: null },
        ],
      },
    ]);
    item.mode = "message";
    const { onAnswer } = renderDock({ item }, "en");
    expect(screen.getByRole("radio", { name: /Blue/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: /Red/ }));
    expect(screen.getByRole("radio", { name: /Red/ }).getAttribute("aria-checked")).toBe("true");
    const other = screen.getByRole("textbox");
    fireEvent.change(other, { target: { value: "Turquoise" } });
    expect(screen.getByRole("radio", { name: /Red/ }).getAttribute("aria-checked")).toBe("false");
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(other, { key: "Enter", ctrlKey: true });
    });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(item, { q1: ["Turquoise"] });
  });

  it("shows message questions together and requires a free-text answer before sending", async () => {
    const item = makeQuestionItem([
      {
        id: "q1",
        header: null,
        prompt: "Target?",
        multiSelect: false,
        allowOther: true,
        options: [
          { label: "Staging", description: null },
          { label: "Dev", description: null },
        ],
      },
      { id: "q2", header: null, prompt: "Name?", multiSelect: false, allowOther: true, options: [] },
    ]);
    item.mode = "message";
    const { onAnswer } = renderDock({ item }, "en");
    const button = screen.getByRole("button", { name: /Send/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /1 left/ }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name?" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name?" }), { target: { value: "Robin" } });
    expect(button.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(onAnswer).toHaveBeenCalledWith(item, { q1: ["Staging"], q2: ["Robin"] });
  });

  it("does not treat a lone message suggestion as an answer", () => {
    const item = makeQuestionItem([
      {
        id: "q1",
        header: null,
        prompt: "Release name?",
        multiSelect: false,
        allowOther: true,
        options: [{ label: "Enter a name", description: null }],
      },
    ]);
    item.mode = "message";
    renderDock({ item }, "en");
    expect(screen.getByRole("radio").getAttribute("aria-checked")).toBe("false");
    expect((screen.getByRole("button", { name: /Send/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders option descriptions visibly, extracts (Recommended) badge, and submits exact wire label", async () => {
    const onAnswer = vi.fn(async () => null);
    const item = makeQuestionItem([
      {
        id: "strategy",
        header: "清理策略",
        prompt: "StrictMode 下的重复订阅要怎么处理？",
        options: [
          { label: "(Recommended) 改用 useSyncExternalStore", description: "由 React 管理订阅生命周期" },
          { label: "在清理函数中退订", description: "保持现有结构" },
        ],
        multiSelect: false,
        allowOther: true,
      },
    ]);

    renderDock({ item, onAnswer });

    // Eyebrow shows header separately; option description and Recommended badge are visible.
    expect(screen.getByText("清理策略")).toBeTruthy();
    expect(screen.getByText("由 React 管理订阅生命周期")).toBeTruthy();
    expect(screen.getByText("推荐")).toBeTruthy();
    expect(screen.getByText("改用 useSyncExternalStore")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /改用 useSyncExternalStore/ }));
    });
    // Wire value stays exact original option.label!
    expect(onAnswer).toHaveBeenCalledWith(item, {
      strategy: ["(Recommended) 改用 useSyncExternalStore"],
    });
  });

  it("hoists shared headers once, auto-advances stepped flow, respects optional fields, and avoids single-select double answers", async () => {
    vi.useFakeTimers();
    const onAnswer = vi.fn(async () => null);
    const item = makeQuestionItem([
      {
        id: "q0",
        header: "Antigravity",
        prompt: "记忆作用域偏好?",
        options: [
          { label: "按工作区记住", description: "各仓库独立" },
          { label: "全局共享", description: "跨项目复用" },
        ],
        multiSelect: false,
        allowOther: true,
        required: true,
      },
      {
        id: "q1",
        header: "Antigravity",
        prompt: "同步哪些配置?",
        options: [
          { label: "模型", description: null },
          { label: "思考档位", description: null },
        ],
        multiSelect: true,
        allowOther: true,
        required: true,
      },
      {
        id: "q2",
        header: "Antigravity",
        prompt: "其他补充说明?",
        options: [],
        multiSelect: false,
        allowOther: true,
        fieldKind: "text",
        required: false,
      },
    ]);

    renderDock({ item, onAnswer });

    // Shared header hoisted ONCE into eyebrow (not prefixed onto every prompt).
    expect(screen.getAllByText("Antigravity")).toHaveLength(1);
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(document.querySelector(".qdock-rail [aria-current=step]")).toBeTruthy();
    expect(document.querySelector('.qdock-mark .i[data-ic="comment"]')).not.toBeNull();

    const submitBtn = screen.getByRole("button", { name: /提交/ }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Step 1: click option -> selects and glides to step 2.
    fireEvent.click(screen.getByRole("radio", { name: /按工作区记住/ }));
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(screen.getByText("2 / 3")).toBeTruthy();
    expect(screen.getByText("同步哪些配置?")).toBeTruthy();

    // Jump back to Step 1 and type custom "Other" text -> must replace preset pick, never send both!
    fireEvent.click(screen.getByRole("button", { name: /第 1 题/ }));
    expect(screen.getByText("1 / 3")).toBeTruthy();
    const otherInput = screen.getByPlaceholderText("其他回答…");
    fireEvent.change(otherInput, { target: { value: "按项目分组记忆" } });

    // Go to Step 2 and pick one preset + custom text (multi-select composes both).
    fireEvent.click(screen.getByRole("button", { name: /第 2 题/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /模型/ }));
    fireEvent.change(screen.getByPlaceholderText("其他回答…"), { target: { value: "权限档位" } });

    // Step 3 is optional (required: false) -> Submit should ALREADY be enabled!
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(submitBtn);
    });
    expect(onAnswer).toHaveBeenCalledWith(item, {
      q0: ["按项目分组记忆"],
      q1: ["模型", "权限档位"],
    });
  });

  it("supports overview toggle, secret reveal toggle, url link banner, boolean localization, and collapse summary", async () => {
    const onAnswer = vi.fn(async () => null);
    const item = makeQuestionItem([
      {
        id: "confirmUrl",
        header: null,
        prompt: "Open browser to authorize?",
        options: [
          { label: "accept", description: "Done in browser" },
          { label: "decline", description: "Cancel" },
        ],
        multiSelect: false,
        allowOther: false,
        fieldKind: "url",
        url: "https://example.com/oauth",
        required: true,
      },
      {
        id: "dryRun",
        header: null,
        prompt: "Enable dry run?",
        options: [
          { label: "true", description: "Yes" },
          { label: "false", description: "No" },
        ],
        multiSelect: false,
        allowOther: false,
        fieldKind: "boolean",
        required: true,
      },
      {
        id: "token",
        header: null,
        prompt: "API token",
        options: [],
        multiSelect: false,
        allowOther: true,
        fieldKind: "secret",
        required: true,
      },
    ]);

    renderDock({ item, onAnswer }, "zh-CN");

    // URL banner renders clickable link + localized accept/decline labels.
    const link = screen.getByRole("link", { name: /https:\/\/example\.com\/oauth/ }) as HTMLAnchorElement;
    expect(link.href).toBe("https://example.com/oauth");
    expect(screen.getByRole("radio", { name: /已完成/ })).toBeTruthy();

    // Switch to overview mode to see all 3 questions at once.
    fireEvent.click(screen.getByRole("button", { name: /展开全部/ }));
    expect(screen.getByText("Enable dry run?")).toBeTruthy();
    expect(screen.getByText("API token")).toBeTruthy();

    // Secret field starts masked and toggles to text on reveal click.
    const secretInput = screen.getByLabelText("API token") as HTMLInputElement;
    expect(secretInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "显示内容" }));
    expect(secretInput.type).toBe("text");

    // Fill all 3 fields and submit.
    fireEvent.click(screen.getByRole("radio", { name: /已完成/ }));
    fireEvent.click(screen.getByRole("radio", { name: /^是$/ }));
    fireEvent.change(secretInput, { target: { value: "sk_live_123" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /提交/ }));
    });
    expect(onAnswer).toHaveBeenCalledWith(item, {
      confirmUrl: ["accept"],
      dryRun: ["true"],
      token: ["sk_live_123"],
    });
  });

  it("supports keyboard shortcuts (1-9, arrow step, Cmd/Ctrl+Enter) and preserves answered progress across collapse", async () => {
    const onAnswer = vi.fn(async () => null);
    const item = makeQuestionItem([
      {
        id: "q1",
        header: null,
        prompt: "First question?",
        options: [
          { label: "Alpha", description: null },
          { label: "Beta", description: null },
        ],
        multiSelect: false,
        allowOther: false,
        required: true,
      },
      {
        id: "q2",
        header: null,
        prompt: "Second question?",
        options: [
          { label: "Gamma", description: null },
          { label: "Delta", description: null },
        ],
        multiSelect: false,
        allowOther: false,
        required: true,
      },
    ]);

    const { container } = renderDock({ item, onAnswer }, "en");
    const dock = container.querySelector(".qdock") as HTMLElement;

    // Press "2" to pick Beta on Q1.
    fireEvent.keyDown(dock, { key: "2" });
    // Collapse and verify answered progress pill shows "1/2 answered".
    fireEvent.click(screen.getByRole("button", { name: "Collapse question" }));
    expect(screen.getByText("1/2 answered")).toBeTruthy();

    // Expand back, step with ArrowRight to Q2, press "1" to pick Gamma, submit with Ctrl+Enter.
    fireEvent.click(screen.getByRole("button", { name: /Show question/ }));
    const expanded = container.querySelector(".qdock") as HTMLElement;
    fireEvent.keyDown(expanded, { key: "ArrowRight" });
    expect(screen.getByText("Second question?")).toBeTruthy();
    fireEvent.keyDown(expanded, { key: "1" });
    await act(async () => {
      fireEvent.keyDown(expanded, { key: "Enter", ctrlKey: true });
    });
    expect(onAnswer).toHaveBeenCalledWith(item, {
      q1: ["Beta"],
      q2: ["Gamma"],
    });
  });

  it("avoids duplicating short step-rail topic headers in stepped mode while keeping them in overview mode", () => {
    const item = makeQuestionItem([
      {
        id: "q1",
        header: "清理策略",
        prompt: "StrictMode 下的重复订阅要怎么处理？",
        options: [{ label: "改用 useSyncExternalStore", description: null }],
        multiSelect: false,
        allowOther: false,
        required: true,
      },
      {
        id: "q2",
        header: "验证范围",
        prompt: "本次顺带补哪些回归验证？",
        options: [{ label: "双挂载单测", description: null }],
        multiSelect: true,
        allowOther: false,
        required: true,
      },
    ]);

    renderDock({ item });
    // Topic appears once in the segmented step rail — not duplicated as a tag under the prompt.
    expect(screen.getAllByText("清理策略")).toHaveLength(1);

    // Switching to overview mode (where the rail hides) restores per-question topic tags.
    fireEvent.click(screen.getByRole("button", { name: /展开全部/ }));
    expect(screen.getAllByText("清理策略")).toHaveLength(1);
    expect(screen.getAllByText("验证范围")).toHaveLength(1);
  });

  it("recovers busy state on rejected submit, scopes collapse per requestId, routes URL links through onLink, and scrolls pending question in overview mode", async () => {
    const onAnswer = vi.fn().mockRejectedValueOnce(new Error("Host timeout")).mockResolvedValueOnce(null);
    const onLink = vi.fn();
    const item1 = makeQuestionItem(
      [
        {
          id: "q-url",
          header: null,
          prompt: "Open OAuth link?",
          options: [
            { label: "Done", description: null },
            { label: "Cancel", description: null },
          ],
          multiSelect: false,
          allowOther: false,
          fieldKind: "url",
          url: "https://example.com/auth",
          required: true,
        },
        {
          id: "q-two",
          header: null,
          prompt: "Target region?",
          options: [{ label: "US", description: null }],
          multiSelect: false,
          allowOther: false,
          required: true,
        },
      ],
      "req-a",
    );

    const ui = createUiStore(null);
    const api = { ui } as unknown as ShellApi;
    const renderWithReq = (item: ItemOf<"question">) => (
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={ui}>
          <ShellContext.Provider value={api}>
            <QuestionDock target="a-test" item={item} onAnswer={onAnswer} onLink={onLink} />
          </ShellContext.Provider>
        </UiContext.Provider>
      </I18nProvider>
    );

    const { rerender } = render(renderWithReq(item1));

    // URL link avoids raw target="_blank" and delegates click through shell onLink.
    const link = screen.getByRole("link", { name: /https:\/\/example\.com\/auth/ }) as HTMLAnchorElement;
    expect(link.getAttribute("target")).toBeNull();
    fireEvent.click(link);
    expect(onLink).toHaveBeenCalledWith("https://example.com/auth");

    // In overview ("all") mode, clicking pending status scrolls the first unanswered required section into view.
    fireEvent.click(screen.getByRole("button", { name: /Show all/ }));
    const scrollSpy = vi.fn();
    const firstSection = document.querySelector<HTMLElement>(".qdock-section")!;
    firstSection.scrollIntoView = scrollSpy;
    fireEvent.click(document.querySelector<HTMLButtonElement>(".qdock-status.is-pending")!);
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    // Rejected onAnswer must unlock busy state via try/finally and surface the error.
    fireEvent.click(screen.getByRole("radio", { name: "Done" }));
    fireEvent.click(screen.getByRole("radio", { name: "US" }));
    const submitBtn = screen.getByRole("button", { name: /Submit/ }) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn);
    });
    expect(submitBtn.disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toMatch(/timed out/i);

    // Collapsing req-a must NOT keep a new req-b collapsed.
    fireEvent.click(screen.getByRole("button", { name: "Collapse question" }));
    expect(document.querySelector('.qdock[data-collapsed="true"]')).not.toBeNull();

    const item2 = makeQuestionItem(
      [
        {
          id: "q-next",
          header: null,
          prompt: "Brand new question?",
          options: [{ label: "Yes", description: null }],
          multiSelect: false,
          allowOther: false,
          required: true,
        },
      ],
      "req-b",
    );
    rerender(renderWithReq(item2));
    expect(document.querySelector('.qdock[data-collapsed="true"]')).toBeNull();
    expect(screen.getByText("Brand new question?")).toBeTruthy();
  });
});
