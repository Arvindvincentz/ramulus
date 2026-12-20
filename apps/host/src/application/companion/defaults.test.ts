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
