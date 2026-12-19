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
