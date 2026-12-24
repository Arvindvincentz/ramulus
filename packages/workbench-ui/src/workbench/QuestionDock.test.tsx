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
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(item, null);
  });

  it("shows only the current question, one quiet counter and one explicit request cancellation", async () => {
    const item = makeQuestionItem([
      choice,
      input,
      { ...choice, id: "when", prompt: "When?" },
      { ...input, id: "day", prompt: "Day?" },
    ]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const { container, onAnswer } = renderDock({ item });
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.getAllByText("Where?")).toHaveLength(1);
    expect(screen.queryByText("Notes?")).toBeNull();
    const top = container.querySelector(".qdock-top")!;
    expect(top.querySelector(".qdock-position")?.textContent).toBe("1 / 4");
    expect(top.lastElementChild).toBe(screen.getByRole("button", { name: "取消" }));
    expect(top.lastElementChild?.getAttribute("aria-description")).toBe("全部跳过");
    expect(top.querySelector('[data-ic="x"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "上一题" })).toBeNull();
    expect(screen.queryByRole("button", { name: "展开全部" })).toBeNull();
    expect(screen.queryByText(/还差|全部已答|第 1 题/)).toBeNull();
    expect(screen.getAllByText("跳过")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect(screen.getByText("2 / 4")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "private draft" } });
    expect(container.querySelectorAll('[data-ic="x"]')).toHaveLength(1);
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "取消" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, null);
  });

  it("shows no counter or duplicate skip action on a single request", async () => {
    const item = makeQuestionItem([{ ...input, header: input.prompt, description: input.prompt }]);
    item.skipPolicy = "request";
    const { container, onAnswer } = renderDock({ item });
    expect(screen.getAllByText("Notes?")).toHaveLength(1);
    expect(container.querySelector(".qdock-position")).toBeNull();
    expect(screen.queryByText("跳过")).toBeNull();
    expect(screen.queryByText("Agent 的问题")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "cancelled" } });
    fireEvent.click(screen.getByRole("button", { name: "收起问题卡" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "取消" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, null);
  });

  it("keeps the active step and queue count distinct", () => {
    const item = makeQuestionItem([choice, input]);
    item.skipPolicy = "individual";
    renderDock({ item, queueCount: 3 });
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getByText("+2 待回答")).toBeTruthy();
    expect(screen.getAllByText("跳过")).toHaveLength(1);
  });

  it("restores skipped drafts, keeps the current step on collapse, and sends only retained answers", async () => {
    const item = makeQuestionItem([choice, input]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    const notes = () => screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement;
    fireEvent.change(screen.getByPlaceholderText(/Other/), { target: { value: "own answer" } });
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(document.activeElement).toBe(notes());
    fireEvent.change(notes(), { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Collapse question" }));
    expect(screen.getByText("2 / 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Show question/ }));
    expect(document.activeElement).toBe(notes());
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    const undo = screen.getByRole("button", { name: "Undo skip" });
    expect(document.activeElement).toBe(undo);
    fireEvent.click(undo);
    expect((screen.getByPlaceholderText(/Other/) as HTMLInputElement).value).toBe("own answer");
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(notes().value).toBe("Keep this draft");
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(notes(), { key: "Enter", ctrlKey: true }));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, { target: [], notes: ["Keep this draft"] });
  });

  it("cancels the entire current group while a selection is advancing and preserves the next request", async () => {
    vi.useFakeTimers();
    const first = makeQuestionItem([choice, input], "active");
    first.skipPolicy = "individual";
    const second = makeQuestionItem([input], "queued");
    const onAnswer = vi.fn(async () => null);
    const queue = (items: ItemOf<"question">[]) => (
      <ShellHarness locale="en">
        <QuestionQueue items={items} onAnswer={onAnswer} />
      </ShellHarness>
    );
    const { rerender } = render(queue([second]));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "kept" } });
    rerender(queue([first, second]));
    fireEvent.click(screen.getByRole("radio", { name: "Local" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByText("1 / 2")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("kept");
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(first, null);
    rerender(queue([second]));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("kept");
  });

  it("keeps the option chosen just before editing from advancing past the custom text", () => {
    vi.useFakeTimers();
    const item = makeQuestionItem([choice, input]);
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("radio", { name: "Local" }));
    const other = screen.getByPlaceholderText(/Other/);
    fireEvent.change(other, { target: { value: "hand-written" } });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Local" }).getAttribute("aria-checked")).toBe("false");
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("limits Skip to the current step and supports restoring a skipped final answer", async () => {
    const item = makeQuestionItem([choice, input]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "original" } });
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo skip" }));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("original");
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, { target: ["Staging"], notes: [] });
  });

  it("advances past a skipped step, guards keyboard selection, and never submits before confirmation", async () => {
    const item = makeQuestionItem([choice, input]);
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("button", { name: "Skip", description: "Where?" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Notes?" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    const undo = screen.getByRole("button", { name: "Undo skip" });
    fireEvent.keyDown(undo, { key: "1" });
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.keyDown(undo, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Skip", description: "Notes?" }));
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
    expect(screen.queryByRole("textbox", { name: "Extra?" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "跳过", description: "Notes?" }));
    fireEvent.click(screen.getByRole("button", { name: "跳过", description: "Extra?" }));
    const skipAll = screen.getByRole("button", { name: "跳过" });
    expect(screen.getByRole("button", { name: "恢复" })).toBeTruthy();
    expect(screen.queryByText("已跳过")).toBeNull();
    await act(async () => fireEvent.click(skipAll));
    expect(onAnswer).toHaveBeenCalledWith(item, null);
  });

  it("never converts a blank optional field to cancellation without an explicit skip", async () => {
    const item = makeQuestionItem([input, { ...input, id: "extra", prompt: "Extra?", required: false }]);
    item.skipPolicy = "individual";
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ctrlKey: true });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(onAnswer).not.toHaveBeenCalled();
    const skip = screen.getByRole("button", { name: "Skip" });
    expect(skip.getAttribute("aria-description")).toBe("Skip all");
    await act(async () => fireEvent.click(skip));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, null);
  });

  it("only offers whole-request cancellation on forms, disables duplicate sends and recovers on failure", async () => {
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
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
    const skip = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(skip.getAttribute("aria-description")).toBe("Skip all");
    fireEvent.click(skip);
    fireEvent.click(skip);
    expect(document.querySelector(".qdock")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(item, null);
    await act(async () => reject(new Error("Unavailable")));
    expect((screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement).value).toBe("private draft");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("shows a rejected message dismissal folded, with the error and draft available for retry", async () => {
    const item = makeQuestionItem([choice]);
    item.mode = "message";
    item.skipPolicy = "individual";
    const onAnswer = vi.fn().mockResolvedValueOnce("Please try again").mockResolvedValueOnce(null);
    renderDock({ item, onAnswer }, "en");
    fireEvent.change(screen.getByPlaceholderText(/Other/), { target: { value: "Keep my draft" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(screen.getByRole("alert").textContent).toContain("Please try again");
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show question" }));
    expect(screen.getByDisplayValue("Keep my draft")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(document.querySelector(".qdock")).toBeNull();
    expect(onAnswer.mock.calls).toEqual([
      [item, null],
      [item, null],
    ]);
  });

  it("immediately clears a slow submission and restores the last draft after a rejection", async () => {
    const item = makeQuestionItem([choice, input]);
    item.mode = "message";
    let finish!: (error: string | null) => void;
    const onAnswer = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          finish = resolve;
        }),
    );
    renderDock({ item, onAnswer }, "en");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Notes?" }), { target: { value: "Robin" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(document.querySelector(".qdock")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, { target: ["Staging"], notes: ["Robin"] });
    await act(async () => finish("Please try again"));
    expect(screen.getByRole("alert").textContent).toContain("Please try again");
    expect((screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement).value).toBe("Robin");
  });

  it("advances before the receipt and rolls back only the failed request, preserving both drafts", async () => {
    const first = makeQuestionItem([input], "first");
    const second = makeQuestionItem([{ ...input, prompt: "Next?" }], "second");
    let rejectAnswer!: (error: string) => void;
    const reply = new Promise<string>((resolve) => {
      rejectAnswer = resolve;
    });
    const onAnswer = vi.fn().mockReturnValueOnce(reply).mockResolvedValue(null);
    const queue = (items: ItemOf<"question">[]) => (
      <ShellHarness locale="en">
        <QuestionQueue items={items} onAnswer={onAnswer} />
      </ShellHarness>
    );
    const { rerender } = render(queue([first, second]));
    const field = () => screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(field(), { target: { value: "one" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.getByRole("heading", { name: "Next?" })).toBeTruthy();
    expect(document.querySelector(".is-queue")).toBeNull();
    fireEvent.change(field(), { target: { value: "two" } });
    await act(async () => rejectAnswer("Please try again"));
    expect(screen.getByRole("alert").textContent).toContain("Please try again");
    expect(field().value).toBe("one");
    await act(async () => fireEvent.keyDown(field(), { key: "Enter" }));
    expect(field().value).toBe("two");
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => fireEvent.keyDown(field(), { key: "Enter" }));
    expect(onAnswer).toHaveBeenCalledTimes(3);
    expect(document.querySelector(".qdock")).toBeNull();
    rerender(queue([{ ...first, id: "new-item" }]));
    expect(field().value).toBe("");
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
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      const skip = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
      const send = screen.getByRole("button", { name: /Send/ }) as HTMLButtonElement;
      const field = screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement;
      fireEvent.change(field, { target: { value: "Draft" } });
      const skipOne = screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement;
      network(false);
      expect(skip.disabled && send.disabled && skipOne.disabled).toBe(true);
      fireEvent.click(skip);
      network(true);
      expect(skip.disabled || send.disabled).toBe(false);
      expect(field.value).toBe("Draft");
      expect(skipOne.disabled).toBe(false);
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
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    view.rerender(dock({ ...item, skipPolicy: "request" }, false));
    const skip = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(skip.disabled).toBe(true);
    fireEvent.click(skip);
    view.rerender(dock({ ...item, skipPolicy: "request", replyPending: true }, true));
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(document.querySelector(".qdock")).toBeNull();
    view.rerender(dock({ ...item, replyPending: false }, true));
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(false);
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

  it("shows one message question at a time and sends the group only after confirmation", async () => {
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
    expect(screen.getByRole("heading", { name: "Target?" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Name?" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.queryByRole("heading", { name: "Target?" })).toBeNull();
    expect(onAnswer).not.toHaveBeenCalled();
    const button = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name?" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name?" }), { target: { value: "Robin" } });
    expect(button.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(onAnswer).toHaveBeenCalledWith(item, { q1: ["Staging"], q2: ["Robin"] });
  });

  it("blocks keyboard navigation past required steps and never silently submits an unseen suggestion", async () => {
    const item = makeQuestionItem([choice, input, { ...choice, id: "who", prompt: "Who?" }]);
    item.mode = "message";
    const { onAnswer, container } = renderDock({ item }, "en");
    const dock = container.querySelector(".qdock")!;
    fireEvent.keyDown(dock, { key: "Enter", metaKey: true });
    expect(screen.getByRole("heading", { name: "Notes?" })).toBeTruthy();
    fireEvent.keyDown(dock, { key: "ArrowRight" });
    fireEvent.keyDown(dock, { key: "Enter", ctrlKey: true });
    expect(screen.queryByText("Who?")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "checked" } });
    fireEvent.keyDown(dock, { key: "Enter", metaKey: true });
    expect(screen.getByRole("heading", { name: "Who?" })).toBeTruthy();
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, {
      target: ["Staging"],
      notes: ["checked"],
      who: ["Staging"],
    });
  });

  it("can accept an empty optional form without cancelling it", async () => {
    const item = makeQuestionItem([
      { ...input, required: false },
      { ...input, id: "name", prompt: "Name?", required: false },
    ]);
    item.skipPolicy = "request";
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, {});
  });

  it("advances one suggested choice at a time, including when the first option is kept", () => {
    vi.useFakeTimers();
    const item = makeQuestionItem([choice, { ...choice, id: "second", prompt: "Second?" }, input]);
    item.mode = "message";
    const { onAnswer } = renderDock({ item }, "en");
    fireEvent.click(screen.getByRole("radio", { name: /Staging/ }));
    act(() => vi.advanceTimersByTime(240));
    expect(screen.getByRole("heading", { name: "Second?" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Notes?" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Local/ }));
    act(() => vi.advanceTimersByTime(240));
    expect(screen.getByRole("textbox", { name: "Notes?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByRole("radio", { name: /Local/ }).getAttribute("aria-checked")).toBe("true");
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("retains text across steps and treats Enter as navigation until an explicit final submission", async () => {
    const item = makeQuestionItem([input, { ...input, id: "label", prompt: "Label?" }]);
    const { onAnswer } = renderDock({ item }, "en");
    const notes = screen.getByRole("textbox", { name: "Notes?" });
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(notes, { target: { value: "first draft" } });
    fireEvent.keyDown(notes, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(screen.queryByRole("textbox", { name: "Label?" })).toBeNull();
    fireEvent.keyDown(notes, { key: "Enter" });
    const label = screen.getByRole("textbox", { name: "Label?" });
    expect(document.activeElement).toBe(label);
    fireEvent.change(label, { target: { value: "second draft" } });
    fireEvent.keyDown(label, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect((screen.getByRole("textbox", { name: "Notes?" }) as HTMLInputElement).value).toBe("first draft");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect((screen.getByRole("textbox", { name: "Label?" }) as HTMLInputElement).value).toBe("second draft");
    expect(onAnswer).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Submit" })));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(item, { notes: ["first draft"], label: ["second draft"] });
  });

  it("uses one Next action for a long group and preserves the draft when navigating back", () => {
    const item = makeQuestionItem(
      Array.from({ length: 6 }, (_, i) => ({ ...input, id: String(i), prompt: `Prompt ${i}` })),
    );
    const { container, onAnswer } = renderDock({ item }, "en");
    const next = () => screen.getByRole("button", { name: "Next" });
    expect(container.querySelectorAll(".qdock-stage")).toHaveLength(1);
    expect(screen.getByText("1 / 6")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "kept" } });
    fireEvent.click(next());
    expect(screen.getByRole("heading", { name: "Prompt 1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("kept");
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("starts a new request at the first step even if the previous request was on the last question", () => {
    const view = (id: string) => (
      <ShellHarness locale="en">
        <QuestionDock
          item={{ ...makeQuestionItem([choice, input], id), mode: "message" }}
          onAnswer={vi.fn(async () => null)}
        />
      </ShellHarness>
    );
    const { rerender } = render(view("first"));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("2 / 2")).toBeTruthy();
    rerender(view("second"));
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Where?" })).toBeTruthy();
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

  it("displays a shared header once, auto-advances stepped flow, respects optional fields, and avoids single-select double answers", async () => {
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

    // Shared header appears only once.
    expect(screen.getAllByText("Antigravity")).toHaveLength(1);
    expect(screen.getByText("1 / 3")).toBeTruthy();

    const nextBtn = screen.getByRole("button", { name: "下一题" }) as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);

    // Step 1: click option -> selects and glides to step 2.
    fireEvent.click(screen.getByRole("radio", { name: /按工作区记住/ }));
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(screen.getByText("2 / 3")).toBeTruthy();
    expect(screen.getByText("同步哪些配置?")).toBeTruthy();

    // Jump back to Step 1 and type custom "Other" text -> must replace preset pick, never send both!
    fireEvent.click(screen.getByRole("button", { name: "上一题" }));
    expect(screen.getByText("1 / 3")).toBeTruthy();
    const otherInput = screen.getByPlaceholderText("其他回答…");
    fireEvent.change(otherInput, { target: { value: "按项目分组记忆" } });

    // Go to Step 2 and pick one preset + custom text (multi-select composes both).
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /模型/ }));
    fireEvent.change(screen.getByPlaceholderText("其他回答…"), { target: { value: "权限档位" } });

    // Review the optional step without forcing a value or sending early.
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect(onAnswer).not.toHaveBeenCalled();
    const submitBtn = screen.getByRole("button", { name: "提交" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(submitBtn);
    });
    expect(onAnswer).toHaveBeenCalledWith(item, {
      q0: ["按项目分组记忆"],
      q1: ["模型", "权限档位"],
    });
  });

  it("supports stepping through URL confirmation, localized booleans, and a masked secret", async () => {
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

    fireEvent.click(screen.getByRole("radio", { name: /已完成/ }));
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect(screen.getByText("Enable dry run?")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /^是$/ }));
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    // Secret field starts masked and toggles to text on reveal click.
    const secretInput = screen.getByLabelText("API token") as HTMLInputElement;
    expect(secretInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "显示内容" }));
    expect(secretInput.type).toBe("text");

    fireEvent.change(secretInput, { target: { value: "sk_live_123" } });

    fireEvent.click(screen.getByRole("button", { name: "上一题" }));
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect((screen.getByLabelText("API token") as HTMLInputElement).type).toBe("password");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /提交/ }));
    });
    expect(onAnswer).toHaveBeenCalledWith(item, {
      confirmUrl: ["accept"],
      dryRun: ["true"],
      token: ["sk_live_123"],
    });
  });

  it("supports keyboard shortcuts (1-9, arrow step, Cmd/Ctrl+Enter) and preserves the active question across collapse", async () => {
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
    // Collapse before automatic advance and retain the current position.
    fireEvent.click(screen.getByRole("button", { name: "Collapse question" }));
    expect(screen.getByText("1 / 2")).toBeTruthy();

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

  it("presents each topic only with its own question and keeps optional context visible", () => {
    const item = makeQuestionItem([
      { ...input, header: "Topic", description: "Topic" },
      {
        ...input,
        id: "detail",
        header: "Next topic",
        prompt: "Details?",
        description: "Include the name",
        required: false,
      },
    ]);
    renderDock({ item }, "en");
    expect(screen.getAllByText("Topic")).toHaveLength(1);
    expect(screen.queryByText("Next topic")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.queryByText("Topic")).toBeNull();
    expect(screen.getAllByText("Next topic")).toHaveLength(1);
    expect(screen.getByText("Include the name")).toBeTruthy();
    expect(screen.getByText("Optional")).toBeTruthy();
  });

  it("recovers busy state on rejected submit, scopes collapse per requestId, routes URL links through onLink", async () => {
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

    // A rejected answer restores the form and surfaces the error.
    fireEvent.click(screen.getByRole("radio", { name: "Done" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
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
