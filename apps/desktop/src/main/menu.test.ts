import { describe, expect, it } from "vitest";
import { resolveAppMenuItem, serializeMenuItems } from "./menu.ts";

describe("Windows application menu", () => {
  it("preserves shortcut labels, hidden slots and command identity across updates", () => {
    const command = {
      commandId: 7,
      type: "normal",
      label: "&Open && close",
      accelerator: "CmdOrCtrl+O",
      enabled: true,
      visible: true,
    };
    const parent = {
      commandId: 4,
      type: "submenu",
      label: "&File",
      visible: true,
      enabled: true,
      submenu: { items: [{ ...command, visible: false, commandId: 5 }, command] },
    };
    const menu = { items: [parent] } as unknown as Electron.Menu;
    const tree = serializeMenuItems(menu.items);
    expect(tree[0]?.submenu).toEqual([
      { path: [4, 7], type: "normal", label: "Open & close", accelerator: "Ctrl+O", enabled: true },
    ]);
    expect(resolveAppMenuItem(menu, [4, 7])).toBe(command);
    for (const path of [null, [], [4], [4, 5], [4, "7"], [4, 7, 8]])
      expect(resolveAppMenuItem(menu, path)).toBeUndefined();
    parent.enabled = false;
    expect(resolveAppMenuItem(menu, [4, 7])).toBeUndefined();
    parent.enabled = true;
    command.commandId = 8;
    expect(resolveAppMenuItem(menu, [4, 7])).toBeUndefined();
  });
});
