// Keep context identity independent of the hot-reloaded renderer. A new menu
// or dialog can be loaded while the previous provider is still mounted.
import { createContext } from "react";
import type { DialogEntry, Overlays, StackLayerState, ToastLayerState } from "./overlays.tsx";

export const OverlayContext = createContext<Overlays | null>(null);
export const OverlayStackContext = createContext<StackLayerState | null>(null);
export const OverlayToastContext = createContext<ToastLayerState | null>(null);
export const DismissContext = createContext<DialogEntry | null>(null);
export const dismissHandlers = new WeakMap<DialogEntry, () => boolean>();
