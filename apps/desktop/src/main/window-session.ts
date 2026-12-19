import { randomUUID } from "node:crypto";
import { copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WindowIdentity, WindowRestore } from "@ramulus/workbench-ui";
import { loadSavedWindowBounds, type RectLike, type SavedWindowBounds, sanitizeWindowBounds } from "./window-bounds.ts";

export interface WindowRecord extends WindowIdentity {
  bounds: SavedWindowBounds;
  protected?: boolean;
}

interface Session {
  version: 1;
  open: WindowRecord[];
  recent: WindowRecord[];
  restore: WindowRestore;
}

function parseSession(text: string, displays: RectLike[]): Session {
  const raw = JSON.parse(text);
  if (raw?.version !== 1 || !Array.isArray(raw.open) || !Array.isArray(raw.recent)) throw Error("Invalid session");
  const seen = new Set<string>();
  const validId = (id: unknown): id is string => typeof id === "string" && /^(initial|[a-f0-9-]{36})$/.test(id);
  function decode(rows: WindowRecord[]) {
    return rows.flatMap((row): WindowRecord[] => {
      if (!validId(row?.id) || seen.has(row.id) || (row.kind !== "workbench" && row.kind !== "float")) return [];
      seen.add(row.id);
      return [
        {
          id: row.id,
          kind: row.kind,
          compact: row.compact === true,
          pinned: row.pinned === true,
          ...(validId(row.parent) ? { parent: row.parent } : {}),
          protected: row.protected === true,
          bounds: visibleBounds(row.bounds, displays),
        },
      ];
    });
  }
  const open = decode(raw.open);
  const recent = decode(raw.recent);
  if (!open.length && !recent.length) throw Error("Empty session");
  return { version: 1, open, recent, restore: raw.restore === "last" || raw.restore === "empty" ? raw.restore : "all" };
}

export function visibleBounds(bounds: SavedWindowBounds, displays: RectLike[]): SavedWindowBounds {
  const saved = sanitizeWindowBounds(bounds, displays);
  const { x, y } = saved;
  const area =
    displays.find(
      (display) =>
        x !== undefined &&
        y !== undefined &&
        x < display.x + display.width - 80 &&
        x + saved.width > display.x + 80 &&
        y >= display.y &&
        y < display.y + display.height - 50,
    ) ?? displays[0];
  if (!area) return saved;
  const width = Math.min(saved.width, area.width);
  const height = Math.min(saved.height, area.height);
  return {
    ...saved,
    width,
    height,
    ...(x !== undefined && y !== undefined
      ? {
          x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
          y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
        }
      : {}),
  };
}

export function newRecord(kind: WindowIdentity["kind"], parent?: string): WindowRecord {
  return {
    id: randomUUID(),
    kind,
    compact: kind === "float",
    pinned: false,
    ...(parent ? { parent } : {}),
    bounds: kind === "float" ? { width: 560, height: 760 } : { width: 1240, height: 840 },
  };
}

export function windowSession(directory: string, displays: RectLike[]) {
  const file = join(directory, "content-windows.json");
  const backup = `${file}.previous`;
  let state: Session | undefined;
  let valid = false;
  for (const path of [file, backup]) {
    try {
      state = parseSession(readFileSync(path, "utf8"), displays);
      valid = path === file;
      break;
    } catch {}
  }
  const session = state ?? {
    version: 1 as const,
    restore: "all" as WindowRestore,
    recent: [] as WindowRecord[],
    open: [
      {
        ...newRecord("workbench"),
        id: "initial",
        bounds: visibleBounds(loadSavedWindowBounds(directory, displays), displays),
      },
    ],
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(session), { mode: 0o600 });
      if (valid) copyFileSync(file, backup);
      renameSync(`${file}.tmp`, file);
      valid = true;
      return true;
    } catch {
      return false;
    }
  }
  function save() {
    timer ??= setTimeout(flush, 200);
  }
  function activate(record: WindowRecord) {
    session.recent = session.recent.filter((item) => item.id !== record.id);
    session.open = [record, ...session.open.filter((item) => item.id !== record.id)];
    save();
  }
  function close(record: WindowRecord, discard = false) {
    session.open = session.open.filter((item) => item.id !== record.id);
    if (!discard || record.protected) session.recent.unshift(record);
    let clean = 0;
    session.recent = session.recent.filter((item) => item.protected || item.id === "initial" || ++clean <= 20);
    save();
  }
  function launch() {
    const existing = session.open.find((item) => item.kind === "workbench");
    if (session.restore !== "all") {
      for (const item of [...session.open].reverse()) {
        if (session.restore === "empty" || item !== existing) close(item);
      }
    }
    if (!session.open.length) {
      activate(newRecord("workbench"));
    }
    return [...session.open];
  }
  return { session, launch, save, activate, close, flush };
}
