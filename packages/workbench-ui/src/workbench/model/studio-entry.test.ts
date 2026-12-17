import { describe, expect, it, vi } from "vitest";
import { webPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { createGroup } from "../../state/layout.ts";
import * as studio from "../../studio/entry.ts";
import { workbenchDest } from "../index.tsx";
import { workspaceStudio } from "./studio-entry.ts";

function setup() {
  const workspace = { id: "w-current", name: "demo", path: "/work/demo", hostId: "host" };
  const state = { workspaces: [workspace], agents: [{ id: "a-selected", workspaceId: workspace.id }] };
  const source = { key: "local", local: true };
  const api = {
    t: (key: string) => key,
    ui: { getState: () => ({ ws: "w-other", prefs: { shortcuts: {} } }) },
    group: () => createGroup(["agent:a-selected"], "target"),
    host: { getState: () => state, directory: { sourceForWorkspace: () => source } },
    platform: webPlatform(),
    overlays: { toast: vi.fn() },
  } as unknown as ShellApi;
  return { api, workspace, source };
}

describe("Workspace Studio launch", () => {
  it("resolves the invoking pane and its conversation when the New tab menu is built", () => {
    const openVideoStudio = vi.spyOn(studio, "openVideoStudio").mockResolvedValue(undefined);
    const { api, workspace } = setup();
    const items = workbenchDest().tabs?.newTabItems?.(api, "target") ?? [];
    const entry = items.find((item) => item.label === "studio.title");
    expect(entry?.icon).toBe("film");
    entry?.run?.();
    expect(openVideoStudio).toHaveBeenCalledWith(api, workspace.id, "a-selected", expect.any(Function));
    openVideoStudio.mockRestore();
  });
  it("never falls through to a different checkout or a paired Host", () => {
    const { api, workspace, source } = setup();
    const item = workspaceStudio(api, workspace.id);
    expect(item).toBeTruthy();
    workspace.path = "/work/other";
    item?.run();
    expect(api.overlays.toast).toHaveBeenCalledWith("studio.noWorkspace", { kind: "err" });
    source.local = false;
    expect(workspaceStudio(api, workspace.id)).toBeNull();
    expect(workspaceStudio(api, null)).toBeNull();
    expect(workspaceStudio(api, "w-not-found")).toBeNull();
  });
});
