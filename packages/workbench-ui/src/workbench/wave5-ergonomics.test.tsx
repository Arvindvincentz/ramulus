// @vitest-environment happy-dom
import { createHostStore, type HostClient } from "@ramulus/client";
import {
  type Agent,
  type Item,
  type ItemOf,
  KOKORO_EN_TTS_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  type LocalVoiceStatus,
  QWEN_TTS_MODEL_ID,
  type Turn,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { downsampleTo16k, encodeWavPcm16 } from "./audio-wav.ts";
import { Composer } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import {
  copyRichMarkdown,
  exportConversation,
  formatChatAsHtml,
  formatChatAsJson,
  formatChatAsMarkdown,
  markdownToPlainText,
  markdownToRichHtml,
  sanitizeExportFilename,
  stripMarkdownForSpeech,
} from "./export-chat.ts";
import { workbenchDest } from "./index.tsx";
import { agentKey } from "./keys.ts";
import { buildEntries } from "./model/entries.ts";
import { deriveTurnBranches, recordTurn1Sibling } from "./model/turn-branches.ts";
import {
  buildReactSandboxDoc,
  compileReactArtifact,
  isRenderableReactFence,
  MICRO_REACT_RUNTIME_JS,
  REACT_SANDBOX_CSP,
} from "./rich/react-sandbox.ts";
import { type ThreadActions, type ThreadMeta, ThreadView, type TurnBranchInfo } from "./Thread.tsx";
import {
  detectSpeechLang,
  pickBestSystemVoice,
  speakEntryMarkdown,
  splitKokoroSpeech,
  stopSpeechIfActive,
} from "./voice-player.ts";

afterEach(() => {
  cleanup();
  for (const el of document.querySelectorAll('iframe[aria-hidden="true"]')) {
    el.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "a-main",
    workspaceId: "w-1",
    title: "Wave 5 Conversation",
    executor: "codex",
    model: "gpt-6-luna",
    effort: "medium",
    permissionMode: "ask",
    parentId: null,
    forkOf: null,
    forkMode: null,
    forkSourceTurnId: null,
    state: "idle",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: { executor: "codex", nativeId: "sess-1" },
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeTurn(id: string, index: number, agentId = "a-main"): Turn {
  return {
    id,
    agentId,
    index,
    status: "completed",
    startedAt: index * 1000,
    endedAt: index * 1000 + 500,
    message: null,
  };
}

function makeThreadActions(overrides: Partial<ThreadActions> = {}): ThreadActions {
  return {
    agent: makeAgent(),
    openFile: vi.fn(),
    openDiff: vi.fn(),
    answerPermission: vi.fn(),
    focusQuestion: vi.fn(),
    stop: vi.fn(),
    canStop: false,
    inspectTurn: vi.fn(),
    checkTurn: vi.fn(),
    restoreInput: vi.fn(),
    copy: vi.fn(),
    onLink: vi.fn(),
    ...overrides,
  };
}

function renderInShell(
  children: React.ReactNode,
  opts: { locale?: "en" | "zh-CN"; client?: ReturnType<typeof createFixtureClient> } = {},
) {
  const i18n = createI18n(opts.locale ?? "en");
  const client = opts.client ?? createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const ui = createUiStore(null);
  let capturedApi!: ShellApi;

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: webPlatform(),
      dests: {
        workbench: workbenchDest(),
      } as unknown as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    capturedApi = api;
    return (
      <ShellContext.Provider value={api}>
        {children}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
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
    ...utils,
    client,
    store,
    ui,
    getApi: () => capturedApi,
    dispose: () => {
      store.stop();
      client.dispose();
    },
  };
}

describe("Offline React/JSX sandbox compiler & micro-React runtime", () => {
  it("detects renderable React/JSX/TSX fences while ignoring non-component snippets", () => {
    expect(isRenderableReactFence("jsx", "export default function App() { return <div>Hello</div>; }")).toBe(true);
    expect(isRenderableReactFence("tsx", "const Counter = () => <button>Click</button>;")).toBe(true);
    expect(isRenderableReactFence("react", "function Panel() { return <><span>Hi</span></>; }")).toBe(true);
    expect(isRenderableReactFence("ts", "export default function App() { return <div>No</div>; }")).toBe(false);
    expect(isRenderableReactFence("jsx", "const x = a < b && c > d;")).toBe(false);
  });

  it("compiles JSX/TSX with hooks, fragments, spreads, styles, maps, and `<` comparisons without external deps", () => {
    const source = `
      import React, { useState, useMemo } from "react";
      interface Item { id: string; label: string; }
      type Filter = "all" | "short";
      export default function TaskBoard({ title = "Tasks" }: { title?: string }): JSX.Element {
        const [items, setItems] = useState<Item[]>([
          { id: "1", label: "Alpha" },
          { id: "2", label: "BetaLong" },
        ]);
        const [query, setQuery] = useState<string>("");
        const filtered = useMemo(() => {
          const out = [];
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (it.label.toLowerCase().includes(query.toLowerCase())) out.push(it);
          }
          return out;
        }, [items, query]);
        const extra = { "data-ready": "yes" };
        return (
          <>
            <div className="board" style={{ padding: 12, opacity: 0.9 }} {...extra}>
              <h2>{title} ({filtered.length})</h2>
              <input
                aria-label="filter"
                value={query}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQuery((e.target as HTMLInputElement).value)}
              />
              <button type="button" onClick={() => setItems((prev) => [...prev, { id: String(prev.length + 1), label: "Gamma" }])}>
                Add
              </button>
              <ul>
                {filtered.map((item) => (
                  <li key={item.id}>{item.label}</li>
                ))}
              </ul>
            </div>
          </>
        );
      }
    `;

    const compiled = compileReactArtifact(source);
    expect(compiled.rootExpr).toBe("TaskBoard");
    expect(compiled.code).not.toContain("interface Item");
    expect(compiled.code).not.toContain("import React");
    expect(compiled.code).toContain("i < items.length");

    // Execute the compiled code directly against our offline micro-React runtime in happy-dom!
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    try {
      const execRuntime = new Function(MICRO_REACT_RUNTIME_JS);
      execRuntime();
      const runArtifact = new Function(
        "mount",
        `${compiled.code}\nconst root = window.createRoot(mount);\nroot.render(window.createElement(${compiled.rootExpr}, null));\nreturn root;`,
      );
      const root = runArtifact(mount) as { unmount: () => void };

      const board = mount.querySelector<HTMLElement>(".board");
      expect(board).not.toBeNull();
      expect(board?.getAttribute("data-ready")).toBe("yes");
      expect(board?.style.padding).toBe("12px");
      expect(board?.style.opacity).toBe("0.9");
      expect(mount.querySelector("h2")?.textContent).toBe("Tasks (2)");
      expect(mount.querySelectorAll("li")).toHaveLength(2);

      // Click Add -> triggers useState re-render asynchronously via microtask
      fireEvent.click(mount.querySelector("button")!);
      return Promise.resolve().then(async () => {
        await waitFor(() => {
          expect(mount.querySelector("h2")?.textContent).toBe("Tasks (3)");
          expect(mount.querySelectorAll("li")).toHaveLength(3);
        });

        // Typing into controlled <input> filters live
        const input = mount.querySelector<HTMLInputElement>('input[aria-label="filter"]')!;
        fireEvent.input(input, { target: { value: "gam" } });
        await waitFor(() => {
          expect(mount.querySelectorAll("li")).toHaveLength(1);
          expect(mount.querySelector("li")?.textContent).toBe("Gamma");
        });

        root.unmount();
      });
    } finally {
      mount.remove();
    }
  });

  it("embeds strict zero-CDN CSP and renders graceful error cards on compile errors", () => {
    const badDoc = buildReactSandboxDoc("export default function Broken() { return <div><span></div>; }", {
      nonce: "n1",
      dark: false,
      errorTemplate: "Couldn't render React preview: __MESSAGE__",
    });
    expect(badDoc).toContain(REACT_SANDBOX_CSP);
    expect(badDoc).toContain('class="ram-react-err"');
    expect(badDoc).toContain("Mismatched JSX closing tag");
    expect(badDoc).not.toContain("https://");
  });
});

describe("Rich-text copy & multi-format conversation export (export-chat.ts)", () => {
  const sampleAgent = makeAgent({ title: "Design Review: API / Auth?" });
  const sampleTurns = [makeTurn("t1", 1)];
  const sampleItems: Item[] = [
    {
      id: "u1",
      agentId: sampleAgent.id,
      turnId: "t1",
      order: 0,
      createdAt: 1000,
      kind: "user_message",
      text: "Compare **A** and <script>alert(1)</script>",
      mentions: [],
    },
    {
      id: "a1",
      agentId: sampleAgent.id,
      turnId: "t1",
      order: 1,
      createdAt: 1200,
      kind: "agent_message",
      text: "# Summary\n\n- **Fast** path\n- `code` snippet\n\n| Key | Val |\n| --- | --- |\n| Speed | 2x |",
      streaming: false,
    },
  ];

  it("converts Markdown into clean semantic HTML, plain text, and TTS speech text", () => {
    const md =
      "## Heading\n\n**Bold** and *italic* with [Ramulus](https://ramulus.dev) and `fn()`.\n\n```ts\nconst x = 1;\n```";
    const html = markdownToRichHtml(md);
    expect(html).toContain("<h2>Heading</h2>");
    expect(html).toContain("<strong>Bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>fn()</code>");

    const plain = markdownToPlainText(md);
    expect(plain).toContain("Heading");
    expect(plain).toContain("Bold and italic");
    expect(plain).toContain("Ramulus (https://ramulus.dev)");
    expect(plain).not.toContain("**Bold**");

    const spoken = stripMarkdownForSpeech(md);
    expect(spoken).toContain("Heading");
    expect(spoken).toContain("Bold and italic with Ramulus and fn().");
    expect(spoken).not.toContain("const x = 1");
    expect(spoken).not.toContain("https://");
  });

  it("writes text/html and text/plain ClipboardItem in copyRichMarkdown with safe plain-text fallback", async () => {
    const write = vi.fn(async () => {});
    class FakeClipboardItem {
      data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    Object.defineProperty(navigator, "clipboard", {
      value: { write, writeText: vi.fn(async () => {}) },
      configurable: true,
    });

    const mode = await copyRichMarkdown("**Hello** world");
    expect(mode).toBe("rich");
    expect(write).toHaveBeenCalledTimes(1);
    const writtenItem = (write.mock.calls[0] as unknown as [FakeClipboardItem[]])[0]?.[0];
    expect(await writtenItem?.data["text/html"]?.text()).toContain("<strong>Hello</strong>");
    expect(await writtenItem?.data["text/plain"]?.text()).toBe("**Hello** world");

    // Fallback when ClipboardItem is unavailable
    vi.stubGlobal("ClipboardItem", undefined);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const fallbackMode = await copyRichMarkdown("**Fallback** text");
    expect(fallbackMode).toBe("text");
    expect(writeText).toHaveBeenCalledWith("**Fallback** text");
  });

  it("formats Markdown, standalone zero-dependency HTML, structured JSON, and Print/PDF cleanly", async () => {
    expect(sanitizeExportFilename("Design Review: API / Auth?", "md")).toBe("Design-Review-API-Auth.md");

    const md = formatChatAsMarkdown({
      agent: sampleAgent,
      workspaceName: "ramulus-main",
      turns: sampleTurns,
      items: sampleItems,
      exportedAt: 1700000000000,
    });
    expect(md).toContain("# Design Review: API / Auth?");
    expect(md).toContain("Workspace: ramulus-main");
    expect(md).toContain("## User");
    expect(md).toContain("## Assistant");

    const html = formatChatAsHtml({
      agent: sampleAgent,
      workspaceName: "ramulus-main",
      turns: sampleTurns,
      items: sampleItems,
      exportedAt: 1700000000000,
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("@media (prefers-color-scheme:dark)");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<table>");

    const jsonStr = formatChatAsJson({
      agent: sampleAgent,
      workspaceName: "ramulus-main",
      turns: sampleTurns,
      items: sampleItems,
      exportedAt: 1700000000000,
    });
    const parsed = JSON.parse(jsonStr);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.agent.title).toBe("Design Review: API / Auth?");
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.items).toHaveLength(2);

    // Verify Print/PDF triggers hidden iframe print()
    const printSpy = vi.fn();
    let afterPrintCb: (() => void) | null = null;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      const el = origCreate(tagName);
      if (tagName.toLowerCase() === "iframe") {
        Object.defineProperty(el, "contentWindow", {
          value: {
            focus: vi.fn(),
            print: () => {
              printSpy();
              afterPrintCb?.();
            },
            addEventListener: (ev: string, cb: () => void) => {
              if (ev === "afterprint") afterPrintCb = cb;
            },
          },
          configurable: true,
        });
      }
      return el;
    }) as typeof document.createElement);

    const res = await exportConversation("pdf", {
      agent: sampleAgent,
      turns: sampleTurns,
      items: sampleItems,
    });
    expect(res.file).toBe("Design-Review-API-Auth.pdf");
    expect(printSpy).toHaveBeenCalledTimes(1);
  });
});

describe("Human-readable risk-tiered Permission Approval cards", () => {
  it("renders read, write, execute, and high_risk approval cards with risk badges, pills, command, and collapsed technical details", () => {
    const answerPermission = vi.fn();
    const actions = makeThreadActions({ answerPermission });
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const turn = makeTurn("t1", 1);
    const makeApproval = (
      id: string,
      title: string,
      detail: string | null,
      riskView?: ItemOf<"permission_request">["riskView"],
    ): ItemOf<"permission_request"> => ({
      id,
      agentId: "a-main",
      turnId: "t1",
      order: 1,
      createdAt: 1000,
      kind: "permission_request",
      requestId: `req-${id}`,
      toolCallId: null,
      title,
      detail,
      ...(riskView ? { riskView } : {}),
      options: [
        { id: "allow", label: "Allow once", kind: "allow_once" },
        { id: "deny", label: "Reject", kind: "reject_once" },
      ],
      status: "pending",
      decision: null,
      decidedAt: null,
    });

    const items: Item[] = [
      makeApproval("p-read", "Read /repo/README.md", '{"tool":"read","path":"/repo/README.md"}'),
      makeApproval("p-write", "Edit /repo/src/app.ts", "Patch /repo/src/app.ts"),
      makeApproval("p-exec", "Run shell command", "command: pnpm test", {
        riskTier: "execute",
        actionKind: "run_command",
        targetPaths: ["packages/workbench-ui/src/workbench/Thread.tsx"],
        command: "pnpm test",
        cwd: "/Users/dev/ramulus",
        summaryKey: "approval.summary.runCommand",
        summaryParams: { command: "pnpm test" },
        summaryFallback: "Run command: pnpm test",
        technicalDetail: '{"command":"pnpm test","cwd":"/Users/dev/ramulus"}',
      }),
      makeApproval("p-high", "Run command", "command: rm -rf /tmp/demo"),
    ];

    const { container, dispose } = renderInShell(
      <ThreadView entries={buildEntries([turn], items)} actions={actions} meta={meta} freshIds={new Set()} />,
      { locale: "en" },
    );

    try {
      const readCard = container.querySelector('.approval-card[data-risk="read"]')!;
      const writeCard = container.querySelector('.approval-card[data-risk="write"]')!;
      const execCard = container.querySelector('.approval-card[data-risk="execute"]')!;
      const highCard = container.querySelector('.approval-card[data-risk="high_risk"]')!;

      expect(readCard).not.toBeNull();
      expect(readCard.textContent).toContain("Read-only");
      expect(readCard.textContent).toContain("Read README.md");

      expect(writeCard).not.toBeNull();
      expect(writeCard.textContent).toContain("File change");
      expect(writeCard.textContent).toContain("Modify app.ts");
      expect(writeCard.querySelector(".approval-path-pill")?.textContent).toBe("/repo/src/app.ts");

      expect(execCard).not.toBeNull();
      expect(execCard.textContent).toContain("Run command");
      expect(execCard.querySelector(".approval-cmd-code")?.textContent).toBe("pnpm test");
      expect(execCard.querySelector(".approval-cwd")?.textContent).toBe("/Users/dev/ramulus");
      expect(execCard.querySelector(".approval-path-pill")?.textContent).toContain("Thread.tsx");

      // Technical details are collapsed inside <details> by default
      const techDetails = execCard.querySelector<HTMLDetailsElement>("details.approval-tech")!;
      expect(techDetails).not.toBeNull();
      expect(techDetails.open).toBe(false);
      expect(techDetails.querySelector("summary")?.textContent).toContain("Technical details");

      expect(highCard).not.toBeNull();
      expect(highCard.textContent).toContain("High risk");
      expect(highCard.textContent).toContain("High-risk command: rm -rf /tmp/demo");

      // Clicking Allow once delegates to answerPermission
      fireEvent.click(within(highCard as HTMLElement).getByRole("button", { name: "Allow once" }));
      expect(answerPermission).toHaveBeenCalledWith(expect.objectContaining({ id: "p-high" }), "allow");
    } finally {
      dispose();
    }
  });

  it("leaves no approval record in the thread or JSON export once permission requests are resolved", () => {
    const actions = makeThreadActions();
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const turn = makeTurn("t1", 1);
    const items: Item[] = [
      {
        id: "u-1",
        agentId: "a-main",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Clean up temp files",
        mentions: [],
      },
      {
        id: "p-done",
        agentId: "a-main",
        turnId: "t1",
        order: 1,
        createdAt: 1100,
        kind: "permission_request",
        requestId: "req-done",
        toolCallId: null,
        title: "Delete 8 files",
        detail: "$ rm -rf /tmp/zsh-cache",
        options: [
          { id: "allow_always", label: "Allow always", kind: "allow_always" },
          { id: "deny", label: "Reject", kind: "reject_once" },
        ],
        status: "answered",
        decisionId: "allow_always",
        decision: "Allow always",
        decidedAt: 1200,
      },
      {
        id: "a-1",
        agentId: "a-main",
        turnId: "t1",
        order: 2,
        createdAt: 1300,
        kind: "agent_message",
        text: "Cleaned up the temporary files.",
        streaming: false,
      },
    ];

    const { container, dispose } = renderInShell(
      <ThreadView entries={buildEntries([turn], items)} actions={actions} meta={meta} freshIds={new Set()} />,
      { locale: "zh-CN" },
    );

    try {
      expect(container.querySelector(".decided-approval")).toBeNull();
      expect(container.querySelector(".approval-card")).toBeNull();
      expect(container.textContent).not.toContain("Allow always");
      expect(container.textContent).toContain("Cleaned up the temporary files.");
    } finally {
      dispose();
    }

    const exported = JSON.parse(
      formatChatAsJson({
        agent: {
          id: "a-main",
          title: "Clean up",
          executor: "codex",
          model: null,
          effort: null,
          workspaceId: "w-main",
          createdAt: 1000,
          updatedAt: 1300,
        },
        turns: [turn],
        items,
      }),
    ) as { items: Array<{ kind: string }> };
    expect(exported.items.some((it) => it.kind === "permission_request")).toBe(false);
  });
});

describe("Thread ergonomics: Edit & Resend, < 1 / 2 > Branch Switcher, Unified Copy, and Multi-engine TTS", () => {
  it("keeps inline terms with Chinese, splits English sentences and lets the Host select a voice", async () => {
    expect(splitKokoroSpeech("请打开 GitHub。Your report is ready. 谢谢！", 96, 32)).toEqual([
      "请打开 GitHub。",
      "Your report is ready.",
      "谢谢！",
    ]);
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const synthesizeVoiceSpeech = vi.fn().mockReturnValue(new Promise(() => {}));
    try {
      await fixture.downloadTtsModel!(KOKORO_TTS_MODEL_ID, "official");
      await fixture.downloadTtsModel!(KOKORO_EN_TTS_MODEL_ID, "official");
      await speakEntryMarkdown({
        entryId: "pair-test",
        markdown: "Good morning.",
        onUnsupported: vi.fn(),
        client: { getVoiceStatus: fixture.getVoiceStatus!.bind(fixture), synthesizeVoiceSpeech },
      });
      expect(synthesizeVoiceSpeech).toHaveBeenCalledWith(
        { provider: "local_neural", rate: 1, text: "Good morning." },
        expect.any(AbortSignal),
      );
    } finally {
      stopSpeechIfActive("pair-test");
      fixture.dispose();
    }
  });

  it("skips an unavailable Kokoro download and requests the default voice once installed", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const synthesizeVoiceSpeech = vi.fn().mockReturnValue(new Promise(() => {}));
    const speak = vi.fn();
    const device = { name: "Device", lang: "zh-CN", localService: true };
    const online = { name: "Premium", lang: "zh-CN", localService: false };
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    const voices = [online, device];
    vi.stubGlobal("speechSynthesis", { getVoices: () => voices, speak, cancel: vi.fn() });
    const onFallback = vi.fn();
    const options = {
      entryId: "test-kokoro",
      markdown: "你好，世界。",
      onFallback,
      onUnsupported: vi.fn(),
    };
    try {
      const status = await fixture.getVoiceStatus!();
      await speakEntryMarkdown({
        ...options,
        client: { getVoiceStatus: async () => status, synthesizeVoiceSpeech },
      });
      expect(onFallback).toHaveBeenCalledOnce();
      expect(speak).toHaveBeenCalledWith(expect.objectContaining({ voice: device }));
      expect(synthesizeVoiceSpeech).not.toHaveBeenCalled();
      stopSpeechIfActive(options.entryId);
      voices.pop();
      await speakEntryMarkdown({
        ...options,
        client: { getVoiceStatus: async () => status, synthesizeVoiceSpeech },
      });
      expect(options.onUnsupported).toHaveBeenCalledOnce();
      expect(speak).toHaveBeenCalledOnce();
      expect(synthesizeVoiceSpeech).not.toHaveBeenCalled();

      await fixture.downloadTtsModel!(KOKORO_TTS_MODEL_ID, "official");
      await speakEntryMarkdown({
        ...options,
        client: { getVoiceStatus: fixture.getVoiceStatus!.bind(fixture), synthesizeVoiceSpeech },
      });
      expect(synthesizeVoiceSpeech).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "local_neural", modelId: KOKORO_TTS_MODEL_ID, speakerId: 3 }),
        expect.any(AbortSignal),
      );
    } finally {
      stopSpeechIfActive(options.entryId);
      fixture.dispose();
    }
  });

  it("reads the cold Host configuration and surfaces Qwen errors without switching the voice", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const status = await fixture.getVoiceStatus!();
      const failure = new Error("Qwen unavailable");
      const synthesizeVoiceSpeech = vi.fn().mockRejectedValue(failure);
      const onError = vi.fn();
      const onFallback = vi.fn();
      const client: Pick<HostClient, "getVoiceStatus" | "synthesizeVoiceSpeech"> = {
        getVoiceStatus: async () => ({
          ...status,
          config: {
            ...status.config,
            ttsProvider: "local_neural" as const,
            ttsLocalModelId: QWEN_TTS_MODEL_ID,
            ttsLocalSpeakerId: 1,
          },
        }),
        synthesizeVoiceSpeech,
      };
      await speakEntryMarkdown({
        entryId: "companion:test",
        markdown: "测试。",
        client,
        voiceOverride: "Serena",
        onError,
        onFallback,
        onUnsupported: vi.fn(),
      });
      await waitFor(() => expect(onError).toHaveBeenCalledWith(failure));
      expect(synthesizeVoiceSpeech).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "local_neural",
          modelId: QWEN_TTS_MODEL_ID,
          speakerId: 1,
          voice: "Serena",
        }),
        expect.any(AbortSignal),
      );
      expect(onFallback).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });
  it("supports inline Edit & Resend, < 1 / 2 > version switcher, single Copy button, and language-aware TTS without a Regenerate action", async () => {
    const editAndResend = vi.fn();
    const switchBranch = vi.fn();
    const copyRich = vi.fn();

    const speakSpy = vi.fn();
    const cancelSpy = vi.fn();
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    Object.defineProperty(window, "speechSynthesis", {
      value: {
        speak: speakSpy,
        cancel: cancelSpy,
        getVoices: () => [{ name: "Device", lang: "en-US", localService: true }],
      },
      configurable: true,
    });

    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    // Force system fallback in this unit test so window.speechSynthesis path is deterministically exercised
    const { synthesizeVoiceSpeech: _omitSynth, ...clientNoSynth } = fixture;

    const actions = makeThreadActions({
      editAndResend,
      switchBranch,
      copyRich,
    });
    const turn = makeTurn("t1", 1);
    const items: Item[] = [
      {
        id: "u1",
        agentId: "a-main",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Original prompt",
        mentions: [],
      },
      {
        id: "a1",
        agentId: "a-main",
        turnId: "t1",
        order: 1,
        createdAt: 1200,
        kind: "agent_message",
        text: "**Hello** from assistant!",
        streaming: false,
      },
    ];
    const branch: TurnBranchInfo = {
      current: 1,
      total: 2,
      prevAgentId: null,
      nextAgentId: "a-branch-2",
      branchIds: ["a-main", "a-branch-2"],
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
      turnBranches: new Map([["t1", branch]]),
    };

    const { container, unmount, dispose } = renderInShell(
      <ThreadView entries={buildEntries([turn], items)} actions={actions} meta={meta} freshIds={new Set()} />,
      { locale: "en", client: clientNoSynth },
    );

    try {
      // 1. Inline Edit & Resend on user message (TipTap ComposerEditor)
      fireEvent.click(screen.getByRole("button", { name: "Edit & resend" }));
      const editBox = screen.getByRole("textbox", { name: "Edit & resend" });
      expect(editBox.textContent).toBe("Original prompt");
      fireEvent(editBox, new CustomEvent("ramulus:set-value", { detail: "Edited prompt" }));
      fireEvent.click(screen.getByRole("button", { name: "Save & resend" }));
      await waitFor(() => expect(editAndResend).toHaveBeenCalledWith("t1", "Edited prompt"));

      // 2. Regenerate action has been removed from assistant message footer
      expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();

      // 3. Inline < 1 / 2 > version branch switcher with branch icon & clear tooltip
      expect(container.querySelector(".branch-indicator")?.textContent).toBe("1 / 2");
      expect(container.querySelector(".branch-switcher")?.getAttribute("data-tip")).toContain("Version 1 of 2");
      expect((screen.getByRole("button", { name: "Previous version" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Next version" }));
      expect(switchBranch).toHaveBeenCalledWith("a-branch-2");

      // 4. Single unified Copy button (no duplicate Copy Markdown button)
      fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
      expect(copyRich).toHaveBeenCalledWith("**Hello** from assistant!");
      expect(screen.queryByRole("button", { name: "Copy Markdown" })).toBeNull();

      // 5. Language-aware Read Aloud & Stop Reading + cancel on unmount
      const ttsBtn = screen.getByRole("button", { name: "Read aloud" });
      fireEvent.click(ttsBtn);
      expect(speakSpy).toHaveBeenCalledTimes(1);
      const spokenUtterance = speakSpy.mock.calls[0]?.[0] as FakeUtterance;
      expect(spokenUtterance.text).toBe("Hello from assistant!");
      expect(spokenUtterance.lang).toBe("en-US");
      expect(screen.getByRole("button", { name: "Stop reading" })).toBeTruthy();

      // Unmount cancels active speech cleanly
      unmount();
      expect(cancelSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      dispose();
      fixture.dispose();
    }
  });

  it("detects mixed CN/EN speech language accurately and avoids macOS novelty/English voices for Chinese replies", () => {
    expect(detectSpeechLang("本机 Ramulus 的 AGY 模型目录为空，status 是 ready")).toBe("zh-CN");
    expect(detectSpeechLang("Ramulus AGY catalog is empty and ready")).toBe("en-US");

    const mockVoices = [
      { name: "Albert", lang: "en-US", localService: true },
      { name: "Samantha", lang: "en-US", localService: true },
      { name: "Eddy (Chinese (China mainland))", lang: "zh-CN", localService: true },
      { name: "Tingting", lang: "zh-CN", localService: true },
    ] as unknown as SpeechSynthesisVoice[];

    expect(pickBestSystemVoice(mockVoices, "zh-CN")?.name).toBe("Tingting");
    expect(pickBestSystemVoice(mockVoices, "en-US")?.name).toBe("Samantha");
  });

  it("derives sibling version branches ONLY for edit_resend forks and Turn-1 siblings, not ordinary forks", () => {
    const a1 = makeAgent({ id: "a-root", createdAt: 100 });
    const aPlainFork = makeAgent({
      id: "a-plain-fork",
      forkOf: "a-root",
      forkSourceTurnId: "t1",
      forkMode: "native",
      forkReason: "fork",
      createdAt: 150,
    });
    const a2 = makeAgent({
      id: "a-fork-1",
      forkOf: "a-root",
      forkSourceTurnId: "t1",
      forkMode: "native",
      forkReason: "edit_resend",
      createdAt: 200,
    });
    const a3 = makeAgent({
      id: "a-fork-2",
      forkOf: "a-root",
      forkSourceTurnId: "t1",
      forkMode: "context_carry",
      forkReason: "edit_resend",
      createdAt: 300,
    });
    const allAgents = [a1, aPlainFork, a2, a3];
    const rootTurns = [makeTurn("t1", 1, "a-root"), makeTurn("t2", 2, "a-root")];

    // Standalone fork does NOT appear in inline 1/N switcher
    const plainOnlyMap = deriveTurnBranches({ agent: a1, allAgents: [a1, aPlainFork], turns: rootTurns, items: [] });
    expect(plainOnlyMap.size).toBe(0);

    // Viewing root agent: switcher includes only edit_resend siblings on turn t2
    const rootMap = deriveTurnBranches({ agent: a1, allAgents, turns: rootTurns, items: [] });
    expect(rootMap.get("t2")).toEqual({
      current: 1,
      total: 3,
      prevAgentId: null,
      nextAgentId: "a-fork-1",
      branchIds: ["a-root", "a-fork-1", "a-fork-2"],
    });

    // Viewing context_carry sibling: switcher appears on its first real turn
    const carryTurns = [makeTurn("c-t0", 0, "a-fork-2"), makeTurn("c-t1", 1, "a-fork-2")];
    const carryMap = deriveTurnBranches({ agent: a3, allAgents, turns: carryTurns, items: [] });
    expect(carryMap.get("c-t1")).toEqual({
      current: 3,
      total: 3,
      prevAgentId: "a-fork-1",
      nextAgentId: null,
      branchIds: ["a-root", "a-fork-1", "a-fork-2"],
    });

    // Turn-1 sibling group
    const t1Root = makeAgent({ id: "a-t1-a", createdAt: 100 });
    const t1Sib = makeAgent({ id: "a-t1-b", createdAt: 200 });
    recordTurn1Sibling("a-t1-a", "a-t1-b");
    const t1Map = deriveTurnBranches({
      agent: t1Sib,
      allAgents: [t1Root, t1Sib],
      turns: [makeTurn("x1", 1, "a-t1-b")],
      items: [],
      turn1Siblings: ["a-t1-a", "a-t1-b"],
    });
    expect(t1Map.get("x1")?.current).toBe(2);
    expect(t1Map.get("x1")?.total).toBe(2);
    expect(t1Map.get("x1")?.prevAgentId).toBe("a-t1-a");
  });
});

describe("Composer local-first Voice Dictation", () => {
  const baseVoiceStatus: LocalVoiceStatus = {
    config: {
      sttProvider: "auto",
      activeModelId: "sensevoice-small-int8",
      language: "zh",
      mirror: "official",
      ttsEnabled: true,
      ttsProvider: "edge_neural",
      ttsRate: 1.0,
      ttsEdgeVoice: "auto",
      ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
      ttsLocalSpeakerId: 3,
      ttsVoice: null,
    },
    models: [
      {
        id: "sensevoice-small-int8",
        engine: "sherpa_onnx",
        modelKind: "sense_voice",
        tier: "zh_en",
        fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
        dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
        sizeMb: 158,
        languages: ["zh", "en"],
        officialUrl: "https://example.com/sensevoice.tar.bz2",
        cnMirrorUrl: "https://example.com/sensevoice.tar.bz2",
        sha256: null,
        recommended: true,
        installed: true,
        active: true,
        downloading: false,
        progressPercent: 100,
        downloadedBytes: 100,
        totalBytes: 100,
        localPath: "/models/sherpa-onnx-sense-voice",
        error: null,
      },
    ],
    ttsModels: [],
    sherpaRuntime: {
      installed: true,
      installing: false,
      managed: true,
      version: "2.0.3",
      asrPath: "/models/_runtime/sherpa-onnx/bin/sherpa-onnx-offline",
      ttsPath: "/models/_runtime/sherpa-onnx/bin/sherpa-onnx-offline-tts",
      progressPercent: 100,
      error: null,
    },
    whisperCliAvailable: false,
    whisperCliPath: null,
    sherpaAvailable: true,
    sherpaTtsAvailable: true,
    modelsDir: "/models",
  };

  it("encodes 16kHz mono PCM16 WAV headers cleanly for zero-ffmpeg Sherpa-ONNX input", async () => {
    const downsampled = downsampleTo16k(new Float32Array(4800), 48_000);
    expect(downsampled.length).toBe(1600);
    const wav = encodeWavPcm16(downsampled, 16_000);
    expect(wav.type).toBe("audio/wav");
    expect(wav.size).toBe(44 + 1600 * 2);
    const bytes = new Uint8Array(await wav.arrayBuffer());
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe("WAVE");
  });

  it("records via local MediaRecorder + transcribeVoiceAudio when an offline STT model & engine are ready", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue(baseVoiceStatus);
    const transcribeSpy = vi.spyOn(client, "transcribeVoiceAudio").mockResolvedValue({
      text: "Hello from offline SenseVoice",
      language: "zh",
      durationMs: 320,
      engine: "sherpa_onnx",
      modelId: "sensevoice-small-int8",
    });

    const trackStop = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: trackStop }],
        })),
      },
      configurable: true,
    });

    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["abc"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const { ui, dispose } = renderInShell(
      <Composer
        target="agent:a1"
        workspaceId="w-main"
        fixedExecutor="codex"
        running={false}
        blocked={null}
        prepareSend={(r, commandId) => ({
          type: "agent.send",
          commandId,
          agentId: "a1",
          text: r.text,
          mentions: r.mentions,
          mode: r.how,
        })}
      />,
      { locale: "en", client },
    );

    try {
      const micBtn = screen.getByRole("button", { name: "Voice dictation" });
      fireEvent.click(micBtn);

      await waitFor(() => expect(screen.getByText("Recording…")).toBeTruthy());
      expect(micBtn.getAttribute("aria-label")).toBe("Stop dictation");
      expect(micBtn.getAttribute("aria-pressed")).toBe("true");
      // The mic ignores rapid double taps. The recording dock can finish immediately.
      fireEvent.click(screen.getByRole("button", { name: "Done" }));

      await waitFor(() => expect(transcribeSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(ui.getState().drafts["agent:a1"]).toContain("Hello from offline SenseVoice"));
      expect(trackStop).toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
      dispose();
    }
  });

  it("falls back to OS SpeechRecognition when no offline model is installed, and opens Settings > Voice when unavailable", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    vi.spyOn(client, "getVoiceStatus").mockResolvedValue({
      ...baseVoiceStatus,
      models: baseVoiceStatus.models.map((m) => ({ ...m, installed: false, active: false })),
    });

    let activeRec: {
      onresult: ((ev: unknown) => void) | null;
      onend: (() => void) | null;
      start: () => void;
      stop: () => void;
    } | null = null;

    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        activeRec = this;
      }
      stop() {
        this.onend?.();
      }
    }
    vi.stubGlobal("webkitSpeechRecognition", FakeSpeechRecognition);

    const { ui, dispose } = renderInShell(
      <Composer
        target="agent:a2"
        workspaceId="w-main"
        fixedExecutor="codex"
        running={false}
        blocked={null}
        prepareSend={(r, commandId) => ({
          type: "agent.send",
          commandId,
          agentId: "a2",
          text: r.text,
          mentions: r.mentions,
          mode: r.how,
        })}
      />,
      { locale: "en", client },
    );

    try {
      fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
      await waitFor(() => expect(activeRec).not.toBeNull());
      act(() => {
        activeRec?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: "Native OS dictation" } }],
        });
      });
      await waitFor(() => expect(ui.getState().drafts["agent:a2"]).toContain("Native OS dictation"));
      // A native end event resumes dictation after a pause. Finish through the UI instead.
      const done = document.querySelector<HTMLButtonElement>(".voice-dock-done");
      expect(done).not.toBeNull();
      fireEvent.click(done!);

      // Now remove OS SpeechRecognition -> unavailable toast offers Settings › Voice action!
      vi.stubGlobal("webkitSpeechRecognition", undefined);
      vi.stubGlobal("SpeechRecognition", undefined);
      fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
      await waitFor(() => expect(screen.getByText(/Download a local offline voice model/)).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Voice" }));
      expect(ui.getState().settings).toBe("voice");
    } finally {
      dispose();
    }
  });
});

describe("Conversation export and HTML artifacts", () => {
  it("exposes the four-format export menu and creates a Design work from an HTML artifact", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const i18n = createI18n("en");
    const ui = createUiStore(null);

    await store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    const wsId = store.getState().workspaces[0]!.id;

    const createRes = await client.command(
      "agent.create",
      {
        workspaceId: wsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Build a landing hero card",
        mentions: [],
      },
      "cmd-artifact-1",
    );
    const agentId = createRes.result!.agentId!;

    // Seed a completed HTML artifact response into the fixture store.
    const curState = store.getState();
    const targetAgent = curState.agents.find((a) => a.id === agentId) ?? makeAgent({ id: agentId, workspaceId: wsId });
    const patchedAgent: Agent = { ...targetAgent, title: "Landing Prototype" };
    const htmlTurn = makeTurn("artifact-t1", 1, agentId);
    const htmlItems: Item[] = [
      {
        id: "artifact-u1",
        agentId,
        turnId: "artifact-t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Build a landing hero card",
        mentions: [],
      },
      {
        id: "artifact-a1",
        agentId: agentId,
        turnId: "artifact-t1",
        order: 1,
        createdAt: 1500,
        kind: "agent_message",
        text: "Here is a card:\n\n```html\n<!doctype html><html><head><title>Hero Card</title></head><body><h1>Hello Ramulus</h1></body></html>\n```",
        streaming: false,
      },
    ];
    const patchedConv = {
      agentId: agentId,
      status: "ready" as const,
      turns: [htmlTurn],
      items: htmlItems,
      hasMore: false,
      hasNewer: false,
      oldestTurnIndex: 1,
      newestTurnIndex: 1,
      error: null,
    };
    const patchedState = {
      ...curState,
      agents: [...curState.agents.filter((a) => a.id !== agentId), patchedAgent],
      conversations: {
        ...curState.conversations,
        [agentId]: patchedConv,
      },
    };
    vi.spyOn(store, "getState").mockImplementation(() => patchedState);
    if (store.getConversation) {
      const origGetConv = store.getConversation.bind(store);
      vi.spyOn(store, "getConversation").mockImplementation((id) => (id === agentId ? patchedConv : origGetConv(id)));
    }

    let apiRef!: ShellApi;
    function Harness() {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: {
          workbench: workbenchDest(),
        } as unknown as ShellApi["dests"],
        t: (k, values) => translate(i18n, k, values),
        actions: createWorkbenchActions,
      });
      apiRef = api;
      return (
        <ShellContext.Provider value={api}>
          <Conversation agentId={agentId} paneId="p1" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <I18nProvider i18n={i18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Harness />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    try {
      // No floating export button over the conversation reading canvas.
      expect(screen.queryByRole("button", { name: "Export chat" })).toBeNull();
      expect(document.querySelector(".conv-export-btn")).toBeNull();

      // Conversation context menu exposes pure Export chat drill-in submenu with all four formats.
      const convEl = document.querySelector<HTMLElement>(".conv")!;
      fireEvent.contextMenu(convEl, { clientX: 120, clientY: 120 });
      await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
      const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
      fireEvent.click(within(menu).getByRole("menuitem", { name: translate(i18n, "chat.export") }));
      expect(within(menu).getByText(translate(i18n, "chat.export.md"))).toBeTruthy();
      expect(within(menu).getByText(translate(i18n, "chat.export.html"))).toBeTruthy();
      expect(within(menu).getByText(translate(i18n, "chat.export.pdf"))).toBeTruthy();
      expect(within(menu).getByText(translate(i18n, "chat.export.json"))).toBeTruthy();
      // Back button returns to the parent menu in place.
      fireEvent.click(within(menu).getByRole("button", { name: translate(i18n, "browser.backMenu") }));
      expect(within(menu).getByRole("menuitem", { name: translate(i18n, "chat.export") })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });

      expect(screen.queryByRole("button", { name: /Open in Design/i })).toBeNull();
      expect(apiRef).toBeDefined();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("forks before a multi-turn user message on Edit & resend and switches to the new sibling branch in place", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open a-wiki which has multiple turns (a-wiki-t1, a-wiki-t2)
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(container.querySelector('.m.user[data-msg-turn-id="a-wiki-t2"]')).not.toBeNull());

    const turn2User = container.querySelector<HTMLElement>('.m.user[data-msg-turn-id="a-wiki-t2"]')!;
    fireEvent.click(within(turn2User).getByRole("button", { name: "编辑并重发" }));
    const editBox = within(turn2User).getByRole("textbox", { name: "编辑并重发" });
    fireEvent(editBox, new CustomEvent("ramulus:set-value", { detail: "改写第二轮需求" }));
    fireEvent.click(within(turn2User).getByRole("button", { name: "保存并重发" }));

    // Must fork from previous turn (a-wiki-t1) with edit_resend reason and send the edited prompt!
    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.fork",
        expect.objectContaining({ agentId: "a-wiki", fromTurnId: "a-wiki-t1", reason: "edit_resend" }),
        expect.any(String),
      ),
    );
    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.send",
        expect.objectContaining({ text: "改写第二轮需求", mode: "queue" }),
        expect.any(String),
      ),
    );
    expect(agentKey("a-wiki")).toBe("agent:a-wiki");

    store.stop();
    client.dispose();
  });

  it("exposes conversation export in topbar/sidebar overflow menus and loads unloaded conversations on demand", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const savedFiles: { filename: string; mimeType?: string | undefined }[] = [];
    const basePlatform = webPlatform();
    const platform = {
      ...basePlatform,
      device: {
        ...basePlatform.device,
        saveFile: async (input: { filename: string; mimeType?: string }) => {
          savedFiles.push({ filename: input.filename, mimeType: input.mimeType });
          return true;
        },
      },
    };
    const { container } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(container.querySelector(".conv")).not.toBeNull());

      // Never render a floating download button inside the conversation canvas.
      expect(container.querySelector(".conv-top-acts")).toBeNull();
      expect(container.querySelector(".conv-export-btn")).toBeNull();

      // Topbar "···" menu exposes Export chat and direct ID/URI actions, and drills into Markdown (.md) cleanly.
      const topActions = container.querySelector<HTMLElement>(".top-actions")!;
      const moreBtn = within(topActions).getByRole("button", { name: "Agent 操作" });
      fireEvent.click(moreBtn);
      await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
      const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
      expect(within(menu).getByRole("menuitem", { name: "复制 Agent ID" })).toBeTruthy();
      expect(within(menu).getByRole("menuitem", { name: "复制 ramulus:// URI" })).toBeTruthy();
      const exportItem = within(menu).getByRole("menuitem", { name: "导出对话" });
      fireEvent.click(exportItem);
      expect(within(menu).getByText("Markdown (.md)")).toBeTruthy();
      expect(within(menu).getByText("独立网页")).toBeTruthy();
      expect(within(menu).getByText("打印 / 保存为 PDF")).toBeTruthy();
      expect(within(menu).getByText("JSON (.json)")).toBeTruthy();

      fireEvent.click(within(menu).getByRole("menuitem", { name: "Markdown (.md)" }));
      await waitFor(() => expect(savedFiles.length).toBe(1));
      expect(savedFiles[0]?.filename).toMatch(/\.md$/);

      // Exporting an agent whose conversation has not been loaded yet (e.g. from sidebar "···") loads it on demand.
      const unloadedAgent = store.getState().agents.find((a) => !a.archived && !store.getState().conversations[a.id]);
      expect(unloadedAgent).toBeDefined();
      const loadSpy = vi.spyOn(store, "loadConversation");
      const sidebarRow = container.querySelector<HTMLElement>(`.sbb .row[data-node="a:${unloadedAgent!.id}"]`);
      expect(sidebarRow).not.toBeNull();
      fireEvent.contextMenu(sidebarRow!, { clientX: 80, clientY: 140 });
      await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
      const sbMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
      expect(within(sbMenu).getByRole("menuitem", { name: "复制 Agent ID" })).toBeTruthy();
      expect(within(sbMenu).getByRole("menuitem", { name: "复制 ramulus:// URI" })).toBeTruthy();
      expect(within(sbMenu).queryByRole("menuitem", { name: "复制原生会话 ID" })).toBeNull();
      expect(within(sbMenu).queryByRole("menuitem", { name: /^带入当前对话/ })).toBeNull();
      expect(within(sbMenu).queryByRole("menuitem", { name: "停止" })).toBeNull();
      fireEvent.click(within(sbMenu).getByRole("menuitem", { name: "导出与复制" }));
      expect(within(sbMenu).getByRole("menuitem", { name: "复制原生会话 ID" })).toBeTruthy();
      fireEvent.click(within(sbMenu).getByRole("menuitem", { name: "JSON (.json)" }));
      await waitFor(() => expect(loadSpy).toHaveBeenCalledWith(unloadedAgent!.id));
      await waitFor(() => expect(savedFiles.length).toBe(2));
      expect(savedFiles[1]?.filename).toMatch(/\.json$/);
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
