import { translateLoaded } from "@ramulus/i18n";
import { fireEvent, screen } from "@testing-library/react";
import { isMacPlatform } from "../state/shortcuts.ts";

export function primaryModifier() {
  return isMacPlatform() ? { metaKey: true } : { ctrlKey: true };
}

/** Choose an item from the rail-free header in either docked or sheet layout. */
export function chooseDestinationMenuItem(name: string | RegExp) {
  const switcher =
    document.querySelector<HTMLButtonElement>(".topbar .dest-switcher") ??
    document.querySelector<HTMLButtonElement>(".hd-left .dest-switcher");
  if (!switcher) throw new Error("Destination switcher is unavailable");
  fireEvent.click(switcher);
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

/** Opt in to workspace rows and the persistent tab strip before testing them. */
export async function selectWorktrees() {
  const name = `${translateLoaded("zh-CN", "wb.view")} · ${translateLoaded("zh-CN", "wb.view.threads")}`;
  const label = translateLoaded("zh-CN", "wb.view.worktrees");
  fireEvent.click(await screen.findByRole("button", { name }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: (text) => text.startsWith(label) }));
}
