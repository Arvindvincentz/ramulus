import type { DesktopTrayState } from "@ramulus/workbench-ui";
export type CapsuleTheme = Pick<DesktopTrayState, "theme" | "darkTheme" | "customPalette" | "glass" | "darkGlass">;
export interface CapsuleMaterial {
  theme: NonNullable<DesktopTrayState["theme"]>;
  glass: number;
  custom: NonNullable<NonNullable<DesktopTrayState["customPalette"]>["light"]> | null;
}
