// Unified empty-state presentation primitive for Center Stage, Document Destinations,
// Inline Sections, and Right Sidebar inspectors. Keeps visual craft warm, generous and theme-adaptive.
import { type ReactNode, useEffect, useState } from "react";
import type { EmptyScene, EmptyTone } from "./EmptyArt.tsx";

type EmptyArtComponent = typeof import("./EmptyArt.tsx").EmptyArt;
let loadedEmptyArt: EmptyArtComponent | null = null;
let emptyArtPromise: Promise<EmptyArtComponent> | null = null;

/** Preloads decorative empty-state SVG artwork lazily (kept out of the initial boot chunk). */
export function preloadEmptyArt(): Promise<EmptyArtComponent> {
  if (loadedEmptyArt) return Promise.resolve(loadedEmptyArt);
  if (!emptyArtPromise) {
    emptyArtPromise = import("./EmptyArt.tsx")
      .then((m) => {
        loadedEmptyArt = m.EmptyArt;
        return m.EmptyArt;
      })
      .catch((err) => {
        emptyArtPromise = null;
        throw err;
      });
  }
  return emptyArtPromise;
}

type EmptySurface = "stage" | "destination" | "doc" | "rail" | "section";

export interface EmptyStateProps {
  scene: EmptyScene;
  surface?: EmptySurface;
  tone?: EmptyTone;
  badge?: ReactNode;
  title?: ReactNode;
  body?: ReactNode;
  actions?: ReactNode;
  role?: "status" | "alert";
  className?: string;
}

export function EmptyState({
  scene,
  surface = "stage",
  tone = "brand",
  badge,
  title,
  body,
  actions,
  role,
  className,
}: EmptyStateProps) {
  const [Art, setArt] = useState<EmptyArtComponent | null>(() => loadedEmptyArt);
  useEffect(() => {
    if (Art) return;
    let active = true;
    void preloadEmptyArt()
      .then((comp) => {
        if (active) setArt(() => comp);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [Art]);
  const cls = ["es", `es-${surface}`, className].filter(Boolean).join(" ");
  return (
    <div className={cls} data-scene={scene} data-tone={tone} role={role}>
      <div className="es-inner">
        {Art ? (
          <Art scene={scene} tone={tone} compact={surface === "section"} />
        ) : (
          <div className="es-art" aria-hidden="true" />
        )}
        <div className="es-copy">
          {badge ? <div className="es-badge">{badge}</div> : null}
          {title ? <h3 className="es-title">{title}</h3> : null}
          {body ? <p className="es-body">{body}</p> : null}
          {actions ? <div className="es-acts">{actions}</div> : null}
        </div>
      </div>
    </div>
  );
}
