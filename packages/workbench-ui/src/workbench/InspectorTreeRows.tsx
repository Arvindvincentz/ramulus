import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { useUi } from "../state/ui-store.ts";

const VIRTUALIZE_THRESHOLD = 60;

export function InspectorTreeRows<T>({
  items,
  itemKey,
  renderItem,
  scrollRef,
  savedTop,
  visible,
  revealPath,
}: {
  items: readonly T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  savedTop: number;
  visible: boolean;
  revealPath?: string | null;
}) {
  const density = useUi((s) => s.prefs.typography.density);
  const { input } = useDeviceEnvironment();
  // Match the pill plus its two 1px insets, including narrow windows with a mouse.
  const baseHeight = density === "compact" ? 29 : density === "comfortable" ? 37 : 33;
  const rowHeight = input.primaryPointer === "coarse" ? 46 : baseHeight;
  const windowed = items.length > VIRTUALIZE_THRESHOLD;
  const enabled = windowed && visible;
  const getItemKey = useCallback(
    (index: number) => {
      const item = items[index];
      return item === undefined ? index : itemKey(item);
    },
    [items, itemKey],
  );
  // The virtualizer anchors count changes while enabled. Also follow the
  // first visible path across mode switches, same-size renames and resizing.
  const previous = useRef({ items, windowed, rowHeight });
  const before = previous.current;
  let target = savedTop;
  const virtualCountChange = windowed && before.windowed && before.items.length !== items.length;
  if (savedTop > 0 && (before.rowHeight !== rowHeight || (before.items !== items && !virtualCountChange))) {
    const index = Math.floor(savedTop / before.rowHeight);
    const anchor = before.items[index];
    if (anchor !== undefined) {
      const path = itemKey(anchor);
      const next = getItemKey(index) === path ? index : items.findIndex((item) => itemKey(item) === path);
      if (next >= 0) target += next * rowHeight - index * before.rowHeight;
    }
  }
  const virtualizer = useVirtualizer({
    count: windowed ? items.length : 0,
    getScrollElement: () => scrollRef.current,
    // A disclosure can run before the last scroll event is delivered.
    // Read the live offset only when continuing the same unshifted list.
    initialOffset: () => {
      if (!before.windowed && target === savedTop) return scrollRef.current?.scrollTop ?? target;
      return target;
    },
    initialRect: { width: 0, height: typeof window === "undefined" ? 0 : window.innerHeight },
    getItemKey,
    anchorTo: savedTop > 0 ? "end" : "start",
    estimateSize: () => rowHeight,
    overscan: 12,
    enabled,
  });
  const lastSize = useRef(0);
  const height = enabled ? virtualizer.getTotalSize() : lastSize.current;
  useLayoutEffect(() => {
    if (!visible) return;
    previous.current = { items, windowed, rowHeight };
    if (windowed) lastSize.current = height;
    if (target !== savedTop && scrollRef.current) scrollRef.current.scrollTop = target;
  }, [items, windowed, rowHeight, visible, height, savedTop, target, scrollRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: density and pointer changes invalidate row measurements
  useLayoutEffect(() => {
    if (enabled) virtualizer.measure();
  }, [enabled, rowHeight, virtualizer]);

  const lastPath = useRef(savedTop > 0 ? revealPath : null);
  useEffect(() => {
    if (!visible || lastPath.current === revealPath) return;
    lastPath.current = revealPath;
    if (!revealPath) return;
    if (windowed) {
      const index = items.findIndex((item) => itemKey(item) === revealPath);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
    } else {
      scrollRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [items, itemKey, revealPath, scrollRef, visible, virtualizer, windowed]);

  // Use the same keyed elements on both sides of the threshold so focus
  // stays on the folder when keyboard navigation changes the list length.
  return (
    <div
      className={windowed ? "ftree-virt" : undefined}
      style={windowed ? { height, position: "relative" } : undefined}
    >
      {windowed
        ? virtualizer.getVirtualItems().map((row) => {
            const item = items[row.index];
            if (item === undefined) return null;
            return (
              <div
                key={row.key}
                data-index={row.index}
                ref={virtualizer.measureElement}
                className="ftree-virt-item"
                style={{ transform: `translateY(${row.start}px)` }}
              >
                {renderItem(item)}
              </div>
            );
          })
        : items.map((item) => <div key={itemKey(item)}>{renderItem(item)}</div>)}
    </div>
  );
}
