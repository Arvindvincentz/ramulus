// Shared left-sidebar primitives: smooth CSS-grid disclosures, FLIP reorder transitions,
// animated sliding-pill segmented filters, and warm crafted empty states across destinations.
import {
  Component,
  type CSSProperties,
  createRef,
  memo,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "../icons.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";
import { getActiveCssZoom } from "./context.ts";
import { measureAfterLayout } from "./stage-motion.ts";
import { TreeRails } from "./TreeRow.tsx";

const COLLAPSE_FALLBACK_MS = 250;
const MAX_SLIDE_PX = 480;

type BranchContent = ReactNode | (() => ReactNode);

// A closing branch is inert. Keep its last committed rows in place through
// the exit animation, then use fresh data if the user reverses the fold.
const CollapseContent = memo(
  function CollapseContent({ children }: { open: boolean; children: BranchContent }) {
    return <div className="sb-collapse-inner">{typeof children === "function" ? children() : children}</div>;
  },
  (previous, next) => !next.open || previous.children === next.children,
);

/** Interruptible CSS-grid disclosure (`0fr` ↔ `1fr`) for sidebar tree branches. */
export function SidebarCollapse({
  open,
  children,
  className = "",
  instant = false,
  animateOnMount = false,
}: {
  open: boolean;
  children: BranchContent;
  className?: string;
  /** Skip the 2-rAF grid expand/collapse animation (used for bulk search/filter expansion bursts). */
  instant?: boolean;
  /** When true, start collapsed (`0fr`) on initial mount when `open` is true and unfold smoothly. */
  animateOnMount?: boolean;
}) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(() =>
    open && animateOnMount && !instant && !prefersReducedMotion() ? false : open,
  );
  const openRef = useRef(open);
  openRef.current = open;

  if (open && !mounted) {
    setMounted(true);
  }
  if (instant && open && !shown) {
    setShown(true);
  }

  if (!open && shown) {
    setShown(false);
  }

  useEffect(() => {
    // A closed leaf has nothing to unmount. An initially open branch
    // already has its final layout unless it opted into an entrance.
    if (open ? shown : !mounted) return;
    const reduced = instant || prefersReducedMotion();
    if (open) {
      if (reduced) {
        setShown(true);
        return;
      }
      let raf2: number | null = null;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (openRef.current) setShown(true);
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        if (raf2 !== null) cancelAnimationFrame(raf2);
      };
    }
    if (reduced) {
      setMounted(false);
      return;
    }
    const timer = setTimeout(() => {
      if (!openRef.current) setMounted(false);
    }, COLLAPSE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [instant, mounted, open, shown]);

  if (!mounted) return null;

  return (
    <div
      className={`sb-collapse${className ? ` ${className}` : ""}`}
      data-open={shown ? "true" : "false"}
      aria-hidden={!open || undefined}
      inert={!open ? true : undefined}
      onTransitionEnd={(e) => {
        if (!open && e.target === e.currentTarget && e.propertyName === "grid-template-rows") {
          setMounted(false);
        }
      }}
    >
      <CollapseContent open={open}>{children}</CollapseContent>
    </div>
  );
}

interface FlipListProps {
  orderKey: string;
  className?: string;
  children: ReactNode;
}

function flipNodes(el: HTMLElement) {
  return [...el.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !!c.dataset.flipKey);
}

/**
 * Capture positions just before React moves the DOM. Mounting a long list
 * needs no layout reads, and expanded children cannot leave stale offsets
 * behind for a later reorder. offsetTop stays independent of scroll.
 */
export class FlipList extends Component<FlipListProps, unknown, Map<string, number> | null> {
  private hostRef = createRef<HTMLDivElement>();
  private activeAnims: Animation[] = [];
  private cancelMeasure: (() => void) | undefined;

  private cancelAnimations() {
    for (const animation of this.activeAnims) animation.cancel();
    this.activeAnims = [];
  }

  override getSnapshotBeforeUpdate(prev: FlipListProps) {
    // Several commits before layout share one snapshot of the last painted order.
    if (prev.orderKey === this.props.orderKey || this.cancelMeasure) return null;
    this.cancelAnimations();
    const el = this.hostRef.current;
    if (!el || typeof el.animate !== "function" || prefersReducedMotion()) return null;
    const tops = new Map<string, number>();
    for (const node of flipNodes(el)) tops.set(node.dataset.flipKey as string, node.offsetTop);
    return tops;
  }

  override componentDidUpdate(_prev: FlipListProps, _state: unknown, before?: Map<string, number> | null) {
    const el = this.hostRef.current;
    if (!el || !before?.size) return;
    this.cancelMeasure = measureAfterLayout(el, () => {
      this.cancelMeasure = undefined;
      this.animateMoves(el, before);
    });
  }

  private animateMoves(el: HTMLElement, before: Map<string, number>) {
    // Finish all layout reads before starting any animations.
    const viewport = el.closest(".sbb")?.getBoundingClientRect();
    const zoom = getActiveCssZoom();
    const moves: { node: HTMLElement; delta: number | null }[] = [];
    let arrivals = 0;
    for (const node of flipNodes(el)) {
      const oldTop = before.get(node.dataset.flipKey as string);
      const delta = oldTop === undefined ? null : oldTop - node.offsetTop;
      if (delta === 0) continue;
      const jump = delta !== null && Math.abs(delta) > MAX_SLIDE_PX;
      // Bulk replacements have no useful individual arrival sequence.
      if (delta === null || jump) {
        arrivals++;
        if (arrivals > 4) return;
      }
      // Include the entire motion path so rows entering or leaving the
      // scroller still glide. Rectangles are only used for clipping.
      if (viewport && viewport.height > 0) {
        const rect = node.getBoundingClientRect();
        const shift = jump ? 0 : (delta ?? -6) * zoom;
        if (rect.bottom + Math.max(0, shift) < viewport.top || rect.top + Math.min(0, shift) > viewport.bottom)
          continue;
      }
      moves.push({ node, delta });
    }
    for (const { node, delta } of moves) {
      let frames: Keyframe[];
      if (delta === null) {
        frames = [
          { opacity: 0, transform: "translateY(-6px) scale(0.985)" },
          { opacity: 1, transform: "translateY(0) scale(1)" },
        ];
      } else if (Math.abs(delta) > MAX_SLIDE_PX) {
        // A distant pin lands in its final slot. Let the previous occupant
        // glide clear before revealing the new title.
        frames = [{ opacity: 0 }, { opacity: 0, offset: 0.8 }, { opacity: 1 }];
      } else {
        frames = [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }];
      }
      const animation = node.animate(frames, {
        duration: 240,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      });
      animation.finished?.catch(() => {});
      this.activeAnims.push(animation);
    }
  }

  override componentWillUnmount() {
    this.cancelMeasure?.();
    this.cancelMeasure = undefined;
    this.cancelAnimations();
  }

  override render() {
    const { className, children } = this.props;
    return (
      <div ref={this.hostRef} className={`sb-flip${className ? ` ${className}` : ""}`}>
        {children}
      </div>
    );
  }
}

/** Single-item CSS-grid height reveal (`0fr` ↔ `1fr`) for dynamically arriving/exiting sidebar rows. */
export function SidebarRevealItem({
  animateEnter = false,
  exiting = false,
  className = "",
  children,
}: {
  animateEnter?: boolean;
  exiting?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(() => !(animateEnter && !prefersReducedMotion()));
  const exitingRef = useRef(exiting);
  exitingRef.current = exiting;

  useEffect(() => {
    if (exiting) {
      setShown(false);
      return;
    }
    if (shown) return;
    if (prefersReducedMotion()) {
      setShown(true);
      return;
    }
    let raf2: number | null = null;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (!exitingRef.current) setShown(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [exiting, shown]);

  return (
    <div
      className={`sb-item-reveal${className ? ` ${className}` : ""}`}
      data-open={shown && !exiting ? "true" : "false"}
      data-exiting={exiting ? "true" : undefined}
      aria-hidden={exiting || undefined}
      inert={exiting ? true : undefined}
    >
      <div className="sb-item-reveal-in">{children}</div>
    </div>
  );
}

export interface PresenceListEntry<T> {
  key: string;
  item: T;
  entering: boolean;
  exiting: boolean;
}

/**
 * Presence-preserving sidebar list: animates newly added items open (`0fr → 1fr`) and retains
 * removed items briefly (`1fr → 0fr`) so child sessions and ghost rows enter and leave without snaps.
 */
export function SidebarPresenceList<T>({
  items,
  getKey,
  enabled = true,
  exitMs = 210,
  renderItem,
}: {
  items: readonly T[];
  getKey: (item: T) => string;
  enabled?: boolean;
  exitMs?: number;
  renderItem: (entry: PresenceListEntry<T>, index: number, list: readonly PresenceListEntry<T>[]) => ReactNode;
}) {
  const active = enabled && !prefersReducedMotion();
  const liveKeys: string[] = [];
  const liveByKey = new Map<string, T>();
  for (const item of items) {
    const k = getKey(item);
    liveKeys.push(k);
    liveByKey.set(k, item);
  }
  const keysSignature = liveKeys.join("\0");

  const [entries, setEntries] = useState<PresenceListEntry<T>[]>(() =>
    items.map((item, i) => ({ key: liveKeys[i] as string, item, entering: false, exiting: false })),
  );
  const exitTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const syncedSigRef = useRef<string>(`${active ? "1" : "0"}:${keysSignature}`);
  const latestItemsRef = useRef<{ keys: string[]; byKey: Map<string, T>; lastSeen: Map<string, T> }>({
    keys: liveKeys,
    byKey: liveByKey,
    lastSeen: new Map(liveByKey),
  });
  latestItemsRef.current.keys = liveKeys;
  latestItemsRef.current.byKey = liveByKey;
  for (const [k, item] of liveByKey) latestItemsRef.current.lastSeen.set(k, item);

  useLayoutEffect(() => {
    const sig = `${active ? "1" : "0"}:${keysSignature}`;
    if (syncedSigRef.current === sig) return;
    syncedSigRef.current = sig;
    const { keys: nextKeys, byKey: nextByKey, lastSeen } = latestItemsRef.current;
    if (!active) {
      for (const timer of exitTimersRef.current.values()) clearTimeout(timer);
      exitTimersRef.current.clear();
      setEntries((prev) => {
        if (
          prev.length === nextKeys.length &&
          prev.every((entry, i) => !entry.entering && !entry.exiting && entry.key === nextKeys[i])
        ) {
          return prev;
        }
        return nextKeys.map((k) => ({ key: k, item: nextByKey.get(k) as T, entering: false, exiting: false }));
      });
      return;
    }

    setEntries((prev) => {
      const prevByKey = new Map<string, PresenceListEntry<T>>();
      for (const entry of prev) prevByKey.set(entry.key, entry);

      // Cancel pending exit timers for any re-appearing keys.
      for (const k of nextKeys) {
        const timer = exitTimersRef.current.get(k);
        if (timer) {
          clearTimeout(timer);
          exitTimersRef.current.delete(k);
        }
      }

      const merged: PresenceListEntry<T>[] = [];
      const placed = new Set<string>();
      const nextSet = new Set(nextKeys);

      // Build ordered list keeping newly removed entries anchored in their prior slots until exit completes.
      let ni = 0;
      for (const old of prev) {
        if (!nextSet.has(old.key)) {
          if (!old.exiting && !exitTimersRef.current.has(old.key)) {
            const removeKey = old.key;
            const timer = setTimeout(() => {
              exitTimersRef.current.delete(removeKey);
              latestItemsRef.current.lastSeen.delete(removeKey);
              setEntries((cur) => cur.filter((e) => !(e.key === removeKey && e.exiting)));
            }, exitMs);
            exitTimersRef.current.set(removeKey, timer);
          }
          const frozenItem = lastSeen.get(old.key) ?? old.item;
          merged.push(
            old.exiting && !old.entering && old.item === frozenItem
              ? old
              : { key: old.key, item: frozenItem, entering: false, exiting: true },
          );
          placed.add(old.key);
          continue;
        }
        while (ni < nextKeys.length) {
          const nk = nextKeys[ni] as string;
          ni++;
          const item = nextByKey.get(nk) as T;
          if (!placed.has(nk)) {
            const existing = prevByKey.get(nk);
            if (existing && !existing.exiting) {
              merged.push(existing);
            } else {
              merged.push({ key: nk, item, entering: !existing, exiting: false });
            }
            placed.add(nk);
          }
          if (nk === old.key) break;
        }
      }
      while (ni < nextKeys.length) {
        const nk = nextKeys[ni] as string;
        ni++;
        if (placed.has(nk)) continue;
        const item = nextByKey.get(nk) as T;
        const existing = prevByKey.get(nk);
        if (existing && !existing.exiting) {
          merged.push(existing);
        } else {
          merged.push({ key: nk, item, entering: !existing, exiting: false });
        }
        placed.add(nk);
      }

      if (merged.length === prev.length && merged.every((m, i) => m === prev[i])) {
        return prev;
      }
      return merged;
    });
  }, [active, exitMs, keysSignature]);

  useEffect(
    () => () => {
      for (const timer of exitTimersRef.current.values()) clearTimeout(timer);
      exitTimersRef.current.clear();
    },
    [],
  );

  const rendered: PresenceListEntry<T>[] = active
    ? entries.map((entry) => {
        const live = liveByKey.get(entry.key);
        return live !== undefined && live !== entry.item ? { ...entry, item: live } : entry;
      })
    : items.map((item, i) => ({ key: liveKeys[i] as string, item, entering: false, exiting: false }));

  if (!rendered.length) return null;

  return (
    <>
      {rendered.map((entry, idx) => (
        <SidebarRevealItem key={entry.key} animateEnter={active && entry.entering} exiting={active && entry.exiting}>
          {renderItem(entry, idx, rendered)}
        </SidebarRevealItem>
      ))}
    </>
  );
}

export interface SegmentOption<K extends string> {
  id: K;
  label: string;
  count?: number;
  dot?: boolean;
}

/** Capsule segmented control with a smoothly gliding active indicator pill. */
export function SidebarSegment<K extends string>({
  ariaLabel,
  value,
  options,
  onChange,
}: {
  ariaLabel: string;
  value: K;
  options: readonly SegmentOption<K>[];
  onChange: (value: K) => void;
}) {
  const optionsSig = options.map((o) => `${o.id}:${o.label}:${o.count ?? ""}:${o.dot ? 1 : 0}`).join("\0");
  const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLFieldSetElement>(value, {
    measureDeps: optionsSig,
  });

  return (
    <fieldset ref={trackRef} className="seg lite sb-seg" aria-label={ariaLabel}>
      <span ref={thumbRef} className="sb-seg-thumb" aria-hidden="true" />
      {options.map((opt) => (
        <button
          key={opt.id}
          ref={setItemRef(opt.id)}
          type="button"
          aria-pressed={value === opt.id}
          onClick={() => onChange(opt.id)}
        >
          <span className="sb-seg-lbl">{opt.label}</span>
          {opt.count !== undefined ? <span className="num">{opt.count}</span> : null}
          {opt.dot ? <span className="sb-seg-dot" aria-hidden="true" /> : null}
        </button>
      ))}
    </fieldset>
  );
}

export type EmptyArt = "spec" | "plans" | "companion" | "search" | "workspace" | "filter";

function EmptyEmblem({ art }: { art: EmptyArt }) {
  switch (art) {
    case "spec":
      return (
        <svg className="sb-empty-svg" viewBox="0 0 48 48" aria-hidden="true">
          <circle className="orbit" cx="24" cy="24" r="20" />
          <rect className="stroke" x="14" y="12" width="20" height="24" rx="4.5" />
          <path className="soft" d="M19 18.5h10M19 23h7" />
          <path className="accent-stroke" d="M19 28.5l2.2 2.2 4.6-4.7" />
          <circle className="float-dot" cx="36" cy="14" r="1.7" />
        </svg>
      );
    case "plans":
      return (
        <svg className="sb-empty-svg" viewBox="0 0 48 48" aria-hidden="true">
          <circle className="orbit" cx="24" cy="24" r="20" />
          <circle className="stroke" cx="24" cy="24" r="11" />
          <path className="accent-stroke" d="M24 18v6l4.2 2.5" />
          <circle className="float-dot" cx="36" cy="16" r="1.8" />
        </svg>
      );
    case "companion":
      return (
        <svg className="sb-empty-svg" viewBox="0 0 48 48" aria-hidden="true">
          <circle className="orbit" cx="24" cy="24" r="20" />
          <path
            className="stroke"
            d="M24 16.5c-2.6 0-4.6-4-7.4-3.6-2.2.3-2.7 3.5-1.8 6.8-1.5 1.8-2.1 4-2.1 6.2 0 5.4 4.8 8.8 11.3 8.8s11.3-3.4 11.3-8.8c0-2.2-.6-4.4-2.1-6.2.9-3.3.4-6.5-1.8-6.8-2.8-.4-4.8 3.6-7.4 3.6Z"
          />
          <path className="accent-stroke" d="M19 25.2c.8-1.1 2.2-1.1 3 0M26 25.2c.8-1.1 2.2-1.1 3 0" />
          <path className="soft" d="M22.2 28.8c1 .9 2.6.9 3.6 0" />
        </svg>
      );
    case "workspace":
      return (
        <svg className="sb-empty-svg" viewBox="0 0 48 48" aria-hidden="true">
          <circle className="orbit" cx="24" cy="24" r="20" />
          <rect className="stroke" x="12.5" y="15.5" width="23" height="17" rx="4.5" />
          <path className="soft" d="M19.5 15.5v17" />
          <path className="accent-stroke" d="M27.5 21.2v5.6M24.7 24h5.6" />
          <circle className="float-dot" cx="36" cy="13" r="1.6" />
        </svg>
      );
    case "search":
    case "filter":
      return (
        <svg className="sb-empty-svg" viewBox="0 0 48 48" aria-hidden="true">
          <circle className="orbit" cx="24" cy="24" r="20" />
          <circle className="stroke" cx="22.5" cy="22.5" r="7.5" />
          <path className="accent-stroke" d="M28.2 28.2 34 34" />
          <circle className="float-dot" cx="33.5" cy="15.5" r="1.6" />
        </svg>
      );
  }
}

export interface EmptyAction {
  label: string;
  icon?: IconName | undefined;
  onClick?: (() => void) | undefined;
  disabled?: boolean | undefined;
  title?: string | undefined;
  primary?: boolean | undefined;
}

/** Crafted, warm concentric empty-state card for left sidebars. */
export function SidebarEmptyCard({
  art,
  title,
  hint,
  badge,
  action,
  secondaryAction,
  compact = false,
}: {
  art: EmptyArt;
  title: string;
  hint?: string | undefined;
  badge?: string | undefined;
  action?: EmptyAction | undefined;
  secondaryAction?: EmptyAction | undefined;
  compact?: boolean | undefined;
}) {
  return (
    <div className={`sb-empty${compact ? " compact" : ""}`}>
      <div className="sb-empty-art">
        <EmptyEmblem art={art} />
      </div>
      <div className="sb-empty-copy">
        <p className="sb-empty-title">{title}</p>
        {hint ? <p className="sb-empty-hint">{hint}</p> : null}
      </div>
      {badge ? <span className="sb-empty-badge">{badge}</span> : null}
      {action || secondaryAction ? (
        <div className="sb-empty-acts">
          {action ? (
            <button
              type="button"
              className={`sb-empty-btn${action.primary ? " primary" : ""}`}
              disabled={action.disabled}
              title={action.title}
              onClick={action.onClick}
            >
              {action.icon ? <Icon name={action.icon} cls="xs" /> : null}
              <span>{action.label}</span>
            </button>
          ) : null}
          {secondaryAction ? (
            <button
              type="button"
              className={`sb-empty-btn${secondaryAction.primary ? " primary" : ""}`}
              disabled={secondaryAction.disabled}
              title={secondaryAction.title}
              onClick={secondaryAction.onClick}
            >
              {secondaryAction.icon ? <Icon name={secondaryAction.icon} cls="xs" /> : null}
              <span>{secondaryAction.label}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Grounded inline empty note nested cleanly inside a Project or Workspace branch. */
export function SidebarInlineEmpty({
  d,
  text,
  actionLabel,
  actionIcon = "plus",
  onAction,
  err = false,
  rails,
}: {
  d: number;
  text: ReactNode;
  actionLabel?: string;
  actionIcon?: IconName;
  onAction?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  err?: boolean;
  rails?: { cls: string; g: number; path: boolean }[];
}) {
  return (
    <div className={`src-note sb-inline-empty${err ? " err" : ""}`} style={{ "--d": d } as CSSProperties} data-d={d}>
      <TreeRails rails={rails} />
      <div className="sb-inline-card">
        <span className="sb-inline-text" title={typeof text === "string" ? text : undefined}>
          {text}
        </span>
        {actionLabel && onAction ? (
          <button type="button" className="sb-inline-cta" onClick={onAction}>
            <Icon name={actionIcon} cls="xs" />
            <span>{actionLabel}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
