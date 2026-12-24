import { describe, expect, it } from "vitest";
import {
  companionExecutorSettings,
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  DEFAULT_COMPANION_EXECUTOR_SPEC,
} from "./companion.ts";
import { ComputerScope } from "./computer.ts";

describe("Companion instance defaults", () => {
  it("never inherits another executor’s model or tier after a main or worker override", () => {
    const defaults = {
      ...createDefaultHostCompanionDefaults("host_test"),
      mainExecutor: "codex",
      mainModel: "a",
      mainEffort: "high",
    };
    const mainExec = { ...DEFAULT_COMPANION_EXECUTOR_SPEC, mode: "override" as const, executor: "claude", fast: true };
    const workerExec = { ...DEFAULT_COMPANION_EXECUTOR_SPEC, mode: "override" as const, executor: "pi" };
    expect(companionExecutorSettings(defaults, { mainExec, workerExec }, "main")).toEqual({
      executor: "claude",
      model: null,
      effort: null,
      fast: true,
    });
    expect(companionExecutorSettings(defaults, { mainExec, workerExec }, "worker")).toEqual({
      executor: "pi",
      model: null,
      effort: null,
      fast: false,
    });
  });
  it("enables the safe Computer scope for newly created Companions", () => {
    const config = createDefaultCompanionInstanceConfig({
      companionId: "companion_test",
      hostId: "host_test",
      dataEpoch: "epoch_test",
      workspacePath: "/tmp/companion-test",
    });

    expect(config.computerScope).toEqual(ComputerScope.parse({ blockPasswordFields: true }));
  });
});
