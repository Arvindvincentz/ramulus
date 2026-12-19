// Controlled Electron Application Menu:
// - Provides standard macOS App/Edit/View/Window menus without hijacking Workbench shortcuts.
// - Never registers `role: "close"` (Cmd+W), `role: "reload"` (Cmd+R), or Chromium `webFrame` zoom accelerators.
// - Uses `registerAccelerator: false` on Workbench actions so menu hints stay visible while user custom keybindings remain authoritative.
import { RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopMenuAction } from "@ramulus/workbench-ui";
import type { BaseWindow, MenuItemConstructorOptions } from "electron";
import { DESKTOP_MENU_COPY, DESKTOP_TRAY_COPY, normalizeDesktopLocale, STUDIO_LABEL } from "./i18n.ts";

export interface BuildMenuOptions {
  platform?: NodeJS.Platform;
  isDev?: boolean;
  locale?: Locale;
  productName?: string;
  distribution?: "stable" | "beta" | "nightly";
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
              accelerator: "CmdOrCtrl+,",
              registerAccelerator: false,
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
        accelerator: "CmdOrCtrl+T",
        registerAccelerator: false,
        click: dispatch("new-agent"),
      },
      {
        label: copy.newTerminal,
        accelerator: "CmdOrCtrl+Shift+T",
        registerAccelerator: false,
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
        accelerator: "CmdOrCtrl+O",
        registerAccelerator: false,
        click: dispatch("open-folder"),
      },
      ...(isMac
        ? []
        : [
            { type: "separator" as const },
            {
              label: copy.settings,
              accelerator: "CmdOrCtrl+,",
              registerAccelerator: false,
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
        accelerator: "CmdOrCtrl+K",
        registerAccelerator: false,
        click: dispatch("command-palette"),
      },
      {
        label: copy.cheatsheet,
        accelerator: "CmdOrCtrl+/",
        registerAccelerator: false,
        click: dispatch("shortcuts-cheatsheet"),
      },
      { type: "separator" },
      {
        label: copy.actualSize,
        accelerator: "CmdOrCtrl+0",
        registerAccelerator: false,
        click: dispatch("zoom-reset"),
      },
      {
        label: copy.zoomIn,
        accelerator: "CmdOrCtrl+=",
        registerAccelerator: false,
        click: dispatch("zoom-in"),
      },
      {
        label: copy.zoomOut,
        accelerator: "CmdOrCtrl+-",
        registerAccelerator: false,
        click: dispatch("zoom-out"),
      },
      { type: "separator" },
      { role: "togglefullscreen" },
      ...(opts.isDev ? [{ type: "separator" as const }, { role: "toggleDevTools" as const }] : []),
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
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
