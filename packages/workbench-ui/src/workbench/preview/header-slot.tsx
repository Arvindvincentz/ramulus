// Unified single-row header slot & overflow-menu registry shared by FileView, AttachmentPreviewModal,
// CompanionArtifactPreviewModal, and all specialized file previewers/editors.
// Keeps every reader/editor strictly single-row: children portal only 0–3 high-frequency inline controls
// into the host header bar and contribute secondary preferences/actions into the host's single `⋯` menu.
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { ShellContext } from "../../shell/context.ts";
import type { MenuItem } from "../../ui/overlays.tsx";

interface PreviewHeaderContextValue {
  hasHost: boolean;
  active: boolean;
  inSplit: boolean;
  slotEl: HTMLElement | null;
  registerMenu: (id: string, getItems: () => MenuItem[]) => () => void;
}

const DEFAULT_CTX: PreviewHeaderContextValue = {
  hasHost: false,
  active: true,
  inSplit: false,
  slotEl: null,
  registerMenu: () => () => {},
};

const PreviewHeaderContext = createContext<PreviewHeaderContextValue>(DEFAULT_CTX);

/**
 * Host hook used by FileView and preview modals.
 * Exposes `slotRef` to attach onto `<div className="fv-slot" ref={slotRef} />` inside the single header bar,
 * `getMenuItems()` to read merged viewer overflow items on demand when opening `⋯`,
 * and `hasMenuItems` so modals can show `⋯` only when the active viewer contributes actions.
 */
export function usePreviewHeaderHost() {
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  const registryRef = useRef(new Map<string, () => MenuItem[]>());
  const [menuCount, setMenuCount] = useState(0);

  const registerMenu = useCallback((id: string, getItems: () => MenuItem[]) => {
    const map = registryRef.current;
    const existed = map.has(id);
    map.set(id, getItems);
    if (!existed) setMenuCount(map.size);
    return () => {
      if (map.delete(id)) setMenuCount(map.size);
    };
  }, []);

  const getMenuItems = useCallback((): MenuItem[] => {
    const merged: MenuItem[] = [];
    for (const getter of registryRef.current.values()) {
      const items = getter();
      if (!items.length) continue;
      if (merged.length > 0 && !merged[merged.length - 1]?.sep && !items[0]?.sep) {
        merged.push({ sep: true });
      }
      merged.push(...items);
    }
    while (merged.length > 0 && merged[0]?.sep) merged.shift();
    while (merged.length > 0 && merged[merged.length - 1]?.sep) merged.pop();
    return merged;
  }, []);

  const value = useMemo<PreviewHeaderContextValue>(
    () => ({
      hasHost: true,
      active: true,
      inSplit: false,
      slotEl,
      registerMenu,
    }),
    [registerMenu, slotEl],
  );

  return {
    slotRef: setSlotEl,
    slotEl,
    getMenuItems,
    hasMenuItems: menuCount > 0,
    contextValue: value,
  };
}

export function PreviewHeaderProvider({ value, children }: { value: PreviewHeaderContextValue; children: ReactNode }) {
  return <PreviewHeaderContext.Provider value={value}>{children}</PreviewHeaderContext.Provider>;
}

/**
 * Scopes portal & menu registration inside keep-alive multi-pane containers (such as PreviewSplit)
 * so hidden panes never leak controls or menu items into the shared header bar.
 */
export function PreviewHeaderScope({
  active,
  inSplit = false,
  children,
}: {
  active: boolean;
  inSplit?: boolean;
  children: ReactNode;
}) {
  const parent = useContext(PreviewHeaderContext);
  const value = useMemo<PreviewHeaderContextValue>(
    () => ({
      ...parent,
      active: parent.active && active,
      inSplit: parent.inSplit || inSplit,
    }),
    [parent, active, inSplit],
  );
  return <PreviewHeaderContext.Provider value={value}>{children}</PreviewHeaderContext.Provider>;
}

export function usePreviewHeaderState(): { hasHost: boolean; inSplit: boolean } {
  const ctx = useContext(PreviewHeaderContext);
  return { hasHost: ctx.hasHost, inSplit: ctx.inSplit };
}

/**
 * Registers viewer-specific actions/preferences into the enclosing host's `⋯` overflow menu.
 * Reads fresh state lazily when the menu opens so frequent edits cause zero host re-renders.
 */
export function usePreviewHeaderMenu(id: string, getItems: (() => MenuItem[]) | null | undefined) {
  const { hasHost, active, registerMenu } = useContext(PreviewHeaderContext);
  const getterRef = useRef(getItems);
  getterRef.current = getItems;
  const enabled = hasHost && active && Boolean(getItems);

  useEffect(() => {
    if (!enabled) return;
    return registerMenu(id, () => getterRef.current?.() ?? []);
  }, [enabled, id, registerMenu]);
}

/**
 * Portals a viewer's 0–3 essential inline controls directly into the enclosing single header row.
 * When rendered standalone (outside FileView / preview modals, e.g. in isolated tests),
 * degrades cleanly to a single compact bar with an optional overflow `⋯` trigger.
 */
export function PreviewHeaderControls({
  children,
  standaloneMenu,
  className = "",
}: {
  children?: ReactNode;
  standaloneMenu?: (() => MenuItem[]) | undefined;
  className?: string;
}) {
  const { hasHost, active, slotEl } = useContext(PreviewHeaderContext);
  const shell = useContext(ShellContext);
  const t = useT();

  if (hasHost) {
    if (!active || !slotEl || !children) return null;
    return createPortal(children, slotEl);
  }

  const showMenuBtn = Boolean(standaloneMenu && shell);
  if (!children && !showMenuBtn) return null;

  return (
    <div className={`preview-tools is-standalone${className ? ` ${className}` : ""}`}>
      {children}
      {showMenuBtn ? (
        <>
          <span className="preview-tools-spacer" />
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("common.more")}
            aria-label={t("common.more")}
            aria-haspopup="menu"
            onClick={(e) => {
              const items = standaloneMenu?.() ?? [];
              if (items.length) shell?.overlays.menu(e.currentTarget, items, { align: "end" });
            }}
          >
            <Icon name="more" cls="sm" />
          </button>
        </>
      ) : null}
    </div>
  );
}
