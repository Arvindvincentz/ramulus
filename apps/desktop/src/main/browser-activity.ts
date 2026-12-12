import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Locale, loadCatalog } from "@ramulus/i18n/runtime";
import type {
  BrowserActivity,
  BrowserActivityAction,
  BrowserDownload,
  BrowserSitePermission,
} from "@ramulus/workbench-ui";
import { type BrowserWindow, type DownloadItem, dialog, type Session, shell, type WebContents } from "electron";
import { webLink } from "./renderer-url.ts";

type GrantKey = BrowserSitePermission["key"];
const permissionKeys = {
  geolocation: "browser.location",
  "geolocation-approximate": "browser.location",
  notifications: "sysPerm.item.notifications",
  "clipboard-read": "browser.clipboardRead",
  "local-network-access": "browser.network",
  "local-network": "browser.network",
  "loopback-network": "browser.network",
} as const;
const camera = "sysPerm.item.camera";
const microphone = "sysPerm.item.microphone";
const supported = new Set<string>([...Object.values(permissionKeys), camera, microphone]);

function keys(permission: string, media?: string[]): GrantKey[] {
  if (permission === "media")
    return [
      ...new Set((media ?? []).flatMap((kind) => (kind === "video" ? [camera] : kind === "audio" ? [microphone] : []))),
    ] as GrantKey[];
  return Object.hasOwn(permissionKeys, permission) ? [permissionKeys[permission as keyof typeof permissionKeys]] : [];
}

function origin(url: string) {
  const link = webLink(url);
  return link ? new URL(link).origin : null;
}

interface Transfer {
  row: BrowserDownload;
  item: DownloadItem | null;
  guest: WebContents;
  retryUrl: string | null;
  path: string;
}

// Keep paths, signed URLs and native DownloadItems exclusively in the main process.
export function createBrowserActivity(opts: {
  directory: string;
  profile: string;
  session: Session;
  owner: (guest: WebContents) => BrowserWindow | undefined;
  locale: () => Locale;
  changed: (active: number) => void;
}) {
  const { session, profile, owner } = opts;
  const filename = join(opts.directory, "browser-permissions", `${profile}.json`);
  const grants = new Map<string, BrowserSitePermission>();
  const grantId = (site: string, key: GrantKey) => `${site} ${key}`;
  try {
    const rows: BrowserSitePermission[] = JSON.parse(readFileSync(filename, "utf8"));
    for (const row of rows) {
      if (row && origin(row.origin) === row.origin && supported.has(row.key) && typeof row.allowed === "boolean")
        grants.set(grantId(row.origin, row.key), row);
    }
  } catch {
    /* Missing or unreadable decisions never confer access. */
  }
  const transfers = new Map<string, Transfer>();
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  const changed = () => {
    if (scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      opts.changed([...transfers.values()].filter((t) => t.item).length);
    }, 160);
  };
  function persist(next: Map<string, BrowserSitePermission>) {
    mkdirSync(join(opts.directory, "browser-permissions"), { recursive: true, mode: 0o700 });
    const tmp = `${filename}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify([...next.values()]), { mode: 0o600, flag: "wx" });
    renameSync(tmp, filename);
    grants.clear();
    for (const [k, v] of next) grants.set(k, v);
    revision++;
    changed();
  }
  const prompting = new WeakSet<BrowserWindow>();
  const current = (guest: WebContents | null, site: string | null) => {
    if (!guest || !site || guest.isDestroyed() || origin(guest.getURL()) !== site) return;
    const win = owner(guest);
    if (win && !win.isDestroyed()) return win;
    return;
  };
  session.setPermissionCheckHandler((guest, permission, requester, details) => {
    if (permission === "fullscreen" || permission === "clipboard-sanitized-write") return true;
    const site = origin(requester);
    if (
      !site ||
      !current(guest, site) ||
      !details.isMainFrame ||
      (details.embeddingOrigin && origin(details.embeddingOrigin) !== site) ||
      (details.securityOrigin && origin(details.securityOrigin) !== site) ||
      (details.requestingUrl && origin(details.requestingUrl) !== site)
    )
      return false;
    const requested = keys(permission, details.mediaType ? [details.mediaType] : []);
    return requested.length > 0 && requested.every((key) => grants.get(grantId(site, key))?.allowed === true);
  });
  session.setPermissionRequestHandler((guest, permission, callback, details) => {
    if (permission === "fullscreen" || permission === "clipboard-sanitized-write") return callback(true);
    const site = origin(details.requestingUrl);
    const win = current(guest, site);
    if (
      !site ||
      !win ||
      !details.isMainFrame ||
      ("securityOrigin" in details && details.securityOrigin && origin(details.securityOrigin) !== site)
    )
      return callback(false);
    const requested = keys(permission, "mediaTypes" in details ? details.mediaTypes : undefined);
    const file =
      permission === "fileSystem" && "filePath" in details && details.filePath && details.fileAccessType
        ? details
        : undefined;
    if (!file && !requested.length) return callback(false);
    const decisions = requested.map((key) => grants.get(grantId(site, key)));
    if (decisions.some((d) => d?.allowed === false)) return callback(false);
    if (!file && decisions.every((d) => d?.allowed)) return callback(true);
    if (prompting.has(win) || !win.isFocused() || !guest.isFocused()) return callback(false);
    prompting.add(win);
    const frame = guest.mainFrame;
    const version = revision;
    const valid = () =>
      version === revision && current(guest, site) === win && frame === guest.mainFrame && !frame.detached;
    const ask = async () => {
      const t = await loadCatalog(opts.locale());
      if (!valid()) return false;
      const pending = requested.filter((_, i) => !decisions[i]);
      const detail = file
        ? [t[file.fileAccessType === "writable" ? "browser.writeFile" : "browser.readFile"], file.filePath].join("\n")
        : pending.map((key) => t[key]).join("\n");
      const buttons = [t["common.cancel"], t["browser.once"]];
      if (!file) buttons.push(t["browser.always"], t["browser.block"]);
      const { response } = await dialog.showMessageBox(win, {
        type: "question",
        title: t["browser.sitePermissions"],
        message: site,
        detail,
        buttons,
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (!valid()) return false;
      if (!file && (response === 2 || response === 3)) {
        const next = new Map(grants);
        for (const key of pending) next.set(grantId(site, key), { origin: site, key, allowed: response === 2 });
        persist(next);
      }
      return response === 1 || (!file && response === 2);
    };
    void ask()
      .catch(() => false)
      .then((allowed) => {
        prompting.delete(win);
        callback(allowed);
      });
  });
  // Only the OS may select the shared surface. No automatic source fallback.
  session.setDisplayMediaRequestHandler?.((_req, cb) => cb(null), { useSystemPicker: true });

  session.on("will-download", (event, item, guest) => {
    if (!guest || guest.isDestroyed() || !owner(guest)) {
      event.preventDefault();
      return;
    }
    const id = randomUUID();
    const row: BrowserDownload = {
      id,
      name: basename(item.getFilename()),
      state: "downloading",
      received: 0,
      total: item.getTotalBytes(),
      resumable: false,
      retryable: false,
    };
    const transfer: Transfer = {
      row,
      item,
      guest,
      retryUrl: webLink(item.getURLChain()[0] ?? item.getURL()),
      path: "",
    };
    transfers.set(id, transfer);
    const update = () => {
      row.received = item.getReceivedBytes();
      row.total = item.getTotalBytes();
      row.name = basename(item.getSavePath() || item.getFilename());
      changed();
    };
    item.on("updated", (_e, state) => {
      row.state = item.isPaused() || state === "interrupted" ? "paused" : "downloading";
      row.resumable = item.canResume() || item.isPaused();
      update();
    });
    item.once("done", (_e, state) => {
      update();
      transfer.item = null;
      row.state = state === "interrupted" ? "failed" : state;
      row.retryable = !!transfer.retryUrl && state !== "completed";
      row.resumable = false;
      if (state === "completed") transfer.path = item.getSavePath();
      for (const [key, t] of transfers) {
        if (transfers.size <= 100) break;
        if (!t.item) transfers.delete(key);
      }
    });
    changed();
  });
  function activity(action?: BrowserActivityAction): BrowserActivity {
    if (action?.type === "resetPermission") {
      const next = new Map(grants);
      next.delete(grantId(action.origin, action.key));
      persist(next);
    } else if (action?.type === "clearDownloads") {
      for (const [key, t] of transfers) if (!t.item) transfers.delete(key);
      changed();
    } else if (action) {
      const t = transfers.get(action.id);
      if (!t) throw new Error("Unknown download");
      if (action.type === "pause" && t.item) {
        t.item.pause();
        t.row.state = "paused";
        t.row.resumable = true;
      } else if (action.type === "resume" && t.item && t.row.resumable) {
        t.item.resume();
        t.row.state = "downloading";
      } else if (action.type === "cancel" && t.item) t.item.cancel();
      else if (action.type === "reveal" && t.path) shell.showItemInFolder(t.path);
      else if (action.type === "retry" && t.retryUrl && t.row.retryable && !t.guest.isDestroyed() && owner(t.guest))
        t.guest.downloadURL(t.retryUrl);
      else throw new Error("Download action unavailable");
      changed();
    }
    return {
      downloads: [...transfers.values()]
        .reverse()
        .map((t) => ({ ...t.row, retryable: t.row.retryable && !t.guest.isDestroyed() })),
      permissions: [...grants.values()],
    };
  }
  return {
    activity,
    clear: (deleting: boolean) => {
      persist(new Map());
      if (deleting) for (const t of transfers.values()) t.item?.cancel();
      activity({ type: "clearDownloads" });
      if (deleting) transfers.clear();
    },
  };
}
