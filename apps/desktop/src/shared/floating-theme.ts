import type { DesktopTrayState } from "@ramulus/workbench-ui";

// Keep the standalone boot shell and floating windows aligned with Workbench GLASS_DEFAULT.
export const DEFAULT_WINDOW_GLASS = 50;

export type CapsuleTheme = Pick<DesktopTrayState, "theme" | "darkTheme" | "customPalette" | "glass" | "darkGlass">;
export interface CapsuleMaterial {
  theme: NonNullable<DesktopTrayState["theme"]>;
  glass: number;
  custom: NonNullable<NonNullable<DesktopTrayState["customPalette"]>["light"]> | null;
}
