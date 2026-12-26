import { type HTMLButtonElement, type HTMLInputElement, Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const sessionProtocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
  const sessionUnHandle = vi.fn();
  const permRequestHandlers: Array<
    (wc: unknown, permission: string, cb: (allowed: boolean) => void, details?: unknown) => void
  > = [];
  const permCheckHandlers: Array<(wc: unknown, permission: string, origin: string, details?: unknown) => boolean> = [];
  const createdWindows: Array<{
    options: Record<string, unknown>;
    webContents: {
      mainFrame: { url: string };
      send: ReturnType<typeof vi.fn>;
      once: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      isLoading: () => boolean;
      session: {
        protocol: {
          handle: ReturnType<typeof vi.fn>;
          unhandle: ReturnType<typeof vi.fn>;
        };
        setPermissionRequestHandler: ReturnType<typeof vi.fn>;
        setPermissionCheckHandler: ReturnType<typeof vi.fn>;
      };
    };
    setVibrancy: ReturnType<typeof vi.fn>;
    setBackgroundColor: ReturnType<typeof vi.fn>;
    setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>;
    setAlwaysOnTop: ReturnType<typeof vi.fn>;
    setPosition: ReturnType<typeof vi.fn>;
    loadURL: ReturnType<typeof vi.fn>;
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
  }> = [];

  const nativeTheme = {
    shouldUseDarkColors: false,
    prefersReducedTransparency: false,
    on: vi.fn(),
    removeListener: vi.fn(),
  };

  const systemPreferences = {
    getMediaAccessStatus: vi.fn(() => "granted"),
    askForMediaAccess: vi.fn(async () => true),
  };

  return {
    ipcHandlers,
    sessionProtocolHandlers,
    sessionUnHandle,
    permRequestHandlers,
    permCheckHandlers,
    createdWindows,
    nativeTheme,
    systemPreferences,
  };
});

vi.mock("electron", () => {
  class FakeBrowserWindow {
    options: Record<string, unknown>;
    webContents;
    setVibrancy = vi.fn();
    setBackgroundColor = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setAlwaysOnTop = vi.fn();
    setPosition = vi.fn();
    loadURL = vi.fn(async (url: string) => {
      this.webContents.mainFrame.url = url;
    });
    show = vi.fn();
    focus = vi.fn();
    hide = vi.fn();
    destroy = vi.fn();
    isDestroyed = () => false;
    isVisible = () => true;
    on = vi.fn();
    once = vi.fn();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.webContents = {
        mainFrame: { url: "" },
        send: vi.fn(),
        once: vi.fn(),
        on: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        isLoading: () => false,
        session: {
          protocol: {
            handle: vi.fn((scheme: string, fn: (req: Request) => Response | Promise<Response>) => {
              state.sessionProtocolHandlers.set(scheme, fn);
            }),
            unhandle: state.sessionUnHandle,
          },
          setPermissionRequestHandler: vi.fn(
            (fn: (wc: unknown, permission: string, cb: (allowed: boolean) => void, details?: unknown) => void) => {
              state.permRequestHandlers.push(fn);
            },
          ),
          setPermissionCheckHandler: vi.fn(
            (fn: (wc: unknown, permission: string, origin: string, details?: unknown) => boolean) => {
              state.permCheckHandlers.push(fn);
            },
          ),
        },
      };
      state.createdWindows.push(this);
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
    ipcMain: {
      handle: vi.fn((ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
        state.ipcHandlers.set(ch, fn);
      }),
      removeHandler: vi.fn((ch: string) => {
        state.ipcHandlers.delete(ch);
      }),
    },
    nativeTheme: state.nativeTheme,
    screen: {
      getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 500 })),
      getDisplayNearestPoint: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
      getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
    },
    systemPreferences: state.systemPreferences,
  };
});

import { TRAY_PANEL_COPY } from "./i18n.ts";
import { buildQuickEntryHtml, createQuickEntryController, QUICK_ENTRY_SCHEME } from "./quick-entry.ts";

describe("Desktop Quick Entry controller: vibrancy, secure mic protocol, and voice IPC", () => {
  it("localizes the Companion destination and tray notification without changing the target ID", () => {
    const html = buildQuickEntryHtml({ dark: false, transparent: false, nonce: "test", locale: "zh-CN" });
    expect(html).toMatch(/id="target-companion"[^>]*>伙伴<\/button>/);
    expect(TRAY_PANEL_COPY["zh-CN"].kindLabel.companion).toBe("伙伴消息");
  });

  it("filters the rendered lists and keeps the draft when an explicit choice disappears", async () => {
    const win = new Window();
    try {
      const { document } = win;
      const html = buildQuickEntryHtml({ dark: false, transparent: false, nonce: "test", locale: "en" });
      const page = new win.DOMParser().parseFromString(html, "text/html");
      const script = page.querySelector("script")!;
      script.remove();
      document.body.append(...page.body.children);
      const pet = { label: "Owl", host: "Home", ref: { hostId: "h", companionId: "owl", dataEpoch: "e" } };
      const executors = [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ];
      const scope = { workspaceId: "w", projectId: "p", hostId: "h" };
      const data = {
        workspaceId: "w",
        projects: [{ id: "p", label: "Project", workspaces: [{ label: "Main", scope }] }],
        executors,
        companions: [pet],
        companionId: "owl",
        models: [
          {
            id: "large",
            label: "Large",
            isDefault: true,
            supportsFast: true,
            fast: false,
            defaultEffort: "low",
            effort: "low",
            efforts: [
              { id: "low", label: "Low", tier: "low" },
              { id: "high", label: "High", tier: "high" },
            ],
          },
          { id: "small", label: "Small" },
        ],
        model: null,
      };
      const submit = vi.fn(async () => false);
      let show!: () => void;
      Object.assign(win, {
        ramulusQuickEntry: {
          catalog: async ({ executor = "a" }) => ({ ...data, executor }),
          onShow: (fn: () => void) => {
            show = fn;
          },
          submit,
        },
      });
      new Function("window", "document", "ResizeObserver", script.textContent)(win, document, win.ResizeObserver);
      const prompt = document.querySelector("textarea")!;
      const filter = document.querySelector("input")!;
      const send = document.querySelector<HTMLButtonElement>("#send-btn")!;
      const click = async (id: string) => {
        document.querySelector<HTMLButtonElement>(`#${id}`)!.click();
        await Promise.resolve();
      };
      const enter = (query: string) => {
        filter.value = query;
        filter.dispatchEvent(new win.Event("input"));
        filter.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      };
      show();
      await Promise.resolve();
      prompt.value = "Keep this";
      await click("pick-agent");
      filter.value = "zzz";
      filter.dispatchEvent(new win.Event("input"));
      expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
      expect(filter.hasAttribute("aria-activedescendant")).toBe(false);
      const keydown = (key: string) =>
        document.activeElement?.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true }));
      keydown("Escape");
      expect(filter.value).toBe("");
      expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);
      keydown("ArrowDown");
      const activeChoice = filter.getAttribute("aria-activedescendant");
      expect(document.getElementById(activeChoice!)?.textContent).toBe("B");
      executors.reverse();
      await click("retry");
      expect(filter.getAttribute("aria-activedescendant")).toBe(activeChoice);
      expect(document.getElementById(activeChoice!)?.textContent).toBe("B");
      enter("B");
      await Promise.resolve();
      await click("pick-model");
      const range = document.querySelector<HTMLInputElement>("#range")!;
      expect(range.getAttribute("aria-valuetext")).toBe("Low");
      range.value = "1";
      range.dispatchEvent(new win.Event("input"));
      await click("fast");
      expect(document.querySelector("#tier-badge")?.textContent).toBe("High");
      expect(document.querySelector("#fast")?.getAttribute("aria-pressed")).toBe("true");
      keydown("Escape");
      await click("send-btn");
      expect(submit).toHaveBeenLastCalledWith(
        expect.objectContaining({ executor: "b", model: null, effort: "high", fast: true }),
      );
      await click("pick-model");
      await click("browse-models");
      enter("mall");
      expect(send.disabled).toBe(false);
      await click("send-btn");
      expect(submit).toHaveBeenLastCalledWith({
        target: "new",
        ...scope,
        executor: "b",
        model: "small",
        text: "Keep this",
      });
      expect(prompt.value).toBe("Keep this");
      data.models.pop();
      await click("retry");
      expect(send.disabled).toBe(true);
      await click("target-companion");
      await click("pick-companion");
      enter("owl");
      expect(send.disabled).toBe(false);
      data.companions = [{ ...pet, ref: { ...pet.ref, dataEpoch: "replacement" } }];
      show();
      await Promise.resolve();
      expect(send.disabled).toBe(true);
      expect(prompt.value).toBe("Keep this");
    } finally {
      await win.happyDOM.close();
    }
  });

  it("filters by project, branch and path, pins the worktree and blocks stale handoffs", async () => {
    const win = new Window();
    try {
      const { document } = win;
      const html = buildQuickEntryHtml({ dark: true, transparent: true, nonce: "test", locale: "zh-CN" });
      const page = new win.DOMParser().parseFromString(html, "text/html");
      const script = page.querySelector("script")!;
      script.remove();
      document.body.append(...page.body.children);
      const base = { workspaceId: "a", projectId: "one", hostId: "host", dataEpoch: "epoch" };
      const main = { ...base, projectId: "two", workspaceId: "b" };
      const tree = { ...main, workspaceId: "c" };
      const projects = [
        { id: "one", label: "Notes", defaultWorkspaceId: "a", workspaces: [{ scope: base, label: "Notes" }] },
        {
          id: "two",
          label: "Orbit",
          defaultWorkspaceId: "b",
          workspaces: [
            { scope: main, label: "Source", branch: "main", detail: "~/src/orbit" },
            { scope: tree, label: "Glass", branch: "feat/panel", detail: "~/tmp/night" },
            { scope: { ...tree, workspaceId: "d" }, label: "Offline", disabledReason: "Offline" },
          ],
        },
      ];
      let removed = false;
      const catalog = vi.fn(async ({ workspaceId = "a" }) => ({
        projects,
        workspaceId: removed && workspaceId === "c" ? null : workspaceId,
        executors: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        executor: workspaceId === "a" ? "a" : "b",
        models: [],
        model: null,
        companions: [],
      }));
      const submit = vi.fn(async () => false);
      let show!: () => void;
      Object.assign(win, {
        ramulusQuickEntry: {
          catalog,
          submit,
          onShow: (fn: () => void) => {
            show = fn;
          },
        },
      });
      new Function("window", "document", "ResizeObserver", script.textContent)(win, document, win.ResizeObserver);
      const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
      const click = async (id: string) => {
        button(id).click();
        await Promise.resolve();
      };
      const prompt = document.querySelector("textarea")!;
      const filter = document.querySelector<HTMLInputElement>("#filter")!;
      const choose = async (query: string) => {
        filter.value = query;
        filter.dispatchEvent(new win.Event("input"));
        filter.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await Promise.resolve();
      };
      show();
      await Promise.resolve();
      prompt.value = "Keep the message";
      await click("pick-project");
      await choose("feat/panel");
      expect(catalog).toHaveBeenLastCalledWith(expect.objectContaining(main));
      expect(button("pick-project").textContent).toContain("Orbit");
      expect(button("pick-agent").textContent).toContain("B");
      await click("pick-workspace");
      expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
      await choose("Offline");
      expect(filter.hasAttribute("aria-activedescendant")).toBe(false);
      await choose("/night");
      expect(button("pick-workspace").textContent).toContain("feat/panel");
      await click("target-companion");
      expect(document.getElementById("location")).toHaveProperty("inert", true);
      await click("target-new");
      expect(catalog).toHaveBeenLastCalledWith(expect.objectContaining(tree));
      await click("send-btn");
      expect(submit).toHaveBeenCalledWith({ ...tree, target: "new", executor: "b", model: null, text: prompt.value });
      removed = true;
      projects[1]!.workspaces.splice(1, 1);
      await click("retry");
      expect(button("send-btn").disabled).toBe(true);
      expect(prompt.value).toBe("Keep the message");
      expect(button("pick-project").textContent).toContain("Orbit");
      await click("pick-workspace");
      expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);
      await choose("Source");
      expect(button("send-btn").disabled).toBe(false);
      expect(button("pick-workspace").textContent).toContain("main");
    } finally {
      await win.happyDOM.close();
    }
  });

  function setupQuickEntry() {
    state.ipcHandlers.clear();
    state.sessionProtocolHandlers.clear();
    state.permRequestHandlers.length = 0;
    state.permCheckHandlers.length = 0;
    state.createdWindows.length = 0;
    state.nativeTheme.shouldUseDarkColors = false;
    state.nativeTheme.prefersReducedTransparency = false;

    const transcribeAudio = vi.fn(async () => ({ ok: true, text: "hello voice", modelLabel: "sensevoice-small-int8" }));
    const onOpenSettings = vi.fn();
    const onSubmit = vi.fn(async () => true);
    const catalog = vi.fn(async () => ({
      workspaceId: "w",
      projects: [],
      executors: [{ id: "codex", label: "Codex" }],
      executor: "codex",
      models: [{ id: "m", label: "M" }],
      model: "m",
      defaultModel: "M",
      companions: [],
      companionId: null,
    }));
    const ctrl = createQuickEntryController({
      preloadPath: "/preload.mjs",
      platform: "darwin",
      initialLocale: "zh-CN",
      isQuitting: () => false,
      captureScreen: vi.fn(async () => null),
      transcribeAudio,
      onOpenSettings,
      onSubmit,
      catalog,
    });
    return { ctrl, transcribeAudio, onOpenSettings, onSubmit, catalog };
  }

  it("pins choices and draft handoff to the floating frame and preserves a rejected draft", async () => {
    const { ctrl, onSubmit, catalog } = setupQuickEntry();
    try {
      ctrl.open();
      const win = state.createdWindows[0];
      if (!win) throw new Error("Missing Quick Entry window");
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      const list = state.ipcHandlers.get("ramulus:quick-entry-catalog");
      const submit = state.ipcHandlers.get("ramulus:quick-entry-submit");
      await expect(list?.({ ...event, senderFrame: {} }, {})).rejects.toThrow("untrusted sender");
      expect(catalog).not.toHaveBeenCalled();
      await expect(list?.(event, { executor: "codex", hydrate: true, secret: "not forwarded" })).resolves.toMatchObject(
        {
          executor: "codex",
          models: [{ id: "m", label: "M" }],
        },
      );
      expect(catalog).toHaveBeenCalledExactlyOnceWith({
        kind: "catalog",
        executor: "codex",
        hydrate: true,
        portraits: false,
      });
      const scope = { workspaceId: "w", projectId: "p", hostId: "h", dataEpoch: "e" };
      await expect(list?.(event, { ...scope, hostId: false })).resolves.toBeNull();
      expect(catalog).toHaveBeenCalledTimes(1);
      await list?.(event, { ...scope, path: "/untrusted" });
      expect(catalog).toHaveBeenLastCalledWith({ kind: "catalog", ...scope, portraits: false, hydrate: false });
      const draft = { text: "Hello", target: "new", ...scope, executor: "codex", model: "m" };
      await expect(submit?.(event, { ...draft, projectId: "" })).resolves.toBe(false);
      await expect(submit?.(event, { ...draft, dataEpoch: 123 })).resolves.toBe(false);
      await expect(submit?.(event, { ...draft, model: 42 })).resolves.toBe(false);
      await expect(submit?.(event, { ...draft, effort: "" })).resolves.toBe(false);
      await expect(submit?.(event, { ...draft, fast: "true" })).resolves.toBe(false);
      await expect(
        submit?.(event, { ...draft, target: "companion", companionRef: { hostId: "missing" } }),
      ).resolves.toBe(false);
      expect(onSubmit).not.toHaveBeenCalled();
      onSubmit.mockResolvedValueOnce(false);
      await expect(submit?.(event, draft)).resolves.toBe(false);
      expect(win.hide).not.toHaveBeenCalled();
      await expect(submit?.(event, { ...draft, token: "ignore" })).resolves.toBe(true);
      expect(onSubmit).toHaveBeenLastCalledWith(draft);
      expect(win.hide).toHaveBeenCalledTimes(1);
      const companionRef = { companionId: "owl", hostId: "h", dataEpoch: "e" };
      await expect(submit?.(event, { ...draft, target: "companion", companionRef })).resolves.toBe(true);
      expect(onSubmit).toHaveBeenLastCalledWith({ text: "Hello", target: "companion", companionRef });
    } finally {
      ctrl.dispose();
    }
  });

  it("starts opaque and attaches macOS vibrancy only after opting in", () => {
    const { ctrl } = setupQuickEntry();
    try {
      ctrl.open();
      const win = state.createdWindows[0];
      if (!win) throw new Error("Quick Entry did not create a window");
      expect(win.options.backgroundColor).toBe("#ffffff");
      expect(win.options.vibrancy).toBeUndefined();
      expect(win.setVibrancy).not.toHaveBeenCalled();

      ctrl.updateState({ glass: 50 });
      expect(win.setVibrancy).toHaveBeenCalledExactlyOnceWith("popover");
      expect(win.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#00000000");
      expect(win.setVibrancy).toHaveBeenCalledBefore(win.setBackgroundColor);

      ctrl.updateState({ glass: 0 });
      expect(win.setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
      expect(win.setVibrancy).toHaveBeenLastCalledWith(null);
    } finally {
      ctrl.dispose();
    }
  });

  it("uses saved macOS vibrancy with non-flashing opaque toggling, secure scheme, audio-only permissions, and sender-pinned voice IPC", async () => {
    const { ctrl, transcribeAudio, onOpenSettings } = setupQuickEntry();
    try {
      ctrl.updateState({ glass: 75 });
      ctrl.open();
      const win = state.createdWindows[0];
      expect(win).toBeDefined();
      expect(win?.options.frame).toBe(false);
      expect(win?.options.transparent).toBe(false);
      expect(win?.options.roundedCorners).toBe(true);
      expect(win?.options.hasShadow).toBe(true);
      expect(win?.options.vibrancy).toBe("popover");
      expect(win?.options.visualEffectState).toBe("active");
      expect(win?.options.backgroundColor).toBe("#00000000");

      // Serves Quick Entry over secure `ramulus-quick-entry://app/index.html` with strict CSP
      expect(win?.loadURL).toHaveBeenCalledWith(`${QUICK_ENTRY_SCHEME}://app/index.html`);
      const protoHandler = state.sessionProtocolHandlers.get(QUICK_ENTRY_SCHEME);
      expect(protoHandler).toBeTypeOf("function");
      const docResp = await protoHandler?.(new Request(`${QUICK_ENTRY_SCHEME}://app/index.html`));
      expect(docResp?.status).toBe(200);
      expect(docResp?.headers.get("content-security-policy")).toContain("connect-src 'none'");
      const badResp = await protoHandler?.(new Request(`${QUICK_ENTRY_SCHEME}://app/evil.html`));
      expect(badResp?.status).toBe(404);

      // Permission handler allows ONLY audio capture for the Quick Entry main frame; denies camera, clipboard, subframes, foreign origins
      const reqPerm = state.permRequestHandlers[0];
      const checkPerm = state.permCheckHandlers[0];
      const ask = (wc: unknown, perm: string, details?: unknown) => {
        let out: boolean | undefined;
        reqPerm?.(
          wc,
          perm,
          (allowed) => {
            out = allowed;
          },
          details,
        );
        return out;
      };
      expect(
        ask(win?.webContents, "media", {
          isMainFrame: true,
          requestingUrl: `${QUICK_ENTRY_SCHEME}://app/index.html`,
          mediaTypes: ["audio"],
        }),
      ).toBe(true);
      expect(
        ask(win?.webContents, "media", {
          isMainFrame: true,
          requestingUrl: `${QUICK_ENTRY_SCHEME}://app/index.html`,
          mediaTypes: ["video"],
        }),
      ).toBe(false);
      expect(ask(win?.webContents, "camera", { isMainFrame: true })).toBe(false);
      expect(ask(win?.webContents, "geolocation", { isMainFrame: true })).toBe(false);
      expect(ask(win?.webContents, "microphone", { isMainFrame: false })).toBe(false);
      expect(ask({}, "microphone", { isMainFrame: true })).toBe(false);
      expect(ask(win?.webContents, "microphone", { isMainFrame: true, requestingUrl: "https://evil.example/" })).toBe(
        false,
      );
      expect(checkPerm?.(win?.webContents, "microphone", `${QUICK_ENTRY_SCHEME}://app/`, { isMainFrame: true })).toBe(
        true,
      );
      expect(checkPerm?.(win?.webContents, "camera", `${QUICK_ENTRY_SCHEME}://app/`, { isMainFrame: true })).toBe(
        false,
      );

      // Toggling glass to 0% restores opaque palette canvas BEFORE clearing vibrancy (non-flashing)
      ctrl.updateState({ theme: "ramulus", glass: 0, voiceDictateShortcut: "⇧⌘M" });
      expect(win?.setBackgroundColor).toHaveBeenCalledWith("#fbfcfa");
      expect(win?.setVibrancy).toHaveBeenCalledWith(null);
      const bgOrder = win?.setBackgroundColor.mock.invocationCallOrder[0] ?? 0;
      const vibOrder = win?.setVibrancy.mock.invocationCallOrder[0] ?? 0;
      expect(bgOrder).toBeLessThan(vibOrder);

      // Sender-pinned voice transcription IPC rejects foreign senders and validates WAV bytes
      const trustedEvent = { sender: win?.webContents, senderFrame: win?.webContents.mainFrame };
      const untrustedEvent = { sender: {}, senderFrame: {} };
      const transcribeHandler = state.ipcHandlers.get("ramulus:quick-entry-voice-transcribe");
      await expect(transcribeHandler?.(untrustedEvent, { audio: new Uint8Array(100) })).rejects.toThrow(
        "untrusted sender",
      );
      await expect(
        transcribeHandler?.(trustedEvent, { audio: new Uint8Array(10), mime: "audio/wav", fileName: "a.wav" }),
      ).resolves.toEqual({ ok: false, code: "empty_audio" });

      const validAudio = new Uint8Array(256);
      await expect(
        transcribeHandler?.(trustedEvent, { audio: validAudio, mime: "audio/wav", fileName: "../dictation.wav" }),
      ).resolves.toEqual({ ok: true, text: "hello voice", modelLabel: "sensevoice-small-int8" });
      expect(transcribeAudio).toHaveBeenCalledWith({
        audio: validAudio,
        mime: "audio/wav",
        fileName: "..dictation.wav",
      });

      // Settings deep-link IPC strictly allowlists "voice" and "systemPermissions"
      const openSettingsHandler = state.ipcHandlers.get("ramulus:quick-entry-open-settings");
      openSettingsHandler?.(trustedEvent, "voice");
      expect(onOpenSettings).toHaveBeenCalledWith("voice");
      openSettingsHandler?.(trustedEvent, "evil-page");
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
    } finally {
      ctrl.dispose();
    }
  });
});
