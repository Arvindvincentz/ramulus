import { isAbsolute, relative, sep } from "node:path";
import { unscopeIdentifier } from "@ramulus/core";
import type {
  WindowAction,
  WindowEvent,
  WindowList,
  WindowPoint,
  WindowSummary,
  WindowTab,
} from "@ramulus/workbench-ui";
import type { BrowserWindow, WebContents } from "electron";
import { newRecord, type WindowRecord, type windowSession } from "./window-session.ts";

interface BrowserReservation {
  ready(): boolean;
  release(commit: boolean): void;
}

interface Entry {
  win: BrowserWindow;
  record: WindowRecord;
  summary: WindowSummary;
  ready: boolean;
  generation: number;
  closing: boolean;
  pending: WindowEvent[];
  roots: { workspace: string; path: string }[];
}

const isText = (value: unknown, length = 256): value is string =>
  typeof value === "string" && value.length <= length && !/[\r\n\0]/.test(value);

function validTab(tab: WindowTab) {
  return (
    tab &&
    isText(tab.key, 8192) &&
    (tab.resource === undefined || isText(tab.resource, 8192)) &&
    isText(tab.scope, 512) &&
    isText(tab.pane) &&
    isText(tab.title) &&
    (tab.context === undefined || isText(tab.context)) &&
    (!tab.workspace || isText(tab.workspace)) &&
    (!tab.host || isText(tab.host))
  );
}

export function matchesTab(tab: WindowTab, key: string, host?: string) {
  if (host && tab.host !== host) return false;
  if (tab.key === key || tab.resource === key) return true;
  if (!host) return false;
  const scoped = tab.resource ?? tab.key;
  const start = scoped.indexOf(":") + 1;
  const resource = scoped.slice(start).split(":")[0] ?? "";
  return scoped.slice(0, start) + unscopeIdentifier(resource) + scoped.slice(start + resource.length) === key;
}

export function contentWindows(options: {
  session: () => ReturnType<typeof windowSession>;
  create: (record: WindowRecord, preferencesFrom?: string) => BrowserWindow;
  quit: () => void;
  changed: () => void;
  capturing?: (win: BrowserWindow) => boolean;
  stopCapture?: (win: BrowserWindow) => void;
  reserveBrowsers?: (source: BrowserWindow, target: BrowserWindow, ids: string[]) => BrowserReservation;
}) {
  const entries = new Map<WebContents, Entry>();
  const transfers = new Map<
    string,
    {
      source: Entry;
      target: Entry;
      timer: ReturnType<typeof setTimeout>;
      committed: boolean;
      prepared: boolean;
      created: boolean;
      pointerDrop: boolean;
      sourceGeneration: number;
      targetGeneration: number;
    }
  >();
  let quitting: Set<Entry> | undefined;
  let quitTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveQuit: ((allow: boolean) => void) | undefined;
  function endQuit(allow: boolean) {
    clearTimeout(quitTimer);
    quitTimer = undefined;
    const resolve = resolveQuit;
    quitting = undefined;
    resolveQuit = undefined;
    resolve?.(allow);
  }
  let hover: Entry | undefined;
  const reservations = new Map<string, BrowserReservation>();
  const ordered = () => [...entries.values()].reverse().filter((entry) => !entry.win.isDestroyed());
  const lookup = (id?: string) => ordered().find((entry) => entry.record.id === id);
  const primary = () => ordered().find((entry) => entry.record.kind === "workbench");
  function send(entry: Entry, event: WindowEvent) {
    if (entry.win.isDestroyed()) return;
    if (entry.ready) entry.win.webContents.send("ramulus:windows", event);
    else if (entry.pending.length < 64) entry.pending.push(event);
  }
  function newWorkbench(source = ordered()[0]) {
    // Flush a recent slider edit before the new renderer reads the opener's preferences.
    if (source?.ready) send(source, { type: "flush-preferences" });
    return options.create(newRecord("workbench"), source?.record.id);
  }
  function focus(entry: Entry) {
    if (entry.win.isMinimized?.()) entry.win.restore();
    entry.win.show?.();
    entry.win.focus?.();
  }
  function changed() {
    options.changed();
    for (const entry of ordered()) if (entry.ready) send(entry, { type: "changed" });
  }
  function finish(token: string, abort: boolean) {
    const pair = transfers.get(token);
    if (!pair) return;
    clearTimeout(pair.timer);
    transfers.delete(token);
    reservations.get(token)?.release(pair.committed && !abort);
    reservations.delete(token);
    const event: WindowEvent = { type: abort ? "abort" : "done", token };
    send(pair.source, event);
    send(pair.target, event);
    if (event.type === "abort" && pair.created && !pair.committed && !pair.target.win.isDestroyed()) {
      pair.target.closing = true;
      pair.target.win.close();
    }
    if (event.type === "done" && !pair.target.win.isDestroyed()) focus(pair.target);
  }
  function reset(entry: Entry) {
    entry.ready = false;
    entry.generation++;
    entry.pending = entry.pending.filter((event) => event.type === "open" || event.type === "focus");
    for (const [token, pair] of transfers) {
      if (pair.source === entry || pair.target === entry) finish(token, true);
    }
    if (quitting) endQuit(false);
  }
  function attach(win: BrowserWindow, record: WindowRecord) {
    if (quitting) endQuit(false);
    const contents = win.webContents;
    const entry: Entry = {
      win,
      record,
      ready: false,
      generation: 0,
      closing: false,
      pending: [],
      roots: [],
      summary: { title: "", tabs: [], protected: record.protected ?? false },
    };
    entries.set(contents, entry);
    const session = options.session();
    session.activate(record);
    if (record.pinned) win.setAlwaysOnTop?.(true);
    win.on?.("focus", () => {
      if (!entries.has(contents) || ordered()[0] === entry) return;
      entries.delete(contents);
      entries.set(contents, entry);
      session.activate(record);
      options.changed();
    });
    return {
      reset: () => reset(entry),
      intercept: () => {
        if (options.capturing?.(win)) {
          send(entry, { type: "capture" });
          return true;
        }
        if (!entry.ready || entry.closing) return false;
        send(entry, { type: "close" });
        return true;
      },
      remove: (exiting: boolean) => {
        entries.delete(contents);
        reset(entry);
        if (!exiting) {
          session.close(record, entry.closing && record.kind === "float" && !entry.summary.tabs.length);
          session.flush();
          changed();
        }
      },
    };
  }
  function hit(source: Entry, point?: WindowPoint) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    for (const entry of ordered()) {
      if (entry === source || !entry.win.isVisible() || entry.win.isMinimized()) continue;
      const bounds = entry.win.getContentBounds();
      const x = point.x - bounds.x;
      const y = point.y - bounds.y;
      if (x < 0 || y < 0 || x >= bounds.width || y >= bounds.height) continue;
      const zoom = entry.win.webContents.getZoomFactor();
      return { entry, point: { x: x / zoom, y: y / zoom } };
    }
  }
  function handle(win: BrowserWindow, action: WindowAction): WindowList | undefined {
    const source = entries.get(win.webContents);
    if (!source || !action || typeof action !== "object") throw Error("Invalid window request");
    const { record } = source;
    const store = options.session();
    switch (action.type) {
      case "suspend":
        reset(source);
        source.roots = [];
        source.summary = { title: "", tabs: [], protected: true };
        source.record.protected = true;
        store.save();
        options.changed();
        break;
      case "ready":
        if (quitting && !source.ready) endQuit(false);
        source.ready = true;
        source.closing = false;
        for (const event of source.pending.splice(0)) send(source, event);
        break;
      case "list": {
        const match = action.point && hit(source, action.point);
        return {
          ...(match ? { dropTarget: match.entry.record.id } : {}),
          windows: ordered().map(({ record, summary }) => ({ ...record, ...summary })),
          restore: store.session.restore,
          recent: !!store.session.recent.length,
        };
      }
      case "report": {
        const summary = action.summary;
        if (
          !isText(summary?.title) ||
          !Array.isArray(summary.tabs) ||
          !summary.tabs.every(validTab) ||
          (summary.workspace !== undefined && !isText(summary.workspace))
        )
          throw Error("Invalid window summary");
        const titleChanged =
          summary.title !== source.summary.title ||
          summary.newWindowChord !== source.summary.newWindowChord ||
          JSON.stringify(summary.tabs) !== JSON.stringify(source.summary.tabs);
        source.roots = Array.isArray(action.roots)
          ? action.roots.filter(
              (root) => root && isText(root.workspace) && isText(root.path, 8192) && isAbsolute(root.path),
            )
          : [];
        source.summary = {
          title: summary.title,
          ...(summary.newWindowChord === null || isText(summary.newWindowChord, 32)
            ? { newWindowChord: summary.newWindowChord }
            : {}),
          tabs: summary.tabs,
          protected: !!summary.protected,
          ...(isText(summary.workspaceHost) ? { workspaceHost: summary.workspaceHost } : {}),
          ...(summary.workspace ? { workspace: summary.workspace } : {}),
        };
        if (record.protected !== summary.protected) {
          record.protected = !!summary.protected;
          store.save();
        }
        if (titleChanged) options.changed();
        break;
      }
      case "new": {
        if ((action.project && !isText(action.project)) || (action.workspace && !isText(action.workspace)))
          throw Error("Invalid target");
        const created = newWorkbench(source);
        const target = entries.get(created.webContents);
        if (target && (action.workspace || action.project))
          send(target, {
            type: "open",
            ...(action.workspace ? { workspace: action.workspace } : {}),
            ...(action.project ? { project: action.project } : {}),
          });
        break;
      }
      case "focus": {
        const target = lookup(action.id);
        if (target) {
          const tab = target.summary.tabs.find(
            (item) => item.key === action.tab?.key && item.scope === action.tab.scope && item.pane === action.tab.pane,
          );
          if (tab) send(target, { type: "focus", tab });
          focus(target);
        }
        break;
      }
      case "configure":
        if (record.kind === "float") {
          if (typeof action.pinned === "boolean") {
            win.setAlwaysOnTop(action.pinned);
            record.pinned = action.pinned;
          }
          if (typeof action.compact === "boolean") record.compact = action.compact;
        }
        if (action.restore === "last" || action.restore === "empty" || action.restore === "all")
          store.session.restore = action.restore;
        store.save();
        changed();
        break;
      case "reopen": {
        const recent = store.session.recent[0];
        if (recent && !lookup(recent.id)) options.create(recent);
        break;
      }
      case "close":
        win.close();
        break;
      case "stop-capture":
        if (options.capturing?.(win)) options.stopCapture?.(win);
        break;
      case "permit-close":
        source.closing = true;
        win.close();
        break;
      case "can-quit":
        if (!quitting?.delete(source)) break;
        if (action.allow !== true) endQuit(false);
        else if (!quitting.size) {
          const saved = store.flush();
          if (!saved) send(source, { type: "unsaved" });
          endQuit(saved);
        }
        break;
      case "hover": {
        const match = hit(source, action.point);
        if (hover && hover !== match?.entry) send(hover, { type: "hover" });
        hover = match?.entry;
        if (match?.entry.ready) send(match.entry, { type: "hover", point: match.point });
        break;
      }
      case "offer": {
        const { token, point } = action;
        if (
          !/^[a-f0-9-]{36}$/.test(token) ||
          transfers.has(token) ||
          !source.ready ||
          quitting ||
          !["return", "float", "drop", "window"].includes(action.target) ||
          (action.target === "drop" && (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)))
        )
          throw Error("Invalid transfer");
        const match = action.target === "drop" ? hit(source, point) : undefined;
        if (action.target === "drop" && (!match?.entry.ready || (action.id && action.id !== match.entry.record.id)))
          throw Error("Drop target unavailable");
        if (action.placement) {
          const { scope, drop } = action.placement;
          if (
            action.target !== "window" ||
            !isText(scope) ||
            !isText(drop?.pane) ||
            !["center", "left", "right", "up", "down"].includes(drop.dir) ||
            (drop.dir === "center" && drop.before !== undefined && !isText(drop.before))
          )
            throw Error("Invalid placement");
        }
        const parent = lookup(action.id ?? record.parent);
        const existing =
          action.target === "window"
            ? lookup(action.id)
            : action.target === "return"
              ? parent?.record.kind === "workbench"
                ? parent
                : primary()
              : match?.entry;
        if (
          (action.target === "window" && !existing) ||
          options.capturing?.(win) ||
          existing === source ||
          [...transfers.values()].some(
            (pair) =>
              pair.source === source || pair.target === source || pair.source === existing || pair.target === existing,
          )
        )
          throw Error("Window busy");
        const next = newRecord(
          action.target === "return" ? "workbench" : "float",
          record.kind === "float" ? record.parent : record.id,
        );
        if (!existing && point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
          next.bounds.x = Math.round(point.x - 120);
          next.bounds.y = Math.round(point.y - 24);
        }
        const target = existing ?? entries.get(options.create(next, record.id).webContents);
        if (!target) throw Error("Window unavailable");
        if (action.browsers?.length) {
          try {
            if (
              !Array.isArray(action.browsers) ||
              !action.browsers.every((id) => isText(id)) ||
              !options.reserveBrowsers
            )
              throw Error("Invalid browser handoff");
            reservations.set(token, options.reserveBrowsers(source.win, target.win, action.browsers));
          } catch (error) {
            if (!existing) {
              target.closing = true;
              target.win.close();
            }
            throw error;
          }
        }
        const timer = setTimeout(() => finish(token, true), 30000);
        transfers.set(token, {
          source,
          target,
          timer,
          committed: false,
          prepared: false,
          created: !existing,
          pointerDrop: !!match,
          sourceGeneration: source.generation,
          targetGeneration: target.generation,
        });
        if (!store.flush()) {
          finish(token, true);
          break;
        }
        send(source, { type: "destination", token, title: target.summary.title || source.summary.title });
        send(target, {
          type: "offer",
          token,
          ...(match ? { point: match.point } : {}),
          ...(action.placement ? { placement: action.placement } : {}),
          ...(!existing ? { created: true } : {}),
        });
        break;
      }
      case "prepared":
      case "referenced":
      case "commit":
      case "done":
      case "abort": {
        const pair = transfers.get(action.token);
        if (
          !pair ||
          (pair.source !== source && pair.target !== source) ||
          pair.sourceGeneration !== pair.source.generation ||
          pair.targetGeneration !== pair.target.generation ||
          !source.ready
        )
          throw Error("Expired transfer");
        if (action.type === "abort") finish(action.token, true);
        else if (action.type === "referenced" && pair.pointerDrop && pair.target === source && !pair.prepared)
          finish(action.token, false);
        else if (action.type === "prepared" && pair.target === source && !pair.prepared) {
          pair.prepared = true;
          send(pair.source, action);
        } else if (action.type === "commit" && pair.source === source && pair.prepared && !pair.committed) {
          const reservation = reservations.get(action.token);
          if (reservation && !reservation.ready()) {
            finish(action.token, true);
            break;
          }
          pair.committed = true;
          send(pair.target, action);
        } else if (action.type === "done" && pair.target === source && pair.committed) finish(action.token, false);
        else throw Error("Invalid transfer state");
        break;
      }
      default:
        throw Error("Unknown window action");
    }
  }
  function route(key?: string, host?: string, workspace?: string) {
    const candidates = ordered();
    const matching = (visible: boolean) =>
      candidates.find((row) =>
        row.summary.tabs.some((tab) => !!key && (!visible || tab.visible) && matchesTab(tab, key, host)),
      );
    const target = key ? (matching(true) ?? matching(false)) : undefined;
    return (
      target?.win ??
      candidates.find(
        (row) =>
          row.record.kind === "workbench" &&
          workspace &&
          row.summary.workspace &&
          (!host ||
            row.summary.workspaceHost === host ||
            (!row.summary.workspaceHost &&
              row.summary.tabs.some((tab) => tab.host === host && tab.workspace === row.summary.workspace))) &&
          (row.summary.workspace === workspace || (host && unscopeIdentifier(row.summary.workspace) === workspace)),
      )?.win ??
      primary()?.win
    );
  }
  function routeFile(path: string) {
    const roots = ordered()
      .flatMap((row) => row.roots)
      .sort((first, second) => second.path.length - first.path.length);
    for (const root of roots) {
      const suffix = relative(root.path, path);
      if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) continue;
      return route(
        suffix ? `file:${root.workspace}:${suffix.split(sep).join("/")}` : undefined,
        undefined,
        root.workspace,
      );
    }
    return primary()?.win;
  }
  return {
    attach,
    newWorkbench,
    handle,
    ordered,
    route,
    routeFile,
    lookup,
    primary,
    requestQuit(
      resolve = (allow: boolean) => {
        if (allow) options.quit();
      },
    ) {
      if (quitting) {
        resolve(false);
        return true;
      }
      const entries = ordered();
      const recording = entries.find((entry) => options.capturing?.(entry.win));
      if (recording) {
        focus(recording);
        send(recording, { type: "capture" });
        resolve(false);
        return true;
      }
      const ready = entries.filter((entry) => entry.ready);
      if (!ready.length) return false;
      quitting = new Set(ready);
      resolveQuit = resolve;
      quitTimer = setTimeout(() => {
        const stalled = quitting?.values().next().value;
        endQuit(false);
        if (stalled) {
          focus(stalled);
          send(stalled, { type: "unsaved" });
        }
      }, 15000);
      quitTimer.unref?.();
      for (const entry of ready) send(entry, { type: "quit" });
      return true;
    },
  };
}
