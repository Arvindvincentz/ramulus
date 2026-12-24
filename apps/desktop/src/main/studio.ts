import type { Locale } from "@ramulus/i18n/locales";
import {
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeTheme,
  type Rectangle,
  screen,
} from "electron";
import { type CapsuleTheme, capsuleMaterial } from "./floating-palettes.ts";
import { makePicker, studioCss, symbol } from "./studio-picker.ts";
import { previewMatte } from "./studio-portrait.ts";
import { prompterDocument } from "./studio-prompter.ts";

const actions = ["pause", "resume", "mark", "stop", "save", "togglePreview", "disableCamera", "restart"] as const;
type Action = (typeof actions)[number];
export const studioShortcut = "CommandOrControl+Shift+9";

type Panel = "camera" | "controls" | "notes";
const styles = `
${studioCss}
main{width:100vw;height:100vh;-webkit-app-region:drag}
main.controls{gap:3px;padding:5px 7px;border-radius:var(--radius-pill)}
.controls button[data-action=pause] svg,.controls button[data-action=resume] svg{border:1.6px solid currentColor;border-radius:50%;padding:2px;stroke-width:3}
.controls button[data-action=mark] svg{transform:rotate(32deg)}
.controls button{width:32px;height:32px;min-height:32px;padding:0;border-radius:50%;position:relative}
.controls button svg{width:17px;height:17px}
.controls button:is([data-action=workbench],[data-action=stop]){border-radius:var(--radius-pill)}
.controls button[data-action=save]:hover{background:var(--hover);color:var(--p-text)}
.controls button[data-action=stop]{color:var(--status-err);background:color-mix(in srgb,currentColor 10%,transparent);width:auto;font-size:12px;font-weight:600;gap:6px;padding:0 10px;font-variant-numeric:tabular-nums}
.controls button[data-action=workbench]{width:auto;padding:0 9px;color:var(--p-accent);background:var(--p-selection);font-size:12px;font-weight:550}
.controls button[data-action=save]{color:var(--p-secondary)}
.controls button[data-action=stop] i{display:grid;place-items:center;border:1.8px solid currentColor;border-radius:50%;height:18px;width:18px}
.controls button[data-action=stop] i:after{content:"";width:8px;height:8px;border-radius:2px;background:currentColor}
.controls .sep{height:21px;margin:0 2px;background:color-mix(in srgb,var(--p-text) 18%,transparent)}
.controls button small{position:absolute;top:0;right:-1px;border-radius:99px;background:var(--p-button);color:var(--p-button-text);font-size:10px;padding:0 3px}
.controls[data-paused=true] button[data-action=stop]{color:var(--p-secondary)}
canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
main.camera{display:flex;justify-content:center;position:relative;overflow:hidden;border-radius:18%;align-items:flex-end;padding-bottom:10px}
.camera .camera-tools{position:relative;flex:none;gap:2px;padding:4px;border-radius:var(--radius-pill);box-shadow:var(--shadow),inset 0 1px 0 var(--rim);opacity:0;pointer-events:none;transition:opacity var(--motion-feedback) var(--ease-standard)}
.camera:hover .camera-tools,.camera-tools:has(:focus-visible){opacity:1;pointer-events:auto}
.camera button{height:32px;width:32px;min-height:32px;padding:0;border-radius:var(--radius-round);color:var(--p-text)}
.camera button svg{width:17px;height:17px}
.camera button:hover:not(:disabled){background:var(--p-raised);color:var(--p-accent)}
.camera button[aria-pressed=true]{background:var(--p-button);color:var(--p-button-text)}
.camera.round{padding-bottom:17%}
@media(max-width:207px){.camera button{width:27px;height:27px;min-height:27px}.camera.round{padding-bottom:19%}}
main.round{border-radius:50%}main.mirror canvas{transform:scaleX(-1)}
main.camera.cutout{border-radius:0}
main.camera.cutout:hover{background:var(--hover)}
.camera output{position:absolute;top:18%;max-width:80%;border-radius:var(--radius-pill);padding:5px 10px;background:var(--p-raised);color:var(--p-text);font-size:12px;text-align:center}

[hidden]{display:none!important}@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;
export function studioDocument(kind: Panel, locale: Locale) {
  if (kind === "notes") return prompterDocument(locale, studioCss, symbol);
  const cn = locale.startsWith("zh");
  const titles = cn
    ? {
        restart: "重新录制并保留上一条",
        mark: "打点",
        pause: "暂停",
        resume: "继续",
        stop: "停录并剪辑",
        save: "保存并关闭",
        workbench: "工作室",
        end: "停止",
        portrait: "人物抠像",
        togglePreview: "人像",
        hide: "隐藏",
        shape: "形状",
        mirror: "镜像预览",
        size: "调整预览大小",
        more: "更多录制选项",
      }
    : {
        restart: "Restart and keep previous take",
        mark: "Mark",
        pause: "Pause",
        resume: "Resume",
        stop: "Stop & edit",
        save: "Save & close",
        workbench: "Studio",
        end: "Stop",
        portrait: "Person cutout",
        togglePreview: "Camera",
        hide: "Hide",
        shape: "Shape",
        mirror: "Mirror preview",
        size: "Resize preview",
        more: "More recording options",
      };
  const icons = {
    pause: "pause",
    resume: "play",
    mark: "pin",
    restart: "rotateCcw",
    more: "more",
    shape: "square",
    size: "fullscreen",
    hide: "x",
    mirror: "frame",
    save: "download",
    workbench: "film",
    portrait: "user",
  } as const;
  const button = (action: keyof typeof icons) => {
    const icon =
      action === "mirror"
        ? symbol("frame").replace(/d="M[^"]*"/, 'd="M12 3v18M9 5v14H2zM15 5v14h7z"')
        : symbol(icons[action]);
    return `<button data-action="${action}" title="${titles[action]}" aria-label="${titles[action]}"${action === "more" || action === "size" ? ' aria-haspopup="menu"' : action === "mirror" || action === "portrait" || action === "shape" ? ' aria-pressed="false"' : action === "resume" ? " hidden" : ""}>${icon}${action === "workbench" ? titles.workbench : ""}${action === "mark" ? "<small hidden></small>" : ""}</button>`;
  };
  const tools = (["pause", "resume", "mark", "more", "workbench", "save"] as const).map(button).join("");
  const body =
    kind === "camera"
      ? `<canvas width="360" height="360"></canvas><output hidden>${cn ? "抠像预览不可用" : "Cutout preview unavailable"}</output><div class="surface camera-tools">${button("portrait")}${button("mirror")}${button("shape")}${button("size")}${button("hide")}</div>`
      : `<button data-action="stop" title="${titles.stop}" aria-label="${titles.stop}"><i></i>${titles.end}<span>00:00</span></button><i class="sep"></i>${tools}`;
  return `<!doctype html><html data-appearance="dark" lang="${cn ? "zh-CN" : "en"}"><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>Ramulus Studio</title><style>${styles}</style><body><main class="${kind} ${kind === "controls" ? "surface" : ""}">${body}</main></body></html>`;
}

export function createStudioWindows(opts: {
  preload: string;
  locale: () => Locale;
  open: () => void;
  stopLost: (sessionId: string) => Promise<void>;
}) {
  let theme: CapsuleTheme = {};
  const themedWindows = new Set<BrowserWindow>();
  const material = () => {
    const dark = nativeTheme.shouldUseDarkColors;
    return { dark, ...capsuleMaterial(theme, dark, nativeTheme.prefersReducedTransparency) };
  };
  function pushTheme() {
    const value = material();
    for (const win of themedWindows) if (!win.isDestroyed()) win.webContents.send("studio:material", value);
  }
  function followTheme(win: BrowserWindow) {
    themedWindows.add(win);
    win.once("closed", () => themedWindows.delete(win));
    win.webContents.on("did-finish-load", () => {
      if (!win.isDestroyed()) win.webContents.send("studio:material", material());
    });
  }
  nativeTheme.on("updated", pushTheme);
  const picker = makePicker(opts.preload, opts.locale, followTheme, togglePrompter);
  let owner: BrowserWindow | null = null;
  let camera: BrowserWindow | null = null;
  let controls: BrowserWindow | null = null;
  let notes: BrowserWindow | null = null;
  let script: { text: string; speed: number } | null = null;
  let active: {
    id: string;
    sessionId?: string | undefined;
    paused: boolean;
    since: number;
    elapsed: number;
    displayId?: number | undefined;
    camera: boolean;
    cameraWindowId?: number | undefined;
    notesWindowId?: number | undefined;
    window: boolean;
    count: number;
  } | null = null;
  let matte: ReturnType<typeof previewMatte> | undefined;
  let portrait = false;
  let editable = false;
  let throttled = false;
  let cameraLoading: Promise<void> | undefined;
  let previewSession: string | undefined;
  function connectPreview() {
    if (cameraLoading || !camera?.isVisible() || !owner || owner.isDestroyed()) return;
    if (previewSession) {
      // A camera switch keeps the native window, but never its old mask.
      matte?.stop();
      matte = undefined;
    }
    syncPortrait();
    if (!previewSession) return;
    const { port1, port2 } = new MessageChannelMain();
    camera.webContents.postMessage("studio:preview-port", null, [port2]);
    owner.webContents.postMessage("studio:preview-port", previewSession, [port1]);
    previewSession = undefined;
  }
  function endPreview() {
    previewSession = undefined;
    if (camera && !camera.isDestroyed()) camera.webContents.send("studio:preview-end");
    matte?.stop();
    matte = undefined;
    if (throttled && owner && !owner.isDestroyed()) owner.webContents.setBackgroundThrottling(true);
    throttled = false;
  }
  function syncPortrait() {
    if (cameraLoading) return;
    camera?.webContents.send("studio:portrait", portrait, editable);
    if (!portrait || !camera?.isVisible()) {
      matte?.stop();
      matte = undefined;
      return;
    }
    matte ??= previewMatte((mask) => camera?.webContents.send("studio:mask", mask));
  }
  let controlsReady: Promise<void> | undefined;
  let controlsExcluded = false;
  let registered = false;
  let lost: { sessionId: string; stopping: boolean; retry?: ReturnType<typeof setTimeout> } | null = null;
  const stopLost = () => {
    const sessionId = active?.sessionId;
    if (!sessionId) return clear();
    if (lost?.stopping) return;
    lost ??= { sessionId, stopping: false };
    const pending = lost;
    clearTimeout(pending.retry);
    pending.stopping = true;
    hidePreviews();
    void opts.stopLost(pending.sessionId).then(
      () => {
        if (pending === lost) clear();
      },
      () => {
        if (pending !== lost) return;
        pending.stopping = false;
        pending.retry = setTimeout(stopLost, 5000);
        pending.retry.unref?.();
      },
    );
  };
  function hidePreviews() {
    picker.close();
    notes?.destroy();
    notes = null;
    script = null;
    endPreview();
    portrait = editable = false;
    camera?.destroy();
    camera = null;
  }
  function clear() {
    clearTimeout(lost?.retry);
    lost = null;
    hidePreviews();
    controls?.destroy();
    controls = null;
    controlsExcluded = false;
    active = null;
    if (owner && !owner.isDestroyed()) {
      owner.removeListener("closed", stopLost);
      owner.webContents.removeListener("render-process-gone", stopLost);
      owner.webContents.removeListener("did-start-loading", stopLost);
    }
    owner = null;
  }
  function claim(win: BrowserWindow) {
    if (lost) return false;
    if (owner === win) return true;
    if (owner) return false;
    owner = win;
    owner.once("closed", stopLost);
    win.webContents.once("render-process-gone", stopLost);
    win.webContents.once("did-start-loading", stopLost);
    return true;
  }
  function spawn(kind: Panel, win: BrowserWindow, workArea?: Rectangle) {
    const a = workArea ?? screen.getDisplayMatching(win.getBounds()).workArea;
    const face = kind === "camera";
    const width = face ? 240 : Math.min(a.width, kind === "notes" ? 500 : opts.locale().startsWith("zh") ? 356 : 408),
      height = face ? 240 : kind === "notes" ? 270 : 46;
    const popup = new BrowserWindow({
      show: false,
      acceptFirstMouse: true,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      fullscreenable: false,
      hasShadow: !face,
      ...(face && process.platform === "darwin" ? { roundedCorners: false } : {}),
      resizable: face,
      ...(face ? { minWidth: 170, minHeight: 170, maxHeight: 500, maxWidth: 500 } : {}),
      width,
      height,
      x: Math.round(a.x + (face ? a.width - width - 20 : (a.width - width) / 2)),
      y: kind === "notes" ? a.y + 16 : Math.round(a.y + a.height - height - (face ? 90 : 18)),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        webSecurity: true,
        nodeIntegration: false,
        webviewTag: false,
        partition: "studio-popover",
        preload: opts.preload,
        additionalArguments: ["--ramulus-studio-popup"],
      },
    });
    followTheme(popup);
    if (face) popup.setAspectRatio(1);
    if (kind === "controls") popup.webContents.on("context-menu", () => controlMenu(true));
    popup.setContentProtection(true);
    popup.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    popup.webContents.on("will-navigate", (e) => e.preventDefault());
    popup.on("closed", () => {
      if (camera === popup) {
        endPreview();
        cameraLoading = undefined;
        camera = null;
      }
      if (controls === popup) {
        controlsExcluded = false;
        controls = null;
      }
      if (notes === popup) {
        picker.notesVisible(false);
        notes = null;
        script = null;
        if (owner && !owner.isDestroyed()) owner.webContents.send("studio:notes-closed");
      }
    });
    const loaded = popup
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(studioDocument(kind, opts.locale()))}`)
      .then(() => {
        if (popup.isDestroyed() || (face && camera !== popup)) return;
        // The preload listeners are ready when loadURL resolves. Electron can
        // still report isLoadingMainFrame() until the later did-stop-loading.
        if (face) cameraLoading = undefined;
        if (kind === "notes") {
          popup.webContents.send("studio:script", script);
          if (active) popup.webContents.send("studio:rolling", !active.paused);
          picker.notesVisible(true);
        } else if (!face) popup.webContents.send("studio:state", active);
        popup.showInactive();
        if (face) connectPreview();
      })
      .catch(() => {
        if (!popup.isDestroyed()) popup.destroy();
      });
    if (face) cameraLoading = loaded;
    if (kind === "controls") controlsReady = loaded;
    return popup;
  }
  function togglePrompter() {
    if (!owner || owner.isDestroyed()) return;
    if (notes?.isVisible()) {
      notes.webContents.send("studio:rolling", false);
      notes.hide();
      picker.notesVisible(false);
      return;
    }
    if (active && !active.window && (!active.notesWindowId || !notes)) return;
    if (notes) {
      notes.show();
      picker.notesVisible(true);
      return;
    }
    script ??= { text: "", speed: 0 };
    notes = spawn("notes", owner, picker.workArea());
  }
  // The capture filter is frozen at start. Materialize the exact HUD first,
  // including on resume, and never show a replacement over a captured display.
  async function controlsId(win: BrowserWindow) {
    if (owner !== win || lost || (active && !active.paused)) return null;
    controls ??= spawn("controls", win, picker.workArea());
    const panel = controls;
    await controlsReady;
    if (panel !== controls || panel.isDestroyed() || owner !== win) return null;
    panel.showInactive();
    const id = windowId(win, panel);
    if (!id) panel.destroy();
    return id;
  }
  async function previewId(win: BrowserWindow) {
    // A quick start may race the first popup load. Only exclude the exact
    // window we waited for, never a replacement from a later session.
    const panel = camera;
    if (!panel || owner !== win) return null;
    await cameraLoading;
    return camera === panel ? windowId(win, panel) : null;
  }
  function notesId(win: BrowserWindow, canExclude: boolean) {
    if (win !== owner || !notes?.isVisible()) return null;
    const id = canExclude ? windowId(win, notes) : null;
    if (!id) {
      notes.hide();
      picker.notesVisible(false);
    }
    return id;
  }
  function windowId(win: BrowserWindow, panel: BrowserWindow | null, requireVisible = true) {
    if (owner !== win || !panel || panel.isDestroyed() || (requireVisible && !panel.isVisible())) return null;
    const raw = panel.getMediaSourceId().match(/^window:(\d+):/);
    const id = Number(raw?.[1]);
    return Number.isSafeInteger(id) && id > 0 && id <= 4294967295 ? id : null;
  }
  function send(action: Action) {
    if (lost) {
      if (action === "stop") stopLost();
      return;
    }
    if (!owner || owner.isDestroyed() || !active) return;
    owner.webContents.send("studio:control", { action, id: active.id });
  }
  function controlMenu(allowHide = false) {
    if (!active) return;
    const cn = opts.locale().startsWith("zh");
    const { paused } = active;
    Menu.buildFromTemplate([
      { label: cn ? "停止并剪辑" : "Stop & edit", click: () => send("stop") },
      {
        label: paused ? (cn ? "继续" : "Resume") : cn ? "暂停" : "Pause",
        click: () => send(paused ? "resume" : "pause"),
      },
      { label: cn ? "打点" : "Mark", enabled: !paused, click: () => send("mark") },
      { label: cn ? "仅保存" : "Save only", click: () => send("save") },
      { label: cn ? "重新录制并保留上一条" : "Restart and keep the previous take", click: () => send("restart") },
      {
        label: opts.locale().startsWith("zh") ? "提词器" : "Teleprompter",
        type: "checkbox",
        checked: !!notes?.isVisible(),
        enabled: active.window || !!active.notesWindowId,
        click: togglePrompter,
      },
      ...(active.camera
        ? [
            { type: "separator" as const },
            {
              label: camera?.isVisible()
                ? cn
                  ? "隐藏摄像头预览"
                  : "Hide camera preview"
                : cn
                  ? "显示摄像头预览"
                  : "Show camera preview",
              enabled: !paused && (active.window || !!active.cameraWindowId),
              click: () => send("togglePreview"),
            },
            {
              label: cn ? "关闭摄像头并保留已录人像" : "Turn off camera and keep footage",
              click: () => send("disableCamera"),
            },
          ]
        : []),
      ...(allowHide ? [{ label: cn ? "隐藏控制条" : "Hide recording controls", click: () => controls?.hide() }] : []),
    ]).popup();
  }
  function start() {
    if (registered) return;
    try {
      registered = globalShortcut.register(studioShortcut, () => (active ? send("stop") : opts.open()));
    } catch {
      registered = false;
    }
  }
  const popupAction = (event: Electron.IpcMainEvent, action: string) => {
    if (event.senderFrame !== event.sender.mainFrame) return;
    if (lost && event.sender === controls?.webContents && action === "stop") return stopLost();
    if (!owner || owner.isDestroyed()) return;
    if (event.sender === notes?.webContents && action === "dismiss") {
      notes.hide();
      picker.notesVisible(false);
      owner.webContents.send("studio:notes-closed");
      return;
    }
    if (event.sender === camera?.webContents && action === "portrait" && editable && !active) {
      owner.webContents.send("studio:cutout");
    } else if (event.sender === camera?.webContents && action === "hide") {
      owner.webContents.send("studio:hide-camera");
    } else if (event.sender === camera?.webContents && action === "size") {
      const face = camera;
      const b = face.getBounds();
      const area = screen.getDisplayMatching(b).workArea;
      Menu.buildFromTemplate(
        [180, 240, 320, 420].map((w) => ({
          type: "radio" as const,
          label: `${w} × ${w}`,
          checked: w === b.width,
          enabled: w <= area.width && w <= area.height,
          click: () => {
            if (camera !== face || face.isDestroyed()) return;
            const right = b.x + b.width / 2 > area.x + area.width / 2;
            const bottom = b.y + b.height / 2 > area.y + area.height / 2;
            const x = Math.max(area.x, Math.min(area.x + area.width - w, b.x + (right ? b.width - w : 0)));
            const y = Math.max(area.y, Math.min(area.y + area.height - w, b.y + (bottom ? b.height - w : 0)));
            face.setBounds({ x, y, width: w, height: w });
          },
        })),
      ).popup({ window: face });
    } else if (event.sender === controls?.webContents && action === "workbench" && active) {
      if (owner.isMinimized()) owner.restore();
      owner.show();
      owner.focus();
      owner.webContents.send("studio:control", { action, id: active.id });
    } else if (event.sender === controls?.webContents && action === "more") {
      controlMenu(true);
    } else if (event.sender === controls?.webContents && actions.includes(action as Action)) {
      send(action as Action);
    }
  };
  function scriptEdit(e: Electron.IpcMainEvent, v: { text: string; speed: number }) {
    if (
      e.sender !== notes?.webContents ||
      e.senderFrame !== e.sender.mainFrame ||
      !v ||
      typeof v.text !== "string" ||
      v.text.length > 4000 ||
      !Number.isFinite(v.speed) ||
      v.speed < 0 ||
      v.speed > 96
    )
      return;
    script = { text: v.text, speed: v.speed };
  }
  ipcMain.on("studio:script-edit", scriptEdit);
  ipcMain.on("studio:popup-action", popupAction);
  return {
    start,
    claimCapture(win: BrowserWindow) {
      if (claim(win)) return true;
      if (owner && !owner.isDestroyed()) {
        if (owner.isMinimized?.()) owner.restore();
        owner.show?.();
        owner.focus?.();
      }
      return false;
    },
    recordingIn: (win: BrowserWindow) => owner === win && !!active,
    stopIn(win: BrowserWindow) {
      if (owner === win && active) send("stop");
    },
    controlsId,
    cancelControls(win: BrowserWindow) {
      if (win === owner && !active) controls?.destroy();
    },
    previewId,
    notesId,
    setTheme({ theme: light, darkTheme, glass, darkGlass, customPalette }: CapsuleTheme) {
      const before = material();
      theme = {
        ...(light !== undefined ? { theme: light } : {}),
        ...(darkTheme !== undefined ? { darkTheme } : {}),
        ...(glass !== undefined ? { glass } : {}),
        ...(darkGlass !== undefined ? { darkGlass } : {}),
        ...(customPalette ? { customPalette } : {}),
      };
      if (themedWindows.size && JSON.stringify(before) !== JSON.stringify(material())) pushTheme();
    },
    highlight() {
      if (picker.highlight()) return true;
      if (active && controls && !controls.isDestroyed()) {
        controls.showInactive();
        controls.moveTop();
        return true;
      }
      if (active) {
        controlMenu();
        return true;
      }
      return false;
    },
    prepare(win: BrowserWindow, state: unknown) {
      if (!claim(win) || active) return false;
      controls?.destroy();
      return picker.prepare(win, state);
    },
    conceal(win: BrowserWindow, reveal = false) {
      if (win !== owner) return;
      picker.close();
      if (reveal && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    },
    leave(win: BrowserWindow, reveal: boolean) {
      if (win === owner && !active) clear();
      if (reveal && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    },
    meter(win: BrowserWindow, val: unknown) {
      if (owner === win && typeof val === "number") picker.meter(val);
    },
    notes(win: BrowserWindow, input: unknown) {
      if (!input) {
        if (owner === win) {
          notes?.destroy();
          notes = null;
          script = null;
          if (!active && !camera && !picker.isOpen()) clear();
        }
        return;
      }
      const v = input as Record<string, unknown>;
      if (
        typeof v.text !== "string" ||
        v.text.length > 4000 ||
        typeof v.speed !== "number" ||
        !Number.isFinite(v.speed) ||
        v.speed < 0 ||
        v.speed > 96 ||
        !claim(win)
      )
        return;
      script = { text: v.text, speed: v.speed };
      if (active && !active.window && !active.notesWindowId) return;
      if (!notes) notes = spawn("notes", win);
      else {
        notes.webContents.send("studio:script", script);
        notes.showInactive();
      }
    },
    portrait(win: BrowserWindow, enabled: boolean, canEdit: boolean) {
      if (owner !== win || !camera || process.platform !== "darwin") return;
      portrait = enabled;
      editable = canEdit;
      syncPortrait();
    },
    camera(win: BrowserWindow, on: boolean, session?: unknown) {
      if (!on) {
        if (owner === win) {
          endPreview();
          if (camera && active?.cameraWindowId && !active.window && active.camera && !active.paused) {
            camera.hide();
            return;
          }
          camera?.destroy();
          camera = null;
          if (!active && !notes && !picker.isOpen()) clear();
        }
        return;
      }
      if (!claim(win)) return;
      previewSession = typeof session === "string" && /^[0-9a-f-]{36}$/.test(session) ? session : undefined;
      if (!throttled && win.webContents.getBackgroundThrottling?.()) {
        win.webContents.setBackgroundThrottling(false);
        throttled = true;
      }
      if (active && !active.window && !active.paused) {
        if (active.cameraWindowId && camera && !camera.isDestroyed()) {
          camera.showInactive();
          connectPreview();
        } else {
          endPreview();
          win.webContents.send("studio:hide-camera");
        }
        return;
      }
      if (!camera) camera = spawn("camera", win, picker.workArea());
      else if (!cameraLoading) {
        camera.showInactive();
        connectPreview();
      }
    },
    frame(win: BrowserWindow, frame: unknown, maskOnly = false) {
      if (
        owner === win &&
        camera &&
        !camera.isDestroyed() &&
        camera.isVisible() &&
        frame instanceof ArrayBuffer &&
        frame.byteLength >= 4 &&
        frame.byteLength <= 131072 &&
        new DataView(frame).getUint16(0) === 0xffd8
      ) {
        if (!maskOnly) camera.webContents.send("studio:frame", frame);
        matte?.offer(frame);
      }
    },
    update(win: BrowserWindow, value: unknown) {
      if (lost || !value || typeof value !== "object") return;
      const v = value as Record<string, unknown>;
      if (typeof v.id !== "string" || !/^vs-[0-9a-f-]{36}$/.test(v.id)) return;
      const paused = v.status === "paused";
      if (!paused && v.status !== "recording") {
        if (
          owner === win &&
          active?.id === v.id &&
          typeof v.status === "string" &&
          ["ready", "processing", "review", "complete", "failed", "cancelled", "stopped"].includes(v.status)
        )
          clear();
        return;
      }
      if ((active && active.id !== v.id) || !claim(win)) return;
      picker.close();
      const same = active?.id === v.id;
      active = {
        id: v.id,
        paused,
        sessionId: typeof v.sessionId === "string" && /^cs-[a-zA-Z0-9-]+$/.test(v.sessionId) ? v.sessionId : undefined,
        since: typeof v.since === "number" ? v.since : same && active && !active.paused ? active.since : Date.now(),
        elapsed: typeof v.elapsed === "number" && Number.isFinite(v.elapsed) ? v.elapsed : 0,
        displayId: typeof v.displayId === "number" ? v.displayId : same ? active?.displayId : undefined,
        count: typeof v.count === "number" ? v.count : 0,
        notesWindowId:
          typeof v.notesWindowId === "number"
            ? v.notesWindowId
            : same && v.window === undefined
              ? active?.notesWindowId
              : undefined,
        cameraWindowId:
          typeof v.cameraWindowId === "number"
            ? v.cameraWindowId
            : same && v.camera === undefined
              ? active?.cameraWindowId
              : undefined,
        camera: typeof v.camera === "boolean" ? v.camera : same && !!active?.camera,
        window: typeof v.window === "boolean" ? v.window : same && !!active?.window,
      };
      if ((paused || !active.camera) && camera) {
        camera.destroy();
        camera = null;
      }
      if (notes?.isVisible()) notes.webContents.send("studio:rolling", !paused);
      // Poll results lack capture options. Only renew the exemption for the
      // same native panel on a new take, never from an arbitrary window ID.
      if (v.window !== undefined || !same) {
        controlsExcluded =
          !!controls && typeof v.controlsWindowId === "number" && v.controlsWindowId === windowId(win, controls, false);
      }
      let area: Rectangle | undefined;
      if (!active.window) {
        if (!active.notesWindowId) notes?.hide();
        if (controls && controlsExcluded) {
          controls.webContents.send("studio:state", active);
          return;
        }
        const display = active.displayId;
        const displays = screen.getAllDisplays();
        if (display !== undefined && displays.some((m) => m.id === display))
          area = displays.find((m) => m.id !== display)?.workArea;
        if (!area) {
          controls?.destroy();
          controls = null;
          return;
        }
        if (controls && screen.getDisplayMatching(controls.getBounds()).id === display) {
          controls.destroy();
          controls = null;
        }
      }
      if (!controls) controls = spawn("controls", win, area);
      else controls.webContents.send("studio:state", active);
    },
    dispose() {
      if (registered) globalShortcut.unregister(studioShortcut);
      registered = false;
      ipcMain.removeListener("studio:script-edit", scriptEdit);
      ipcMain.removeListener("studio:popup-action", popupAction);
      nativeTheme.removeListener("updated", pushTheme);
      picker.dispose();
      clear();
    },
  };
}
