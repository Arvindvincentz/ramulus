// Lightweight Studio Gallery ImageLightbox provider & context hook.
// Defers the 35 KB modal overlay (`ImageLightboxModal.tsx`) + `ImageStage.tsx` + `preview/Controls.tsx`
// until a user actually clicks an image to inspect it.
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WorkbenchPlatform } from "../../platform.ts";
import { useWindowTrafficLights } from "../../shell/window-actions.ts";

export interface LightboxImageItem {
  id: string;
  name: string;
  /** Real file name with extension when distinct from display label / caption. */
  fileName?: string | null | undefined;
  mime?: string | null | undefined;
  /** Instant preview URL (e.g. already-loaded thumbnail or data/https URL). */
  previewUrl?: string | null;
  /** Async P0 full-resolution loader for display (may normalize SVG for <img>). */
  loadFull?: ((signal: AbortSignal) => Promise<Blob>) | undefined;
  /** Load original bytes for display and download. Retry bypasses a failed cached original. */
  loadRawFull?: ((signal: AbortSignal, retry?: boolean) => Promise<Blob>) | undefined;
  /** Optional signed `/media-stream/` download URL loader for zero-heap streaming saves. */
  loadStreamUrl?: (() => Promise<string | null>) | undefined;
  /** Optional low-priority P2 prefetch for adjacent Lightbox slides (returning a Blob also warms pool + pre-decode). */
  prefetch?: ((signal: AbortSignal) => Promise<Blob | undefined> | Promise<void>) | undefined;
  /** Direct pre-loaded display Blob (e.g. Mermaid SVG or local preview). */
  blob?: Blob | null | undefined;
  /** Direct pre-loaded unmodified original Blob (e.g. raw SVG source or File). */
  rawBlob?: Blob | null | undefined;
  /** Absolute local filesystem path when backed by a local Host workspace file. */
  localPath?: string | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
  size?: number | null | undefined;
  sourcePath?: string | null | undefined;
  onLocate?: (() => void) | undefined;
  onReveal?: (() => void) | undefined;
  onQuote?: (() => void) | undefined;
}

export type ImageSelection = number | ((index: number) => number);

interface LightboxContextValue {
  open: (items: LightboxImageItem[], initialIndex?: number) => void;
  close: () => void;
}

const LightboxContext = createContext<LightboxContextValue | null>(null);

export function useImageLightbox(): LightboxContextValue | null {
  return useContext(LightboxContext);
}

type ModalComponent = typeof import("./ImageLightboxModal.tsx").ImageLightboxModal;
let loadedModal: ModalComponent | null = null;
let modalPromise: Promise<ModalComponent> | null = null;

/** Preloads the Studio ImageLightbox modal chunk on demand (or in test setup). */
export function preloadImageLightboxModal(): Promise<ModalComponent> {
  if (loadedModal) return Promise.resolve(loadedModal);
  if (!modalPromise) {
    modalPromise = import("./ImageLightboxModal.tsx")
      .then((m) => {
        loadedModal = m.ImageLightboxModal;
        return m.ImageLightboxModal;
      })
      .catch((err) => {
        modalPromise = null;
        throw err;
      });
  }
  return modalPromise;
}

export function ImageLightboxProvider({
  children,
  platform,
}: {
  children: ReactNode;
  platform?:
    | (Pick<WorkbenchPlatform, "window" | "device"> &
        Partial<Pick<WorkbenchPlatform, "kind" | "haptics" | "browser" | "revealPath">>)
    | undefined;
}) {
  const nextSessionIdRef = useRef(1);
  const [ModalImpl, setModalImpl] = useState<ModalComponent | null>(() => loadedModal);
  const [state, setState] = useState<{
    sessionId: number;
    items: [LightboxImageItem, ...LightboxImageItem[]];
    index: number;
  } | null>(null);

  useEffect(() => {
    if (!state || ModalImpl) return;
    let active = true;
    void preloadImageLightboxModal()
      .then((comp) => {
        if (active) setModalImpl(() => comp);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [ModalImpl, state]);

  const open = useCallback((items: LightboxImageItem[], initialIndex = 0) => {
    const first = items[0];
    if (!first) return;
    void preloadImageLightboxModal().catch(() => {});
    const nonEmpty: [LightboxImageItem, ...LightboxImageItem[]] = [first, ...items.slice(1)];
    const sessionId = nextSessionIdRef.current++;
    setState({ sessionId, items: nonEmpty, index: Math.max(0, Math.min(nonEmpty.length - 1, initialIndex)) });
  }, []);

  const close = useCallback(() => setState(null), []);
  const activeSessionId = state?.sessionId ?? null;
  const closeActiveSession = useCallback(() => {
    if (activeSessionId === null) return;
    setState((prev) => (prev?.sessionId === activeSessionId ? null : prev));
  }, [activeSessionId]);
  const select = useCallback((selection: ImageSelection) => {
    setState((prev) => {
      if (!prev) return null;
      const index = typeof selection === "number" ? selection : selection(prev.index);
      return index === prev.index ? prev : { ...prev, index };
    });
  }, []);
  const ctxValue = useMemo(() => ({ open, close }), [open, close]);

  const hasTrafficLights = useWindowTrafficLights(platform?.window);
  const draggableTitleBar = !!platform?.window?.draggableTitleBar;

  return (
    <LightboxContext.Provider value={ctxValue}>
      {children}
      {state && ModalImpl && typeof document !== "undefined"
        ? createPortal(
            <ModalImpl
              key={state.sessionId}
              items={state.items}
              index={state.index}
              hasTrafficLights={hasTrafficLights}
              draggableTitleBar={draggableTitleBar}
              platform={platform}
              onSelect={select}
              onClose={closeActiveSession}
            />,
            document.body,
          )
        : null}
    </LightboxContext.Provider>
  );
}
