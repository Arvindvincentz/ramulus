import type { ExecutorInfo } from "@ramulus/core";
import {
  applyPermissionPreset,
  clearPermissionMemory,
  defaultPermissionPrefs,
  detectPermissionPreset,
  forgetWorkspacePermission,
  isPermissionElevated,
  isPermissionPrefsCustomized,
  markFullAccessConfirmed,
  presetCompanionDefaultsPatch,
  rawExecutorKey,
  recordPermissionChoice,
  setExecutorPermissionDefault,
  shouldConfirmFullAccess,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { resolvePermission } from "./permissions.ts";

function makeExec(id: string, permissionModes: ExecutorInfo["capabilities"]["permissionModes"]): ExecutorInfo {
  return {
    id,
    name: id,
    kind: "external",
    protocol: "test",
    readiness: { status: "ready", version: "1", binary: null, message: null, loginCommand: null, models: [] },
    capabilities: {
      permissionRequests: true,
      permissionModes,
      questions: true,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: false,
    },
  };
}

describe("permission preferences and scoped memory", () => {
  const fullExec = makeExec("codex", ["read-only", "ask", "auto", "full"]);
  const askAutoExec = makeExec("claude", ["ask", "auto"]);
  const autoOnlyExec = makeExec("pi", ["auto"]);

  it("unscopes HostDirectory executor IDs cleanly", () => {
    expect(rawExecutorKey("codex")).toBe("codex");
    expect(rawExecutorKey("remote-1~codex")).toBe("codex");
    expect(rawExecutorKey("host%201~claude")).toBe("claude");
    expect(rawExecutorKey(null)).toBeNull();
  });

  it("follows strict precedence: explicit > workspace memory > executor override > global default", () => {
    let prefs = defaultPermissionPrefs();
    prefs = { ...prefs, defaultMode: "ask" };
    prefs = setExecutorPermissionDefault(prefs, "codex", "auto");
    prefs = recordPermissionChoice(prefs, { mode: "full", workspaceId: "ws-1", origin: "draft", now: 100 });

    // 1. Explicit draft selection wins
    expect(
      resolvePermission({ prefs, surface: "workbench", workspaceId: "ws-1", executor: fullExec, explicit: "ask" }),
    ).toMatchObject({ desired: "ask", effective: "ask", source: "explicit" });

    // 2. Workspace memory wins over executor override and global default
    expect(resolvePermission({ prefs, surface: "workbench", workspaceId: "ws-1", executor: fullExec })).toMatchObject({
      desired: "full",
      effective: "full",
      source: "workspace_memory",
    });

    // 3. Another workspace falls back to executor override
    expect(resolvePermission({ prefs, surface: "workbench", workspaceId: "ws-2", executor: fullExec })).toMatchObject({
      desired: "auto",
      effective: "auto",
      source: "executor_override",
    });

    // 4. Another executor without override falls back to global default
    expect(
      resolvePermission({ prefs, surface: "workbench", workspaceId: "ws-2", executor: askAutoExec }),
    ).toMatchObject({
      desired: "ask",
      effective: "ask",
      source: "global_default",
    });
  });

  it("clamps monotonically to native executor capabilities without clobbering desired mode", () => {
    const prefs = { ...defaultPermissionPrefs(), defaultMode: "full" as const };

    // full on [ask, auto] steps down to auto (not ask)
    expect(resolvePermission({ prefs, surface: "workbench", executor: askAutoExec })).toMatchObject({
      desired: "full",
      effective: "auto",
      clampedByExecutor: true,
    });

    // full on [auto] clamps to auto
    expect(resolvePermission({ prefs, surface: "workbench", executor: autoOnlyExec })).toMatchObject({
      desired: "full",
      effective: "auto",
      clampedByExecutor: true,
    });
  });

  it("uses the target Host default and honors an explicit draft override", () => {
    const prefs = { ...defaultPermissionPrefs(), defaultMode: "full" as const };
    expect(resolvePermission({ prefs, surface: "workbench", executor: fullExec }).effective).toBe("full");
    expect(resolvePermission({ prefs, surface: "workbench", executor: fullExec, explicit: "ask" }).effective).toBe(
      "ask",
    );
  });

  it("keeps Plans independent from interactive memory", () => {
    let prefs = { ...defaultPermissionPrefs(), defaultMode: "full" as const } as ReturnType<
      typeof defaultPermissionPrefs
    >;
    prefs = recordPermissionChoice(prefs, { mode: "full", workspaceId: "ws-1", origin: "draft" });

    // Plans always uses its own surface default (default "ask")
    expect(resolvePermission({ prefs, surface: "plans", workspaceId: "ws-1", executor: fullExec })).toMatchObject({
      desired: "ask",
      effective: "ask",
      source: "surface_default",
    });
  });

  it("respects rememberFull, rememberFromConversations, memoryMode, and explicit_save", () => {
    const base = {
      ...defaultPermissionPrefs(),
      memoryMode: "workspace" as const,
      rememberFull: false,
      rememberFromConversations: false,
    };

    // Draft full is skipped when rememberFull is false
    expect(recordPermissionChoice(base, { mode: "full", workspaceId: "ws-1", origin: "draft" })).toBe(base);

    // Conversation auto is skipped when rememberFromConversations is false
    expect(recordPermissionChoice(base, { mode: "auto", workspaceId: "ws-1", origin: "conversation" })).toBe(base);

    // Draft auto is remembered
    const savedAuto = recordPermissionChoice(base, { mode: "auto", workspaceId: "ws-1", origin: "draft", now: 50 });
    expect(savedAuto.byWorkspace["ws-1"]?.mode).toBe("auto");

    // Explicit save always writes workspace memory even for full
    const savedFull = recordPermissionChoice(base, {
      mode: "full",
      workspaceId: "ws-1",
      origin: "explicit_save",
      now: 60,
    });
    expect(savedFull.byWorkspace["ws-1"]?.mode).toBe("full");

    // Forget single workspace & clear all
    expect(forgetWorkspacePermission(savedFull, "ws-1").byWorkspace["ws-1"]).toBeUndefined();
    const cleared = clearPermissionMemory(savedFull);
    expect(cleared.byWorkspace).toEqual({});
    expect(cleared.lastUsed).toBeNull();
  });

  it("handles full-access confirmation policies: always, once per workspace, never, and alwaysConfirm override", () => {
    const always = { ...defaultPermissionPrefs(), fullConfirm: "always" as const };
    expect(shouldConfirmFullAccess(always, "ws-1")).toBe(true);

    let once = { ...defaultPermissionPrefs(), fullConfirm: "once" as const } as ReturnType<
      typeof defaultPermissionPrefs
    >;
    expect(shouldConfirmFullAccess(once, "ws-1")).toBe(true);
    once = markFullAccessConfirmed(once, "ws-1");
    expect(shouldConfirmFullAccess(once, "ws-1")).toBe(false);
    expect(shouldConfirmFullAccess(once, "ws-2")).toBe(true);

    const never = { ...defaultPermissionPrefs(), fullConfirm: "never" as const };
    expect(shouldConfirmFullAccess(never, "ws-1")).toBe(false);
    expect(shouldConfirmFullAccess(never, "ws-1", { alwaysConfirm: true })).toBe(true);
  });

  it("tracks permission customization and elevation", () => {
    expect(isPermissionPrefsCustomized({ ...defaultPermissionPrefs(), defaultMode: "full" })).toBe(true);
    expect(isPermissionPrefsCustomized(defaultPermissionPrefs())).toBe(false);
    expect(isPermissionElevated("full", "ask")).toBe(true);
    expect(isPermissionElevated("ask", "read-only")).toBe(true);
    expect(isPermissionElevated("read-only", "ask")).toBe(false);
    expect(isPermissionElevated("auto", "full")).toBe(false);
  });

  it("supports read-only permission mode in defaults, workspace memory, and executor fallback", () => {
    const base = { ...defaultPermissionPrefs(), defaultMode: "read-only" as const };
    expect(resolvePermission({ prefs: base, surface: "workbench", executor: fullExec })).toMatchObject({
      desired: "read-only",
      effective: "read-only",
      clampedByExecutor: false,
    });
    // Executor lacking native read-only falls back to strictest supported mode ("ask")
    expect(resolvePermission({ prefs: base, surface: "workbench", executor: askAutoExec })).toMatchObject({
      desired: "read-only",
      effective: "ask",
      clampedByExecutor: true,
    });
    // read-only is auto-remembered even when rememberFull is false
    const savedRo = recordPermissionChoice(
      { ...defaultPermissionPrefs(), rememberFull: false },
      { mode: "read-only", workspaceId: "ws-ro", origin: "draft", now: 10 },
    );
    expect(savedRo.byWorkspace["ws-ro"]?.mode).toBe("read-only");
  });

  it("applies and detects 3-tier one-click presets (safe / smooth / unrestricted) and defaults autoDispatchPeers on", () => {
    const def = defaultPermissionPrefs();
    expect(def.fullConfirm).toBe("once");
    expect(def.autoDispatchPeers).toBe(true);
    expect(def.agentProjectScope).toBe("all_projects");
    expect(isPermissionPrefsCustomized({ ...def, agentProjectScope: "current_project" })).toBe(true);

    const dirty = recordPermissionChoice(def, { mode: "ask", workspaceId: "ws-stale", origin: "draft", now: 10 });
    const full = applyPermissionPreset(dirty, "unrestricted");
    expect(full.defaultMode).toBe("full");
    expect(full.fullConfirm).toBe("never");
    expect(full.autoDispatchPeers).toBe(true);
    expect(full.agentProjectScope).toBe("all_projects");
    expect(full.surfaceDefaults).toEqual({ plans: "full" });
    expect(full.byWorkspace).toEqual({});
    expect(presetCompanionDefaultsPatch("unrestricted")).toEqual({
      permissionMode: "full",
      defaultWorkspacePolicy: "all_workspaces",
    });
    expect(detectPermissionPreset(full, { permissionMode: "full", defaultWorkspacePolicy: "all_workspaces" })).toBe(
      "unrestricted",
    );
    expect(
      detectPermissionPreset(
        { ...full, agentProjectScope: "current_project" },
        { permissionMode: "full", defaultWorkspacePolicy: "all_workspaces" },
      ),
    ).toBeNull();

    const smooth = applyPermissionPreset(full, "smooth");
    expect(smooth.agentProjectScope).toBe("all_projects");
    expect(detectPermissionPreset(smooth, { permissionMode: "auto", defaultWorkspacePolicy: "all_workspaces" })).toBe(
      "smooth",
    );

    const safe = applyPermissionPreset(smooth, "safe");
    expect(safe.autoDispatchPeers).toBe(false);
    expect(safe.agentProjectScope).toBe("current_project");
    expect(detectPermissionPreset(safe, { permissionMode: "ask", defaultWorkspacePolicy: "readonly_all" })).toBe(
      "safe",
    );
  });
});
