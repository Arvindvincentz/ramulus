import {
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  type ExecutorInfo,
  type HostCompanionDefaults,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { resolveCompanionExecution } from "./defaults.ts";

function executor(id: string, permissionModes: ExecutorInfo["capabilities"]["permissionModes"]): ExecutorInfo {
  return {
    id,
    name: id,
    kind: "external",
    protocol: "test",
    readiness: {
      status: "ready",
      version: "1",
      binary: null,
      message: null,
      loginCommand: null,
      models: [],
    },
    capabilities: {
      permissionRequests: true,
      permissionModes,
      questions: true,
      plans: false,
      cancel: true,
      steer: true,
      resume: true,
      fork: false,
      modelCatalog: false,
    },
  };
}

function input(defaults: HostCompanionDefaults, info: ExecutorInfo): Parameters<typeof resolveCompanionExecution>[0] {
  const companion = createDefaultCompanionInstanceConfig({
    companionId: "companion-1",
    hostId: defaults.hostId,
    dataEpoch: "test",
    workspacePath: "/tmp/companion-1",
  });
  return {
    defaults,
    companion,
    role: "main",
    executors: {
      list: () => [info],
      info: (id) => (id === info.id ? info : null),
    },
  };
}

describe("Companion execution defaults", () => {
  it("uses the shared pin for inherited turns, never learned history or an unrelated role's tier", () => {
    const codex = executor("codex", ["ask"]);
    codex.capabilities.modelCatalog = true;
    codex.capabilities.fastTier = true;
    codex.readiness.models = [
      { id: "a", label: "A", efforts: ["low", "high"], defaultEffort: "low", isDefault: true },
      { id: "b", label: "B", efforts: ["low"], defaultEffort: "low", isDefault: false },
    ];
    const defaults = createDefaultHostCompanionDefaults("host");
    const base = input(defaults, codex);
    const history = { byExecutor: { codex: { model: "b", effort: "low" } } };
    expect(resolveCompanionExecution({ ...base, preferences: history })).toMatchObject({
      executor: "codex",
      model: null,
      effort: null,
      fast: false,
    });
    const pin = { model: "a", effort: "high", fast: true };
    const request = { ...base, preferences: { ...history, executorDefaults: { codex: pin } } };
    for (const role of ["main", "worker", "delegate"] as const)
      expect(resolveCompanionExecution({ ...request, role })).toMatchObject(pin);
    expect(resolveCompanionExecution({ ...request, role: "worker", override: { model: "b" } })).toMatchObject({
      model: "b",
      effort: null,
      fast: false,
    });
    defaults.mainExecutor = "codex";
    defaults.mainModel = "b";
    defaults.mainEffort = "low";
    expect(resolveCompanionExecution(request)).toMatchObject({ model: "b", effort: "low", fast: false });
    base.companion.mainExec = { mode: "override", executor: "codex", model: "a", effort: null };
    expect(resolveCompanionExecution(request)).toMatchObject({ model: "a", effort: null, fast: false });
    base.companion.workerExec = { mode: "override", executor: "pi", model: null, effort: null };
    expect(resolveCompanionExecution({ ...request, role: "worker" })).toMatchObject({
      executor: "pi",
      model: null,
      effort: null,
      fast: false,
    });
  });

  it("ignores unavailable pins and resolves only a matching executor when the catalog is ready", () => {
    const codex = executor("codex", ["ask"]);
    codex.readiness.models = [{ id: "a", label: "A", efforts: [], defaultEffort: null, isDefault: true }];
    const base = input(createDefaultHostCompanionDefaults("host"), codex);
    const pin = { model: "not-installed", effort: "high", fast: true };
    expect(resolveCompanionExecution({ ...base, preferences: { executorDefaults: { codex: pin } } })).toMatchObject({
      model: null,
      effort: null,
      fast: false,
    });
    expect(
      resolveCompanionExecution({
        ...base,
        override: { executor: "pi" },
        preferences: { executorDefaults: { codex: pin } },
      }),
    ).toMatchObject({ executor: "pi", model: null, effort: null, fast: false });
  });

  it("clamps unsupported Pi permissions before a native session starts", () => {
    const defaults = createDefaultHostCompanionDefaults("host-1", 0);
    defaults.mainExecutor = "pi";
    defaults.permissionMode = "full";
    const pi = executor("pi", ["read-only", "auto"]);

    expect(resolveCompanionExecution(input(defaults, pi)).permissionMode).toBe("auto");

    defaults.permissionMode = "ask";
    expect(resolveCompanionExecution(input(defaults, pi)).permissionMode).toBe("read-only");
  });

  it("keeps full access for executors that advertise it", () => {
    const defaults = createDefaultHostCompanionDefaults("host-1", 0);
    defaults.mainExecutor = "codex";
    defaults.permissionMode = "full";
    const codex = executor("codex", ["read-only", "ask", "auto", "full"]);

    expect(resolveCompanionExecution(input(defaults, codex)).permissionMode).toBe("full");
  });
});
