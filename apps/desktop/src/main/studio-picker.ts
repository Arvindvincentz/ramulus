// Window-scoped selection uses the authorized target list. Selector windows
// render geometry only. The Host re-reads the identity and geometry on start.

import type { Locale } from "@ramulus/i18n/locales";
import { handles, ratios } from "@ramulus/workbench-ui/studio-region";
import { ICON_PATHS } from "@ramulus/workbench-ui/tray-icons";
import { BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions, type Rectangle, screen } from "electron";
import {
  confirmedBounds,
  type PickerState,
  type PickMessage,
  type SourceKind,
  type StudioTargetCard,
  validPickerState,
} from "../shared/studio-picker.ts";

import { FLOATING_PALETTES, FLOATING_SURFACE } from "./floating-palettes.ts";

const names = {
  en: {
    window: "Window",
    display: "Display",
    area: "Area",
    mic: "Mic",
    camera: "Camera",
    system: "System",
    notes: "Teleprompter",
    appAudio: "Record application audio",
    allWindows: "Includes audio from every window of the selected app.",
    noAudio: "Screen privacy protection prevents device-wide audio.",
    pickApp: "Choose a window for app audio",
    projects: "Projects",
    studio: "Studio",
    choose: "Choose on screen",
    list: "Targets",
    settings: "Settings",
    outline: "Show recording border",
    record: "Record",
    close: "Close",
    import: "Import media",
    refresh: "Refresh targets",
    details: "All controls",
    preview: "Camera preview",
    cutout: "Person cutout",
    delay: "Countdown",
    editor: "Edit with",
    local: "Local only",
    confirm: "Use selection",
    pick: "Click a window",
    drag: "Drag to select an area",
    cancel: "Cancel",
    start: "Start recording",
    prompt: "Select a source",
    none: "Off",
    defaultDevice: "System default",
    resolution: "Resolution",
    cursor: "Editable cursor and clicks",
    spoken: "Spoken edit markers",
    size: "Size",
    position: "Position",
    free: "Free",
  },
  zh: {
    window: "窗口",
    display: "屏幕",
    area: "区域",
    mic: "麦克风",
    camera: "摄像头",
    system: "系统声",
    notes: "提词器",
    appAudio: "录制应用声音",
    allWindows: "包含所选应用所有窗口的声音。",
    noAudio: "屏幕保护开启时无法录制整机声音。",
    pickApp: "选择窗口以录制应用声音",
    projects: "工程",
    studio: "工作室",
    choose: "在桌面选择",
    list: "目标列表",
    settings: "设置",
    outline: "显示录制边框",
    record: "录制",
    close: "关闭",
    import: "导入素材",
    refresh: "刷新目标",
    details: "全部设置",
    preview: "摄像头预览",
    cutout: "人物抠像",
    delay: "倒计时",
    editor: "剪辑方式",
    local: "仅用本地工具",
    confirm: "确认选区",
    pick: "点击选择窗口",
    drag: "拖动选择区域",
    cancel: "取消",
    start: "开始录制",
    prompt: "选择录制范围",
    none: "关闭",
    defaultDevice: "系统默认",
    resolution: "分辨率",
    cursor: "单独记录鼠标和点击",
    spoken: "识别口述剪辑标记",
    size: "尺寸",
    position: "位置",
    free: "自由",
  },
};
type Copy = typeof names.en;
const copy = (locale: Locale) => (locale.startsWith("zh") ? names.zh : names.en);
export function symbol(name: keyof typeof ICON_PATHS) {
  return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[name]}"/></svg>`;
}
export const studioCss = `
${FLOATING_PALETTES}
${FLOATING_SURFACE}
*{box-sizing:border-box}
body{margin:0;overflow:hidden}
button{font:inherit;color:inherit;border:none;background:none;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:0 10px;min-height:34px;border-radius:var(--radius-pill);-webkit-app-region:no-drag;transition:background var(--motion-feedback) var(--ease-standard),color var(--motion-feedback) var(--ease-standard),transform var(--motion-surface) var(--ease-spring)}
button svg{flex:none;pointer-events:none}
button:not(:disabled):hover{background:var(--hover);color:var(--p-text)}
button:active:not(:disabled){transform:scale(.94)}
button:disabled{opacity:.61;cursor:default}
button[aria-pressed=true]{background:var(--p-selection);color:var(--p-accent)}
button:focus-visible{outline:2px solid var(--p-accent);outline-offset:-2px}
.surface{display:flex;align-items:center;justify-content:center;gap:4px;border-radius:var(--radius-card);background:var(--sheen),var(--wash);border:1px solid var(--edge);box-shadow:inset 0 1px 0 var(--rim);-webkit-app-region:drag}
.sep{width:1px;flex:none;height:26px;margin:0 6px;background:var(--edge)}
[hidden]{display:none!important}
@media(prefers-reduced-motion:reduce){*,*::after{transition:none!important;animation:none!important}}
:root[data-solid=true] .surface{background:var(--p-surface)}
@media(prefers-reduced-transparency:reduce){:root .surface{background:var(--p-surface)}}
`;
const barCss = `
#tray,#summary{position:absolute;inset:0}
#tray{border-radius:var(--radius-composer);padding:0 10px;gap:2px}
#tray .home{background:var(--p-selection);color:var(--p-accent);font-weight:600;height:36px;padding-inline:11px}
#tray .home svg{width:18px;height:18px}
#tray .home:hover:not(:disabled){background:var(--hover)}
#tray .square[aria-pressed=true]{background:var(--p-selection);color:var(--p-accent)}
#tray .square[data-action=cursor][aria-pressed=true]{background:var(--p-button);color:var(--p-button-text)}
#tray .device:has([aria-pressed=true]){background:var(--p-selection)}
#tray .square{width:34px;height:34px;flex:none;color:var(--ink);padding:0;border-radius:var(--radius-round)}
#tray .square:hover{color:var(--p-accent)}
#tray .square[data-action=close]{color:var(--p-secondary)}
#tray .square[data-action=close] svg{width:18px;height:18px}
#tray .sources{display:flex;gap:2px;align-items:center;flex:none;background:color-mix(in srgb,var(--p-text) 6%, transparent);border-radius:var(--radius-pill);padding:3px}
#tray .source{font-size:13px;font-weight:500;gap:5px;height:36px;border-radius:var(--radius-pill);padding:0 10px;color:var(--ink)}
#tray .source svg{width:18px;height:18px}
@media(max-width:939px){#tray .home{font-size:0;gap:0;width:32px;flex:none;padding:0}#tray .home svg{display:block}}
#tray .source[data-action=area] svg{stroke-dasharray:3 3}
#tray .source[aria-pressed=true]{color:var(--p-button-text);background:var(--p-button);box-shadow:0 1px 3px var(--edge)}
#tray .source[aria-pressed=true] svg{stroke-width:2}
.device{display:flex;align-items:center;justify-content:center;position:relative;flex:1 1 150px;min-width:0;height:40px;border-radius:var(--radius-pill);transition:background var(--motion-feedback) var(--ease-standard)}
.device:has(button:not(:disabled)):hover{background:var(--hover)}
.device:has([data-action=system]){flex:0 1 98px}
#tray .sep{margin:0 4px;height:22px}
.device button{font-size:13px;min-width:0;gap:3px;height:100%;padding:0 4px;position:relative;flex:0 1 auto}
.device button:first-child:not(:only-child){flex:none;padding:0;width:32px;height:32px;min-height:32px;border-radius:var(--radius-round)}
.device button+button{padding-left:1px}
.device button span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.device [data-off=true],.device:has([data-off=true]) button{color:var(--p-secondary)}
.device button[aria-pressed=true],.device button:hover:not(:disabled){background:transparent;color:var(--p-text)}
.device button[aria-pressed=true] svg{color:var(--p-accent)}
.device button:first-child:not(:only-child):hover:not(:disabled){background:var(--p-selection);color:var(--p-accent)}
.device svg{width:19px;height:19px}
.device button+button svg{width:15px;height:15px;color:var(--p-secondary)}
.device [data-off=true] svg line{display:inline}
.device svg line{display:none;stroke-width:2}
#mic-level{position:absolute;bottom:3px;left:14%;width:72%;height:3px;overflow:hidden;background:var(--edge);border-radius:var(--radius-pill);pointer-events:none}
#mic-level i{display:block;background:var(--p-accent);height:100%;border-radius:inherit;transform-origin:left;transform:scaleX(0);transition:transform var(--motion-feedback) linear}
#summary{justify-content:space-between;padding:6px 9px 6px 16px;gap:10px;border-radius:var(--radius-composer)}
#summary .record{background:var(--p-button);color:var(--p-button-text);height:36px;padding:0 12px;min-width:78px;font-weight:600;flex:none;gap:9px}
.record i{height:12px;width:12px;border-radius:var(--radius-round);background:currentColor;box-shadow:inset 0 0 0 2px var(--p-button),0 0 0 1px currentColor}
#summary .record:hover:not(:disabled){filter:brightness(1.1)}
#summary .record.cancel i{border-radius:25%;box-shadow:none}
#target{display:grid;gap:2px;min-width:0;line-height:18px}
#target b,#target small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#target b{font-size:13px;font-weight:550}
#target small{font-size:12px;color:var(--p-secondary)}
#target.error b{color:var(--status-err);font-size:12px;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
:lang(en) #tray .source{padding-inline:8px}
:lang(en) .device button{font-size:12px}
@media(max-width:939px){#tray .source{font-size:12px;padding:0 8px}#tray .sep{margin:0 2px}#tray .square{width:30px;height:30px;min-height:30px}#tray .square svg{width:18px;height:18px}.device button{font-size:12px;gap:3px}.device button:first-child:not(:only-child){width:27px;height:27px;min-height:27px}.device svg{width:18px;height:18px}.device button+button svg{display:none}}
@media(max-width:730px){#tray{flex-wrap:wrap;align-content:center;gap:2px}#tray .device{order:2;flex:1 1 30%;max-width:34%;height:38px}#tray .sep{display:none}#tray .sources{justify-content:center;flex:1 1 calc(100% - 190px);max-width:390px;height:42px}#tray .source{flex:auto}}
@media(max-width:510px){#tray .sources{gap:2px}#tray .source{padding:0 8px}#tray .source svg{display:none}}
@media(max-width:390px){#tray .source{padding:0 5px}#tray .square{width:28px;height:28px}#tray .sources{flex-basis:calc(100% - 170px)}#tray .source{font-size:11px;padding:0 4px}#tray{padding:0 5px}}
@media(max-width:368px){#tray .source{font-size:0;gap:0}#tray .source svg{display:block}}
`;
const selectCss = `
body{cursor:crosshair;background:#10182029;width:100vw;height:100vh}
#selection{position:absolute;border:2px solid #fcfffe;border-radius:var(--radius-nav);box-shadow:0 0 0 2px var(--p-accent),0 0 0 9999px #10182055;pointer-events:none}
#selection.area{border:1px dashed #ffffffda;border-radius:0;background-size:25% 25%;background-image:linear-gradient(#fff3 1px, transparent 1px),linear-gradient(90deg,#fff3 1px,transparent 1px);pointer-events:auto;cursor:move;box-shadow:0 0 0 9999px #10131d70}
#selection [data-edge]{position:absolute;display:block;width:22px;height:22px;transform:translate(-50%,-50%)}
#selection [data-edge]:after{content:"";position:absolute;inset:6px;border-radius:50%;background:var(--p-accent);border:1.5px solid var(--p-raised);box-shadow:0 1px 3px #0005}
#selection [data-edge]:hover:after{background:white}
#adjust{position:absolute;max-width:calc(100vw - 12px);display:grid;gap:7px;cursor:default;padding:10px;font-size:12px;-webkit-app-region:no-drag;box-shadow:var(--shadow)}
#adjust label{display:grid;grid-template-columns:62px 1fr 12px 1fr 20px;align-items:center;gap:4px;text-align:center;color:var(--p-secondary)}
#adjust input{min-width:0;width:80px;height:30px;text-align:center;color:var(--p-text);font:inherit;font-variant-numeric:tabular-nums;border:none;background:color-mix(in srgb,var(--p-text) 7%,transparent);border-radius:var(--radius-nav);user-select:text;appearance:textfield}
#adjust input::-webkit-inner-spin-button{appearance:none}
#adjust div{display:flex;gap:3px}
#adjust button{flex:1;min-height:28px;padding:0 7px;border-radius:var(--radius-pill)}
#adjust button[aria-pressed=true]{background:var(--p-button);color:var(--p-button-text)}
#confirm{background:var(--p-button);color:var(--p-button-text);font-weight:600}
#confirm:hover{filter:brightness(.92)}
#abort{z-index:1}
body:has([data-mode=window]){background:transparent;cursor:pointer}
[data-mode=window] #selection{
  border:3px solid var(--p-accent);border-radius:var(--radius-control);
  box-shadow:0 0 0 1px var(--rim),inset 0 0 0 1px var(--rim),0 0 0 9999px rgb(8 10 16 / 46%);
  animation:reveal-ring var(--motion-surface) var(--ease-standard);
}
[data-mode=window]:has(#selection[hidden]){position:fixed;inset:0;background:rgb(8 10 16 / 32%);cursor:default}
@keyframes reveal-ring{from{border-color:transparent}}
[data-mode=window] #tip{
  display:flex;align-items:center;gap:9px;padding:11px 16px;border:1px solid var(--edge);border-radius:var(--radius-pill);
  box-shadow:var(--shadow);background:var(--sheen),var(--p-surface);width:max-content;
}
[data-mode=window] #tip svg{color:var(--p-accent);flex:none}
[data-mode=window] #tip small{flex:none;font-size:12px}
[data-mode=window] #tip strong{font-weight:550}
[data-mode=window] #abort{box-shadow:var(--shadow);border:1px solid var(--edge)}

@media(max-height:460px){#adjust{gap:3px;padding:6px}}
#tip{position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);background:var(--sheen),var(--wash);color:var(--p-text);border-radius:var(--radius-card);padding:9px 15px;text-align:center;max-width:min(74vw,530px);pointer-events:none;font-weight:550;box-shadow:0 2px 16px #0003}
#tip strong{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#tip small{color:var(--p-secondary);font-variant-numeric:tabular-nums}
#abort{position:absolute;top:50px;right:24px;background:var(--wash);color:var(--p-text);border-radius:var(--radius-pill)}
`;
export function pickerHTML(locale: Locale, overlay?: SourceKind | "summary") {
  const l = copy(locale);
  const key = (action: keyof Copy, icon: keyof typeof ICON_PATHS, source = false) =>
    `<button class="${source ? "source" : "square"}" data-action="${action}" aria-label="${l[action]}" title="${l[action]}">${symbol(icon)}${source ? l[action] : ""}</button>`;
  const device = (name: "mic" | "camera" | "system", icon: keyof typeof ICON_PATHS) =>
    `<div class="device"><button data-action="${name}" aria-label="${l[name]}" title="${l[name]}">${symbol(icon).replace("</svg>", '<line x1="3" y1="3" x2="21" y2="21"/></svg>')}${name === "system" ? "" : `</button><button aria-haspopup="menu" data-action="${name}Menu" aria-label="${l[name]} · ${l.settings}" title="${l[name]} · ${l.settings}">`}<span>${l[name]}</span>${name === "system" ? "" : symbol("down")}</button>${name === "mic" ? '<span hidden id="mic-level"><i></i></span>' : ""}</div>`;
  const bar = `<main id="tray" class="surface"><button class="home" data-action="details" aria-label="${l.details}" title="${l.details}">${symbol("film")}${l.studio}</button><div class="sources">
 ${key("display", "monitor", true)}${key("window", "frame", true)}${key("area", "square", true)}${key("list", "list")}</div>
 <span class="sep"></span>${device("camera", "camera")}${device("mic", "mic")}${device("system", "volume")}
 <span class="sep"></span>${key("cursor", "cursor")}${key("notes", "article")}${key("settings", "gear")}${key("close", "x")}</main>`;
  const summary = `<main id="summary" class="surface"><div id="target" role="status"><b></b><small></small></div><button data-action="record" class="record" disabled title="${l.start}"><i></i><span>${l.record}</span></button></main>`;
  const hint = overlay === "area" ? l.drag : overlay === "display" ? l.display : l.pick;
  const grips = handles
    .map(
      (h) =>
        `<i data-edge="${h}" style="left:${h.includes("w") ? 0 : h.includes("e") ? 100 : 50}%;top:${h.includes("n") ? 0 : h.includes("s") ? 100 : 50}%;cursor:${h}-resize"></i>`,
    )
    .join("");
  const field = (key: string, text: string) => `<input type="number" step="1" name="${key}" aria-label="${text}">`;
  const adjust = `<section class="surface" id="adjust" hidden>
  <label>${l.size}${field("width", `${l.size} W`)} × ${field("height", `${l.size} H`)} px</label>
  <label>${l.position}${field("x", `${l.position} X`)} · ${field("y", `${l.position} Y`)} px</label>
  <div>${["", ...ratios].map((r) => `<button data-ratio="${r}">${r || l.free}</button>`).join("")}</div>
  <button id="confirm">${l.confirm} ↵</button></section>`;
  const mask = `<main id="mask" data-mode="${overlay}"><div id="selection" hidden>${overlay === "area" ? grips : ""}</div><div id="tip">${overlay === "window" ? symbol("frame") : ""}<strong>${hint}</strong><small></small></div>${overlay === "area" ? adjust : ""}<button id="abort">${symbol("x")}${l.cancel} · Esc</button></main>`;
  return `<!doctype html><html lang="${locale}" data-appearance="dark"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>Ramulus Studio</title><style>${studioCss}${overlay && overlay !== "summary" ? selectCss : barCss}</style><body>${overlay === "summary" ? summary : overlay ? mask : bar}</body></html>`;
}
export function pickerSize(available: number) {
  const width = Math.min(968, Math.max(1, available - 24));
  return { width, height: width <= 730 ? 96 : 54 };
}
const summaryHeight = 54;
const panelGap = 12;

// Leave room for the confirmation chip between the source and the toolbar.
// All geometry is in desktop points, including displays with negative origins.
export function placePicker(area: Rectangle, target: Rectangle): Rectangle {
  const { width, height } = pickerSize(area.width);
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));
  const x = clamp(target.x + (target.width - width) / 2, area.x, area.x + area.width - width);
  const maxY = area.y + area.height - height - panelGap;
  const below = target.y + target.height + summaryHeight + 2 * panelGap;
  const above = target.y - height - panelGap;
  const y = below <= maxY ? below : above >= area.y + summaryHeight + 2 * panelGap ? above : maxY;
  return { x, y: clamp(y, area.y, maxY), width, height };
}
export function makePicker(
  preload: string,
  getLocale: () => Locale,
  followTheme: (win: BrowserWindow) => void,
  togglePrompter: () => void,
) {
  let bar: BrowserWindow | null = null,
    owner: BrowserWindow | null = null,
    state: PickerState | null = null;
  const masks = new Map<BrowserWindow, { display: StudioTargetCard; mode: SourceKind }>();
  let summary: BrowserWindow | null = null;
  let outline: BrowserWindow | null = null;
  let lastBounds = "";
  let showBorder = false;
  function dismissOutline() {
    if (outline && !outline.isDestroyed()) outline.destroy();
    outline = null;
    lastBounds = "";
  }
  function confirmSource(s: PickerState) {
    const item = s.targets.find((t) => t.id === s.selected);
    const bounds = item && confirmedBounds(item, s.region);
    if (!item || !bounds || item.onCurrentSpace === false) {
      dismissOutline();
      return;
    }
    const key = JSON.stringify([item.id, bounds, showBorder]);
    if (key === lastBounds && (!showBorder || (outline && !outline.isDestroyed()))) return;
    dismissOutline();
    if (masks.size) return;
    const area = screen.getDisplayMatching(bounds).workArea;
    if (bar) bar.setBounds(placePicker(area, bounds), false);
    if (!showBorder) {
      lastBounds = key;
      return;
    }
    const ring = new BrowserWindow({
      ...bounds,
      frame: false,
      focusable: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      hasShadow: false,
      resizable: false,
      fullscreenable: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        partition: "studio-outline",
        preload,
        additionalArguments: ["--ramulus-studio-popup"],
      },
    });
    outline = ring;
    lastBounds = key;
    followTheme(ring);
    ring.setIgnoreMouseEvents(true);
    ring.setContentProtection(true);
    ring.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    ring.setAlwaysOnTop(true, "floating");
    const markup = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Ramulus Studio</title><style>${FLOATING_PALETTES}${FLOATING_SURFACE}body{margin:0;position:absolute;inset:0;border:2px solid var(--p-accent);box-shadow:inset 0 0 0 1px var(--rim);border-radius:${item.kind === "window" ? "var(--radius-control)" : 0}}</style>`;
    void ring
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(markup)}`)
      .then(() => {
        if (!ring.isDestroyed() && outline === ring) ring.showInactive();
      })
      .catch(() => {
        if (outline === ring) dismissOutline();
      });
  }
  function stopSelect() {
    const prev = Array.from(masks.keys());
    masks.clear();
    for (const win of prev) if (!win.isDestroyed()) win.destroy();
    if (prev.length && bar && !bar.isDestroyed()) {
      bar.showInactive();
      if (state) {
        confirmSource(state);
        syncSummary(state);
      }
    }
  }
  function close() {
    stopSelect();
    dismissOutline();
    dismissSummary();
    const current = bar;
    bar = null;
    owner = null;
    state = null;
    if (current && !current.isDestroyed()) current.destroy();
  }
  function send(message: PickMessage) {
    if (owner && !owner.isDestroyed()) owner.webContents.send("studio:pick", message);
  }
  function create(bounds: Rectangle, mode?: SourceKind) {
    const win = new BrowserWindow({
      ...bounds,
      frame: false,
      show: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: process.platform === "darwin" && !mode,
      resizable: false,
      fullscreenable: false,
      acceptFirstMouse: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        partition: "studio-picker",
        preload,
        additionalArguments: ["--ramulus-studio-popup"],
      },
    });
    followTheme(win);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, mode ? "floating" : "pop-up-menu");
    win.setContentProtection(true);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.on("before-input-event", (e, key) => {
      if (key.type === "keyDown" && key.key === "Escape") {
        e.preventDefault();
        if (masks.size) stopSelect();
        else if (state?.remaining != null) send({ action: "cancel" });
        else send({ action: "close" });
      }
    });
    return win;
  }
  function dismissSummary() {
    const prev = summary;
    summary = null;
    if (prev && !prev.isDestroyed()) prev.destroy();
  }
  function syncSummary(s: PickerState) {
    const item = s.targets.find((t) => t.id === s.selected);
    const bounds = item && confirmedBounds(item, s.region);
    if (!bar || masks.size || (!bounds && !s.error)) {
      dismissSummary();
      return;
    }
    const panel = bar.getBounds();
    const area = screen.getDisplayMatching(panel).workArea;
    const width = Math.min(380, area.width),
      height = summaryHeight;
    const anchor = panel;
    const x = Math.max(
      area.x,
      Math.min(area.x + area.width - width, Math.round(anchor.x + (anchor.width - width) / 2)),
    );
    const above = panel.y - height - panelGap;
    const y = Math.max(
      area.y,
      Math.min(area.y + area.height - height, above >= area.y ? above : panel.y + panel.height + panelGap),
    );
    if (summary && !summary.isDestroyed()) {
      summary.setPosition(x, y, false);
      summary.webContents.send("studio:prepare", s);
      return;
    }
    const win = create({ x, y, width, height });
    summary = win;
    win.on("closed", () => {
      if (summary === win) summary = null;
    });
    void win
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pickerHTML(getLocale(), "summary"))}`)
      .then(() => {
        if (summary !== win || win.isDestroyed() || !state) return;
        win.webContents.send("studio:prepare", state);
        win.showInactive();
      })
      .catch(() => {
        if (summary === win) {
          dismissSummary();
          send({ action: "details" });
        }
      });
  }
  function openSelector(mode: SourceKind) {
    stopSelect();
    dismissOutline();
    if (!bar || !state) return;
    for (const monitor of screen.getAllDisplays()) {
      const d = state.targets.find(
        (t) =>
          t.kind === "display" &&
          (t.displayId === monitor.id ||
            (t.bounds.x === monitor.bounds.x &&
              t.bounds.y === monitor.bounds.y &&
              t.bounds.width === monitor.bounds.width &&
              t.bounds.height === monitor.bounds.height)),
      );
      if (!d) continue;
      const win = create(monitor.bounds, mode);
      masks.set(win, { display: d, mode });
      bar.hide();
      dismissSummary();
      win.on("closed", () => {
        if (masks.has(win)) stopSelect();
      });
      void win
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pickerHTML(getLocale(), mode))}`)
        .then(() => {
          if (win.isDestroyed() || !state) return;
          win.webContents.send("studio:select", {
            display: d,
            mode,
            targets: state.targets,
            pointer: screen.getCursorScreenPoint(),
            region: state.selected === d.id ? state.region : undefined,
          });
          win.showInactive();
          if (monitor.id === screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id) win.focus();
        })
        .catch(stopSelect);
    }
    if (!masks.size) targetMenu(mode === "window" ? "window" : "display");
  }
  function menu(items: MenuItemConstructorOptions[]) {
    if (bar) Menu.buildFromTemplate(items).popup({ window: bar });
  }
  function targetMenu(only?: string) {
    const s = state;
    if (!s) return;
    const l = copy(getLocale());
    menu([
      ...s.targets
        .filter((t) => t.onCurrentSpace !== false && (!only || t.kind === only))
        .map((t) => ({
          label: `${[t.appName, t.label.slice(0, 56), `#${t.id.split(":").at(-1)}`].filter(Boolean).join(" · ")}   ${t.bounds.width} × ${t.bounds.height}`,
          type: "checkbox" as const,
          checked: s.selected === t.id,
          click: () => send({ action: "select", id: t.id }),
        })),
      { type: "separator" },
      { label: l.refresh, click: () => send({ action: "refresh" }) },
    ]);
  }
  function deviceMenu(camera: boolean) {
    const s = state;
    if (!s) return;
    const l = copy(getLocale());
    if (!camera) {
      menu([
        {
          label: l.none,
          type: "radio",
          checked: !s.mic,
          click: () => {
            if (s.mic) send({ action: "mic" });
          },
        },
        {
          label: s.micLabel || l.defaultDevice,
          type: "radio",
          checked: s.mic,
          enabled: s.canMic,
          click: () => {
            if (!s.mic) send({ action: "mic" });
          },
        },
        { type: "separator" },
        {
          label: l.spoken,
          type: "checkbox",
          checked: s.spoken && s.mic,
          enabled: s.mic,
          click: () => send({ action: "spoken" }),
        },
      ]);
      return;
    }
    const configure = (id: string, value: number) => send({ action: "configureCamera", id, value });
    menu([
      {
        label: l.none,
        type: "radio",
        checked: !s.camera,
        click: () => {
          if (s.camera) send({ action: "camera" });
        },
      },
      {
        label: l.defaultDevice,
        type: "radio",
        checked: s.camera && !s.cameraId,
        enabled: s.canCamera,
        click: () => (s.camera ? configure("", s.resolution) : send({ action: "camera" })),
      },
      ...s.cameras.map((c, i) => ({
        label: c.label || `${l.camera} ${i + 1}`,
        type: "radio" as const,
        checked: s.camera && s.cameraId === c.id,
        enabled: s.camera,
        click: () => configure(c.id, s.resolution),
      })),
      { type: "separator" },
      {
        label: l.resolution + (s.cameraActual ? ` · ${s.cameraActual}` : ""),
        enabled: s.camera,
        submenu: [720, 1080, 2160].map((value) => ({
          label: value === 2160 ? "4K" : `${value}p`,
          type: "radio" as const,
          checked: s.resolution === value,
          click: () => configure(s.cameraId, value),
        })),
      },
      {
        label: l.cutout,
        type: "checkbox",
        visible: !!s.canCutout,
        checked: !!s.cutout,
        enabled: s.camera,
        click: () => send({ action: "cutout" }),
      },
      {
        label: l.preview,
        type: "checkbox",
        checked: s.camera && !s.previewHidden,
        enabled: s.camera,
        click: () => send({ action: "preview" }),
      },
    ]);
  }
  function options() {
    const s = state;
    if (!s) return;
    const l = copy(getLocale());
    const group = (action: string, values: number[]) =>
      values.map((value) => ({
        type: "radio" as const,
        label: !value ? l.none : action === "fps" ? `${value} FPS` : `${value} s`,
        checked: value === (action === "fps" ? s.fps : s.delay),
        click: () => send({ action, value }),
      }));
    menu([
      {
        label: l.cursor,
        type: "checkbox",
        enabled: s.canCursor,
        checked: s.canCursor && s.separateCursor,
        click: () => send({ action: "cursor" }),
      },
      {
        label: l.outline,
        type: "checkbox",
        checked: showBorder,
        click: () => {
          showBorder = !showBorder;
          if (state) {
            confirmSource(state);
            syncSummary(state);
          }
        },
      },
      { label: l.delay, submenu: group("delay", [0, 3, 5, 10]) },
      { label: "FPS", submenu: group("fps", [30, 60]) },
      {
        label: l.editor,
        submenu: [
          { type: "radio", label: l.local, checked: !s.agentId, click: () => send({ action: "agent", id: "" }) },
          ...s.agents.map((a) => ({
            type: "radio" as const,
            label: a.title.slice(0, 72),
            checked: a.id === s.agentId,
            click: () => send({ action: "agent", id: a.id }),
          })),
        ],
      },
      {
        label: l.cutout,
        type: "checkbox",
        visible: !!s.canCutout,
        checked: !!s.cutout,
        enabled: s.camera,
        click: () => send({ action: "cutout" }),
      },
      {
        label: l.preview,
        type: "checkbox",
        checked: s.camera && !s.previewHidden,
        enabled: s.camera,
        click: () => send({ action: "preview" }),
      },
      { type: "separator" },
      { label: l.projects, click: () => send({ action: "projects" }) },
      { label: l.import, click: () => send({ action: "import" }) },
    ]);
  }
  const action = (e: Electron.IpcMainEvent, msg: PickMessage) => {
    if (e.senderFrame !== e.sender.mainFrame || !msg || !bar || !state) return;
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w) return;
    const selection = masks.get(w);
    if (selection) {
      if (msg.action === "abort") {
        stopSelect();
        return;
      }
      const target = state.targets.find((t) => t.id === msg.id);
      if (!target || msg.action !== "select") return;
      if (selection.mode === "window" ? target.kind !== "window" : target.id !== selection.display.id) return;
      if (selection.mode === "area" && (!msg.region || !confirmedBounds(target, msg.region))) return;
      stopSelect();
      send({ action: "select", id: target.id, ...(selection.mode === "area" ? { region: msg.region } : {}) });
      return;
    }
    if (w === summary) {
      if (msg.action === "cancel" && state.remaining !== null) send({ action: "cancel" });
      if (msg.action === "record" && !state.pending && state.remaining === null && state.selected)
        send({ action: "record" });
      return;
    }
    if (w !== bar) return;
    const k = msg.action;
    if ((state.pending || state.remaining !== null) && k !== "cancel" && k !== "close") return;
    if (k === "close" && masks.size) {
      stopSelect();
      return;
    }
    if (k === "display" || k === "area" || k === "window") {
      openSelector(k);
      return;
    }
    stopSelect();
    if (k === "notes") togglePrompter();
    else if (k === "system" && state.applicationAudio) {
      const s = state,
        l = copy(getLocale()),
        id = s.selected;
      if (!id) return;
      const toggle = () => {
        if (state?.selected === id && state.applicationAudio) send({ action: "appAudio", id });
      };
      if (s.system) toggle();
      else
        menu([
          { label: l.allWindows, enabled: false },
          { label: l.appAudio, click: toggle },
        ]);
    } else if (k === "system" && !state.canSystem) {
      const l = copy(getLocale());
      menu([
        {
          label:
            state.selected &&
            !state.region &&
            state.targets.some((t) => t.id === state?.selected && t.kind === "display")
              ? l.noAudio
              : l.prompt,
          enabled: false,
        },
        { label: state.supportsApplicationAudio ? l.pickApp : l.window, click: () => openSelector("window") },
        { label: l.display, click: () => openSelector("display") },
      ]);
    } else if (k === "settings") options();
    else if (k === "list") targetMenu();
    else if (k === "cameraMenu" || k === "micMenu") deviceMenu(k === "cameraMenu");
    else if (["close", "details", "cancel", "mic", "camera", "system", "cursor"].includes(k)) send({ action: k });
  };
  ipcMain.on("studio:pick-action", action);
  return {
    prepare(win: BrowserWindow, s: unknown) {
      if (!validPickerState(s) || (owner && owner !== win)) return false;
      owner = win;
      state = s;
      if (bar && !bar.isDestroyed()) {
        confirmSource(s);
        syncSummary(s);
        bar.webContents.send("studio:prepare", s);
        return true;
      }
      const a = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      const { width, height } = pickerSize(a.width);
      const picker = create({
        x: Math.round(a.x + (a.width - width) / 2),
        y: Math.round(a.y + a.height - height - 18),
        width,
        height,
      });
      bar = picker;
      picker.on("move", () => {
        if (summary && state && bar === picker && !masks.size) syncSummary(state);
      });
      picker.on("closed", () => {
        if (bar === picker) {
          send({ action: "close" });
          close();
        }
      });
      void picker
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pickerHTML(getLocale()))}`)
        .then(() => {
          if (picker.isDestroyed()) return;
          if (state) {
            confirmSource(state);
            syncSummary(state);
          }
          picker.webContents.send("studio:prepare", state);
          picker.showInactive();
        })
        .catch(() => {
          send({ action: "details" });
          close();
        });
      return true;
    },
    notesVisible(visible: boolean) {
      if (bar && !bar.isDestroyed()) bar.webContents.send("studio:prompter-visible", visible);
    },
    isOpen() {
      return !!bar;
    },
    workArea() {
      const selected = state?.targets.find((t) => t.id === state?.selected);
      return selected ? screen.getDisplayMatching(selected.bounds).workArea : undefined;
    },
    meter(value: number) {
      if (state?.mic && bar && !bar.isDestroyed() && Number.isFinite(value))
        bar.webContents.send("studio:meter", value);
    },
    highlight() {
      if (!bar || bar.isDestroyed()) return false;
      bar.showInactive();
      bar.moveTop();
      return true;
    },
    close,
    dispose() {
      close();
      ipcMain.removeListener("studio:pick-action", action);
    },
  };
}
