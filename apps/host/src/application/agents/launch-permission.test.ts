import {
  applyPermissionPreset,
  defaultPermissionPrefs,
  markFullAccessConfirmed,
  type PermissionMode,
  type PermissionPrefs,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { fullCaps } from "../../testing/controlled-adapter.ts";
import { launchPermission } from "./launch-permission.ts";

const unrestricted = applyPermissionPreset(defaultPermissionPrefs(), "unrestricted");
function resolve(
  prefs: PermissionPrefs,
  options: Partial<Parameters<typeof launchPermission>[3]> = {},
  permissionModes: PermissionMode[] = fullCaps.permissionModes,
) {
  return launchPermission(
    { permissionSettings: () => ({ revision: 1, prefs }) },
    {
      info: (id) => ({
        id,
        name: id,
        kind: "external",
        protocol: "test",
        readiness: { status: "ready", version: null, binary: null, message: null, loginCommand: null, models: [] },
        capabilities: { ...fullCaps, permissionModes },
      }),
    },
    undefined,
    {
      action: "agent.create",
      workspaceId: "target",
      executor: "codex",
      explicit: undefined,
      ceiling: "full",
      readOnly: false,
      ...options,
    },
  );
}

describe("Host launch permissions", () => {
  it("uses only the target memory, then the routed executor override and Host default", () => {
    const prefs: PermissionPrefs = {
      ...unrestricted,
      byWorkspace: { target: { mode: "ask", updatedAt: 1 } },
      executorDefaults: { codex: "auto" },
    };
    expect(resolve(prefs)).toBe("ask");
    expect(resolve(prefs, { workspaceId: "other" })).toBe("auto");
    expect(resolve(prefs, { newWorktree: true })).toBe("auto");
    expect(resolve(prefs, { workspaceId: "other", executor: "another" })).toBe("full");
    expect(resolve({ ...prefs, memoryMode: "global", lastUsed: "read-only" })).toBe("read-only");
    expect(resolve({ ...prefs, memoryMode: "global", lastUsed: "full", rememberFull: false })).toBe("auto");
    expect(resolve({ ...prefs, byWorkspace: { target: { mode: "full", updatedAt: 1 } }, rememberFull: false })).toBe(
      "auto",
    );
  });
  it("never borrows a full confirmation for a new tree or a different workspace", () => {
    const prefs = markFullAccessConfirmed({ ...unrestricted, fullConfirm: "once" }, "target");
    expect(resolve(prefs)).toBe("full");
    expect(resolve(prefs, { workspaceId: "other" })).toBe("ask");
    expect(resolve(markFullAccessConfirmed(prefs), { newWorktree: true })).toBe("ask");
    expect(resolve({ ...prefs, fullConfirm: "always" })).toBe("ask");
    expect(resolve(unrestricted, { newWorktree: true })).toBe("full");
  });
  it.each(["agent.create", "agent.delegate", "assignment.apply"] as const)(
    "respects explicit choices, caller and role ceilings for %s",
    (action) => {
      expect(resolve(unrestricted, { action, explicit: "auto" })).toBe("auto");
      expect(resolve(unrestricted, { action, explicit: "ask" })).toBe("ask");
      expect(resolve(unrestricted, { action, ceiling: "auto" })).toBe("auto");
      expect(resolve(unrestricted, { action, ceiling: "ask", explicit: "full" })).toBe("ask");
      expect(resolve(unrestricted, { action, readOnly: true, explicit: "full" })).toBe("read-only");
      expect(resolve(unrestricted, { action, ceiling: "read-only" })).toBe("read-only");
    },
  );
  it("only falls back downwards for an implicit choice", () => {
    expect(resolve(unrestricted, {}, ["ask", "auto"])).toBe("auto");
    expect(resolve(unrestricted, {}, ["ask"])).toBe("ask");
    expect(() => resolve(defaultPermissionPrefs(), {}, ["auto", "full"])).toThrow(/support/);
    expect(() => resolve(unrestricted, { readOnly: true }, ["ask", "auto"])).toThrow(/support/);
    expect(() => resolve(unrestricted, { explicit: "auto" }, ["ask"])).toThrow(/support/);
  });
  it("does not apply local preferences or executor capabilities to peer dispatch", () => {
    expect(resolve(unrestricted, { action: "agent.delegate", remote: true }, [])).toBe("auto");
    expect(resolve(unrestricted, { action: "assignment.apply", remote: true, ceiling: "ask" }, [])).toBe("ask");
  });
});
