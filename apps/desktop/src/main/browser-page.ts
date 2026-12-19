import { existsSync } from "node:fs";
import { type Locale, loadCatalog } from "@ramulus/i18n/runtime";
import {
  type BrowserWindow,
  type ContextMenuParams,
  clipboard,
  dialog,
  type HandlerDetails,
  Menu,
  type MenuItemConstructorOptions,
  shell,
  type WebContents,
} from "electron";
import { webLink } from "./renderer-url.ts";

const passwords = "/System/Applications/Passwords.app";

function needsOpener(details: HandlerDetails) {
  return (
    details.disposition === "new-window" ||
    !!details.postBody ||
    details.url === "about:blank" ||
    (!!details.frameName && details.frameName !== "_blank") ||
    /(?:^|,)\s*(?:popup|width|height)(?:\s*=|,|$)/i.test(details.features ?? "")
  );
}

interface PageActions {
  tab: (url: string) => void;
  search: (query: string) => void;
  locale: () => Locale;
}

async function contextMenu(guest: WebContents, win: BrowserWindow, p: ContextMenuParams, actions: PageActions) {
  const frame = guest.mainFrame;
  const valid = () =>
    !win.isDestroyed() && !guest.isDestroyed() && frame === guest.mainFrame && !frame.detached && !p.frame?.detached;
  const t = await loadCatalog(actions.locale());
  if (!valid()) return;
  const menu: MenuItemConstructorOptions[] = [];
  const add = (label: string, click: () => void, enabled = true) =>
    menu.push({
      label,
      enabled,
      click: () => {
        if (valid()) click();
      },
    });
  const split = () => {
    if (menu.length && menu.at(-1)?.type !== "separator") menu.push({ type: "separator" });
  };
  const link = webLink(p.linkURL);
  const source = webLink(p.srcURL);
  const page = webLink(p.pageURL);
  const password = p.formControlType === "input-password";
  const flags = p.editFlags;
  if (p.isEditable) {
    add(t["common.undo"], () => guest.undo(), flags.canUndo);
    add(t["editor.redo"], () => guest.redo(), flags.canRedo);
    split();
    if (!password) add(t["browser.cut"], () => guest.cut(), flags.canCut);
    if (!password) add(t["common.copy"], () => guest.copy(), flags.canCopy);
    add(t["term.paste"], () => guest.paste(), flags.canPaste);
    add(t["term.selectAll"], () => guest.selectAll(), flags.canSelectAll);
    if (process.platform === "darwin" && existsSync(passwords)) {
      split();
      add(t["browser.passwords"], () => {
        void shell.openPath(passwords).then((error) => {
          if (error && valid()) void dialog.showMessageBox(win, { type: "error", message: error });
        });
      });
    }
  } else if (p.selectionText) {
    add(t["common.copy"], () => guest.copy());
    if (p.selectionText.trim())
      add(t["browser.searchSelection"], () => actions.search(p.selectionText.trim().slice(0, 2000)));
  }
  if (link) {
    split();
    add(t["browser.openLinkTab"], () => actions.tab(link));
    add(t["browser.openSystem"], () => {
      void shell.openExternal(link).catch(console.error);
    });
    add(t["browser.copyLink"], () => clipboard.writeText(link));
    add(t["browser.saveLink"], () => guest.downloadURL(link));
  }
  if (source || p.hasImageContents) {
    split();
    if (source) add(t["browser.openMediaTab"], () => actions.tab(source));
    if (p.hasImageContents) add(t["media.lightbox.copy"], () => guest.copyImageAt(p.x, p.y));
    if (source) {
      add(t["browser.copyMedia"], () => clipboard.writeText(source));
      add(t["browser.saveMedia"], () => guest.downloadURL(source));
    }
  }
  if (!menu.length) {
    add(t["browser.back"], () => guest.navigationHistory.goBack(), guest.navigationHistory.canGoBack());
    add(t["browser.forward"], () => guest.navigationHistory.goForward(), guest.navigationHistory.canGoForward());
    add(t["browser.reload"], () => guest.reload());
    add(t["browser.hardReload"], () => guest.reloadIgnoringCache());
    split();
    if (page) {
      add(t["sessions.copyUrl"], () => clipboard.writeText(page));
      add(t["browser.openSystem"], () => {
        void shell.openExternal(page).catch(console.error);
      });
    }
    add(t["term.selectAll"], () => guest.selectAll());
    add(t["browser.print"], () => guest.print());
  }
  split();
  add(t["browser.inspectElement"], () => guest.inspectElement(p.x, p.y));
  Menu.buildFromTemplate(menu).popup({ window: win });
}

function securePage(guest: WebContents, win: BrowserWindow, actions: PageActions) {
  guest.on("context-menu", (_event, params) => {
    void contextMenu(guest, win, params, actions).catch(console.error);
  });
  const guard = (event: Electron.Event, url: string) => {
    if (url !== "about:blank" && !webLink(url)) event.preventDefault();
  };
  guest.on("will-navigate", guard);
  guest.on("will-redirect", guard);
}

export function attachBrowserPage(
  guest: WebContents,
  win: BrowserWindow,
  owners: WeakMap<WebContents, BrowserWindow>,
  locale: () => Locale,
  quitting: () => boolean,
) {
  const live = () => !quitting() && !win.isDestroyed() && !guest.isDestroyed();
  const actions: PageActions = {
    locale,
    tab: (url) => {
      if (live()) win.webContents.send("ramulus:browser-open-tab", { guestId: guest.id, url });
    },
    search: (query) => {
      if (live()) win.webContents.send("ramulus:browser-search-selection", guest.id, query);
    },
  };
  securePage(guest, win, actions);
  let child: BrowserWindow | undefined;
  guest.setWindowOpenHandler((details) => {
    const link = webLink(details.url);
    if (!live() || (!link && details.url !== "about:blank")) return { action: "deny" };
    if (!needsOpener(details)) {
      if (link) actions.tab(link);
      return { action: "deny" };
    }
    // Electron must create this window itself to preserve POST, opener and postMessage.
    if (!win.isFocused() || !guest.isFocused() || (child && !child.isDestroyed())) return { action: "deny" };
    return {
      action: "allow",
      outlivesOpener: false,
      overrideBrowserWindowOptions: {
        parent: win,
        width: 540,
        height: 720,
        show: false,
        frame: true,
        transparent: false,
        alwaysOnTop: false,
        fullscreen: false,
        title: link ? new URL(link).origin : "about:blank",
        webPreferences: {
          session: guest.session,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          webviewTag: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
          navigateOnDragDrop: false,
          safeDialogs: true,
        },
      },
    };
  });
  guest.on("did-create-window", (popup, details) => {
    const page = popup.webContents;
    if (!live() || page.session !== guest.session || (child && !child.isDestroyed())) {
      popup.destroy();
      return;
    }
    child = popup;
    owners.set(page, popup);
    securePage(page, popup, actions);
    page.setWindowOpenHandler(() => ({ action: "deny" }));
    popup.on("page-title-updated", (e) => e.preventDefault());
    const title = (url: string) => popup.setTitle(webLink(url) ? new URL(url).origin : "about:blank");
    page.on("did-navigate", (_e, url) => title(url));
    title(details.url);
    popup.once("closed", () => {
      owners.delete(page);
      child = undefined;
    });
    popup.show();
  });
  guest.once("destroyed", () => {
    if (child && !child.isDestroyed()) child.destroy();
  });
  return () => live() && (!child || child.isDestroyed());
}
