import type { ExecutorInfo, ModelOption } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  clearComposerMemory,
  clearExecutorModelDefault,
  defaultComposerMemoryPrefs,
  forgetExecutorComposerMemory,
  forgetWorkspaceComposerMemory,
  forgetWorkspaceOrchDefault,
  isComposerMemoryCustomized,
  modelMemoryKey,
  pinDefaultExecutor,
  pinExecutorModelDefault,
  pinWorkspaceOrchDefault,
  recordExecutorChoice,
  recordModelChoice,
  resolveInitialExecutor,
  resolveModelSwitchTier,
  resolvePreferredModelConfig,
  resolveWorkspaceOrchDefault,
  sanitizeComposerMemoryPrefs,
} from "./composer-memory.ts";
import { applySyncedPrefs, defaultPrefs, extractSyncedPrefs } from "./ui-store.ts";

function makeExec(
  id: string,
  opts: {
    status?: ExecutorInfo["readiness"]["status"];
    kind?: ExecutorInfo["kind"];
    models?: ModelOption[];
    fastTier?: boolean;
    modelEffortOptions?: boolean;
  } = {},
): ExecutorInfo {
  const models = opts.models ?? [];
  return {
    id,
    name: id,
    kind: opts.kind ?? "external",
    protocol: "ACP",
    readiness: {
      status: opts.status ?? "ready",
      version: "1.0.0",
      binary: `/usr/local/bin/${id}`,
      message: null,
      loginCommand: null,
      models,
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: false,
      cancel: true,
      steer: true,
      resume: true,
      fork: true,
      modelCatalog: models.length > 0 || Boolean(opts.modelEffortOptions),
      ...(opts.fastTier ? { fastTier: true } : {}),
      ...(opts.modelEffortOptions ? { modelEffortOptions: true } : {}),
    },
  };
}

const NEON: ModelOption = {
  id: "gemini-4-neon",
  label: "Gemini 4 Neon",
  efforts: ["low", "medium", "high", "xhigh"],
  defaultEffort: "medium",
  isDefault: false,
  supportsFast: true,
};

const FLASH: ModelOption = {
  id: "gemini-3-flash",
  label: "Gemini 3 Flash",
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  isDefault: true,
  supportsFast: false,
};

const LUNA: ModelOption = {
  id: "gpt-6-luna",
  label: "GPT-6 Luna",
  efforts: ["low", "medium", "high", "xhigh"],
  defaultEffort: "high",
  isDefault: false,
  supportsFast: true,
};

const CODEX_STD: ModelOption = {
  id: "gpt-5.4",
  label: "GPT-5.4",
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  isDefault: true,
  supportsFast: true,
};

describe("composer memory model", () => {
  const agy = makeExec("agy", { models: [FLASH, NEON], fastTier: true });
  const codex = makeExec("codex", { models: [CODEX_STD, LUNA], fastTier: true });
  const claude = makeExec("claude", {
    models: [
      {
        id: "claude-opus-4-6",
        label: "Opus 4.6",
        efforts: ["low", "high", "max"],
        defaultEffort: "high",
        isDefault: true,
      },
    ],
  });
  const opencode = makeExec("opencode", {
    models: [
      { id: "anthropic/claude-4", label: "Claude 4", efforts: [], defaultEffort: null, isDefault: true },
      { id: "openai/o4", label: "o4", efforts: [], defaultEffort: null, isDefault: false },
    ],
    modelEffortOptions: true,
  });

  it("remembers executors per workspace with global fallback and pinned default precedence", () => {
    let prefs = defaultComposerMemoryPrefs();
    prefs = recordExecutorChoice(prefs, { executorId: "agy", workspaceId: "ws-a", now: 100 });
    prefs = recordExecutorChoice(prefs, { executorId: "codex", workspaceId: "ws-b", now: 200 });

    // Workspace A remembers Antigravity, Workspace B remembers Codex
    expect(resolveInitialExecutor({ prefs, executors: [codex, claude, agy], workspaceId: "ws-a" })).toMatchObject({
      executor: agy,
      source: "workspace_memory",
    });
    expect(resolveInitialExecutor({ prefs, executors: [codex, claude, agy], workspaceId: "ws-b" })).toMatchObject({
      executor: codex,
      source: "workspace_memory",
    });

    // Untouched Workspace C inherits global lastExecutor (codex) when no explicit defaultExecutor is pinned
    expect(resolveInitialExecutor({ prefs, executors: [codex, claude, agy], workspaceId: "ws-c" })).toMatchObject({
      executor: codex,
      source: "global_memory",
    });

    // Pins win even in a workspace with a prior choice.
    const pinned = pinDefaultExecutor(prefs, "claude");
    expect(
      resolveInitialExecutor({ prefs: pinned, executors: [codex, claude, agy], workspaceId: "ws-c" }),
    ).toMatchObject({
      executor: claude,
      source: "global_default",
    });
    expect(
      resolveInitialExecutor({ prefs: pinned, executors: [codex, claude, agy], workspaceId: "ws-a" }),
    ).toMatchObject({
      executor: claude,
      source: "global_default",
    });

    // memoryMode "off" ignores learned memory and uses pinned default or catalog default
    const offPrefs = { ...pinned, memoryMode: "off" as const };
    expect(
      resolveInitialExecutor({ prefs: offPrefs, executors: [codex, claude, agy], workspaceId: "ws-a" }),
    ).toMatchObject({
      executor: claude,
      source: "global_default",
    });
  });

  it("matches executors seamlessly across local and remote Hosts via rawExecutorKey without clobbering memory on degradation", () => {
    let prefs = defaultComposerMemoryPrefs();
    prefs = recordModelChoice(prefs, {
      executorId: "agy",
      modelId: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
      workspaceId: "ws-local",
      origin: "draft",
      now: 100,
    });

    const remoteAgy = makeExec("peer-1~agy", { models: [FLASH, NEON], fastTier: true });
    const remoteCodex = makeExec("peer-1~codex", { models: [CODEX_STD, LUNA], fastTier: true });

    // Switching to a remote Host that also has Antigravity maps cleanly via rawExecutorKey
    const onRemote = resolveInitialExecutor({
      prefs,
      executors: [remoteCodex, remoteAgy],
      workspaceId: "peer-1~ws",
    });
    expect(onRemote.executor?.id).toBe("peer-1~agy");
    expect(onRemote.degradedFrom).toBeNull();

    // And model + tier memory carries over across Hosts!
    expect(resolvePreferredModelConfig({ prefs, exec: remoteAgy, workspaceId: "peer-1~ws" })).toMatchObject({
      model: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
    });

    // Switching to a remote Host WITHOUT Antigravity degrades cleanly to Codex without modifying prefs
    const degraded = resolveInitialExecutor({
      prefs,
      executors: [remoteCodex],
      workspaceId: "peer-2~ws",
    });
    expect(degraded.executor?.id).toBe("peer-1~codex");
    expect(degraded.degradedFrom).toBe("agy");
    expect(prefs.lastExecutor).toBe("agy");
  });

  it.each(["workspace", "global", "off"] as const)("prioritizes pins on entry and return in %s mode", (memoryMode) => {
    const saved = recordModelChoice(defaultComposerMemoryPrefs(), {
      executorId: codex.id,
      workspaceId: "ws",
      modelId: LUNA.id,
      effort: "low",
      fast: false,
      origin: "draft",
    });
    const prefs = pinExecutorModelDefault(
      { ...saved, memoryMode },
      { executorId: codex.id, modelId: LUNA.id, effort: "high", fast: true },
    );
    const draft = (p: typeof prefs) => resolvePreferredModelConfig({ prefs: p, exec: codex, workspaceId: "ws" });
    const pinned = { model: LUNA.id, effort: "high", fast: true, source: "executor_default" };
    expect(draft(prefs)).toMatchObject(pinned);
    expect(
      resolveModelSwitchTier({
        prefs,
        exec: codex,
        workspaceId: "ws",
        currentModelId: CODEX_STD.id,
        currentEffort: "low",
        currentFast: false,
        nextModel: LUNA,
      }),
    ).toMatchObject({ effort: "high", fast: true });
    expect(draft(forgetExecutorComposerMemory(prefs, codex.id))).toMatchObject(pinned);
    expect(draft(clearComposerMemory(prefs))).toMatchObject(pinned);
    expect(draft(clearExecutorModelDefault(prefs, codex.id)).effort).toBe(memoryMode === "off" ? null : "low");
    expect(
      recordModelChoice(prefs, { executorId: codex.id, modelId: null, effort: "medium", origin: "conversation" }),
    ).toBe(prefs);
  });

  it("keeps probing executors selected instead of prematurely falling back", () => {
    let prefs = defaultComposerMemoryPrefs();
    prefs = recordModelChoice(prefs, {
      executorId: "agy",
      modelId: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
      workspaceId: "ws-1",
      origin: "draft",
      now: 100,
    });
    const probingAgy = makeExec("agy", { status: "probing", models: [], fastTier: true });
    probingAgy.capabilities.modelCatalog = true;

    expect(resolveInitialExecutor({ prefs, executors: [codex, probingAgy], workspaceId: "ws-1" }).executor?.id).toBe(
      "agy",
    );
    expect(resolvePreferredModelConfig({ prefs, exec: probingAgy, workspaceId: "ws-1" })).toMatchObject({
      model: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
    });
  });

  it("keeps the lightning setting authoritative when loading old model defaults", () => {
    const saved = { model: LUNA.id, effort: "high", fast: false, updatedAt: 100 };
    const prefs = sanitizeComposerMemoryPrefs({
      executorDefaults: { codex: { ...saved, serviceTier: "priority" } },
      byModel: {
        [modelMemoryKey("codex", LUNA.id)!]: { effort: "low", fast: true, serviceTier: "standard", updatedAt: 80 },
      },
    });
    expect(prefs.executorDefaults.codex).toEqual(saved);
    expect(prefs.byModel[modelMemoryKey("codex", LUNA.id)!]).toEqual({ effort: "low", fast: true, updatedAt: 80 });
  });

  it("remembers models per Agent and effort/Fast independently per (Agent, Model)", () => {
    let prefs = defaultComposerMemoryPrefs();
    // Configure Antigravity: Gemini 4 Neon -> xhigh + fast
    prefs = recordModelChoice(prefs, {
      executorId: "agy",
      modelId: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
      workspaceId: "ws-1",
      origin: "draft",
      now: 100,
    });
    // Switch to Gemini 3 Flash -> low (supportsFast=false)
    prefs = recordModelChoice(prefs, {
      executorId: "agy",
      modelId: "gemini-3-flash",
      effort: "low",
      fast: false,
      workspaceId: "ws-1",
      origin: "draft",
      now: 200,
    });
    // Switch Agent to Codex -> GPT-6 Luna at high + fast
    prefs = recordModelChoice(prefs, {
      executorId: "codex",
      modelId: "gpt-6-luna",
      effort: "high",
      fast: true,
      workspaceId: "ws-1",
      origin: "draft",
      now: 300,
    });

    // Switching back to Antigravity restores its last model (Flash at low)
    expect(resolvePreferredModelConfig({ prefs, exec: agy, workspaceId: "ws-1" })).toMatchObject({
      model: "gemini-3-flash",
      effort: "low",
      fast: false,
    });

    // Switching model from Flash back to Neon restores Neon's own remembered xhigh + fast!
    expect(
      resolveModelSwitchTier({
        prefs,
        exec: agy,
        nextModel: NEON,
        currentModelId: "gemini-3-flash",
        currentEffort: "low",
        currentFast: false,
        workspaceId: "ws-1",
      }),
    ).toEqual({ effort: "xhigh", fast: true, fromMemory: true });

    // Switching model from Neon back to Flash restores Flash's own remembered low + fast:false!
    expect(
      resolveModelSwitchTier({
        prefs,
        exec: agy,
        nextModel: FLASH,
        currentModelId: "gemini-4-neon",
        currentEffort: "xhigh",
        currentFast: true,
        workspaceId: "ws-1",
      }),
    ).toEqual({ effort: "low", fast: false, fromMemory: true });

    // Codex still independently remembers GPT-6 Luna at high + fast
    expect(resolvePreferredModelConfig({ prefs, exec: codex, workspaceId: "ws-1" })).toMatchObject({
      model: "gpt-6-luna",
      effort: "high",
      fast: true,
    });
  });

  it("supports dynamic effort executors (e.g. OpenCode) without dropping remembered effort", () => {
    let prefs = defaultComposerMemoryPrefs();
    prefs = recordModelChoice(prefs, {
      executorId: "opencode",
      modelId: "openai/o4",
      effort: "high",
      fast: false,
      workspaceId: "ws-1",
      origin: "draft",
      now: 100,
    });

    expect(resolvePreferredModelConfig({ prefs, exec: opencode, workspaceId: "ws-1" })).toMatchObject({
      model: "openai/o4",
      effort: "high",
      fast: false,
    });

    expect(
      resolveModelSwitchTier({
        prefs,
        exec: opencode,
        nextModel: opencode.readiness.models[1]!,
        currentModelId: "anthropic/claude-4",
        currentEffort: null,
        currentFast: false,
        workspaceId: "ws-1",
      }),
    ).toEqual({ effort: "high", fast: false, fromMemory: true });
  });

  it("conversation model/tier changes update that executor's memory without hijacking default Agent", () => {
    let prefs = defaultComposerMemoryPrefs();
    prefs = recordModelChoice(prefs, {
      executorId: "agy",
      modelId: "gemini-4-neon",
      effort: "xhigh",
      fast: false,
      workspaceId: "ws-1",
      origin: "draft",
      now: 100,
    });

    // User edits model inside an existing Codex conversation
    prefs = recordModelChoice(prefs, {
      executorId: "codex",
      modelId: "gpt-6-luna",
      effort: "xhigh",
      fast: true,
      workspaceId: "ws-1",
      origin: "conversation",
      now: 200,
    });

    // Default Agent for ws-1 and global remains Antigravity!
    expect(prefs.lastExecutor).toBe("agy");
    expect(prefs.byWorkspace["ws-1"]?.executor).toBe("agy");
    // Yet Codex's model & tier memory WAS updated!
    expect(resolvePreferredModelConfig({ prefs, exec: codex, workspaceId: "ws-1" })).toMatchObject({
      model: "gpt-6-luna",
      effort: "xhigh",
      fast: true,
    });

    // When rememberFromConversations is off, conversation changes are ignored
    const disabled = { ...prefs, rememberFromConversations: false };
    const unchanged = recordModelChoice(disabled, {
      executorId: "codex",
      modelId: "gpt-5.4",
      effort: "low",
      fast: false,
      workspaceId: "ws-1",
      origin: "conversation",
      now: 300,
    });
    expect(unchanged).toBe(disabled);
  });

  it("keeps orchestration vanilla unless explicitly pinned for a workspace, and supports pin/clear/forget", () => {
    let prefs = defaultComposerMemoryPrefs();
    expect(resolveWorkspaceOrchDefault(prefs, "ws-1")).toEqual({
      suite: null,
      profile: null,
      isPinned: false,
    });

    prefs = pinWorkspaceOrchDefault(prefs, {
      workspaceId: "ws-1",
      suite: "coding",
      profile: "worker",
      now: 100,
    });
    expect(resolveWorkspaceOrchDefault(prefs, "ws-1")).toEqual({
      suite: "coding",
      profile: "worker",
      isPinned: true,
    });
    expect(resolveWorkspaceOrchDefault(prefs, "ws-2").isPinned).toBe(false);

    prefs = pinExecutorModelDefault(prefs, {
      executorId: "peer-1~agy",
      modelId: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
      now: 150,
    });
    expect(prefs.executorDefaults.agy).toMatchObject({ model: "gemini-4-neon", effort: "xhigh", fast: true });

    prefs = clearExecutorModelDefault(prefs, "agy");
    expect(prefs.executorDefaults.agy).toBeUndefined();

    prefs = forgetWorkspaceOrchDefault(prefs, "ws-1");
    expect(resolveWorkspaceOrchDefault(prefs, "ws-1").isPinned).toBe(false);
  });

  it("forgets single executor or workspace, clears learned memory, sanitizes bad payloads, and syncs via SYNCED_PREF_KEYS", () => {
    let prefs = defaultComposerMemoryPrefs();
    prefs = pinDefaultExecutor(prefs, "agy");
    prefs = recordModelChoice(prefs, {
      executorId: "agy",
      modelId: "gemini-4-neon",
      effort: "xhigh",
      fast: true,
      workspaceId: "ws-1",
      origin: "draft",
      now: 100,
    });
    prefs = recordModelChoice(prefs, {
      executorId: "codex",
      modelId: "gpt-6-luna",
      effort: "high",
      fast: false,
      workspaceId: "ws-2",
      origin: "draft",
      now: 200,
    });

    expect(isComposerMemoryCustomized(prefs)).toBe(true);
    expect(isComposerMemoryCustomized(defaultComposerMemoryPrefs())).toBe(false);

    // Sync round-trip via Host preferences document preserves composer memory
    const doc = extractSyncedPrefs({ ...defaultPrefs(), composer: prefs }, 999);
    const hydrated = applySyncedPrefs(defaultPrefs(), doc);
    expect(hydrated.composer).toEqual(prefs);

    // Forget single executor removes its byExecutor, byModel, and workspace entries
    const forgotCodex = forgetExecutorComposerMemory(prefs, "codex");
    expect(forgotCodex.byExecutor.codex).toBeUndefined();
    expect(forgotCodex.byModel[modelMemoryKey("codex", "gpt-6-luna")!]).toBeUndefined();
    expect(forgotCodex.byWorkspace["ws-2"]).toBeUndefined();
    expect(forgotCodex.byExecutor.agy).toBeDefined();

    // Forget single workspace
    const forgotWs1 = forgetWorkspaceComposerMemory(prefs, "ws-1");
    expect(forgotWs1.byWorkspace["ws-1"]).toBeUndefined();
    expect(forgotWs1.byWorkspace["ws-2"]).toBeDefined();

    // Clear all learned memory preserves explicit defaultExecutor policy
    const cleared = clearComposerMemory(prefs);
    expect(cleared.defaultExecutor).toBe("agy");
    expect(cleared.lastExecutor).toBeNull();
    expect(cleared.byExecutor).toEqual({});
    expect(cleared.byModel).toEqual({});
    expect(cleared.byWorkspace).toEqual({});

    // Sanitizer handles malformed data safely
    const clean = sanitizeComposerMemoryPrefs({
      memoryMode: "invalid",
      rememberFromConversations: "nope",
      defaultExecutor: "remote~codex",
      lastExecutor: "  ",
      byExecutor: { "remote~agy": { model: "gemini-4-neon", effort: "xhigh", fast: 1, updatedAt: 50 }, bad: null },
      byModel: { "agy::gemini-4-neon": { effort: "xhigh", fast: true, updatedAt: 50 }, invalidKey: { effort: "low" } },
      orchByWorkspace: { "ws-1": { suite: "coding", profile: null, grantOverride: "bogus", updatedAt: 10 } },
    });
    expect(clean.memoryMode).toBe("workspace");
    expect(clean.rememberFromConversations).toBe(true);
    expect(clean.defaultExecutor).toBe("codex");
    expect(clean.lastExecutor).toBeNull();
    expect(clean.byExecutor.agy).toEqual({ model: "gemini-4-neon", effort: "xhigh", fast: true, updatedAt: 50 });
    expect(clean.byModel["agy::gemini-4-neon"]).toEqual({ effort: "xhigh", fast: true, updatedAt: 50 });
    expect(clean.orchByWorkspace["ws-1"]).toEqual({
      suite: "coding",
      profile: null,
      updatedAt: 10,
    });
  });
});
