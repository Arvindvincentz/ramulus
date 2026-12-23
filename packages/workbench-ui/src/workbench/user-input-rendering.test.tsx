// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Mention } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { Markdown } from "../markdown.tsx";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor.tsx";
import {
  buildDocContentFromTextAndTokens,
  classifyLongPaste,
  computeNewlineContinuation,
  formatSnippetForPrompt,
  htmlToCleanMarkdown,
  safeCodeFence,
} from "./model/composer-markdown.ts";
import {
  CompactInlineText,
  compactUserPreviewText,
  hasRichUserMarkdown,
  protectMentionsOutsideCode,
  UserMessageContent,
} from "./UserMessageContent.tsx";

afterEach(() => {
  cleanup();
});

describe("UserMessageContent — structured prompt rendering, HTML safety, mentions & visual folding", () => {
  it("renders structured Markdown prompts (bold, inline code, nested lists, blockquotes) while keeping single newlines", () => {
    const prompt = [
      "Perform a deep audit:",
      "Line two after single newline",
      "",
      "1. **React rendering & State subscriptions**:",
      "   - Context providers (`Shell`, `ui-store`, `draft-store`): broad updates.",
      "   - `useSyncExternalStore` selectors.",
      "",
      "> Quoted context line",
    ].join("\n");

    expect(hasRichUserMarkdown(prompt)).toBe(true);
    expect(hasRichUserMarkdown("Just a normal short message")).toBe(false);

    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={prompt} foldable={false} />
      </I18nProvider>,
    );

    expect(container.querySelector(".prose-u strong")?.textContent).toBe("React rendering & State subscriptions");
    const codes = [...container.querySelectorAll(".prose-u code")].map((el) => el.textContent);
    expect(codes).toContain("Shell");
    expect(codes).toContain("ui-store");
    expect(codes).toContain("useSyncExternalStore");
    // Note: happy-dom's DOMPurify unwraps a single outer block root tag per sanitized fragment;
    // verify rendered inner list items, nested <ul>, line breaks, and quoted paragraph content here
    // (real Chromium DOM <ol>/<blockquote>/<p> is verified in browser acceptance).
    expect(container.querySelectorAll(".prose-u li").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelector(".prose-u ul")).not.toBeNull();
    expect(container.querySelector(".prose-u")?.textContent).toContain("Quoted context line");
    // Single newline preserved via <br> (`breaks: true`)
    expect(container.querySelector(".prose-u br")).not.toBeNull();
  });

  it("escapes literal HTML, JSX, XML tags and TypeScript generics verbatim instead of stripping them", () => {
    const prompt = 'Check `<T>` and raw <USER_REQUEST> and <div className="x">hello</div> and Array<string>';
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={prompt} foldable={false} />
      </I18nProvider>,
    );

    expect(container.textContent).toContain("<USER_REQUEST>");
    expect(container.textContent).toContain('<div className="x">hello</div>');
    expect(container.textContent).toContain("Array<string>");
    // Never creates a live <div class="x"> element from user input
    expect(container.querySelector(".prose-u div.x")).toBeNull();
  });

  it("renders fenced code via compact CodeBlock (40-line fold) without executing HTML/GenUI sandboxes", () => {
    const shortCode = Array.from({ length: 16 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const longCode = Array.from({ length: 45 }, (_, i) => `const y${i} = ${i};`).join("\n");
    const prompt = `Inspect this:\n\`\`\`html\n<script>alert(1)</script>\n${shortCode}\n\`\`\`\n\nAnd long:\n\`\`\`ts\n${longCode}\n\`\`\``;
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={prompt} foldable={false} />
      </I18nProvider>,
    );

    expect(container.querySelector("iframe")).toBeNull();
    const codeCards = container.querySelectorAll(".prose-u .rich-code.is-compact");
    expect(codeCards).toHaveLength(2);
    expect(codeCards[0]?.getAttribute("data-folded")).toBeNull();
    expect(codeCards[1]?.getAttribute("data-folded")).toBe("true");
  });

  it("protects mentions outside code spans/fences with strict boundaries and keeps them clickable inside lists", () => {
    const mentions: Mention[] = [
      { kind: "file", ref: "src/my_file_name.ts", label: "my_file_name.ts" },
      { kind: "command", ref: "run", label: "run" },
    ];
    const text = [
      "- Inspect @src/my_file_name.ts carefully",
      "- Keep `@src/my_file_name.ts` literal inside inline code",
      "- Do not match https://example.com/runner",
      "```ts",
      "// @src/my_file_name.ts and /run inside code fence",
      "```",
    ].join("\n");

    const protectedRes = protectMentionsOutsideCode(text, mentions);
    expect(protectedRes.slots).toHaveLength(1);
    expect(protectedRes.slots[0]?.mention.ref).toBe("src/my_file_name.ts");

    const onOpenFile = vi.fn();
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={text} mentions={mentions} onOpenFile={onOpenFile} foldable={false} />
      </I18nProvider>,
    );

    const fileBtns = container.querySelectorAll("button.inline-material.is-file");
    expect(fileBtns).toHaveLength(1);
    expect(fileBtns[0]?.textContent).toContain("my_file_name.ts");
    // Underscores in @src/my_file_name.ts were NOT mangled into <em>
    expect(container.querySelector(".prose-u em")).toBeNull();
    fireEvent.click(fileBtns[0]!);
    expect(onOpenFile).toHaveBeenCalledWith("src/my_file_name.ts");
  });

  it("labels only leading catalog-backed goal commands with a quiet caption and keeps raw text intact", () => {
    const show = (
      text: string,
      kind: "command" | "skill",
      ref: "autopilot" | "goal" | "grind" = "autopilot",
      rawMode = false,
    ) => (
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={text} mentions={[{ kind, ref, label: ref }]} rawMode={rawMode} />
      </I18nProvider>
    );
    const text = "/autopilot --max-ai-credits 5 **Verify**";
    const ui = render(show(text, "command"));
    expect(ui.container.querySelector(".user-goal-caption")?.textContent).toContain("Sent as /autopilot");
    expect(ui.container.querySelector(".prose-u strong")?.textContent).toBe("Verify");
    expect(ui.container.querySelector(".prose-u")?.textContent).not.toContain("/autopilot");
    ui.rerender(show("/goal Ship the tucked shelf", "command", "goal"));
    expect(ui.container.querySelector(".user-goal-caption")?.textContent).toContain("Sent as goal");
    expect(ui.container.querySelector(".prose-u")?.textContent?.trim()).toBe("Ship the tucked shelf");
    ui.rerender(show("/grind Fix failing specs", "command", "grind"));
    expect(ui.container.querySelector(".user-goal-caption")?.textContent).toContain("Sent as /grind");
    expect(ui.container.querySelector(".prose-u")?.textContent?.trim()).toBe("Fix failing specs");
    // Control subcommands stay verbatim without a "Sent as goal" caption.
    ui.rerender(show("/goal status", "command", "goal"));
    expect(ui.container.querySelector(".user-goal-caption")).toBeNull();
    ui.rerender(show(text, "command", "autopilot", true));
    expect(ui.container.querySelector(".user-goal-caption")).toBeNull();
    expect(ui.container.textContent).toContain("**Verify**");
    ui.rerender(show(text, "skill"));
    expect(ui.container.querySelector(".user-goal-caption")).toBeNull();
    ui.rerender(show(`Explain ${text}`, "command"));
    expect(ui.container.querySelector(".user-goal-caption")).toBeNull();
  });

  it("keeps detailed multi-point prompts uncollapsed and only folds extreme walls of text without slicing DOM text", () => {
    const detailedPrompt = [
      "我现在遇到一个问题就是针对账号登录的",
      "",
      "首先是这样的场景老出问题",
      "",
      "1. 账号限流了，然后我通过别的切号的方式把账号已经切好了，新开tab也正常但是一回来接着聊以前的还是接着报错",
      "2. 报错的那个uiux感觉不够友好不够优雅，而且按钮和乱七八糟的东西太多了比如说那个消息记录不知道有什么必要",
      "3. 账号切换的时候，选择有点太多太乱了，把一些重要的往前放标一下推荐，然后cli/tui的视窗开大一点啊现在那个太小了吧不够用",
      "4. 当前的有一些其他特殊登录方式/使用方式的似乎检测不到，比如说我本地omp其实是能用的是有一个网关",
      "",
      "把这些深思熟虑的好好考虑好再做做的彻底一下啊记得一定要注重uiux要做的优雅",
    ].join("\n");
    const detailedView = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={detailedPrompt} />
      </I18nProvider>,
    );
    expect(detailedView.container.querySelector(".user-msg-clip")?.getAttribute("data-collapsed")).toBeNull();
    expect(detailedView.container.querySelector("button.user-fold-btn")).toBeNull();
    detailedView.unmount();

    const singleLongPara = "Long continuous prompt text ".repeat(150);
    const { container, rerender } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={singleLongPara} />
      </I18nProvider>,
    );

    const clip = container.querySelector(".user-msg-clip");
    expect(clip?.getAttribute("data-collapsed")).toBe("true");
    // Complete DOM remains intact (zero string slicing, zero stray `…`)
    expect(clip?.textContent?.trim()).toBe(singleLongPara.trim());
    const foldBtn = container.querySelector("button.user-fold-btn");
    expect(foldBtn?.textContent).toBe("Show full message");
    expect(foldBtn?.textContent).not.toContain("1 lines");

    // forceExpanded (e.g. in-chat find match) auto-expands immediately
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent text={singleLongPara} forceExpanded />
      </I18nProvider>,
    );
    expect(container.querySelector(".user-msg-clip")?.getAttribute("data-collapsed")).toBeNull();
  });

  it("enforces strict scrollHeight + hysteresis folding (uncollapsed at 760px, collapsed above 840px, top collapse only above 1400px)", () => {
    const measuredPrompt = Array.from({ length: 18 }, (_, i) => `Line ${i + 1}: detailed user instructions here.`).join(
      "\n",
    );
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    let fakeScrollHeight = 760;
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return fakeScrollHeight;
      },
    });
    try {
      const { container, rerender } = render(
        <I18nProvider i18n={createI18n("en")}>
          <UserMessageContent text={measuredPrompt} />
        </I18nProvider>,
      );
      expect(container.querySelector(".user-msg-clip")?.getAttribute("data-collapsed")).toBeNull();
      expect(container.querySelector("button.user-fold-btn")).toBeNull();

      // Exceeding 600 + 240 = 840px triggers folding
      fakeScrollHeight = 920;
      rerender(
        <I18nProvider i18n={createI18n("en")}>
          <UserMessageContent text={`${measuredPrompt}\nExtra`} />
        </I18nProvider>,
      );
      expect(container.querySelector(".user-msg-clip")?.getAttribute("data-collapsed")).toBe("true");
      fireEvent.click(container.querySelector<HTMLButtonElement>("button.user-fold-btn")!);
      // Below VERY_TALL_PX (1400px), no duplicate top collapse button appears
      expect(container.querySelector(".user-fold-top")).toBeNull();

      // Above VERY_TALL_PX (1400px), top compact collapse button appears when expanded
      fakeScrollHeight = 1480;
      rerender(
        <I18nProvider i18n={createI18n("en")}>
          <UserMessageContent text={`${measuredPrompt}\nExtra\nMore`} />
        </I18nProvider>,
      );
      expect(container.querySelector(".user-fold-top")).not.toBeNull();
    } finally {
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScrollHeight);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
    }
  });

  it("supports rawMode view displaying exact Markdown syntax alongside clickable mentions", () => {
    const onOpenFile = vi.fn();
    const mentions: Mention[] = [{ kind: "file", ref: "src/app.ts", label: "app.ts" }];
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <UserMessageContent
          text="**Bold** check @src/app.ts"
          mentions={mentions}
          rawMode
          foldable={false}
          onOpenFile={onOpenFile}
        />
      </I18nProvider>,
    );

    expect(container.querySelector(".bubble-raw")?.textContent).toContain("**Bold**");
    expect(container.querySelector("strong")).toBeNull();
    const chip = container.querySelector("button.inline-material.is-file");
    expect(chip).not.toBeNull();
    fireEvent.click(chip!);
    expect(onOpenFile).toHaveBeenCalledWith("src/app.ts");
  });

  it("formats compact single-line previews cleanly for QueueDock", () => {
    expect(compactUserPreviewText("## **Audit** `Thread.tsx` performance")).toBe("Audit Thread.tsx performance");
    const { container } = render(<CompactInlineText text="- **Fix** `ComposerEditor` paste" />);
    expect(container.querySelector("strong")?.textContent).toBe("Fix");
    expect(container.querySelector("code.q-inline-code")?.textContent).toBe("ComposerEditor");
  });
});

describe("ComposerEditor — live Markdown decorations, trigger guards, smart paste, formatting & token hydration", () => {
  it("renders live Markdown decorations (headings, hanging-indent lists, code fences, inline code, bold, quotes)", () => {
    const md = [
      "# Audit Plan",
      "1. **React rendering** with `useUi`",
      "  - Nested bullet",
      "> Quoted line",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const { container } = render(
      <ComposerEditor value={md} placeholder="Type..." ariaLabel="Editor" onChange={() => {}} />,
    );

    expect(container.querySelector(".composer-editor p.cm-heading.cm-h1")).not.toBeNull();
    expect(container.querySelector(".composer-editor .cm-bold")?.textContent).toBe("React rendering");
    expect(container.querySelector(".composer-editor .cm-code")?.textContent).toBe("useUi");
    expect(container.querySelector(".composer-editor .cm-code-edge.is-start")?.textContent).toBe("`");
    expect(container.querySelector(".composer-editor .cm-code-edge.is-end")?.textContent).toBe("`");
    const lists = container.querySelectorAll(".composer-editor p.cm-list");
    expect(lists).toHaveLength(2);
    expect(lists[0]?.getAttribute("style")).toContain("--cm-hang:");
    expect(container.querySelector(".composer-editor p.cm-quote")).not.toBeNull();
    expect(container.querySelector(".composer-editor p.cm-fence-line.is-open")).not.toBeNull();
    expect(container.querySelector(".composer-editor p.cm-fence-line.is-body")).not.toBeNull();
    expect(container.querySelector(".composer-editor p.cm-fence-line.is-close")).not.toBeNull();
  });

  it("suppresses @ / # triggers inside fenced code blocks, inline backticks, and ## headings", () => {
    const onTrigger = vi.fn();
    const ref = createRef<ComposerEditorHandle>();
    render(
      <ComposerEditor
        ref={ref}
        value=""
        placeholder="Type..."
        ariaLabel="Editor"
        onChange={() => {}}
        onTriggerChange={onTrigger}
      />,
    );

    // 1. Inside fenced code block: `# comment` or `@decorator` must NOT fire trigger
    act(() => {
      ref.current?.setText("```py\n# comment");
    });
    expect(onTrigger.mock.calls.at(-1)?.[0]).toBeNull();

    // 2. Multi-hash Markdown heading `##` must NOT fire `#diff` trigger
    act(() => {
      ref.current?.setText("##");
    });
    expect(onTrigger.mock.calls.at(-1)?.[0]).toBeNull();

    // 3. Inside inline backtick span: `@file` must NOT fire trigger
    act(() => {
      ref.current?.setText("Check `@src");
    });
    expect(onTrigger.mock.calls.at(-1)?.[0]).toBeNull();

    // 4. Normal plain text `@src` DOES fire `@` trigger
    act(() => {
      ref.current?.setText("Check @src");
    });
    expect(onTrigger.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "@", query: "src" });
  });

  it("converts semantic HTML clipboard pastes into clean Markdown and leaves styled non-semantic spans untouched", () => {
    const html =
      '<h2>Checklist</h2><ul><li><strong>First</strong> with <code>foo()</code></li><li>See <a href="https://example.com">docs</a></li></ul><pre><code class="language-ts">const a = 1;</code></pre>';
    const md = htmlToCleanMarkdown(html);
    expect(md).toContain("## Checklist");
    expect(md).toContain("- **First** with `foo()`");
    expect(md).toContain("[docs](https://example.com)");
    expect(md).toContain("```ts\nconst a = 1;\n```");

    // Plain VS Code colored spans without semantic elements return null so text/plain is preserved verbatim
    expect(htmlToCleanMarkdown('<div style="color:#fff"><span>const x = 1;</span></div>')).toBeNull();
  });

  it("classifies long pastes: structured Markdown prompts <=80 lines stay inline; long code/logs & huge pastes collapse", () => {
    const mdPrompt = Array.from(
      { length: 32 },
      (_, i) => `- **Point ${i + 1}**: inspect \`module-${i}.ts\` rendering behavior`,
    ).join("\n");
    const mdResult = classifyLongPaste(mdPrompt);
    expect(mdResult.kind).toBe("markdown");
    expect(mdResult.shouldCollapse).toBe(false);

    const codeDump = Array.from({ length: 30 }, (_, i) => `const value_${i} = compute(${i});`).join("\n");
    const codeResult = classifyLongPaste(codeDump);
    expect(codeResult.kind).toBe("code");
    expect(codeResult.shouldCollapse).toBe(true);

    const logDump = Array.from(
      { length: 28 },
      (_, i) => `2026-12-06T22:00:${String(i).padStart(2, "0")}Z ERROR worker failed at run (app.ts:${i + 10}:4)`,
    ).join("\n");
    const logResult = classifyLongPaste(logDump);
    expect(logResult.kind).toBe("log");
    expect(logResult.shouldCollapse).toBe(true);

    const hugeText = Array.from({ length: 90 }, (_, i) => `Paragraph line ${i + 1}`).join("\n");
    expect(classifyLongPaste(hugeText).shouldCollapse).toBe(true);
  });

  it("serializes snippets without UI label pollution and dynamically scales code fences when content contains ```", () => {
    const textSnippet = {
      id: "p1",
      kind: "snippet" as const,
      name: "粘贴内容 · 90 行",
      content: "1. **Keep verbatim**\n2. No fake wrapper",
      lineCount: 2,
      collapsiblePaste: true,
      pasteMode: "text" as const,
    };
    expect(formatSnippetForPrompt(textSnippet)).toBe("1. **Keep verbatim**\n2. No fake wrapper");

    const nestedFenceCode = "```ts\nconst a = 1;\n```";
    expect(safeCodeFence(nestedFenceCode, "md")).toBe("````md\n```ts\nconst a = 1;\n```\n````");
    expect(
      formatSnippetForPrompt({
        id: "p2",
        kind: "snippet",
        name: "粘贴代码 · 30 行",
        content: nestedFenceCode,
        lineCount: 3,
        collapsiblePaste: true,
        pasteMode: "code",
        lang: "md",
      }),
    ).toBe("````md\n```ts\nconst a = 1;\n```\n````");
  });

  it("hydrates persisted text + Mention tokens back into live atomic inlineToken pills outside code", () => {
    const tokens: Mention[] = [
      { kind: "file", ref: "src/app.ts", label: "app.ts" },
      { kind: "skill", ref: "review", label: "review" },
    ];
    const docJson = buildDocContentFromTextAndTokens("Run /review on @src/app.ts and keep `@src/app.ts` raw", tokens);
    const firstPara = docJson.content[0]?.content ?? [];
    expect(firstPara.some((n) => "attrs" in n && n.type === "inlineToken" && n.attrs.ref === "review")).toBe(true);
    expect(firstPara.some((n) => "attrs" in n && n.type === "inlineToken" && n.attrs.ref === "src/app.ts")).toBe(true);

    const { container } = render(
      <ComposerEditor
        value="Run /review on @src/app.ts"
        tokens={tokens}
        placeholder="Type..."
        ariaLabel="Editor"
        onChange={() => {}}
      />,
    );
    expect(
      container.querySelector('.composer-editor .inline-material.is-skill[data-token-ref="review"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('.composer-editor .inline-material.is-file[data-token-ref="src/app.ts"]'),
    ).not.toBeNull();
  });

  it("computes smart list and blockquote newline continuations and empty-item exits", () => {
    expect(computeNewlineContinuation("- First item")).toEqual({ kind: "continue", prefix: "- " });
    expect(computeNewlineContinuation("  1. First step")).toEqual({ kind: "continue", prefix: "  2. " });
    expect(computeNewlineContinuation("- [x] Done task")).toEqual({ kind: "continue", prefix: "- [ ] " });
    expect(computeNewlineContinuation("> Quoted")).toEqual({ kind: "continue", prefix: "> " });
    expect(computeNewlineContinuation("- ")).toEqual({ kind: "exit", deleteChars: 2 });
    expect(computeNewlineContinuation("  3. ")).toEqual({ kind: "exit", deleteChars: 5 });
    expect(computeNewlineContinuation("Plain text")).toBeNull();
  });

  it("supports programmatic quick-formatting actions (bold, code, fence, list, quote) for touch & expanded toolbars", () => {
    let latest = "";
    const ref = createRef<ComposerEditorHandle>();
    render(
      <ComposerEditor
        ref={ref}
        value="Check item"
        placeholder="Type..."
        ariaLabel="Editor"
        onChange={(txt) => {
          latest = txt;
        }}
      />,
    );

    act(() => {
      ref.current?.format("list");
    });
    expect(latest).toBe("- Check item");

    // Toggle list off cleanly
    act(() => {
      ref.current?.format("list");
    });
    expect(latest).toBe("Check item");

    act(() => {
      ref.current?.format("quote");
    });
    expect(latest).toBe("> Check item");

    act(() => {
      ref.current?.setText("");
      ref.current?.format("bold");
    });
    expect(latest).toBe("****");

    act(() => {
      ref.current?.setText("");
      ref.current?.format("code");
    });
    expect(latest).toBe("``");

    act(() => {
      ref.current?.setText("");
      ref.current?.format("fence");
    });
    expect(latest).toBe("```\n\n```");
  });

  it("animates UserMessageContent expand/collapse interruptibly via WAAPI and respects prefers-reduced-motion", () => {
    const cancelSpy = vi.fn();
    const animateSpy = vi.fn(() => ({ cancel: cancelSpy, onfinish: null, oncancel: null }) as unknown as Animation);
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animateSpy as unknown as typeof HTMLElement.prototype.animate;

    const singleLongPara = "Long continuous prompt text ".repeat(150);
    const origMatchMedia = window.matchMedia;
    let reduced = false;
    window.matchMedia = vi.fn((q: string) => ({
      matches: q.includes("prefers-reduced-motion") ? reduced : false,
      media: q,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      const { container } = render(
        <I18nProvider i18n={createI18n("en")}>
          <div className="scroll" data-pin="latest">
            <UserMessageContent text={singleLongPara} />
          </div>
        </I18nProvider>,
      );

      const clip = container.querySelector<HTMLElement>(".user-msg-clip")!;
      let height = 600;
      Object.defineProperty(clip, "offsetHeight", { get: () => height });
      Object.defineProperty(clip, "scrollHeight", { get: () => 1120 });
      const scroll = vi.spyOn(clip.parentElement!, "scrollIntoView");

      const btn = container.querySelector<HTMLButtonElement>("button.user-fold-btn")!;
      // Expand: 600px -> 1120px triggers WAAPI height transition
      fireEvent.click(btn);
      expect(animateSpy).toHaveBeenCalledTimes(1);
      expect(animateSpy).toHaveBeenLastCalledWith(
        [expect.objectContaining({ height: "600px" }), expect.objectContaining({ height: "1120px" })],
        expect.anything(),
      );
      // Second rapid toggle mid-flight cancels prior animation cleanly and starts reverse animation
      height = 892;
      fireEvent.click(container.querySelector<HTMLButtonElement>("button.user-fold-btn")!);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(animateSpy).toHaveBeenCalledTimes(2);
      expect(animateSpy).toHaveBeenLastCalledWith(
        [expect.objectContaining({ height: "892px" }), expect.objectContaining({ height: "600px" })],
        expect.anything(),
      );
      expect(scroll).not.toHaveBeenCalled();

      // Under prefers-reduced-motion: reduce, WAAPI must not run
      animateSpy.mockClear();
      reduced = true;
      fireEvent.click(container.querySelector<HTMLButtonElement>("button.user-fold-btn")!);
      expect(animateSpy).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.animate = origAnimate;
      window.matchMedia = origMatchMedia;
    }
  });

  it("enforces cross-platform keyboard-aware heights, short-landscape fold caps, mobile snippet sheet, and reduced-motion rules", () => {
    const richCss = readFileSync(resolve(import.meta.dirname, "../styles/rich.css"), "utf8");
    const mobileCss = readFileSync(resolve(import.meta.dirname, "../styles/mobile.css"), "utf8");
    const touchCss = readFileSync(resolve(import.meta.dirname, "../styles/touch.css"), "utf8");

    // Keyboard-aware height caps across expanded composer, preview pane, snippet popover, and inline edit
    expect(richCss).toContain("var(--kb-inset, 0px)");
    expect(richCss).toContain("--user-fold-max: 600px;");
    expect(richCss).toContain("--user-fold-max: 440px;");
    expect(richCss).toContain("--user-fold-max: 260px;");
    expect(richCss).toContain("@container composer (max-width: 410px)");
    expect(richCss).toContain(".user-mode-in");
    expect(richCss).toContain(".composer-pane-in");

    // Mobile adaptive bottom sheet for SnippetPopover + WebKit-only iOS/iPadOS anti-zoom floor on edit textarea
    expect(mobileCss).toContain(".pop.is-sheet.snippet-pop");
    expect(mobileCss).toContain("font-size: max(var(--text-code), var(--ios-input-min, 0px));");

    // Coarse-pointer 44px touch hit pads & tactile press feedback
    expect(touchCss).toContain(".composer-fmt-btn");
    expect(touchCss).toContain(".draft-material-open");
    expect(touchCss).toContain(".user-fold-btn::after");
  });

  it("marks flush line-start inline pills with is-leading across formatted, raw, and Composer modes and keeps baseline alignment rules intact", () => {
    const mentions: Mention[] = [
      { kind: "command", ref: "plan", label: "plan" },
      { kind: "file", ref: "src/thread.css", label: "thread.css" },
      { kind: "skill", ref: "review", label: "review" },
    ];
    const text = "/plan 这些都彻底的修复干净\n/review 检查 @src/thread.css 样式";

    const formatted = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <UserMessageContent text={text} mentions={mentions} foldable={false} />
      </I18nProvider>,
    );
    const fmtCmd = formatted.container.querySelector(".inline-material.is-command");
    const fmtSkill = formatted.container.querySelector(".inline-material.is-skill");
    const fmtFile = formatted.container.querySelector(".inline-material.is-file");
    expect(fmtCmd?.classList.contains("is-leading")).toBe(true);
    expect(fmtSkill?.classList.contains("is-leading")).toBe(true);
    expect(fmtFile?.classList.contains("is-leading")).toBe(false);
    formatted.unmount();

    const raw = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <UserMessageContent text={text} mentions={mentions} rawMode foldable={false} />
      </I18nProvider>,
    );
    expect(raw.container.querySelector(".inline-material.is-command")?.classList.contains("is-leading")).toBe(true);
    expect(raw.container.querySelector(".inline-material.is-skill")?.classList.contains("is-leading")).toBe(true);
    expect(raw.container.querySelector(".inline-material.is-file")?.classList.contains("is-leading")).toBe(false);
    raw.unmount();

    const ref = createRef<ComposerEditorHandle>();
    const editorView = render(
      <ComposerEditor
        ref={ref}
        value="/plan 检查 @src/thread.css"
        tokens={mentions}
        placeholder="Type..."
        ariaLabel="Prompt"
        onChange={() => {}}
      />,
    );
    expect(
      editorView.container
        .querySelector(".composer-editor .inline-material.is-command")
        ?.classList.contains("is-leading"),
    ).toBe(true);
    expect(
      editorView.container.querySelector(".composer-editor .inline-material.is-file")?.classList.contains("is-leading"),
    ).toBe(false);
    editorView.unmount();

    const threadCss = readFileSync(resolve(import.meta.dirname, "../styles/thread.css"), "utf8");
    expect(threadCss).toMatch(/\.inline-material\s+\.im-lbl\s*\{[^}]*align-self:\s*baseline;[^}]*overflow:\s*clip;/s);
    expect(threadCss).toContain(".inline-material.is-leading");
    expect(threadCss).not.toMatch(/a\.inline-material\.is-entity\s*\{[^}]*vertical-align:\s*-0\.14em/s);
    expect(threadCss).not.toMatch(/^\s*\.inline-material:hover\s*\{/m);
  });

  it("aligns Markdown entity links at the start of a line while preserving spacing inside prose", () => {
    const onRamulusLink = vi.fn();
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <Markdown
          text={
            "**[Review](ramulus://agent/a-review)** starts here.  \n[Plan](ramulus://plans/sched-demo) follows [Review](ramulus://agent/a-review)."
          }
          onRamulusLink={onRamulusLink}
        />
      </I18nProvider>,
    );

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("a.inline-material"));
    expect(links.map((link) => link.textContent)).toEqual(["Review", "Plan", "Review"]);
    expect(links.map((link) => link.classList.contains("is-leading"))).toEqual([true, true, false]);
    fireEvent.click(links[0]!);
    expect(onRamulusLink).toHaveBeenCalledWith("ramulus://agent/a-review");
  });
});
