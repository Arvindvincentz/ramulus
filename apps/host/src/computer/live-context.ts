import { createHash } from "node:crypto";
import type { ComputerFrameAnchor, ComputerSession, ComputerTarget } from "@ramulus/core";

// Project a small, visible subset. Never copy arbitrary accessibility rows,
// field values, native tokens, URLs, document text or raw tree differences.
const roles = new Map([
  ["button", "button"],
  ["menubutton", "menuButton"],
  ["popupbutton", "popup"],
  ["menuitem", "menuItem"],
  ["checkbox", "checkbox"],
  ["radiobutton", "radio"],
  ["tab", "tab"],
  ["tabitem", "tab"],
  ["switch", "switch"],
  ["slider", "slider"],
  ["textfield", "input"],
  ["searchfield", "search"],
  ["combobox", "combo"],
]);

export interface LiveControl {
  role: string;
  center: [number, number];
  name?: string;
  focused?: true;
  selected?: boolean;
  enabled?: boolean;
}

export function visibleLiveControls(rows: unknown[], bounds: ComputerTarget["bounds"]): LiveControl[] {
  const controls: LiveControl[] = [];
  const { x, y, width, height } = bounds;
  if (width <= 0 || height <= 0) return [];
  for (const row of rows.slice(0, 160)) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (
      r.isPassword ||
      r.is_password ||
      r.hidden ||
      r.offscreen ||
      r.visible === false ||
      typeof r.role !== "string" ||
      (typeof r.subrole === "string" && /secure|password/i.test(r.subrole))
    )
      continue;
    const role = roles.get(r.role.toLowerCase().replace(/^ax/, ""));
    if (!role) continue;
    const box = r.frame && typeof r.frame === "object" ? (r.frame as Record<string, unknown>) : undefined;
    const rect = box ? [box.x, box.y, box.w ?? box.width, box.h ?? box.height] : [r.nx, r.ny, r.nw, r.nh];
    if (!rect.every(Number.isFinite)) continue;
    const [left, top, w, h] = rect as [number, number, number, number];
    const nx = box ? (left - x) / width : left;
    const ny = box ? (top - y) / height : top;
    const nw = box ? w / width : w;
    const nh = box ? h / height : h;
    if (nx < 0 || ny < 0 || nw * width < 2 || nh * height < 2 || nx + nw > 1 || ny + nh > 1) continue;
    const control: LiveControl = { role, center: [+(nx + nw / 2).toFixed(4), +(ny + nh / 2).toFixed(4)] };
    // Some drivers derive an input's label from the typed value.
    if (role !== "input" && role !== "search" && role !== "combo") {
      const name = r.title || r.label;
      if (typeof name === "string" && name !== r.value && name !== r.url && name.length <= 64) {
        const text = name.replace(/\s+/gu, " ").trim();
        if (text && !/https?:\/\/|[\p{Cc}\p{Cf}]/iu.test(text)) control.name = text;
      }
    }
    if (r.focused === true) control.focused = true;
    if (typeof r.selected === "boolean") control.selected = r.selected;
    if (typeof r.enabled === "boolean") control.enabled = r.enabled;
    controls.push(control);
  }
  const rank = (item: LiveControl) => (item.focused ? 0 : item.selected ? 1 : item.enabled === false ? 3 : 2);
  return controls.sort((a, b) => rank(a) - rank(b));
}

export interface LiveViewContext {
  mode: ComputerSession["liveSubMode"];
  surface: ComputerTarget["kind"];
  view: "initial" | "geometry" | "changed" | "unchanged";
  previousFrameSeq?: number;
  elapsedMs?: number;
  onSpeech?: true;
  duringInput?: { fromFrameSeq: number; elapsedMs: number };
  controlsChanged?: boolean;
  afterInput?: { fromFrameSeq: number; elapsedMs: number; receipt: "confirmed" | "sent" };
  controls?: { ageMs: number; items: LiveControl[] };
}

// Explicit requests compare admitted instructions. Live pumps compare delivered views.
// The hashes stay local. A different encoding can also change the bytes.
export function describeLiveView(
  session: ComputerSession,
  anchor: ComputerFrameAnchor,
  previous: ComputerFrameAnchor | null,
  identicalBytes: boolean,
): LiveViewContext {
  const mode = session.liveSubMode;
  const surface = session.target.kind;
  if (!previous) return { mode, surface, view: "initial" };
  const sameGeometry = previous.geometryEpoch === anchor.geometryEpoch && previous.displayId === anchor.displayId;
  return {
    mode,
    surface,
    view: !sameGeometry ? "geometry" : identicalBytes ? "unchanged" : "changed",
    previousFrameSeq: previous.frameSeq,
    elapsedMs: Math.max(0, Math.round((anchor.captureTsUs - previous.captureTsUs) / 1000)),
  };
}

/** A supplement cannot issue a newer frame or grant input authority. */
export interface LiveViewUpdate {
  forFrameSeq: number;
  geometryEpoch: number;
  controlsChanged?: boolean;
  controls?: LiveViewContext["controls"];
  cursor?: [number, number];
  unchangedAfterInput?: LiveViewContext["afterInput"];
}

export function controlFingerprint(items: LiveControl[]) {
  return createHash("sha256").update(JSON.stringify(items)).digest("base64url");
}

interface Reading {
  started: number;
  epoch: number;
  digest?: string;
  items?: LiveControl[];
  onReady?: () => void;
}

/** One opportunistic AX read, independent of the image deadline. Only reuse
 * a late result if the protected image from the same pull is still current. */
export class LiveControlSampler {
  private reading?: Reading;
  private inFlight = false;
  private nextAt = 0;
  private requested = false;
  private ages = new Map<string, number>();
  private epoch?: number;

  // A new button near the bottom of a large form should outrank static
  // toolbar buttons. Keep order stable across identical snapshots and never
  // use a control's name or an old native token to authorize actions.
  private select(items: LiveControl[], now: number, epoch: number) {
    if (this.epoch !== epoch) this.ages.clear();
    this.epoch = epoch;
    const next = new Map<string, number>();
    const ranked = items.map((item) => {
      const id = createHash("sha256").update(JSON.stringify(item)).digest("base64url");
      const changedAt = this.ages.get(id) ?? now;
      next.set(id, changedAt);
      return { item, changedAt };
    });
    this.ages = next;
    if (items.length <= 12) return items;
    return ranked
      .sort((a, b) => Number(!!b.item.focused) - Number(!!a.item.focused) || b.changedAt - a.changedAt)
      .slice(0, 12)
      .map((entry) => entry.item);
  }

  invalidate() {
    delete this.reading;
  }

  begin(now: number, epoch: number, urgent: boolean, read: () => Promise<LiveControl[] | undefined>) {
    if (urgent) this.requested = true;
    if (this.inFlight || now < this.nextAt || (!this.requested && this.reading && now - this.reading.started < 600))
      return;
    this.requested = false;
    this.inFlight = true;
    const reading: Reading = { started: now, epoch };
    this.reading = reading;
    void read()
      .then((items) => {
        if (items) {
          // Let a responsive window keep up with successive actions. For
          // slow trees leave at least two walk durations free for input.
          this.nextAt = now + Math.max(90, (performance.now() - now) * 3);
          if (this.reading === reading) {
            reading.items = this.select(items, now, epoch);
            reading.onReady?.();
          }
        } else this.nextAt = now + 3000;
      })
      .catch(() => {
        // Unresponsive or unsupported applications must not block the screen.
        this.nextAt = now + 3000;
      })
      .finally(() => {
        this.inFlight = false;
      });
    return reading;
  }

  current(now: number, anchor: ComputerFrameAnchor, digest: string) {
    const sample = this.reading;
    if (
      !sample?.items ||
      sample.epoch !== anchor.geometryEpoch ||
      sample.digest !== digest ||
      now - sample.started > 750
    )
      return;
    return { ageMs: Math.round(now - sample.started), items: sample.items };
  }
}
