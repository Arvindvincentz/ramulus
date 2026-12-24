import { describe, expect, it } from "vitest";
import {
  companionExecutorSettings,
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  DEFAULT_COMPANION_EXECUTOR_SPEC,
  patchCompanionExecutor,
  patchCompanionRoleDefaults,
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
  it("keeps Fast and effort only for edits on the same executor and model", () => {
    const spec = { mode: "override" as const, executor: "codex", model: "a", effort: "high", fast: true };
    expect(patchCompanionExecutor(spec, { effort: "low" })).toEqual({ ...spec, effort: "low" });
    expect(patchCompanionExecutor(spec, { model: "b" })).toEqual({
      mode: "override",
      executor: "codex",
      model: "b",
      effort: null,
    });
    expect(patchCompanionExecutor(spec, { executor: "pi" })).toEqual({
      mode: "override",
      executor: "pi",
      model: null,
      effort: null,
    });
    const defaults = {
      ...createDefaultHostCompanionDefaults("test"),
      mainExecutor: "codex",
      mainModel: "a",
      mainEffort: "high",
      mainFast: true,
    };
    const changed = patchCompanionRoleDefaults(defaults, { mainModel: "b" });
    expect(changed).toMatchObject({ mainExecutor: "codex", mainModel: "b", mainEffort: null, mainFast: null });
    const separate = patchCompanionRoleDefaults(defaults, { workerFast: false });
    expect(companionExecutorSettings({ ...defaults, ...separate }, null, "worker")).toEqual({
      executor: "codex",
      model: "a",
      effort: "high",
      fast: false,
    });
    expect(companionExecutorSettings(defaults, null, "worker").fast).toBe(true);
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
