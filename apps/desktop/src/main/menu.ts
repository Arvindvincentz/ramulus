// Controlled Electron Application Menu:
// - Provides standard macOS App/Edit/View/Window menus without hijacking Workbench shortcuts.
// - Never registers `role: "close"` (Cmd+W), `role: "reload"` (Cmd+R), or Chromium `webFrame` zoom accelerators.
import { RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import type { Locale } from "@ramulus/i18n/runtime";
import type { AppMenuItemDescriptor, DesktopMenuAction } from "@ramulus/workbench-ui";
import type { ShortcutPrefs } from "@ramulus/workbench-ui/shortcuts";
import type { BaseWindow, MenuItemConstructorOptions } from "electron";
import { DESKTOP_MENU_COPY, DESKTOP_TRAY_COPY, normalizeDesktopLocale, STUDIO_LABEL } from "./i18n.ts";

export interface BuildMenuOptions {
  platform?: NodeJS.Platform;
  isDev?: boolean;
  locale?: Locale;
  productName?: string;
  distribution?: "stable" | "beta" | "nightly";
  bindings?: ShortcutPrefs["bindings"];
  windowActions?: { closeWorkbench: () => void; quitDesktop: () => void };
  windows?: {
    newWindowChord?: string | null | undefined;
    create(): void;
    close(): void;
    reopen(): void;
    items: { title: string; focus(): void; tabs?: { title: string; focus(): void }[] }[];
  };
  onAction: (action: DesktopMenuAction, win: BaseWindow | undefined) => void;
  onStudio?: () => void;
  onOpenExternal?: (url: string) => void;
}

export function buildDesktopMenuTemplate(opts: BuildMenuOptions): MenuItemConstructorOptions[] {
  const isMac = (opts.platform ?? process.platform) === "darwin";
  const resolvedLocale = normalizeDesktopLocale(opts.locale);
  const copy = DESKTOP_MENU_COPY[resolvedLocale];
  const [newWindow, closeWindow, reopenWindow] = (
    {
      "zh-CN": ["新建窗口", "关闭窗口", "重新打开最近关闭的窗口"],
      "zh-TW": ["新增視窗", "關閉視窗", "重新開啟最近關閉的視窗"],
      en: ["New Window", "Close Window", "Reopen Closed Window"],
      ja: ["新しいウィンドウ", "ウィンドウを閉じる", "閉じたウィンドウを再度開く"],
      ko: ["새 창", "창 닫기", "닫은 창 다시 열기"],
      es: ["Nueva ventana", "Cerrar ventana", "Reabrir ventana cerrada"],
      fr: ["Nouvelle fenêtre", "Fermer la fenêtre", "Rouvrir la fenêtre fermée"],
      de: ["Neues Fenster", "Fenster schließen", "Geschlossenes Fenster wieder öffnen"],
      "pt-BR": ["Nova janela", "Fechar janela", "Reabrir janela fechada"],
      ru: ["Новое окно", "Закрыть окно", "Открыть закрытое окно"],
    } as const satisfies Record<Locale, readonly [string, string, string]>
  )[resolvedLocale];
  const productName = opts.productName ?? "Ramulus";
  const hint = (action: keyof ShortcutPrefs["bindings"], accelerator: string) =>
    opts.bindings?.[action] ? {} : { accelerator, registerAccelerator: false };
  const webAppUrl = opts.distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp;
  const dispatch = (action: DesktopMenuAction) => (_item: unknown, win: BaseWindow | undefined) => {
    opts.onAction(action, win);
  };
  const openUrl = (url: string) => () => {
    opts.onOpenExternal?.(url);
  };
  const quitItems: MenuItemConstructorOptions[] = opts.windowActions
    ? [
        {
          label: copy.closeWorkbench,
          accelerator: "CmdOrCtrl+Q",
          click: opts.windowActions.closeWorkbench,
        },
        {
          label: DESKTOP_TRAY_COPY[resolvedLocale].quit.replaceAll("Ramulus", productName),
          click: opts.windowActions.quitDesktop,
        },
      ]
    : [{ role: "quit" }];

  const appMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: productName,
          submenu: [
            { role: "about" },
            { type: "separator" },
            {
              label: copy.settings,
              ...hint("open-settings", "CmdOrCtrl+,"),
              click: dispatch("open-settings"),
            },
            {
              label: copy.shortcuts,
              click: dispatch("open-keys"),
            },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            ...quitItems,
          ],
        },
      ]
    : [];

  const chord = opts.windows?.newWindowChord === undefined ? "⌘N" : opts.windows.newWindowChord;
  const accelerator =
    chord &&
    /^[⌘⌥⇧⌃]*(?:[A-Z0-9]|F[1-9]|F1[0-9]|F2[0-4]|Space|Tab|Enter|Backspace|Delete|Escape|PageUp|PageDown|Home|End|Arrow(?:Up|Down|Left|Right)|[,./;'[\]\\=-])$/.test(
      chord,
    )
      ? chord
          .replace("⌘", "CmdOrCtrl+")
          .replace("⌥", "Alt+")
          .replace("⇧", "Shift+")
          .replace("⌃", "Control+")
          .replace("Arrow", "")
      : undefined;
  const fileMenu: MenuItemConstructorOptions = {
    label: copy.file,
    submenu: [
      ...(opts.windows
        ? [
            {
              label: newWindow,
              ...(accelerator ? { accelerator } : {}),
              registerAccelerator: false,
              click: opts.windows.create,
            },
          ]
        : []),
      {
        label: copy.newAgent,
        ...hint("new-agent", "CmdOrCtrl+T"),
        click: dispatch("new-agent"),
      },
      {
        label: copy.newTerminal,
        ...hint("new-terminal", "CmdOrCtrl+Shift+T"),
        click: dispatch("new-terminal"),
      },
      {
        label: copy.newBrowser,
        click: dispatch("new-browser"),
      },
      ...(opts.onStudio ? [{ label: STUDIO_LABEL[resolvedLocale], click: opts.onStudio }] : []),
      { type: "separator" },
      {
        label: copy.openFolder,
        ...hint("open-folder", "CmdOrCtrl+O"),
        click: dispatch("open-folder"),
      },
      ...(isMac
        ? []
        : [
            { type: "separator" as const },
            {
              label: copy.settings,
              ...hint("open-settings", "CmdOrCtrl+,"),
              click: dispatch("open-settings"),
            },
            ...quitItems,
          ]),
    ],
  };

  const editMenu: MenuItemConstructorOptions = {
    label: copy.edit,
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      ...(isMac ? [{ role: "pasteAndMatchStyle" as const }] : []),
      { role: "delete" },
      { role: "selectAll" },
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: copy.view,
    submenu: [
      {
        label: copy.commandPalette,
        ...hint("command-palette", "CmdOrCtrl+K"),
        click: dispatch("command-palette"),
      },
      {
        label: copy.cheatsheet,
        ...hint("shortcuts-cheatsheet", "CmdOrCtrl+/"),
        click: dispatch("shortcuts-cheatsheet"),
      },
      { type: "separator" },
      {
        label: copy.actualSize,
        ...hint("zoom-reset", "CmdOrCtrl+0"),
        click: dispatch("zoom-reset"),
      },
      {
        label: copy.zoomIn,
        ...hint("zoom-in", "CmdOrCtrl+="),
        click: dispatch("zoom-in"),
      },
      {
        label: copy.zoomOut,
        ...hint("zoom-out", "CmdOrCtrl+-"),
        click: dispatch("zoom-out"),
      },
      { type: "separator" },
      { role: "togglefullscreen" },
      ...(opts.isDev ? [{ type: "separator" as const }, { role: "toggleDevTools" as const }] : []),
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    ...(isMac ? { role: "windowMenu" as const } : {}),
    label: copy.window,
    submenu: [
      ...(opts.windows
        ? [
            { label: closeWindow, click: opts.windows.close },
            { label: reopenWindow, click: opts.windows.reopen },
            { type: "separator" as const },
          ]
        : []),
      { role: "minimize" },
      { role: "zoom" },
      ...(opts.windows?.items.map((item, index) => {
        const label = `${index + 1} · ${item.title.replaceAll("&", "&&")}`;
        return item.tabs?.length
          ? {
              label,
              submenu: [
                { label, click: item.focus },
                { type: "separator" as const },
                ...item.tabs.map((tab) => ({ label: tab.title.replaceAll("&", "&&"), click: tab.focus })),
              ],
            }
          : { label, click: item.focus };
      }) ?? []),
      ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : []),
    ],
  };

  const helpMenu: MenuItemConstructorOptions = {
    role: "help",
    label: copy.help,
    submenu: [
      {
        label: copy.website,
        click: openUrl(ramulusSiteUrl("/", resolvedLocale)),
      },
      {
        label: copy.docs,
        click: openUrl(ramulusSiteUrl("/docs/", resolvedLocale)),
      },
      {
        label: copy.webApp.replace("ramulus.app", new URL(webAppUrl).hostname),
        click: openUrl(webAppUrl),
      },
      { type: "separator" },
      {
        label: copy.github,
        click: openUrl(RAMULUS_URLS.github),
      },
      {
        label: copy.reportIssue,
        click: openUrl(RAMULUS_URLS.githubIssues),
      },
      { type: "separator" },
      {
        label: copy.cheatsheet,
        click: dispatch("shortcuts-cheatsheet"),
      },
    ],
  };

  return [...appMenu, fileMenu, editMenu, viewMenu, windowMenu, helpMenu];
}

function cleanMenuLabel(label: string): string {
  return label.replace(/&&/g, "\0").replace(/&/g, "").replace(/\0/g, "&");
}

function formatMenuAccelerator(accel: string | null | undefined): string | undefined {
  if (!accel) return undefined;
  return accel
    .replace(/CmdOrCtrl/gi, "Ctrl")
    .replace(/CommandOrControl/gi, "Ctrl")
    .replace(/Command/gi, "Ctrl")
    .replace(/Control/gi, "Ctrl");
}

export function serializeMenuItems(items: Electron.MenuItem[], prefix: number[] = []): AppMenuItemDescriptor[] {
  const out: AppMenuItemDescriptor[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.visible === false) continue;
    const path = [...prefix, item.commandId];
    const hasSub = Boolean(item.submenu && item.submenu.items.length > 0);
    const type: AppMenuItemDescriptor["type"] =
      item.type === "separator"
        ? "separator"
        : hasSub
          ? "submenu"
          : item.type === "checkbox"
            ? "checkbox"
            : item.type === "radio"
              ? "radio"
              : "normal";
    const accel = formatMenuAccelerator(item.accelerator);
    out.push({
      path,
      label: cleanMenuLabel(item.label ?? ""),
      type,
      ...(accel ? { accelerator: accel } : {}),
      enabled: item.enabled !== false,
      ...(type === "checkbox" || type === "radio" ? { checked: Boolean(item.checked) } : {}),
      ...(hasSub && item.submenu ? { submenu: serializeMenuItems(item.submenu.items, path) } : {}),
    });
  }
  return out;
}

// Electron assigns new command IDs on rebuild. An old popup must never run the
// command that now occupies the same slot in a changed Window or File menu.
export function resolveAppMenuItem(menu: Electron.Menu, path: unknown): Electron.MenuItem | undefined {
  if (!Array.isArray(path) || !path.length) return;
  let current: Electron.Menu | undefined = menu;
  let item: Electron.MenuItem | undefined;
  for (const id of path) {
    if (!Number.isSafeInteger(id) || !current) return;
    item = current.items.find((candidate) => candidate.commandId === id);
    if (!item?.enabled || !item.visible) return;
    current = item.submenu;
  }
  if (item && !item.submenu && ["normal", "checkbox", "radio"].includes(item.type)) return item;
}
