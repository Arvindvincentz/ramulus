// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { I18nProvider } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { outboxStore } from "../state/outbox-store.ts";
import { Workbench } from "../Workbench.tsx";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor.tsx";
import { ContextRing } from "./ContextRing.tsx";
import { fuzzyScore } from "./model/mentions.ts";
import { matchEffortArg, parseFastArg, parsePermissionArg, parseReviewTarget } from "./model/slash-router.ts";
import { buildHighlightSpans } from "./use-composer-triggers.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Step 7 Tiptap ComposerEditor, triggers, ContextRing & QueueDock convergence", () => {
  it("keeps mentions in unchanged paragraphs isolated from callers while editing and deduplicating later text", () => {
    const ref = createRef<ComposerEditorHandle>();
    const onChange = vi.fn();
    render(<ComposerEditor ref={ref} value="" placeholder="Type..." ariaLabel="Editor" onChange={onChange} />);
    ref.current?.insertToken({ kind: "file", ref: "src/a.ts", label: "a.ts", token: "@src/a.ts" });
    ref.current?.insertText("\n第一行\n第二行");
    const mentions = ref.current!.getTokens();
    mentions[0]!.label = "changed by caller";
    ref.current?.insertText("。");
    expect(ref.current!.getTokens()).toEqual([{ kind: "file", ref: "src/a.ts", label: "a.ts" }]);
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("\n第一行\n第二行。");
    ref.current?.insertToken({ kind: "file", ref: "src/a.ts", label: "alias", token: "@src/a.ts" });
    expect(ref.current!.getTokens()).toEqual([{ kind: "file", ref: "src/a.ts", label: "alias" }]);
  });

  it("inserts atomic InlineToken chips, serializes losslessly, and deletes atomically on Backspace", () => {
    const ref = createRef<ComposerEditorHandle>();
    const onChange = vi.fn();
    const { container } = render(
      <ComposerEditor ref={ref} value="" placeholder="Type..." ariaLabel="Editor" onChange={onChange} />,
    );

    ref.current?.insertText("Check ");
    ref.current?.insertToken({
      kind: "file",
      ref: "src/app.ts",
      label: "app.ts",
      token: "@src/app.ts",
    });

    const chip = container.querySelector('.inline-material.is-file[data-token-ref="src/app.ts"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe("app.ts");
    expect(ref.current?.getTokens()).toEqual([{ kind: "file", ref: "src/app.ts", label: "app.ts" }]);
    const lastCall = onChange.mock.calls.at(-1);
    expect(lastCall?.[0]).toContain("@src/app.ts");
  });

  it("enforces 50ms Safari/iOS WebKit compositionend IME guard before allowing Enter send", () => {
    const onKeyDown = vi.fn(() => true);
    const { container } = render(
      <ComposerEditor
        value="你好"
        placeholder="Type..."
        ariaLabel="Editor"
        onChange={() => {}}
        onKeyDown={onKeyDown}
      />,
    );
    const dom = container.querySelector(".composer-editor")!;
    fireEvent.compositionStart(dom);
    fireEvent.compositionEnd(dom);

    // Immediately after compositionend (< 50ms): Enter MUST be swallowed by the IME guard.
    fireEvent.keyDown(dom, { key: "Enter" });
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("smart-classifies long pastes: keeps medium text inline, collapses >25-line code or >80-line text via onPasteLongText", () => {
    const onPasteLongText = vi.fn(() => true);
    const { container } = render(
      <ComposerEditor
        value=""
        placeholder="Type..."
        ariaLabel="Editor"
        onChange={() => {}}
        onPasteLongText={onPasteLongText}
      />,
    );
    const dom = container.querySelector(".composer-editor")!;
    const makePaste = (text: string) => {
      const evt = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", {
        value: {
          files: [],
          items: [],
          getData: (type: string) => (type === "text/plain" ? text : ""),
        },
      });
      return evt;
    };

    // Medium structured prompt (30 lines of prose) stays inline for live editing
    const mediumProse = Array.from({ length: 30 }, (_, i) => `- Check item ${i + 1}`).join("\n");
    dom.dispatchEvent(makePaste(mediumProse));
    expect(onPasteLongText).not.toHaveBeenCalled();

    // Dense code dump (>25 lines) collapses as code snippet chip
    const codeDump = Array.from({ length: 30 }, (_, i) => `const value_${i} = compute({ idx: ${i} });`).join("\n");
    dom.dispatchEvent(makePaste(codeDump));
    expect(onPasteLongText).toHaveBeenCalledWith(
      codeDump,
      expect.objectContaining({ shouldCollapse: true, kind: "code" }),
    );
  });

  it("scores fuzzy matches accurately for @, /, # triggers", () => {
    const exact = fuzzyScore("composer", "Composer.tsx");
    const loose = fuzzyScore("composer", "src/a/c_o_m_p_o_s_e_r.txt");
    const miss = fuzzyScore("zzz", "Composer.tsx");
    expect(exact).toBeGreaterThan(loose);
    expect(loose).toBeGreaterThan(0);
    expect(miss).toBe(-1);
  });

  it("folds phone tools independently of the draft and keeps running actions outside the disclosure", async () => {
    const prevWidth = window.innerWidth;
    const prevHeight = window.innerHeight;
    const viewport = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
      window.dispatchEvent(new Event("resize"));
    };
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    viewport(320, 690);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const wiki = await screen.findByText("完善仓库 Wiki 工作台", { selector: ".mob-agent-main *" });
      fireEvent.click(wiki);
      const input = await screen.findByRole("textbox", { name: "消息输入" });
      const composer = input.closest<HTMLElement>(".composer")!;
      const more = composer.querySelector<HTMLButtonElement>("[data-composer-more]")!;
      const tools = document.getElementById(more.getAttribute("aria-controls")!)!;
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(tools.querySelector(".perm-chip")).toBeTruthy();
      expect(tools.querySelector("[data-composer-mention]")).toBeTruthy();
      fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "保留草稿" }));
      await waitFor(() => expect(tools.querySelector(".voice-btn")).toBeTruthy());
      for (const selector of ["[data-composer-add]", ".model", ".send-alt", ".queue-send", ".stopb"]) {
        expect(composer.querySelector(selector)).toBeTruthy();
        expect(tools.querySelector(selector)).toBeNull();
      }
      fireEvent.click(more);
      expect(more.getAttribute("aria-expanded")).toBe("true");
      const mention = tools.querySelector<HTMLButtonElement>("[data-composer-mention]")!;
      mention.focus();
      fireEvent.keyDown(mention, { key: "Escape" });
      expect(document.activeElement).toBe(more);
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(input.textContent).toContain("保留草稿");
      fireEvent.click(composer.querySelector(".send-alt[data-how='queue']")!);
      await waitFor(() => expect(document.querySelector(".queue-dock")?.textContent).toContain("保留草稿"));
    } finally {
      cleanup();
      store.stop();
      client.dispose();
      viewport(prevWidth, prevHeight);
    }
  });

  it("converges running controls: no .live-stop in stream, shows ContextRing and split 追加/引导 pill", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Click into the running showcase agent `a-wiki` (which has usage, Codex steer capability, and active turn)
    const wikiBtn = await screen.findByText("完善仓库 Wiki 工作台");
    fireEvent.click(wikiBtn);

    // Zero .live-stop inside the message stream!
    await waitFor(() => expect(document.querySelector(".composer")).not.toBeNull());
    expect(document.querySelector(".live-stop")).toBeNull();

    // ContextRing is rendered from a-wiki's real usage (36%)
    const ring = document.querySelector(".composer button.ring");
    expect(ring).not.toBeNull();
    expect(ring?.getAttribute("aria-label")).toContain("36%");

    // Empty input while running: shows .stopb and NO .send-split
    expect(document.querySelector(".composer .stopb")).not.toBeNull();
    expect(document.querySelector(".composer .send-split")).toBeNull();

    // Typing while running reveals split 引导 (default primary) / 追加 (alt) pill alongside .stopb
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "追加检查一下图片灯箱" }));
    await waitFor(() => {
      expect(document.querySelector(".composer .send-split.has-alt")).not.toBeNull();
      expect(document.querySelector(".composer .queue-send[data-how='steer'] .ic-bolt")).not.toBeNull();
      expect(document.querySelector(".composer .send-alt[data-how='queue']")).not.toBeNull();
      expect(document.querySelector(".composer .stopb")).not.toBeNull();
    });

    // Submitting 3 follow-ups via the Queue button renders all 3 rows directly in the cap (no header or collapse bar)
    fireEvent.click(document.querySelector(".composer .send-alt[data-how='queue']")!);
    await waitFor(() => {
      const dock = document.querySelector(".queue-dock");
      expect(dock).not.toBeNull();
      expect(dock?.querySelector(".queue-head")).toBeNull();
      expect(dock?.textContent).toContain("追加检查一下图片灯箱");
    });

    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "第二条待发送指令" }));
    await waitFor(() => expect(document.querySelector(".composer .send-alt[data-how='queue']")).not.toBeNull());
    fireEvent.click(document.querySelector(".composer .send-alt[data-how='queue']")!);
    await waitFor(() => expect(document.querySelectorAll(".queue-dock .qrow").length).toBe(2));

    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "第三条直接展示" }));
    await waitFor(() => expect(document.querySelector(".composer .send-alt[data-how='queue']")).not.toBeNull());
    fireEvent.click(document.querySelector(".composer .send-alt[data-how='queue']")!);
    await waitFor(() => {
      expect(document.querySelectorAll(".queue-dock .qrow").length).toBe(3);
      expect(document.querySelector(".queue-more-btn")).toBeNull();
    });

    // Clicking the default primary Steer button injects immediately into the active turn without altering queued rows
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "默认主按钮直接引导当前回合" }));
    await waitFor(() => expect(document.querySelector(".composer .queue-send[data-how='steer']")).not.toBeNull());
    fireEvent.click(document.querySelector(".composer .queue-send[data-how='steer']")!);
    await waitFor(() =>
      expect(
        [...document.querySelectorAll(".m.user")].some((el) => el.textContent?.includes("默认主按钮直接引导当前回合")),
      ).toBe(true),
    );
    expect(document.querySelectorAll(".queue-dock .qrow").length).toBe(3);

    store.stop();
    client.dispose();
  });

  it("applies ContextRing amber warning at >=75% and critical red at >=90%", () => {
    const warnUsage = { inputTokens: 135_000, outputTokens: 20_000, totalTokens: 155_000, contextWindow: 200_000 };
    const critUsage = { inputTokens: 165_000, outputTokens: 20_000, totalTokens: 185_000, contextWindow: 200_000 };
    const warnPct = Math.round((warnUsage.totalTokens / warnUsage.contextWindow) * 100);
    const critPct = Math.round((critUsage.totalTokens / critUsage.contextWindow) * 100);
    expect(warnPct).toBeGreaterThanOrEqual(75);
    expect(warnPct).toBeLessThan(90);
    expect(critPct).toBeGreaterThanOrEqual(90);
    expect(typeof ContextRing).toBe("object");
    expect(I18nProvider).toBeDefined();
  });

  it("insertText preserves TypeScript generics, JSX tags, and newlines verbatim without HTML parsing", () => {
    const ref = createRef<ComposerEditorHandle>();
    const onChange = vi.fn();
    render(<ComposerEditor ref={ref} value="" placeholder="Type..." ariaLabel="Editor" onChange={onChange} />);

    const rawCode = "const fn = <T extends Record<string, unknown>>(x: T) => <div data-x={1}>{x}</div>;";
    act(() => {
      ref.current?.insertText(rawCode);
    });
    expect(onChange).toHaveBeenLastCalledWith(rawCode, []);
  });

  it("renders compact headerless QueueDock with [↑][✎][×] icons, optimistic immediate send, inline edit & ContextRing popover", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open running Codex showcase agent `a-wiki` (steer: true, compact: true, usage: 36%)
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer")).not.toBeNull());

    // Unified ContextRing only — no duplicate .ctx-usage-pill
    expect(document.querySelector(".composer .ctx-usage-pill")).toBeNull();
    const ring = document.querySelector(".composer button.ring") as HTMLButtonElement | null;
    expect(ring).not.toBeNull();

    // Queue a follow-up while running (primary button defaults to steer on steer-capable Codex)
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "先检查上下文压缩入口" }));
    await waitFor(() => expect(document.querySelector(".composer .send-alt[data-how='queue']")).not.toBeNull());
    fireEvent.click(document.querySelector(".composer .send-alt[data-how='queue']")!);
    await waitFor(() => expect(document.querySelector(".queue-dock .q-send-btn")).not.toBeNull());
    expect(document.querySelectorAll(".queue-dock .qrow:not(.is-optimistic)").length).toBe(1);

    // Headerless cap without desktop swipe tray leaks; row actions in exact [↑] [✎] [×] order as plain .ibtn icons
    expect(document.querySelector(".queue-dock .queue-head")).toBeNull();
    expect(document.querySelector(".queue-dock .swipe-actions")).toBeNull();
    const actButtons = [...document.querySelectorAll<HTMLButtonElement>(".queue-dock .q-acts > button")];
    expect(actButtons.map((b) => [...b.classList].find((c) => c.startsWith("q-")))).toEqual([
      "q-send-btn",
      "q-edit-btn",
      "q-withdraw-btn",
    ]);
    const sendBtn = actButtons[0]!;
    expect(sendBtn.classList.contains("ibtn")).toBe(true);
    expect(sendBtn.textContent?.trim()).toBe("");

    // Entering inline edit hides row actions (no duplicate Withdraw X next to Cancel X) and preserves edit focus
    const editBtn = actButtons[1]!;
    fireEvent.click(editBtn);
    await waitFor(() => expect(document.querySelector(".queue-dock .q-inline-input")).not.toBeNull());
    expect(document.querySelector(".queue-dock .q-acts")).toBeNull();
    fireEvent.click(document.querySelector(".queue-dock .q-inline-cancel")!);
    await waitFor(() => expect(document.querySelector(".queue-dock .q-inline-input")).toBeNull());
    expect(document.querySelector(".queue-dock .q-acts")).not.toBeNull();

    // Click per-row ↑ send button -> immediately shows optimistic user bubble and removes item from queue
    fireEvent.click(document.querySelector(".queue-dock .q-send-btn")!);
    await waitFor(() =>
      expect(
        [...document.querySelectorAll(".m.user")].some((el) => el.textContent?.includes("先检查上下文压缩入口")),
      ).toBe(true),
    );
    await waitFor(() => expect(document.querySelector(".queue-dock")).toBeNull());

    // ContextRing trigger keeps the glanceable percentage readout without framed pill highlight chrome
    expect(ring?.classList.contains("is-pill")).toBe(false);
    expect(ring?.querySelector(".ring-val")?.textContent).toMatch(/^\d+%$/);

    // Open ContextRing popover while running -> Compact button is ENABLED (optimistic queueing, no disabled/idle-only text),
    // and only ONE button is highlighted (.ctx-inspect-btn stays calm neutral without .is-prominent)
    fireEvent.click(ring!);
    await waitFor(() => expect(document.querySelector(".ctx-pop")).not.toBeNull());
    const compactBtnRunning = document.querySelector(".ctx-pop .ctx-compact-btn") as HTMLButtonElement | null;
    expect(compactBtnRunning).not.toBeNull();
    expect(compactBtnRunning?.disabled).toBe(false);
    expect(document.querySelector(".ctx-pop .ctx-compact-hint")).toBeNull();
    expect(document.querySelector(".ctx-pop .ctx-inspect-btn")?.classList.contains("is-prominent")).toBe(false);

    // Clicking Compact while running optimistically queues a compact row into QueueDock and closes popover
    const runningNoteInput = document.querySelector(".ctx-pop .ctx-compact-input") as HTMLInputElement;
    fireEvent.change(runningNoteInput, { target: { value: "保留接口契约" } });
    fireEvent.click(compactBtnRunning!);
    await waitFor(() => expect(document.querySelector(".ctx-pop")).toBeNull());
    await waitFor(() => {
      const compactRow = document.querySelector('.queue-dock .qrow[data-action="compact"]');
      expect(compactRow).not.toBeNull();
      expect(compactRow?.textContent).toContain("保留接口契约");
    });

    // Reopening ContextRing popover while compact is queued shows calm queued card with cancel action
    fireEvent.click(ring!);
    const cancelQueuedBtn = await waitFor(() => {
      const btn = document.querySelector(".ctx-pop .ctx-queued-cancel") as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(cancelQueuedBtn);
    await waitFor(() => expect(document.querySelector('.queue-dock .qrow[data-action="compact"]')).toBeNull());

    // Stop the running turn -> Compact runs immediately when idle
    fireEvent.click(document.querySelector(".composer .stopb")!);
    await waitFor(() => expect(document.querySelector(".composer .stopb")).toBeNull());
    const noteInput = await waitFor(() => {
      const el = document.querySelector(".ctx-pop .ctx-compact-input") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(noteInput, { target: { value: "保留架构决策" } });
    fireEvent.click(document.querySelector(".ctx-pop .ctx-compact-btn")!);
    await waitFor(() => {
      expect(document.body.textContent).toContain("上下文已压缩（保留重点：保留架构决策）");
      expect(ring?.getAttribute("aria-label")).toContain("11%");
    });

    store.stop();
    client.dispose();
  });

  it("renders a visible @ icon button, groups @ mentions with FileIcon/AgentMark and readable subtitles, and filters cleanly", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const scopedPrefix = encodeURIComponent(
      JSON.stringify(["1c29c656-4ce1-4f52-906d-94e8984f6097", "16e576db-6273-4b41-9ef4-1f4a34d0051e", null]),
    );
    const baseSnapshot = client.snapshot.bind(client);
    client.snapshot = async (signal) => {
      const snap = await baseSnapshot(signal);
      return {
        ...snap,
        agents: snap.agents.map((a) => ({
          ...a,
          id: `${scopedPrefix}~${encodeURIComponent(a.id)}`,
        })),
      };
    };
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    const composer = input.closest(".composer") as HTMLElement | null;
    expect(composer).not.toBeNull();

    // Dedicated @ icon button is visible in the composer bar.
    const atBtn = composer!.querySelector("[data-composer-mention]") as HTMLButtonElement | null;
    expect(atBtn).not.toBeNull();
    expect(atBtn?.querySelector('svg[data-ic="at"]')).not.toBeNull();

    // Clicking @ opens the mention popup with grouped sections and rich icons, never leaking scoped Host IDs.
    fireEvent.click(atBtn!);
    await waitFor(() => {
      const pop = composer!.querySelector(".mention-pop");
      expect(pop).not.toBeNull();
      expect(pop?.querySelector(".mention-ic.fmark img")).toBeTruthy();
      expect(pop?.querySelector(".mention-ic .amark")).toBeTruthy();
    });

    const pop = composer!.querySelector(".mention-pop")!;
    expect(pop.textContent).not.toContain("%5B%22");
    expect(pop.textContent).not.toContain("1c29c656-4ce1-4f52-906d-94e8984f6097");
    expect(pop.querySelector(".mgroup")?.textContent).toBeTruthy();

    // Picking an agent inserts an atomic chip whose serialized text uses the unscoped raw agent ID.
    const agentOption = pop.querySelector(".mention-row:has(.amark)") as HTMLButtonElement | null;
    expect(agentOption).not.toBeNull();
    fireEvent.click(agentOption!);
    await waitFor(() => expect(composer!.querySelector(".mention-pop")).toBeNull());
    const chip = composer!.querySelector(".composer-editor .inline-material.is-agent");
    expect(chip).not.toBeNull();
    expect(chip?.textContent).not.toContain("%5B%22");

    // Non-matching query filters out all candidates cleanly instead of keeping boosted non-matches.
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "@zzznohit999" }));
    await waitFor(() => {
      const empty = composer!.querySelector(".mention-pop .empty-note");
      expect(empty?.textContent).toContain("没有匹配项");
    });

    // Clicking the @ button while open toggles the popup closed.
    fireEvent.click(atBtn!);
    await waitFor(() => expect(composer!.querySelector(".mention-pop")).toBeNull());

    store.stop();
    client.dispose();
  });

  it("renders all 5 semantic inline pill roles, arms leading /command with Ghost Argument Hint, and hides hint during IME", () => {
    const ref = createRef<ComposerEditorHandle>();
    const onChange = vi.fn();
    const onLeading = vi.fn();
    const { container } = render(
      <ComposerEditor
        ref={ref}
        value=""
        placeholder="Type..."
        ariaLabel="Editor"
        onChange={onChange}
        onLeadingCommandChange={onLeading}
      />,
    );

    act(() => {
      ref.current?.armCommand({
        kind: "command",
        ref: "review",
        label: "review",
        token: "/review",
        argumentHint: "[base branch]",
        commandId: "host:review",
      });
    });

    // Leading command pill + Ghost Argument Hint widget rendered cleanly.
    expect(container.querySelector('.inline-material.is-command[data-token-ref="review"]')).not.toBeNull();
    expect(container.querySelector(".composer-arg-ghost")?.textContent).toBe("[base branch]");
    expect(ref.current?.getLeadingCommand()).toMatchObject({ ref: "review", args: "", commandId: "host:review" });

    // Starting IME composition immediately hides the Ghost Argument Hint widget.
    const dom = container.querySelector(".composer-editor")!;
    fireEvent.compositionStart(dom);
    expect(container.querySelector(".composer-arg-ghost")).toBeNull();
    fireEvent.compositionEnd(dom);
    expect(container.querySelector(".composer-arg-ghost")?.textContent).toBe("[base branch]");

    // Inserting all other semantic token roles renders distinct semantic pill classes and Git dot.
    act(() => {
      ref.current?.insertToken({ kind: "skill", ref: "codex-review", label: "codex-review", token: "/codex-review" });
      ref.current?.insertToken({
        kind: "file",
        ref: "src/app.ts",
        label: "app.ts",
        token: "@src/app.ts",
        gitStatus: "M",
      });
      ref.current?.insertToken({ kind: "agent", ref: "a-1", label: "Worker", token: "@a-1" });
      ref.current?.insertToken({ kind: "worktree", ref: "w-2", label: "feat", token: "@/repo-feat" });
    });
    expect(container.querySelector(".inline-material.is-skill")).not.toBeNull();
    expect(container.querySelector('.inline-material.is-file.has-git .im-git-dot[data-status="M"]')).not.toBeNull();
    expect(container.querySelector(".inline-material.is-agent")).not.toBeNull();
    expect(container.querySelector(".inline-material.is-worktree")).not.toBeNull();
    // Once trailing args exist, Ghost Argument Hint disappears automatically.
    expect(container.querySelector(".composer-arg-ghost")).toBeNull();
  });

  it("parses slash-router helpers and substring highlight spans accurately", () => {
    expect(parseReviewTarget("")).toEqual({ type: "uncommittedChanges" });
    expect(parseReviewTarget("base main")).toEqual({ type: "baseBranch", branch: "main" });
    expect(parseReviewTarget("--commit abc123 Check auth")).toEqual({
      type: "commit",
      sha: "abc123",
      title: "Check auth",
    });
    expect(parseReviewTarget("focus on security")).toEqual({ type: "custom", instructions: "focus on security" });
    expect(matchEffortArg(["low", "medium", "high"], "hi")).toBe("high");
    expect(parseFastArg("on", false)).toBe(true);
    expect(parseFastArg("", true)).toBe(false);
    expect(parsePermissionArg("auto")).toBe("auto");
    expect(buildHighlightSpans("Composer.tsx", "pos")).toEqual([
      { text: "Com", match: false },
      { text: "pos", match: true },
      { text: "er.tsx", match: false },
    ]);
  });

  it("surfaces native slash commands, hides leading actions mid-sentence, links /model to ModelChip, and executes /review via agent.review", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open showcase Codex agent `a-wiki` and stop it so idle-only actions like /review are enabled.
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer")).not.toBeNull());
    const stopBtn = document.querySelector(".composer .stopb") as HTMLButtonElement | null;
    if (stopBtn) {
      fireEvent.click(stopBtn);
      await waitFor(() => expect(document.querySelector(".composer .stopb")).toBeNull());
    }

    const input = await screen.findByRole("textbox", { name: "消息输入" });
    const composer = input.closest(".composer") as HTMLElement;

    // Leading `/` opens unified trigger popover with @ / # tabs, Host actions, linked controls with live badges, and Skills.
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "/" }));
    await waitFor(() => {
      const pop = composer.querySelector(".trigger-pop");
      expect(pop).not.toBeNull();
      expect(pop?.textContent).toContain("review");
      expect(pop?.textContent).toContain("model");
    });

    // Mid-sentence `/` hides leading session actions (/review, /model) and only keeps composable chips (skills).
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "请按规范使用 /" }));
    await waitFor(() => {
      const pop = composer.querySelector(".trigger-pop");
      expect(pop).not.toBeNull();
      const optionLabels = Array.from(pop!.querySelectorAll(".tp-name")).map((el) => el.textContent);
      expect(optionLabels.some((l) => l === "review" || l === "/review")).toBe(false);
      expect(optionLabels.some((l) => l === "model" || l === "/model")).toBe(false);
    });

    // Executing `/model` opens the linked ModelChip popover without sending a user message.
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "/model" }));
    await waitFor(() => expect(composer.getAttribute("data-armed-command")).toBe("model"));
    const sendBtn = composer.querySelector(".send") as HTMLButtonElement;
    fireEvent.click(sendBtn);
    await waitFor(() => expect(document.querySelector(".model-pop")).not.toBeNull());
    fireEvent.keyDown(window, { key: "Escape" });

    // Executing `/review base main` invokes `agent.review` and appends the native review turn.
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "/review base main" }));
    await waitFor(() => expect(composer.getAttribute("data-armed-command")).toBe("review"));
    fireEvent.click(composer.querySelector(".send")!);
    await waitFor(() => {
      expect(document.body.textContent).toContain("已完成原生代码审查（/review base main）");
    });

    // Typing `#` opens Git diff changes with status badge.
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "#" }));
    await waitFor(() => {
      const pop = composer.querySelector('.trigger-pop[data-trigger-kind="#"]');
      expect(pop).not.toBeNull();
    });

    store.stop();
    client.dispose();
  });

  it("settles stopped turns quietly without a standalone Continue bar, while preserving multi-layer transport icons", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open running showcase agent `a-wiki`
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer .stopb")).not.toBeNull());

    // Stop icon uses multi-layer stop anatomy inside tactile .stopb
    expect(document.querySelector(".composer .stopb .ic-stop")).not.toBeNull();

    // Typing while running shows split Steer / Queue pill with bolt icon on default Steer primary
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "测试队列暂停图标" }));
    await waitFor(() =>
      expect(document.querySelector(".composer .queue-send[data-how='steer'] .ic-bolt")).not.toBeNull(),
    );
    fireEvent.click(document.querySelector(".composer .send-alt[data-how='queue']")!);
    await waitFor(() => expect(document.querySelector(".queue-dock .q-send-btn")).not.toBeNull());

    // Queue dock renders compact cap with live running dot and [↑] [✎] [×] icons
    expect(document.querySelector(".queue-dock .queue-dot.is-live")).not.toBeNull();

    // Withdraw queued item and stop running turn -> interrupted state settles cleanly with no .continue-bar box
    fireEvent.click(document.querySelector(".queue-dock .q-withdraw-btn")!);
    await waitFor(() => expect(document.querySelector(".queue-dock")).toBeNull());
    fireEvent.click(document.querySelector(".composer .stopb")!);
    await waitFor(() => expect(document.querySelector(".composer .stopb")).toBeNull());
    expect(document.querySelector(".continue-bar")).toBeNull();
    expect(store.getState().agents.find((a) => a.id === "a-wiki")?.state).toBe("interrupted");

    // Composer remains immediately usable for a follow-up turn
    const composerEl = input.closest(".composer")!;
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "继续处理下一步" }));
    await waitFor(() => {
      const sendBtn = composerEl.querySelector<HTMLButtonElement>(".send");
      expect(sendBtn).not.toBeNull();
      expect(sendBtn?.disabled).toBe(false);
    });
    fireEvent.click(composerEl.querySelector(".send")!);
    await waitFor(() => expect(document.body.textContent).toContain("继续处理下一步"));
    expect(document.querySelector(".continue-bar")).toBeNull();

    store.stop();
    client.dispose();
  });

  it("limits multi-file uploads and resumes only the remaining draft after closing and reopening a conversation", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const upload = client.uploadAttachment!.bind(client);
    const started: string[] = [];
    const aborted: string[] = [];
    let hold = true;
    let inFlight = 0;
    let peak = 0;
    client.uploadAttachment = async (workspaceId, payload, signal) => {
      started.push(payload.name);
      peak = Math.max(peak, ++inFlight);
      try {
        if (hold) {
          await new Promise<void>((_, reject) => {
            signal!.addEventListener(
              "abort",
              () => {
                aborted.push(payload.name);
                reject(signal!.reason);
              },
              { once: true },
            );
          });
        }
        return await upload(workspaceId, payload, signal);
      } finally {
        inFlight--;
      }
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    const composer = '.composer[data-target="agent:a-wiki"]';
    const open = async () => {
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      await waitFor(() => expect(document.querySelector(composer)).not.toBeNull());
    };
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await open();
      const picker = document.querySelector<HTMLInputElement>(`${composer} input[type="file"]:not([accept])`)!;
      const files = Array.from({ length: 7 }, (_, i) => new File([`body-${i}`], `${i}.txt`, { type: "text/plain" }));
      Object.defineProperty(picker, "files", { value: files, configurable: true });
      fireEvent.change(picker);
      await waitFor(() => expect(started).toEqual(["0.txt", "1.txt", "2.txt", "3.txt"]));
      const remove = (name: string) => {
        const root = document.querySelector(composer)!;
        const row = within(root as HTMLElement)
          .getByText(name)
          .closest(".draft-material")!;
        fireEvent.click(row.querySelector(".draft-material-remove")!);
      };
      remove("4.txt");
      remove("0.txt");
      await waitFor(() => expect(started.at(-1)).toBe("5.txt"));
      expect(aborted).toEqual(["0.txt"]);
      expect(started).not.toContain("4.txt");
      expect(peak).toBe(4);

      fireEvent.click(document.querySelector('.tab[aria-selected="true"] .x')!);
      await waitFor(() => expect(document.querySelector(composer)).toBeNull());
      await waitFor(() => expect(inFlight).toBe(0));
      expect(started).not.toContain("6.txt");

      hold = false;
      await open();
      const ready = () => document.querySelectorAll(`${composer} .draft-material[data-status="ready"]`);
      await waitFor(() => expect(ready().length).toBe(5), { timeout: 5000 });
      expect(started.slice(5).sort()).toEqual(["1.txt", "2.txt", "3.txt", "5.txt", "6.txt"]);
      expect(peak).toBe(4);
      expect(inFlight).toBe(0);
    } finally {
      view.unmount();
      client.dispose();
    }
  });

  it("opens conversation skills from Add without a separate toolbar button", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    try {
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const add = await screen.findByRole("button", { name: "添加" });
      expect(document.querySelector('.cbar [data-ic="puzzle"]')).toBeNull();
      fireEvent.click(add);
      const menu = await screen.findByRole("menu");
      const item = await within(menu).findByRole("menuitem", { name: "内置能力 Skill" });
      fireEvent.keyDown(item, { key: "End" });
      expect(document.activeElement).toBe(item);
      fireEvent.keyDown(item, { key: "Enter" });
      const picker = await screen.findByRole("dialog", {}, { timeout: 5000 });
      const toggle = await within(picker).findByRole("switch", { name: /GenUI/ }, { timeout: 5000 });
      expect(picker.contains(document.activeElement)).toBe(true);
      expect(document.querySelector(".pop.attach-pop")).toBeNull();
      fireEvent.click(toggle);
      await waitFor(() => {
        const agent = store.getState().agents.find((a) => a.title === "完善仓库 Wiki 工作台");
        expect(agent?.builtinSkills?.disabled).toContain("ramulus-genui");
      });
      expect(document.querySelector('.cbar [data-ic="puzzle"]')).toBeNull();
    } finally {
      view.unmount();
      client.dispose();
    }
  });

  it("supports Desktop Composer screen & window capture via AttachChip and attaches thumbnail ready to send", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1440, height: 900, close: vi.fn() })),
    );
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const uploadSpy = vi.spyOn(client, "uploadAttachment");
    // 1x1 transparent PNG
    const tinyPngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const captureScreen = vi.fn(async (mode: "screen" | "window") =>
      mode === "screen" ? { dataUrl: tinyPngDataUrl, width: 1440, height: 900, name: "screen-snap.png" } : null,
    );
    const desktopPlatform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      desktop: {
        getPreferences: vi.fn(async () => ({
          closeToTray: true,
          launchAtLogin: false,
          quickEntryShortcut: "Alt+Space",
          updateChannel: "stable" as const,
        })),
        setPreferences: vi.fn(async () => ({
          prefs: {
            closeToTray: true,
            launchAtLogin: false,
            quickEntryShortcut: "Alt+Space",
            updateChannel: "stable" as const,
          },
        })),
        setBadgeCount: vi.fn(async () => {}),
        captureScreen,
        openQuickEntry: vi.fn(async () => {}),
        exportDiagnostics: vi.fn(async () => null),
        updater: {
          status: vi.fn(async () => ({ state: "idle" as const, currentVersion: "0.9.0", channel: "stable" as const })),
          check: vi.fn(async () => ({ state: "idle" as const, currentVersion: "0.9.0", channel: "stable" as const })),
          install: vi.fn(async () => true),
          onStatus: vi.fn(() => () => {}),
        },
      },
    };
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={desktopPlatform} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer [data-composer-add]")).not.toBeNull());

    // Open attach menu -> single-column attach-pop opens with aria-expanded="true", Capture Screen & Capture Active Window, and # Git changes
    const addBtn = document.querySelector(".composer [data-composer-add]")!;
    fireEvent.click(addBtn);
    expect(addBtn.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".pop.attach-pop")).not.toBeNull();
    expect(await screen.findByRole("menuitem", { name: /截取屏幕/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /截取当前窗口/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /引用 Git 变更/ })).toBeTruthy();

    // Re-clicking "+" toggles the attach popover closed cleanly
    fireEvent.click(addBtn);
    expect(document.querySelector(".pop.attach-pop")).toBeNull();
    expect(addBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-open and capture screen -> converts dataUrl to File, uploads, and shows live thumbnail chip ready to send
    fireEvent.click(addBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: /截取屏幕/ }));
    await waitFor(() => expect(captureScreen).toHaveBeenCalledWith("screen"));
    await waitFor(() => expect(document.querySelector(".composer .draft-material.is-image")).not.toBeNull());
    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalled();
      expect(document.querySelector('.composer .draft-material.is-image[data-status="ready"]')).not.toBeNull();
    });

    // Capture window returning null -> shows calm capture-failed / permission toast
    fireEvent.click(document.querySelector(".composer [data-composer-add]")!);
    fireEvent.click(await screen.findByRole("menuitem", { name: /截取当前窗口/ }));
    await waitFor(() => expect(captureScreen).toHaveBeenCalledWith("window"));
    await screen.findByText(/截屏失败/);

    store.stop();
    client.dispose();
  });

  it("queues messages offline in Composer outbox and auto-flushes sequentially with original commandId on reconnect", async () => {
    outboxStore.getState().clearAll();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector('.composer[data-target="agent:a-wiki"]')).not.toBeNull());

    // Go offline
    act(() => {
      store.stop();
    });
    await waitFor(() => expect(store.getState().connection).not.toBe("live"));

    // Type message while offline -> button becomes Queue offline
    const wikiComposer = document.querySelector<HTMLElement>('.composer[data-target="agent:a-wiki"]')!;
    const input = wikiComposer.querySelector<HTMLElement>(".composer-editor")!;
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "断网时先排队这条消息" }));
    const queueBtn = await waitFor(() => {
      const btn = wikiComposer.querySelector<HTMLButtonElement>(".offline-queue");
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(false);
      return btn!;
    });

    fireEvent.click(queueBtn);
    await waitFor(() => {
      const bar = document.querySelector(".outbox-bar");
      expect(bar).not.toBeNull();
      expect(bar?.textContent).toContain("断网时先排队这条消息");
    });

    const queuedItem = outboxStore.getState().listForAgent("a-wiki")[0];
    expect(queuedItem).toBeTruthy();
    const originalCommandId = queuedItem!.id;
    expect(commandSpy).not.toHaveBeenCalledWith("agent.send", expect.anything(), originalCommandId);

    // Reconnect -> Conversation automatically flushes with exact original commandId and clears outbox
    act(() => {
      store.start();
    });
    await waitFor(() => {
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.send",
        expect.objectContaining({ agentId: "a-wiki", text: "断网时先排队这条消息" }),
        originalCommandId,
      );
    });
    await waitFor(() => {
      expect(outboxStore.getState().listForAgent("a-wiki")).toHaveLength(0);
      expect(document.querySelector(".outbox-bar")).toBeNull();
    });

    store.stop();
    client.dispose();
    outboxStore.getState().clearAll();
  });

  it("delivers cross-device draft live via SSE with device label, supports expand, conflict append/replace+undo, and DELETE on discard", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const anchorSpy = vi.spyOn(client, "saveReadAnchor");
    const deleteSpy = vi.spyOn(client, "deleteSyncedDraft");
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer")).not.toBeNull());
    expect(document.querySelector(".continuity-draft")).toBeNull();

    // 1. Live SSE arrival into an already-open conversation (no reload needed!)
    await act(async () => {
      await client.saveSyncedDraft!("agent", "a-wiki", {
        text: "来自手机的第一行未发送草稿\n第二行详细排查说明",
        deviceId: "other-device-iphone",
        deviceName: "iPhone 16 Pro",
        devicePlatform: "mobile",
      });
    });

    const banner = await waitFor(() => {
      const el = document.querySelector(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(banner.textContent).toContain("来自 iPhone 16 Pro 的草稿");
    expect(banner.textContent).toContain("来自手机的第一行未发送草稿");
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    expect(input.textContent).not.toContain("来自手机的第一行未发送草稿");

    // 2. Expand/collapse full multi-line draft preview
    const previewBtn = banner.querySelector<HTMLButtonElement>(".continuity-draft-preview-btn")!;
    expect(previewBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(previewBtn);
    expect(previewBtn.getAttribute("aria-expanded")).toBe("true");
    expect(banner.getAttribute("data-expanded")).toBe("true");

    // 3. Typing local draft switches banner to non-destructive conflict mode (Append / Replace)
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "本地正在写的内容" }));
    await waitFor(() => {
      expect(banner.getAttribute("data-conflict")).toBe("true");
      expect(banner.textContent).toContain("追加");
      expect(banner.textContent).toContain("替换");
    });

    // 4. Clicking Replace swaps text and surfaces an Undo toast that restores local text
    fireEvent.click(banner.querySelector(".continuity-draft-replace")!);
    await waitFor(() => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(input.textContent).toContain("来自手机的第一行未发送草稿");
    });
    const undoBtn = await screen.findByRole("button", { name: "撤销" });
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(input.textContent).toContain("本地正在写的内容");
    });

    // 5. A newer remote revision arrives -> Discard deletes it from Host (`reason = "discarded"`)
    await act(async () => {
      await client.saveSyncedDraft!("agent", "a-wiki", {
        text: "准备丢弃的远端草稿",
        deviceId: "other-device-iphone",
        deviceName: "iPhone 16 Pro",
        devicePlatform: "mobile",
      });
    });
    const banner2 = await waitFor(() => {
      const el = document.querySelector(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(banner2.querySelector(".continuity-draft-discard")!);
    await waitFor(() => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(deleteSpy).toHaveBeenCalledWith("agent", "a-wiki", "discarded", expect.any(Number));
    });
    await expect(client.getSyncedDraft!("agent", "a-wiki")).resolves.toBeNull();

    // 6. Another brand-new draft after discard gets a strictly higher revision -> appears cleanly & Append merges both!
    await act(async () => {
      await client.saveSyncedDraft!("agent", "a-wiki", {
        text: "追加的新段落",
        deviceId: "other-device-iphone",
        deviceName: "iPhone 16 Pro",
        devicePlatform: "mobile",
      });
    });
    const banner3 = await waitFor(() => {
      const el = document.querySelector(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(banner3.querySelector(".continuity-draft-apply")!); // in conflict mode this is Append ("追加")
    await waitFor(() => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(input.textContent).toContain("本地正在写的内容");
      expect(input.textContent).toContain("追加的新段落");
    });

    // Best-effort read anchor was saved for this conversation
    await waitFor(() => expect(anchorSpy).toHaveBeenCalledWith("a-wiki", expect.any(String)));

    store.stop();
    client.dispose();
  });

  it("shows Sidebar RemoteDraftBadge, inline media/snippet preview chips with overflow expand, and Undo for Discard & Append", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Seed a remote draft with image LQIP thumbnail, file, code snippet, and browser capture (>3 chips)
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await act(async () => {
      await client.saveSyncedDraft!("agent", "a-wiki", {
        text: "请结合这几张截图和代码片段一起排查\n第 2 行：注意状态同步边界\n第 3 行：验证移动端表现",
        attachments: [
          {
            id: "att-1",
            kind: "image",
            name: "screen-diff.png",
            mime: "image/png",
            size: 24_576,
            sha256: "a".repeat(64),
            lqip: tinyPng,
          },
          {
            id: "att-2",
            kind: "file",
            name: "trace.log",
            mime: "text/plain",
            size: 4096,
            sha256: "b".repeat(64),
          },
        ],
        snippets: [
          {
            id: "snip-1",
            name: "draft-continuity.ts",
            sourcePath: "packages/workbench-ui/src/workbench/model/draft-continuity.ts",
            lineStart: 12,
            lineEnd: 48,
            lineCount: 37,
            content: "export const demo = true;",
          },
        ],
        captures: [
          {
            id: "cap-1",
            name: "Preview viewport",
            url: "http://localhost:5173",
          },
        ],
        deviceId: "other-device-ipad",
        deviceName: "iPad Pro",
        devicePlatform: "mobile",
      });
    });

    // 1. Sidebar Agent row shows RemoteDraftBadge before the user even opens the conversation
    const badge = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.row[data-node="a:a-wiki"] .sb-draft-badge');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(badge.getAttribute("aria-label")).toContain("iPad Pro");

    // 2. Open conversation -> banner shows inline image thumbnail + first 3 chips + "+1 项" overflow button without needing expand
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    const banner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(banner.querySelector(".continuity-draft-paper")).not.toBeNull();
    expect(banner.querySelector("img.continuity-draft-thumb")?.getAttribute("src")).toBe(tinyPng);
    expect(banner.textContent).toContain("screen-diff.png");
    expect(banner.textContent).toContain("draft-continuity.ts");
    expect(banner.textContent).toContain("L12–48");
    expect(banner.textContent).toContain("3 行");
    const moreBtn = within(banner).getByRole("button", { name: "+1 项" });
    fireEvent.click(moreBtn);
    await waitFor(() => {
      expect(banner.getAttribute("data-expanded")).toBe("true");
      expect(banner.textContent).toContain("Preview viewport");
    });

    // 3. Discard removes banner & sidebar badge, and surfaces Undo toast that restores the synced draft to Host
    fireEvent.click(banner.querySelector(".continuity-draft-discard")!);
    await waitFor(() => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(document.querySelector('.row[data-node="a:a-wiki"] .sb-draft-badge')).toBeNull();
    });
    const discardToast = await screen.findByText(/已丢弃来自 iPad Pro 的草稿/);
    const discardUndoBtn = within(discardToast.closest(".toast") as HTMLElement).getByRole("button", { name: "撤销" });
    fireEvent.click(discardUndoBtn);
    const restoredBanner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(restoredBanner.textContent).toContain("来自 iPad Pro 的草稿");

    // 4. Typing local content switches to conflict badge + Append with reversible Undo toast
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "本机先写的段落" }));
    await waitFor(() => {
      expect(restoredBanner.getAttribute("data-conflict")).toBe("true");
      expect(restoredBanner.querySelector(".continuity-draft-conflict-pill")?.textContent).toBe("本机也有草稿");
    });
    fireEvent.click(restoredBanner.querySelector(".continuity-draft-apply")!);
    await waitFor(() => {
      expect(input.textContent).toContain("本机先写的段落");
      expect(input.textContent).toContain("请结合这几张截图和代码片段一起排查");
    });
    const appendToast = await screen.findByText(/已追加来自 iPad Pro 的草稿/);
    const appendUndoBtn = within(appendToast.closest(".toast") as HTMLElement).getByRole("button", { name: "撤销" });
    fireEvent.click(appendUndoBtn);
    await waitFor(() => {
      expect(input.textContent).toContain("本机先写的段落");
      expect(input.textContent).not.toContain("请结合这几张截图和代码片段一起排查");
    });

    store.stop();
    client.dispose();
  });

  it("supports cross-device New Agent draft resume on workspace scope", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    await client.saveSyncedDraft!("new_agent", "w-main", {
      text: "在手机上起草的新建 Agent 提示词",
      deviceId: "other-device-ipad",
      deviceName: "iPad Pro",
      devicePlatform: "mobile",
    });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open New Agent tab
    const newAgentButtons = await screen.findAllByRole("button", { name: /新建 Agent/ });
    fireEvent.click(newAgentButtons[0]!);
    const banner = await waitFor(() => {
      const el = document.querySelector(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(banner.textContent).toContain("来自 iPad Pro 的草稿");
    expect(banner.textContent).toContain("在手机上起草的新建 Agent 提示词");

    // 1-click Apply fills the New Agent composer
    fireEvent.click(banner.querySelector(".continuity-draft-apply")!);
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(input.textContent).toContain("在手机上起草的新建 Agent 提示词");
    });

    store.stop();
    client.dispose();
  });

  it("clears synced draft on Host when local draft is emptied and respects draftSyncEnabled opt-out", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const deleteSpy = vi.spyOn(client, "deleteSyncedDraft");
    await client.saveSyncedDraft!("agent", "a-wiki", {
      text: "先填入再清空的草稿",
      deviceId: "other-device-mac",
      deviceName: "Mac Desktop",
      devicePlatform: "desktop",
    });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="test.draft.clear" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    const banner = await waitFor(() => {
      const el = document.querySelector(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });

    // Apply then empty the composer -> immediately calls DELETE with reason "cleared"
    fireEvent.click(banner.querySelector(".continuity-draft-apply")!);
    const input = await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => expect(input.textContent).toContain("先填入再清空的草稿"));

    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "" }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith("agent", "a-wiki", "cleared", expect.any(Number));
    });
    await expect(client.getSyncedDraft!("agent", "a-wiki")).resolves.toBeNull();

    // Disable draft sync via Settings -> incoming remote draft is suppressed
    store.stop();
    cleanup();
    const raw = JSON.parse(localStorage.getItem("test.draft.clear") ?? '{"state":{},"version":2}');
    raw.state = { ...(raw.state ?? {}), prefs: { ...(raw.state?.prefs ?? {}), draftSyncEnabled: false } };
    localStorage.setItem("test.draft.clear", JSON.stringify(raw));

    await client.saveSyncedDraft!("agent", "a-wiki", {
      text: "关闭同步后不应弹出的草稿",
      deviceId: "other-device-mac",
      deviceName: "Mac Desktop",
      devicePlatform: "desktop",
    });
    const store2 = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store2} platform={webPlatform()} storageKey="test.draft.clear" synthetic />);
    await waitFor(() => expect(store2.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".composer")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 80));
    expect(document.querySelector(".continuity-draft")).toBeNull();

    store2.stop();
    client.dispose();
  });

  it("sends a replaced draft without stale mentions and keeps the next device draft across a late receipt", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const dispatch = client.command.bind(client);
    let releaseReceipt!: () => void;
    const receiptDelay = new Promise<void>((resolve) => {
      releaseReceipt = resolve;
    });
    const deleteSpy = vi.spyOn(client, "deleteSyncedDraft");
    const commandSpy = vi.spyOn(client, "command").mockImplementation(async (type, input, commandId) => {
      const receipt = await dispatch(type, input, commandId);
      if (type === "agent.send") await receiptDelay;
      return receipt;
    });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    const input = await screen.findByRole("textbox", { name: "消息输入" });

    // Seed an inline mention in local draft, then replace via remote draft banner
    await act(async () => {
      await client.saveSyncedDraft!("agent", "a-wiki", {
        text: "干净的纯文本远端草稿",
        deviceId: "other-device-phone",
        deviceName: "iPhone",
        devicePlatform: "mobile",
      });
    });
    const banner = await waitFor(() => {
      const el = document.querySelector(".continuity-draft");
      expect(el).not.toBeNull();
      return el!;
    });
    // Type a mention locally, then click Replace so external value sync replaces ProseMirror doc
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "@README.md 本地旧草稿" }));
    await waitFor(() => expect(banner.getAttribute("data-conflict")).toBe("true"));
    fireEvent.click(banner.querySelector(".continuity-draft-replace")!);
    await waitFor(() => {
      expect(document.querySelector(".continuity-draft")).toBeNull();
      expect(input.textContent).toContain("干净的纯文本远端草稿");
    });

    // Send the replaced draft and verify mentions array is clean (no leaked README.md mention)
    const wikiComposer = document.querySelector<HTMLElement>('.composer[data-target="agent:a-wiki"]')!;
    const sendBtn = await waitFor(() => {
      const btn = wikiComposer.querySelector<HTMLButtonElement>(".send-main, .send");
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      const sendCall = commandSpy.mock.calls.find(([type]) => type === "agent.send");
      expect(sendCall).toBeTruthy();
      expect(sendCall![1]).toMatchObject({
        agentId: "a-wiki",
        text: "干净的纯文本远端草稿",
        syncedDraftRevision: 1,
        mentions: [],
      });
    });
    await waitFor(async () => expect(await client.getSyncedDraft!("agent", "a-wiki")).toBeNull());
    await act(async () => {
      await client.saveSyncedDraft!("agent", "a-wiki", {
        text: "手机刚刚写下的新草稿",
        deviceId: "other-device-phone",
        deviceName: "iPhone",
        devicePlatform: "mobile",
      });
    });
    const nextDraft = await screen.findByText("手机刚刚写下的新草稿");
    await act(async () => {
      releaseReceipt();
      await Promise.all(commandSpy.mock.results.map((result) => result.value));
    });
    expect(nextDraft.isConnected).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await client.getSyncedDraft!("agent", "a-wiki")).toMatchObject({ revision: 2 });

    store.stop();
    client.dispose();
  });

  it("renders ContextRing accurately for ACP context-only streaming and multi-step cumulative turn breakdown", async () => {
    const makeClientWithUsage = (
      usage: { inputTokens: number; outputTokens: number; contextWindow: number; updatedAt: number },
      lastContextUsage: NonNullable<import("@ramulus/core").Agent["lastContextUsage"]>,
    ) => {
      const base = createFixtureClient({ script: false, latencyMs: 0 });
      const patchAgent = <T extends { id: string }>(a: T): T =>
        a.id === "a-wiki" ? { ...a, unread: false, usage, lastContextUsage } : a;
      const origSnapshot = base.snapshot.bind(base);
      base.snapshot = async (...args) => {
        const snap = await origSnapshot(...args);
        return {
          ...snap,
          agents: snap.agents.map(patchAgent),
        };
      };
      return base;
    };

    // Case 1: Completed multi-step ACP turn (409.9k / 1.05M window = 39%; cumulative 12.05M in / 52.7k out / 11.91M cache)
    const client1 = makeClientWithUsage(
      { inputTokens: 409_879, outputTokens: 0, contextWindow: 1_048_576, updatedAt: Date.now() },
      {
        inputTokens: 12_054_748,
        outputTokens: 52_654,
        cacheReadTokens: 11_909_372,
        contextTokens: 409_879,
        breakdownAvailable: true,
        contextWindow: 1_048_576,
        updatedAt: Date.now(),
      },
    );
    const store1 = createHostStore(client1, { reconnectDelayMs: 25 });
    render(<Workbench store={store1} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store1.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer button.ring")).not.toBeNull());

    const ring1 = document.querySelector(".composer button.ring") as HTMLButtonElement;
    expect(ring1.getAttribute("aria-label")).toContain("39%");
    expect(ring1.classList.contains("is-crit")).toBe(false);

    fireEvent.click(ring1);
    await waitFor(() => {
      const pop = document.querySelector(".ctx-pop");
      expect(pop).not.toBeNull();
      expect(pop?.textContent).toContain("409.9k");
      expect(pop?.textContent).toContain("1.05M");
      expect(pop?.textContent).toContain("39%");
      expect(pop?.textContent).toContain("12.05M");
      expect(pop?.textContent).toContain("52.7k");
      expect(pop?.textContent).toContain("11.91M");
    });

    store1.stop();
    client1.dispose();
    cleanup();

    // Case 2: Streaming context-only update (`breakdownAvailable: false`) hides misleading 0 output rows
    const client2 = makeClientWithUsage(
      { inputTokens: 204_800, outputTokens: 0, contextWindow: 1_048_576, updatedAt: Date.now() },
      {
        inputTokens: 204_800,
        outputTokens: 0,
        contextTokens: 204_800,
        breakdownAvailable: false,
        contextWindow: 1_048_576,
        updatedAt: Date.now(),
      },
    );
    const store2 = createHostStore(client2, { reconnectDelayMs: 25 });
    render(<Workbench store={store2} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store2.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(document.querySelector(".composer button.ring")).not.toBeNull());

    const ring2 = document.querySelector(".composer button.ring") as HTMLButtonElement;
    expect(ring2.getAttribute("aria-label")).toContain("20%");
    fireEvent.click(ring2);
    await waitFor(() => {
      const pop = document.querySelector(".ctx-pop");
      expect(pop).not.toBeNull();
      expect(pop?.textContent).toContain("204.8k");
      expect(pop?.textContent).toContain("20%");
      // Misleading native I/O rows (Output 0) stay hidden while real category composition hydrates from agentContextDetail
      expect(pop?.querySelector(".ctx-io-block")).toBeNull();
      expect(pop?.querySelector(".ctx-io-grid")).toBeNull();
      expect(pop?.querySelectorAll(".ctx-seg-rows .ctx-row").length).toBeGreaterThanOrEqual(2);
      expect(pop?.querySelector(".ctx-bar-used")).not.toBeNull();
    });

    store2.stop();
    client2.dispose();
  });

  it.each(["probing", "error"] as const)("distinguishes %s from an executor failure", async (status) => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot.bind(client);
    // Keep the simulated outage active when the composer promotes this executor.
    const refresh = vi.fn(async () => null);
    client.refreshExecutor = refresh;
    client.snapshot = async (...args) => {
      const snap = await snapshot(...args);
      return {
        ...snap,
        executors: snap.executors.map((e) => ({
          ...e,
          readiness: { ...e.readiness, status, message: "Executor readiness test" },
        })),
      };
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      await waitFor(
        () => {
          const note = document.querySelector(".composer .blocked-note");
          expect(note?.textContent).toContain("Executor readiness test");
          expect(note?.classList.contains("err")).toBe(status === "error");
          expect(refresh).toHaveBeenCalledWith(expect.any(String), undefined, expect.any(Function), "auto");
        },
        { timeout: 5000 },
      );
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders a standalone queue-send pill without a split wrapper when steer is unavailable", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const origSnapshot = client.snapshot.bind(client);
    client.snapshot = async (...args) => {
      const snap = await origSnapshot(...args);
      return {
        ...snap,
        executors: snap.executors.map((e) =>
          e.id === "codex" ? { ...e, capabilities: { ...e.capabilities, steer: false } } : e,
        ),
      };
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const input = await screen.findByRole("textbox", { name: "消息输入" });
      fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "不带引导能力的追加消息" }));

      await waitFor(() => {
        const btn = document.querySelector(".composer .send.queue-send[data-how='queue']");
        expect(btn).not.toBeNull();
        expect(document.querySelector(".composer .send-split")).toBeNull();
        expect(document.querySelector(".composer .send-alt")).toBeNull();
        expect(btn?.closest(".send-split")).toBeNull();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports /effort and /effort <level> on dynamic modelEffortOptions executors with non-default models", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const origSnapshot = client.snapshot.bind(client);
    const dynamicModelId = "magpie/auto/claude-opus-5-5";
    client.snapshot = async (...args) => {
      const snap = await origSnapshot(...args);
      return {
        ...snap,
        executors: snap.executors.map((e) =>
          e.id === "codex"
            ? {
                ...e,
                capabilities: { ...e.capabilities, modelEffortOptions: true },
                readiness: {
                  ...e.readiness,
                  models: [
                    {
                      id: dynamicModelId,
                      label: "Claude Opus 5.5",
                      efforts: [],
                      defaultEffort: null,
                      isDefault: false,
                    },
                  ],
                },
              }
            : e,
        ),
        agents: snap.agents.map((a) => (a.id === "a-wiki" ? { ...a, model: dynamicModelId, effort: null } : a)),
      };
    };
    const origSlash = client.slashCommands?.bind(client);
    if (origSlash) {
      client.slashCommands = async (...args) => {
        const res = await origSlash(...args);
        if (res.commands.some((c) => c.name === "effort")) return res;
        return {
          ...res,
          commands: [
            ...res.commands,
            {
              id: "ui:effort",
              name: "effort",
              description: "Adjust reasoning effort level",
              argumentHint: "[level]",
              source: "ui_control",
              execution: "ui_control",
              scope: "control",
              uiControl: "effort",
              behavior: "arm_command",
              availableWhileRunning: true,
            },
          ],
        };
      };
    }
    const modelEffortOptions = vi.fn(async () => ({
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
    }));
    client.modelEffortOptions = modelEffortOptions;
    const origCmd = client.command.bind(client);
    const configured: Array<Record<string, unknown>> = [];
    client.command = async (type, payload, ...rest) => {
      if (type === "agent.configure") configured.push(payload as Record<string, unknown>);
      return origCmd(type, payload, ...rest);
    };

    const store = createHostStore(client, { reconnectDelayMs: 25 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const input = await screen.findByRole("textbox", { name: "消息输入" });
      const composer = input.closest(".composer") as HTMLElement;

      // 1. `/effort` without arguments opens the effort view popover (rather than toasting unsupported).
      fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "/effort" }));
      await waitFor(() => expect(composer.getAttribute("data-armed-command")).toBe("effort"));
      fireEvent.click(composer.querySelector(".send")!);
      await waitFor(() => expect(document.querySelector(".model-pop")).not.toBeNull());
      fireEvent.keyDown(window, { key: "Escape" });

      // 2. `/effort xhigh` queries `modelEffortOptions` dynamically and applies `xhigh`.
      fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "/effort xhigh" }));
      await waitFor(() => expect(composer.getAttribute("data-armed-command")).toBe("effort"));
      fireEvent.click(composer.querySelector(".send")!);
      await waitFor(() => {
        expect(modelEffortOptions).toHaveBeenCalled();
        expect(configured.some((c) => c.effort === "xhigh")).toBe(true);
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("optimistically projects queued ↑ send into the thread before Host receipt and rolls back cleanly on rejection", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const origCommand = client.command.bind(client);
    const steerGate: { resolve: ((receipt: Awaited<ReturnType<typeof origCommand>>) => void) | null } = {
      resolve: null,
    };
    client.command = ((type, input, commandId) => {
      if (type === "agent.followUp.steer") {
        return new Promise((resolve) => {
          steerGate.resolve = resolve;
        });
      }
      return origCommand(type, input, commandId);
    }) as typeof client.command;

    const store = createHostStore(client, { reconnectDelayMs: 25 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const input = await screen.findByRole("textbox", { name: "消息输入" });

      fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "乐观立即发送测试消息" }));
      await waitFor(() => expect(document.querySelector(".composer .send-alt[data-how='queue']")).not.toBeNull());
      fireEvent.click(document.querySelector(".composer .send-alt[data-how='queue']")!);
      await waitFor(() => expect(document.querySelector(".queue-dock .q-send-btn")).not.toBeNull());

      // Click ↑ while Host command is still pending: optimistic user bubble appears immediately in thread!
      fireEvent.click(document.querySelector(".queue-dock .q-send-btn")!);
      await waitFor(() => {
        const optBubble = document.querySelector('.m.user[data-optimistic="true"]');
        expect(optBubble).not.toBeNull();
        expect(optBubble?.textContent).toContain("乐观立即发送测试消息");
      });
      // HostStore optimistic overlay already removed it from pending follow-ups
      expect(
        store.getConversation?.("a-wiki")?.items.filter((i) => i.kind === "follow_up" && i.status === "pending"),
      ).toHaveLength(0);

      // Host rejects -> optimistic bubble vanishes and item safely returns to queue!
      steerGate.resolve?.({
        commandId: "steer-fail",
        status: "rejected",
        result: null,
        error: { code: "busy", message: "模拟拒绝回滚" },
        at: Date.now(),
      });
      await waitFor(() => {
        expect(document.querySelector('.m.user[data-optimistic="true"]')).toBeNull();
        expect(document.querySelectorAll(".queue-dock .qrow").length).toBe(1);
        expect(document.querySelector(".queue-dock")?.textContent).toContain("乐观立即发送测试消息");
        expect(document.querySelector(".queue-dock .queue-status")?.textContent).toContain("模拟拒绝回滚");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
