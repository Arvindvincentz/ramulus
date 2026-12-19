// Persisted Desktop window geometry with multi-display visibility validation.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface SavedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;
const MIN_WIDTH = 390;
const MIN_HEIGHT = 560;
const MIN_VISIBLE_PX = 80;

export function sanitizeWindowBounds(raw: unknown, displays: readonly RectLike[]): SavedWindowBounds {
  const fallback: SavedWindowBounds = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  if (!raw || typeof raw !== "object") return fallback;
  const rec = raw as Record<string, unknown>;
  const width =
    typeof rec.width === "number" && Number.isFinite(rec.width)
      ? Math.max(MIN_WIDTH, Math.min(8192, Math.round(rec.width)))
      : DEFAULT_WIDTH;
  const height =
    typeof rec.height === "number" && Number.isFinite(rec.height)
      ? Math.max(MIN_HEIGHT, Math.min(8192, Math.round(rec.height)))
      : DEFAULT_HEIGHT;
  const maximized = rec.maximized === true;
  const x = typeof rec.x === "number" && Number.isFinite(rec.x) ? Math.round(rec.x) : undefined;
  const y = typeof rec.y === "number" && Number.isFinite(rec.y) ? Math.round(rec.y) : undefined;

  if (x === undefined || y === undefined || displays.length === 0) {
    return maximized ? { width, height, maximized } : { width, height };
  }

  // Ensure at least MIN_VISIBLE_PX of the window overlaps an active display work area.
  const visible = displays.some((d) => {
    const overlapX = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
    const overlapY = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
    return overlapX >= MIN_VISIBLE_PX && overlapY >= MIN_VISIBLE_PX;
  });

  if (!visible) {
    return maximized ? { width, height, maximized } : { width, height };
  }
  return maximized ? { x, y, width, height, maximized } : { x, y, width, height };
}

export function loadSavedWindowBounds(desktopData: string, displays: readonly RectLike[]): SavedWindowBounds {
  try {
    const raw = readFileSync(join(desktopData, "window-bounds.json"), "utf8");
    return sanitizeWindowBounds(JSON.parse(raw), displays);
  } catch {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
}
