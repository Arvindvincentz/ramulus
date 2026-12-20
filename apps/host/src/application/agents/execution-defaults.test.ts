import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Agent,
  type CapabilityRoutingRecommendResponse,
  type CapabilityRoutingSettings,
  DEFAULT_LIBRARY_SETTINGS,
  deviceProofPayload,
  type ExecutorInfo,
  type HostCapacitySnapshot,
  type ModelOption,
  type SuitePackage,
  type SuitePreview,
} from "@ramulus/core";
import { loadSkillDirectory, loadSuiteDirectory } from "@ramulus/profile";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import {
  recommendCapabilityRouting,
  resolveExecutionWithRouting,
  resolveInheritedExecution,
  resolveSuitePreview,
} from "./execution-defaults.ts";
import type { Executors } from "./executors.ts";

function fakeExecutors(
  modelsByExecutor: Record<string, ModelOption[]>,
  statuses: Record<string, ExecutorInfo["readiness"]["status"]> = {},
): Executors {
  const entries: ExecutorInfo[] = Object.keys(modelsByExecutor).map((id) => ({
    id,
    name: id === "codex" ? "Codex" : id === "claude" ? "Claude Code" : id === "gemini" ? "Gemini" : id,
    kind: id === "ramulus" ? "builtin" : "external",
    protocol: "Mock",
    readiness: {
      status: statuses[id] ?? "ready",
      version: "1.0.0",
      binary: `/usr/bin/${id}`,
      message: null,
      loginCommand: null,
      models: modelsByExecutor[id] ?? [],
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: true,
      cancel: true,
      steer: true,
      resume: true,
      fork: false,
      modelCatalog: true,
    },
  }));
  const map = new Map(entries.map((e) => [e.id, e]));
  return {
    info: (id: string) => map.get(id),
    list: () => entries,
  } as unknown as Executors;
}

const CODEX_MODELS: ModelOption[] = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    supportsFast: true,
    serviceTiers: ["standard", "priority"],
    isDefault: true,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6-Luna",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    supportsFast: false,
    isDefault: false,
  },
  {
    id: "gpt-6-pro",
    label: "GPT-6-Pro",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    supportsFast: true,
    isDefault: false,
  },
];

const CLAUDE_MODELS: ModelOption[] = [
  {
    id: "claude-opus-4-6",
    label: "Opus 4.6",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
    isDefault: true,
  },
  {
    id: "claude-sonnet-4-6",
    label: "Sonnet 4.6",
    efforts: ["low", "medium"],
    defaultEffort: "medium",
    isDefault: false,
  },
];

const GEMINI_MODELS: ModelOption[] = [
  {
    id: "gemini-3-pro",
    label: "Gemini 3 Pro",
    efforts: ["low", "high"],
    defaultEffort: "high",
    isDefault: true,
  },
];

const PARENT_AGENT: Agent = {
  id: "a-parent",
  workspaceId: "w-1",
  title: "Parent",
  executor: "codex",
  model: "gpt-6.2-sol",
  effort: "xhigh",
  fast: true,
  authBindingOverride: { kind: "host_credential", credentialId: "cred-1" },
  permissionMode: "full",
  parentId: null,
  forkOf: null,
  profile: "lead",
  suite: "research-council",
  coordinationId: null,
  assignmentId: null,
  state: "running",
  attention: null,
  unread: false,
  archived: false,
  pinned: false,
  nativeRef: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("resolveInheritedExecution", () => {
  const executors = fakeExecutors({ codex: CODEX_MODELS, claude: CLAUDE_MODELS });

  it("inherits executor, model, effort, fast, and local authBindingOverride when omitted", () => {
    const res = resolveInheritedExecution({
      parent: PARENT_AGENT,
      executors,
    });
    expect(res).toEqual({
      executor: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      serviceTier: null,
      fast: true,
      authBindingOverride: { kind: "host_credential", credentialId: "cred-1" },
    });
  });

  it("never forwards local authBindingOverride across remote Peer Hosts while preserving model/effort/fast", () => {
    const res = resolveInheritedExecution({
      parent: PARENT_AGENT,
      isRemote: true,
      executors,
    });
    expect(res).toEqual({
      executor: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      serviceTier: null,
      fast: true,
      authBindingOverride: undefined,
    });
  });

  it("resets model, effort, fast, and authBindingOverride when explicitly switching executors", () => {
    const res = resolveInheritedExecution({
      parent: PARENT_AGENT,
      requestedExecutor: "claude",
      executors,
    });
    expect(res).toEqual({
      executor: "claude",
      model: null,
      effort: null,
      serviceTier: null,
      fast: undefined,
      authBindingOverride: undefined,
    });
  });

  it("drops incompatible parent effort when switching to a different model on the same executor, but keeps compatible effort", () => {
    const luna = resolveInheritedExecution({
      parent: PARENT_AGENT,
      requestedModel: "gpt-6-luna",
      executors,
    });
    expect(luna.model).toBe("gpt-6-luna");
    expect(luna.effort).toBeNull();
    expect(luna.fast).toBeUndefined();
    expect(luna.authBindingOverride).toEqual(PARENT_AGENT.authBindingOverride);

    const pro = resolveInheritedExecution({
      parent: PARENT_AGENT,
      requestedModel: "gpt-6-pro",
      executors,
    });
    expect(pro.model).toBe("gpt-6-pro");
    expect(pro.effort).toBe("xhigh");
  });

  it("prefers explicit request > profile override > parent inheritance", () => {
    const fromProfile = resolveInheritedExecution({
      parent: PARENT_AGENT,
      profile: { model: "gpt-6-pro", effort: "medium" },
      executors,
    });
    expect(fromProfile.model).toBe("gpt-6-pro");
    expect(fromProfile.effort).toBe("medium");

    const fromExplicit = resolveInheritedExecution({
      parent: PARENT_AGENT,
      profile: { model: "gpt-6-pro", effort: "medium" },
      requestedModel: "gpt-6-luna",
      requestedEffort: "low",
      requestedFast: false,
      executors,
    });
    expect(fromExplicit.model).toBe("gpt-6-luna");
    expect(fromExplicit.effort).toBe("low");
    expect(fromExplicit.fast).toBe(false);
  });

  it("throws invalid when neither requestedExecutor nor parent nor fallbackExecutor is provided", () => {
    expect(() => resolveInheritedExecution({ parent: null, executors })).toThrow(/Provide executor/);
  });

  it("canonicalizes requested model aliases against local executor catalogs (skipping remote peers)", () => {
    const aliasExecutors = fakeExecutors({
      pi: [
        {
          id: "magpie/codex/gpt-6.1-terra",
          label: "Terra",
          efforts: ["low", "high"],
          defaultEffort: "low",
          isDefault: true,
        },
      ],
      codex: [{ id: "gpt-6.1-terra", label: "Terra", efforts: ["low", "high"], defaultEffort: "low", isDefault: true }],
      codebuddy: [
        {
          id: "custom-local:codex/gpt-6.1-terra",
          label: "Terra",
          efforts: ["low"],
          defaultEffort: "low",
          isDefault: true,
        },
      ],
    });
    expect(
      resolveExecutionWithRouting({
        requestedExecutor: "pi",
        requestedModel: "codex/gpt-6.1-terra",
        requestedEffort: "low",
        executors: aliasExecutors,
      }).model,
    ).toBe("magpie/codex/gpt-6.1-terra");
    expect(
      resolveExecutionWithRouting({
        requestedExecutor: "codex",
        requestedModel: "codex/gpt-6.1-terra",
        requestedEffort: "low",
        executors: aliasExecutors,
      }).model,
    ).toBe("gpt-6.1-terra");
    expect(
      resolveExecutionWithRouting({
        requestedExecutor: "codebuddy",
        requestedModel: "codex/gpt-6.1-terra",
        requestedEffort: "low",
        executors: aliasExecutors,
      }).model,
    ).toBe("custom-local:codex/gpt-6.1-terra");
    expect(
      resolveExecutionWithRouting({
        requestedExecutor: "pi",
        requestedModel: "codex/gpt-6.1-terra",
        isRemote: true,
        executors: aliasExecutors,
      }).model,
    ).toBe("codex/gpt-6.1-terra");
  });
});

describe("resolveExecutionWithRouting (6-level capability routing)", () => {
  const executors = fakeExecutors({
    codex: CODEX_MODELS,
    claude: CLAUDE_MODELS,
    gemini: GEMINI_MODELS,
  });

  const baseRouting: CapabilityRoutingSettings = {
    enabled: true,
    preferHeterogeneousReview: true,
    slots: {
      critic: { executor: "gemini", model: "gemini-3-pro", effort: "high", fallback: "inherit" },
      scout: { executor: "claude", model: null, effort: null, fallback: "inherit" },
    },
    suiteOverrides: {
      coding: {
        reviewer: { executor: "claude", model: "claude-sonnet-4-6", effort: "medium", fallback: "inherit" },
      },
    },
  };

  it("enforces exact 6-level precedence: explicit > suite-override > profile > capability-slot > heterogeneous > inherited", () => {
    // 1. explicit beats all
    const l1 = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      requestedExecutor: "codex",
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic", executor: "gemini" },
      capabilityRouting: baseRouting,
      executors,
    });
    expect(l1.executor).toBe("codex");
    expect(l1.routingSource).toBe("explicit");

    // 2. suite-override beats profile, capability-slot, heterogeneous
    const l2 = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic", executor: "gemini" },
      capabilityRouting: baseRouting,
      executors,
    });
    expect(l2.executor).toBe("claude");
    expect(l2.model).toBe("claude-sonnet-4-6");
    expect(l2.effort).toBe("medium");
    expect(l2.routingSource).toBe("suite-override");

    // 3. profile.executor beats capability-slot
    const l3 = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "bug-hunt",
      profile: { name: "custom-scout", archetype: "scout", executor: "codex" },
      capabilityRouting: baseRouting,
      executors,
    });
    expect(l3.executor).toBe("codex");
    expect(l3.routingSource).toBe("profile");

    // 4. capability-slot beats heterogeneous-review and inherited
    const l4 = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "bug-hunt",
      profile: { name: "code-scout", archetype: "scout" },
      capabilityRouting: baseRouting,
      executors,
    });
    expect(l4.executor).toBe("claude");
    expect(l4.routingSource).toBe("capability-slot");

    // 5. heterogeneous-review beats inherited when no slot/override/profile pin exists
    const upstream = new Map<string, Set<string>>([["worker", new Set(["codex"])]]);
    const l5 = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic", preferHeterogeneousFrom: ["worker"] },
      upstreamExecutorsByProfile: upstream,
      capabilityRouting: { enabled: true, preferHeterogeneousReview: true, slots: {}, suiteOverrides: {} },
      executors,
    });
    expect(l5.executor).toBe("claude");
    expect(l5.routingSource).toBe("heterogeneous-review");
    expect(l5.heterogeneousWith).toBe("worker");

    // 6. inherited fallback
    const l6 = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "worker", archetype: "builder" },
      capabilityRouting: { enabled: true, preferHeterogeneousReview: true, slots: {}, suiteOverrides: {} },
      executors,
    });
    expect(l6.executor).toBe("codex");
    expect(l6.model).toBe("gpt-6.2-sol");
    expect(l6.effort).toBe("xhigh");
    expect(l6.routingSource).toBe("inherited");
  });

  it("supports model/effort-only suite overrides when override.executor is null", () => {
    const routing: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {},
      suiteOverrides: {
        coding: {
          worker: { executor: null, model: "gpt-6-luna", effort: "low", fallback: "inherit" },
        },
      },
    };
    const res = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "worker", archetype: "builder" },
      capabilityRouting: routing,
      executors,
    });
    expect(res.executor).toBe("codex");
    expect(res.model).toBe("gpt-6-luna");
    expect(res.effort).toBe("low");
    expect(res.routingSource).toBe("suite-override");
    expect(res.routingReason).toContain("Suite override model/effort");
  });

  it("never leaks model/effort-only suite overrides across incompatible executors", () => {
    const routing: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        critic: { executor: "gemini", model: null, effort: null, fallback: "inherit" },
      },
      suiteOverrides: {
        coding: {
          reviewer: { executor: null, model: "claude-sonnet-4-6", effort: "medium", fallback: "inherit" },
        },
      },
    };
    const res = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic" },
      capabilityRouting: routing,
      executors,
    });
    expect(res.executor).toBe("gemini");
    expect(res.routingSource).toBe("capability-slot");
    expect(res.model).toBeNull();
    expect(res.effort).toBeNull();

    // Even at Level 6 (inherited gemini), incompatible model/effort override is discarded and does not mark suite-override.
    const geminiParent: Agent = { ...PARENT_AGENT, executor: "gemini", model: "gemini-3-pro", effort: "high" };
    const inheritedGemini = resolveExecutionWithRouting({
      parent: geminiParent,
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic" },
      capabilityRouting: { ...routing, slots: {} },
      executors,
    });
    expect(inheritedGemini.executor).toBe("gemini");
    expect(inheritedGemini.routingSource).toBe("inherited");
    expect(inheritedGemini.model).toBe("gemini-3-pro");
    expect(inheritedGemini.effort).toBe("high");

    // Compatible overrideModel overridden by explicitModel drops incompatible overrideEffort (matching resolveInheritedEffort).
    const sameExecIncompatibleEffort = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      requestedExecutor: "codex",
      requestedModel: "gpt-6-luna",
      suiteName: "coding",
      profile: { name: "worker", archetype: "builder" },
      capabilityRouting: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {},
        suiteOverrides: {
          coding: {
            worker: { executor: null, model: "gpt-6.2-sol", effort: "xhigh", fallback: "inherit" },
          },
        },
      },
      executors,
    });
    expect(sameExecIncompatibleEffort.executor).toBe("codex");
    expect(sameExecIncompatibleEffort.model).toBe("gpt-6-luna");
    expect(sameExecIncompatibleEffort.effort).toBeNull();
  });

  it("consults ComposerMemory on cross-executor switches in workspace -> executorDefaults -> byExecutor order with catalog validation", () => {
    const memory = {
      memoryMode: "workspace" as const,
      byWorkspace: {
        "w-1": { byExecutor: { claude: { model: "claude-sonnet-4-6", effort: "medium" } } },
        "w-stale": { byExecutor: { claude: { model: "non-existent-model", effort: "xhigh" } } },
      },
      executorDefaults: {
        claude: { model: "claude-opus-4-6", effort: "high" },
      },
      byExecutor: {
        claude: { model: "claude-sonnet-4-6", effort: "low" },
        gemini: { model: "gemini-3-pro", effort: "xhigh" }, // xhigh not supported on gemini-3-pro
      },
    };

    // Workspace-scoped override wins
    const wsHit = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      requestedExecutor: "claude",
      workspaceId: "w-1",
      composerMemory: memory,
      executors,
    });
    expect(wsHit.model).toBe("claude-sonnet-4-6");
    expect(wsHit.effort).toBe("medium");

    // Stale workspace model skips to executorDefaults
    const staleWs = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      requestedExecutor: "claude",
      workspaceId: "w-stale",
      composerMemory: memory,
      executors,
    });
    expect(staleWs.model).toBe("claude-opus-4-6");
    expect(staleWs.effort).toBe("high");

    // Incompatible effort in memory is stripped cleanly while valid model stays
    const badEffort = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      requestedExecutor: "gemini",
      workspaceId: "w-1",
      composerMemory: memory,
      executors,
    });
    expect(badEffort.model).toBe("gemini-3-pro");
    expect(badEffort.effort).toBeNull();

    // No memory for target executor -> null/null (never leaks parent's gpt-6.2-sol/xhigh)
    const cleanSwitch = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      requestedExecutor: "claude",
      workspaceId: "w-1",
      composerMemory: {},
      executors,
    });
    expect(cleanSwitch.model).toBeNull();
    expect(cleanSwitch.effort).toBeNull();
  });

  it("validates remembered service tiers against the selected model catalog", () => {
    const parent = { ...PARENT_AGENT, executor: "claude" as const, model: "claude-opus-4-6", effort: "high" };
    const valid = resolveExecutionWithRouting({
      parent,
      requestedExecutor: "codex",
      composerMemory: {
        memoryMode: "global",
        byExecutor: { codex: { model: "gpt-6.2-sol", effort: "high", serviceTier: "PRIORITY" } },
      },
      executors,
    });
    expect(valid.serviceTier).toBe("priority");

    const invalid = resolveExecutionWithRouting({
      parent,
      requestedExecutor: "codex",
      composerMemory: {
        memoryMode: "global",
        byExecutor: { codex: { model: "gpt-6.2-sol", effort: "high", serviceTier: "turbo" } },
      },
      executors,
    });
    expect(invalid.serviceTier).toBeNull();
  });

  it("handles readiness degradation with 'inherit' vs 'any-ready' and concise degradedReason", () => {
    const degradedExecs = fakeExecutors(
      { codex: CODEX_MODELS, claude: CLAUDE_MODELS, gemini: GEMINI_MODELS },
      { gemini: "needs-login", claude: "ready", codex: "ready" },
    );

    const routingInherit: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        critic: { executor: "gemini", model: "gemini-3-pro", effort: "high", fallback: "inherit" },
      },
      suiteOverrides: {},
    };
    const resInherit = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic", preferHeterogeneousFrom: ["worker"] },
      upstreamExecutorsByProfile: new Map([["worker", new Set(["codex"])]]),
      capabilityRouting: routingInherit,
      executors: degradedExecs,
    });
    expect(resInherit.executor).toBe("claude");
    expect(resInherit.routingSource).toBe("degraded-fallback");
    expect(resInherit.degradedReason).toBe("Gemini needs sign-in");
    expect(resInherit.heterogeneousWith).toBe("worker");

    const routingAnyReady: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: false,
      slots: {
        scout: { executor: "gemini", model: "gemini-3-pro", effort: "high", fallback: "any-ready" },
      },
      suiteOverrides: {},
    };
    const resAny = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "researcher", archetype: "scout" },
      capabilityRouting: routingAnyReady,
      executors: degradedExecs,
    });
    // First ready in EXECUTOR_DISPLAY_ORDER is codex; slot model/effort must be cleared
    expect(resAny.executor).toBe("codex");
    expect(resAny.model).toBe("gpt-6.2-sol"); // sameExecutor as PARENT_AGENT -> inherited cleanly
    expect(resAny.routingSource).toBe("degraded-fallback");
    expect(resAny.degradedReason).toBe("Gemini needs sign-in");
  });

  it("avoids ALL executors in multi-instance ReadonlySet (e.g., two contenders) and supports implicit critic vs builder", () => {
    const upstream = new Map<string, Set<string>>([["contender", new Set(["codex", "claude"])]]);
    const multiNode = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "dual-solution-bakeoff",
      profile: { name: "bench-judge", archetype: "critic", preferHeterogeneousFrom: ["contender"] },
      upstreamExecutorsByProfile: upstream,
      capabilityRouting: { enabled: true, preferHeterogeneousReview: true, slots: {}, suiteOverrides: {} },
      executors,
    });
    expect(multiNode.executor).toBe("gemini");
    expect(multiNode.routingSource).toBe("heterogeneous-review");
    expect(multiNode.heterogeneousWith).toBe("contender");

    // Implicit critic vs upstream builder when preferHeterogeneousFrom is omitted
    const implicitUpstream = new Map<string, Set<string>>([["surgeon", new Set(["codex"])]]);
    const implicitArch = new Map<string, "builder">([["surgeon", "builder"]]);
    const implicitCritic = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "bug-hunt",
      profile: { name: "regression-verifier", archetype: "critic" },
      upstreamExecutorsByProfile: implicitUpstream,
      upstreamArchetypesByProfile: implicitArch,
      capabilityRouting: { enabled: true, preferHeterogeneousReview: true, slots: {}, suiteOverrides: {} },
      executors,
    });
    expect(implicitCritic.executor).toBe("claude");
    expect(implicitCritic.heterogeneousWith).toBe("surgeon");
  });

  it("checks remote peerCapacity when isRemote is true and allows candidate when peerCapacity is uncached", () => {
    const peerCapacity: HostCapacitySnapshot = {
      hostId: "peer-1",
      observedAt: 1,
      slots: { hostUsed: 0, hostLimit: null, queueUsed: 0, queueLimit: null },
      executors: [
        { id: "codex", status: "needs-login", used: 0, limit: null, modelsCount: 0 },
        { id: "claude", status: "ready", used: 0, limit: null, modelsCount: 1 },
      ],
      platform: { os: "linux", arch: "arm64", tags: [] },
    };

    // Slot points to codex which is needs-login on peer -> falls back to claude on peer
    const res = resolveExecutionWithRouting({
      parent: { ...PARENT_AGENT, executor: "claude", model: "claude-opus-4-6", effort: "high" },
      suiteName: "coding",
      profile: { name: "worker", archetype: "builder" },
      capabilityRouting: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: { builder: { executor: "codex", model: null, effort: null, fallback: "inherit" } },
        suiteOverrides: {},
      },
      isRemote: true,
      peerCapacity,
      executors,
    });
    expect(res.executor).toBe("claude");
    expect(res.routingSource).toBe("degraded-fallback");
    expect(res.degradedReason).toBe("Codex needs sign-in");
    expect(res.authBindingOverride).toBeUndefined();

    // Uncached peerCapacity allows slot executor without false degradation
    const uncached = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "worker", archetype: "builder" },
      capabilityRouting: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: { builder: { executor: "codex", model: null, effort: null, fallback: "inherit" } },
        suiteOverrides: {},
      },
      isRemote: true,
      peerCapacity: null,
      executors,
    });
    expect(uncached.executor).toBe("codex");
    expect(uncached.routingSource).toBe("capability-slot");
    expect(uncached.degradedReason).toBeNull();
  });

  it("preserves single-agent configuration and supports allowUnresolved when zero executors are ready", () => {
    const singleExec = fakeExecutors({ codex: CODEX_MODELS });
    const single = resolveExecutionWithRouting({
      parent: PARENT_AGENT,
      suiteName: "coding",
      profile: { name: "reviewer", archetype: "critic", preferHeterogeneousFrom: ["worker"] },
      upstreamExecutorsByProfile: new Map([["worker", new Set(["codex"])]]),
      capabilityRouting: { enabled: true, preferHeterogeneousReview: true, slots: {}, suiteOverrides: {} },
      executors: singleExec,
    });
    expect(single.executor).toBe("codex");
    expect(single.model).toBe("gpt-6.2-sol");
    expect(single.effort).toBe("xhigh");
    expect(single.fast).toBe(true);
    expect(single.authBindingOverride).toEqual(PARENT_AGENT.authBindingOverride);
    expect(single.routingSource).toBe("inherited");

    const zeroExecs = fakeExecutors({ codex: CODEX_MODELS }, { codex: "not-installed" });
    const unresolved = resolveExecutionWithRouting({
      parent: null,
      fallbackExecutor: null,
      allowUnresolved: true,
      executors: zeroExecs,
    });
    expect(unresolved.executor).toBeNull();
    expect(unresolved.routingSource).toBe("degraded-fallback");
    expect(unresolved.degradedReason).toBe("No ready executor available");
  });
});

describe("resolveSuitePreview & recommendCapabilityRouting", () => {
  const sampleSuite: SuitePackage = {
    kind: "suite",
    name: "coding",
    source: "builtin",
    version: "1.0.0",
    digest: `sha256:${"a".repeat(64)}`,
    description: "Coding suite",
    category: "delivery",
    entryMarkdown: "# Coding",
    sharedSkills: [],
    references: {},
    templates: {},
    readOnly: true,
    orchestration: {
      schemaVersion: 1,
      mode: "worktree-fanout",
      entryProfile: "coordinator",
      worktreePolicy: "parallel-writes-require-worktree",
      delegationRules: [
        {
          fromProfile: "coordinator",
          toProfiles: ["worker", "reviewer"],
          allowedScopes: ["same-workspace", "sibling-worktree"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
      ],
      acceptanceGates: [],
    },
    profiles: [
      {
        kind: "profile",
        name: "coordinator",
        source: "suite",
        version: "1.0.0",
        digest: `sha256:${"b".repeat(64)}`,
        description: "Coordinator",
        category: "delivery",
        entryMarkdown: "# Coord",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "workspace",
        archetype: "planner",
        nativeSubagentEligible: true,
        readOnly: true,
      },
      {
        kind: "profile",
        name: "worker",
        source: "suite",
        version: "1.0.0",
        digest: `sha256:${"c".repeat(64)}`,
        description: "Worker",
        category: "delivery",
        entryMarkdown: "# Worker",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "workspace",
        archetype: "builder",
        nativeSubagentEligible: true,
        readOnly: true,
      },
      {
        kind: "profile",
        name: "reviewer",
        source: "suite",
        version: "1.0.0",
        digest: `sha256:${"d".repeat(64)}`,
        description: "Reviewer",
        category: "delivery",
        entryMarkdown: "# Reviewer",
        references: {},
        bundledSkills: [],
        bundledMcp: [],
        optionalLibrarySkills: [],
        optionalLibraryMcp: [],
        access: "read-only",
        archetype: "critic",
        preferHeterogeneousFrom: ["worker"],
        nativeSubagentEligible: true,
        readOnly: true,
      },
    ],
  };

  it("computes progressive heterogeneous SuitePreview and gracefully reports unready state when zero executors are ready", () => {
    const executors = fakeExecutors({ codex: CODEX_MODELS, claude: CLAUDE_MODELS });
    const preview = resolveSuitePreview({
      suite: sampleSuite,
      getProfile: (n) => sampleSuite.profiles.find((p) => p.name === n) ?? null,
      executors,
      parentExecutor: "codex",
      capabilityRouting: { enabled: true, preferHeterogeneousReview: true, slots: {}, suiteOverrides: {} },
    });
    expect(preview.readyExecutorCount).toBe(2);
    expect(preview.roles.map((r) => [r.role, r.resolvedExecutor, r.routingSource])).toEqual([
      ["coordinator", "codex", "inherited"],
      ["worker", "codex", "inherited"],
      ["reviewer", "claude", "heterogeneous-review"],
    ]);
    expect(preview.roles[2]?.heterogeneousWith).toBe("worker");

    const zeroExecs = fakeExecutors({ codex: CODEX_MODELS }, { codex: "not-installed" });
    const zeroPreview = resolveSuitePreview({
      suite: sampleSuite,
      getProfile: (n) => sampleSuite.profiles.find((p) => p.name === n) ?? null,
      executors: zeroExecs,
    });
    expect(zeroPreview.readyExecutorCount).toBe(0);
    expect(zeroPreview.roles.every((r) => r.resolvedExecutor === null && r.ready === false)).toBe(true);
  });

  it("recommends critic !== builder, keeps model/effort null, and preserves existing manual slots unless overwriteExisting is true", () => {
    const executors = fakeExecutors({ codex: CODEX_MODELS, claude: CLAUDE_MODELS, gemini: GEMINI_MODELS });
    const current: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        builder: { executor: "claude", model: "claude-opus-4-6", effort: "high", fallback: "any-ready" },
      },
      suiteOverrides: {},
    };

    const preserved = recommendCapabilityRouting({ executors, current, overwriteExisting: false });
    expect(preserved.readyExecutors).toEqual(["codex", "claude", "gemini"]);
    expect(preserved.recommended.slots.builder).toEqual(current.slots.builder);
    expect(preserved.recommended.slots.critic?.executor).not.toBe("claude");
    expect(preserved.recommended.slots.critic?.model).toBeNull();
    expect(preserved.recommended.slots.critic?.effort).toBeNull();
    expect(preserved.recommended.slots.critic?.fallback).toBe("inherit");

    const overwritten = recommendCapabilityRouting({ executors, current, overwriteExisting: true });
    expect(overwritten.recommended.slots.builder).toEqual({
      executor: "codex",
      model: null,
      effort: null,
      fallback: "inherit",
    });
    expect(overwritten.recommended.slots.critic?.executor).toBe("claude");
  });
});

describe("Host routing HTTP routes, DAG batch ordering, capability merge, and package import", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function must<T>(value: T | null | undefined, label: string): T {
    if (value === null || value === undefined) {
      throw new Error(`Expected ${label} to be defined`);
    }
    return value;
  }

  async function setupMultiExecutorHost(executorIds: string[] = ["codex", "claude", "gemini"]) {
    const root = mkdtempSync(join(tmpdir(), "ramulus-routing-int-"));
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const personalDir = join(root, "personal");
    mkdirSync(home, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });

    const adapters = executorIds.map((id) => createControlledAdapter(id));
    const host = createHost(
      { host: "127.0.0.1", port: 0, hostName: "routing-test", dataDir, home, personalDir, webDist: null },
      { adapters, probeOnStart: false, routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }] },
    );
    await host.executors.refresh();
    const app = createApp(host);
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const workspace = must(host.snapshot().workspaces[0], "default workspace");
    const req = (path: string, init: RequestInit = {}) =>
      app.fetch(new Request(`http://127.0.0.1:4317${path}`, init), {
        incoming: { socket: { remoteAddress: "127.0.0.1" } },
      });
    return { root, host, app, workspace, adapters, req };
  }

  it("serves GET /api/suites/:name/preview (200/403/404/zero-ready) and POST /api/library/routing/recommend (read-only)", async () => {
    const { host, workspace, req } = await setupMultiExecutorHost(["codex", "claude"]);
    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };

    // 404 on unknown suite
    const missing = await req("/api/suites/nonexistent-suite/preview", { headers: opHeaders });
    expect(missing.status).toBe(404);

    // 200 on parallel-fanout suite with progressive heterogeneous preview
    const ok = await req(
      `/api/suites/parallel-fanout/preview?workspaceId=${encodeURIComponent(workspace.id)}&parentExecutor=codex`,
      {
        headers: opHeaders,
      },
    );
    expect(ok.status).toBe(200);
    const preview = (await ok.json()) as SuitePreview;
    expect(preview.suite).toBe("parallel-fanout");
    expect(preview.readyExecutorCount).toBe(2);
    const builderRole = preview.roles.find((r) => r.role === "builder");
    const reviewerRole = preview.roles.find((r) => r.role === "reviewer");
    expect(builderRole?.resolvedExecutor).toBe("codex");
    expect(reviewerRole?.resolvedExecutor).toBe("claude");
    expect(reviewerRole?.routingSource).toBe("heterogeneous-review");
    expect(reviewerRole?.heterogeneousWith).toBe("builder");

    // 403 when scoped DeviceGrant lacks access to requested workspaceId
    const otherDir = mkdtempSync(join(tmpdir(), "ramulus-other-ws-"));
    cleanups.push(() => rmSync(otherDir, { recursive: true, force: true }));
    const ws2Res = await executeCommand(host, {
      type: "workspace.add",
      commandId: "cmd-add-ws2-routing",
      projectId: null,
      path: otherDir,
      name: "other-ws",
    });
    const ws2Id = must(ws2Res.result?.workspaceId, "ws2 workspaceId");

    const invite = must(
      host.devices.issue({
        scope: "selected_workspaces",
        capabilities: ["read"],
        workspaceIds: [workspace.id],
        relay: false,
      }),
      "device invite",
    );
    const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
    const redeemInput = {
      id: invite.id,
      code: invite.code,
      name: "Scoped",
      deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
    };
    const proof = Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, redeemInput)),
    ).toString("base64url");
    host.devices.redeem({ ...redeemInput, proof }, false);
    const deviceHeaders = {
      authorization: `Ramulus-Device ${redeemInput.deviceToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
    };
    const forbiddenPreview = await req(`/api/suites/parallel-fanout/preview?workspaceId=${encodeURIComponent(ws2Id)}`, {
      headers: deviceHeaders,
    });
    expect(forbiddenPreview.status).toBe(403);

    // POST /api/library/routing/recommend is read-only and preserves manual slots unless overwriteExisting is true
    const beforeSettings = host.repo.librarySettings();
    const recRes = await req("/api/library/routing/recommend", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({}),
    });
    expect(recRes.status).toBe(200);
    const rec = (await recRes.json()) as CapabilityRoutingRecommendResponse;
    expect(rec.readyExecutors).toEqual(["codex", "claude"]);
    expect(rec.recommended.slots.builder?.executor).toBe("codex");
    expect(rec.recommended.slots.critic?.executor).toBe("claude");
    expect(rec.recommended.slots.builder?.model).toBeNull();
    expect(rec.recommended.slots.critic?.effort).toBeNull();
    // SQLite untouched
    expect(host.repo.librarySettings()).toEqual(beforeSettings);

    // Zero ready executors returns HTTP 200 with ready: false
    const zeroSetup = await setupMultiExecutorHost([]);
    const zeroRes = await zeroSetup.req("/api/suites/parallel-fanout/preview", {
      headers: { Authorization: `Bearer ${zeroSetup.host.token}` },
    });
    expect(zeroRes.status).toBe(200);
    const zeroPreview = (await zeroRes.json()) as SuitePreview;
    expect(zeroPreview.readyExecutorCount).toBe(0);
    expect(zeroPreview.roles.every((r) => r.resolvedExecutor === null && r.ready === false)).toBe(true);
  });

  it("blocks Ramulus-Agent from recommend & library.settings.update (403), merges preset+profile caps, and routes reverse-ordered DAGs", async () => {
    const { host, workspace, req } = await setupMultiExecutorHost(["codex", "claude", "gemini"]);
    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };

    // Create a coordinator agent in coding suite (uses coordinator preset + computer.* profile capabilities)
    const createRes = await executeCommand(host, {
      type: "agent.create",
      commandId: "cmd-create-coord-routing",
      workspaceId: workspace.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate bakeoff",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    expect(createRes.status).toBe("accepted");
    const coordId = must(createRes.result?.agentId, "coordinator agentId");
    const coordPrincipal = must(host.agentAccess.principalForAgent(coordId), "coordinator principal");
    expect(host.agentAccess.canMutateWorkspace(coordPrincipal)).toBe(true);
    expect(host.agentAccess.canObserveComputer(coordPrincipal)).toBe(true);

    // Agent token is blocked from POST /api/library/routing/recommend and library.settings.update
    const agentToken = must(host.agentAccess.issueSessionToken(coordId), "agent session token");
    const agentHeaders = { Authorization: `Ramulus-Agent ${agentToken}`, "Content-Type": "application/json" };
    expect(
      (await req("/api/library/routing/recommend", { method: "POST", headers: agentHeaders, body: "{}" })).status,
    ).toBe(403);
    expect(
      (
        await req("/api/commands", {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({
            type: "library.settings.update",
            commandId: "cmd-agent-routing-forbidden",
            settings: DEFAULT_LIBRARY_SETTINGS,
          }),
        })
      ).status,
    ).toBe(403);

    // Operator updates capabilityRouting via library.settings.update
    const updateSettings = await executeCommand(host, {
      type: "library.settings.update",
      commandId: "cmd-op-update-routing",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        capabilityRouting: {
          enabled: true,
          preferHeterogeneousReview: true,
          slots: { scout: { executor: "gemini", model: null, effort: null, fallback: "inherit" } },
          suiteOverrides: {},
        },
      },
    });
    expect(updateSettings.status).toBe("accepted");
    expect(host.repo.librarySettings().capabilityRouting.slots.scout?.executor).toBe("gemini");

    // Reverse-ordered DAG: reviewer listed BEFORE builder still sees builder's executor via topological sort!
    const dagRes = await executeCommand(host, {
      type: "assignment.apply",
      commandId: "cmd-dag-topo-routing",
      fromAgentId: coordId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "rev",
          title: "Review changes",
          targetWorkspaceId: workspace.id,
          profile: "reviewer",
          permissionMode: "auto",
          dependsOnKeys: ["work"],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: {
            objective: "Review",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
        },
        {
          key: "work",
          title: "Implement feature",
          targetWorkspaceId: workspace.id,
          profile: "builder",
          permissionMode: "auto",
          dependsOnKeys: ["explore"],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: {
            objective: "Build",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
        },
        {
          key: "explore",
          title: "Explore repo",
          targetWorkspaceId: workspace.id,
          profile: "researcher",
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: {
            objective: "Scout",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    // Original node order preserved in assignmentIds: [rev, work, explore]
    const [revId, workId, exploreId] = must(dagRes.result?.assignmentIds, "DAG assignmentIds").split(",") as [
      string,
      string,
      string,
    ];
    const exploreAsgn = must(host.repo.assignment(exploreId), "explore assignment");
    const workAsgn = must(host.repo.assignment(workId), "work assignment");
    const revAsgn = must(host.repo.assignment(revId), "rev assignment");

    expect(exploreAsgn.executor).toBe("gemini");
    expect(exploreAsgn.routingSource).toBe("capability-slot");
    expect(exploreAsgn.archetype).toBe("scout");

    expect(workAsgn.executor).toBe("codex");
    expect(workAsgn.routingSource).toBe("inherited");
    expect(workAsgn.archetype).toBe("builder");

    expect(revAsgn.executor).toBe("claude");
    expect(revAsgn.routingSource).toBe("heterogeneous-review");
    expect(revAsgn.heterogeneousWith).toBe("builder");
    expect(revAsgn.archetype).toBe("critic");

    // Verify routing metadata persisted onto delegation item and GraphDag node summary
    const revDelegItem = host.repo.delegationItem(coordId, revId);
    expect(revDelegItem?.routingSource).toBe("heterogeneous-review");
    expect(revDelegItem?.heterogeneousWith).toBe("builder");
    expect(revDelegItem?.archetype).toBe("critic");

    const dag = host.orchestration.graphDag(must(dagRes.result?.coordinationId, "DAG coordinationId"));
    const revNode = dag.nodes.find((n) => n.assignmentId === revId);
    expect(revNode?.routingSource).toBe("heterogeneous-review");
    expect(revNode?.heterogeneousWith).toBe("builder");
    expect(revNode?.archetype).toBe("critic");
    expect(opHeaders).toBeTruthy();
  });

  it("persists Profile & Suite routing metadata across exportLibraryPackage -> importLibraryPackage round-trip", async () => {
    const { root, host } = await setupMultiExecutorHost(["codex"]);
    const exportDir = join(root, "exports");
    mkdirSync(exportDir, { recursive: true });

    const profRes = await executeCommand(host, {
      type: "library.add",
      commandId: "cmd-add-routing-prof",
      resource: {
        kind: "profile",
        name: "qa-verifier",
        description: "QA verifier role",
        text: "# QA Verifier\nCheck rendered output.",
        archetype: "critic",
        executor: "codex",
        preferHeterogeneousFrom: ["ui-builder"],
        requiredHostTags: ["computer:ready"],
        access: "read-only",
      },
    });
    expect(profRes.status).toBe("accepted");
    const profEntryId = must(profRes.result?.entryId, "profile entryId");
    const profExport = host.skillsSource.exportLibraryPackage(profEntryId, join(exportDir, "prof"));
    expect(existsSync(join(profExport.path, "PROFILE.md"))).toBe(true);
    await executeCommand(host, {
      type: "library.remove",
      commandId: "cmd-rm-routing-prof",
      entryId: profEntryId,
      revision: 1,
    });
    const profImport = host.skillsSource.importLibraryPackage(profExport.path);
    const importedProfEntry = must(host.repo.libraryEntry(profImport.entryId), "imported profile entry");
    expect(importedProfEntry.resource.kind).toBe("profile");
    if (importedProfEntry.resource.kind === "profile") {
      expect(importedProfEntry.resource.archetype).toBe("critic");
      expect(importedProfEntry.resource.executor).toBe("codex");
      expect(importedProfEntry.resource.preferHeterogeneousFrom).toEqual(["ui-builder"]);
      expect(importedProfEntry.resource.requiredHostTags).toEqual(["computer:ready"]);
    }

    const suiteDir = join(root, "custom-suite-pkg");
    mkdirSync(join(suiteDir, "profiles", "lead"), { recursive: true });
    writeFileSync(
      join(suiteDir, "SUITE.md"),
      [
        "---",
        "name: custom-qa-suite",
        "description: Custom QA suite",
        "category: quality",
        "whenToUse: Use for visual QA",
        "starters:",
        "  - label: Run QA",
        "    prompt: Check desktop and mobile layout.",
        "---",
        "",
        "# Custom QA Suite",
        "",
        "Coordinate visual verification.",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(suiteDir, "orchestration.yaml"),
      [
        "schemaVersion: 1",
        "mode: hub-spoke",
        "entryProfile: lead",
        "worktreePolicy: optional",
        "delegationRules: []",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(suiteDir, "profiles", "lead", "PROFILE.md"),
      [
        "---",
        "name: lead",
        "description: Lead role",
        "grantPreset: coordinator",
        "archetype: planner",
        "requiredHostTags:",
        "  - computer:ready",
        "---",
        "",
        "# Lead",
        "",
        "Lead the QA pass.",
        "",
      ].join("\n"),
      "utf8",
    );
    const suiteImport = host.skillsSource.importLibraryPackage(suiteDir);
    const importedSuiteEntry = must(host.repo.libraryEntry(suiteImport.entryId), "imported suite entry");
    expect(importedSuiteEntry.resource.kind).toBe("suite");
    if (importedSuiteEntry.resource.kind === "suite") {
      expect(importedSuiteEntry.resource.category).toBe("quality");
      expect(importedSuiteEntry.resource.whenToUse).toBe("Use for visual QA");
      expect(importedSuiteEntry.resource.starters).toEqual([
        { label: "Run QA", prompt: "Check desktop and mobile layout." },
      ]);
      expect(importedSuiteEntry.resource.profiles[0]?.archetype).toBe("planner");
      expect(importedSuiteEntry.resource.profiles[0]?.requiredHostTags).toEqual(["computer:ready"]);
    }
  });

  it("preserves exact SHA-256 digests across importLibraryPackage -> exportLibraryPackage for parallel-fanout, cross-host, and ramulus-worktree, and supports multi-source package probe/install + bundled export", async () => {
    const { root, host } = await setupMultiExecutorHost(["codex"]);
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

    for (const suiteName of ["parallel-fanout", "cross-host"] as const) {
      const srcDir = join(repoRoot, "builtins", "suites", suiteName);
      const original = must(loadSuiteDirectory(srcDir, "library").pkg, `${suiteName} pkg`);
      const imported = host.skillsSource.importLibraryPackage(srcDir);
      const exportDir = join(root, `export-${suiteName}`);
      const exported = host.skillsSource.exportLibraryPackage(imported.entryId, exportDir);
      expect(exported.digest).toBe(original.digest);
      const reimported = must(loadSuiteDirectory(exportDir, "library").pkg, `${suiteName} reimported`);
      expect(reimported.digest).toBe(original.digest);
    }

    // Bundled catalog export embeds referenced standalone Profiles for zero-dependency sharing.
    const bundledDir = join(root, "export-bundled-pipeline");
    host.skillsSource.exportCatalogPackage({
      kind: "suite",
      name: "pipeline",
      outDir: bundledDir,
      bundleDependencies: true,
      catalog: host.libraryCatalog,
    });
    const bundledLoaded = must(
      loadSuiteDirectory(bundledDir, "library", { knownProfileNames: new Set() }).pkg,
      "bundled pipeline",
    );
    expect(bundledLoaded.profiles.map((p) => p.name)).toEqual(
      expect.arrayContaining(["coordinator", "researcher", "builder", "reviewer"]),
    );
    expect(bundledLoaded.requiresProfiles ?? []).toEqual([]);

    // Multi-source package probe & install from a shared directory containing sibling custom Profile + Suite.
    const packRoot = join(root, "community-pack");
    mkdirSync(join(packRoot, "profiles", "editorial-lead"), { recursive: true });
    mkdirSync(join(packRoot, "suites", "newsletter-loop"), { recursive: true });
    writeFileSync(
      join(packRoot, "profiles", "editorial-lead", "PROFILE.md"),
      [
        "---",
        "name: editorial-lead",
        'version: "1.0.0"',
        'description: "Editorial coordinator for recurring newsletters and summaries."',
        "category: knowledge",
        "grantPreset: coordinator",
        "archetype: planner",
        "nativeSubagentEligible: false",
        "---",
        "",
        "# Editorial Lead",
        "",
        "Coordinate newsletter drafting and fact-checking.",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(packRoot, "suites", "newsletter-loop", "SUITE.md"),
      [
        "---",
        "name: newsletter-loop",
        'version: "1.0.0"',
        'description: "Reusable editorial workflow composing custom editorial-lead with built-in writer and reviewer."',
        "category: knowledge",
        "entryProfile: editorial-lead",
        "mode: hub-spoke",
        "requiresProfiles: [editorial-lead, writer, reviewer]",
        "---",
        "",
        "# Newsletter Loop",
        "",
        "Draft with writer and verify with reviewer.",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(packRoot, "suites", "newsletter-loop", "orchestration.yaml"),
      [
        "schemaVersion: 1",
        "mode: hub-spoke",
        "entryProfile: editorial-lead",
        "worktreePolicy: none",
        "delegationRules:",
        "  - fromProfile: editorial-lead",
        "    toProfiles: [writer, reviewer]",
        "    allowedScopes: [same-workspace]",
        "    defaultGate: auto",
        "    requireExplicitReport: true",
        "acceptanceGates: []",
      ].join("\n"),
      "utf8",
    );

    const probed = await host.skillsSource.probePackageSource(packRoot);
    expect(probed.candidates.map((c) => `${c.kind}:${c.name}`).sort()).toEqual([
      "profile:editorial-lead",
      "suite:newsletter-loop",
    ]);
    expect(probed.candidates.every((c) => c.issues.filter((i) => i.severity === "error").length === 0)).toBe(true);

    // Installing only the Suite automatically installs the sibling `editorial-lead` Profile from the same pack!
    const installed = await host.skillsSource.installPackageFromSource({
      source: packRoot,
      kinds: ["suite"],
      knownProfileNames: new Set(host.libraryCatalog.listProfiles().map((p) => p.name)),
    });
    expect(installed.installed.map((i) => `${i.kind}:${i.name}`)).toEqual([
      "profile:editorial-lead",
      "suite:newsletter-loop",
    ]);
    expect(installed.missingProfiles).toEqual([]);
    expect(host.libraryCatalog.getProfile("editorial-lead")?.archetype).toBe("planner");
    expect(host.libraryCatalog.getSuite("newsletter-loop")?.orchestration.entryProfile).toBe("editorial-lead");

    const worktreeDir = join(repoRoot, "builtins", "skills", "ramulus-worktree");
    const origSkill = must(loadSkillDirectory(worktreeDir, "library").pkg, "ramulus-worktree pkg");
    const importedSkill = host.skillsSource.importLibraryPackage(worktreeDir);
    const exportSkillDir = join(root, "export-ramulus-worktree");
    const exportedSkill = host.skillsSource.exportLibraryPackage(importedSkill.entryId, exportSkillDir);
    expect(exportedSkill.digest).toBe(origSkill.digest);
    const reimportedSkill = must(loadSkillDirectory(exportSkillDir, "library").pkg, "ramulus-worktree reimported");
    expect(reimportedSkill.digest).toBe(origSkill.digest);
  });
});
