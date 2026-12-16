import type { ItemOf } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { QuestionDock, type QuestionDockProps } from "./QuestionDock.tsx";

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
    expect(document.querySelector(".qdock-progress-fill")).not.toBeNull();
    expect(document.querySelector('.qdock-mark .i[data-ic="comment"]')).not.toBeNull();

    const submitBtn = screen.getByRole("button", { name: /提交回答/ }) as HTMLButtonElement;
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
      fireEvent.click(screen.getByRole("button", { name: /提交回答/ }));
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
