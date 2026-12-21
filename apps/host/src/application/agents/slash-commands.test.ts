import type { Agent, ExecutorInfo, LibraryAdoption, SlashCommand } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { mergeSlashCommands, type SlashCommandCatalogOptions, SlashCommandCatalogService } from "./slash-commands.ts";

function makeExec(
  id: string,
  caps: Partial<ExecutorInfo["capabilities"]>,
  models: ExecutorInfo["readiness"]["models"] = [],
): ExecutorInfo {
  return {
    id,
    name: id,
    kind: id === "ramulus" ? "builtin" : "external",
    protocol: "test",
    readiness: {
      status: "ready",
      version: "1.0.0",
      binary: null,
      message: null,
      loginCommand: null,
      models,
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: true,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: models.length > 0,
      compact: false,
      ...caps,
    },
  };
}

describe("session-scoped command catalogs", () => {
  const goal: SlashCommand = {
    id: "native:goal",
    name: "goal",
    source: "agent_builtin",
    execution: "prompt",
    description: "native command",
    behavior: "arm_command",
    goalActions: ["off"],
  };
  const params = { workspaceId: "ws", executor: "goose", agentId: "a" };
  function create() {
    let now = 0;
    let account = "one";
    const agent = {
      id: "a",
      workspaceId: "ws",
      executor: "goose",
      nativeRef: { executor: "goose", nativeId: "one" },
    } as Agent;
    const listCommands = vi.fn(async (): Promise<SlashCommand[]> => []);
    const onBackgroundUpdate = vi.fn();
    const catalog = new SlashCommandCatalogService({
      now: () => now,
      repo: {
        agent: () => agent,
        workspace: () => ({ path: "." }),
        library: () => [],
        librarySettings: () => ({}),
        libraryAdoption: () => null,
      },
      executors: { info: () => makeExec("goose", {}), adapter: () => ({ listCommands }) },
      authResolver: { resolveForTarget: () => ({ env: { PROFILE: account }, extraArgs: [], binaryOverride: null }) },
      onBackgroundUpdate,
    } as unknown as SlashCommandCatalogOptions);
    return {
      agent,
      listCommands,
      catalog,
      onBackgroundUpdate,
      switchAccount: () => {
        account = "two";
      },
      expire: () => {
        now += 310000;
      },
    };
  }
  it("never relays live commands to drafts, different profiles or replacement threads", async () => {
    const { catalog, agent, listCommands, switchAccount } = create();
    catalog.recordLive(agent, [goal]);
    expect((await catalog.resolve(params)).origin).toBe("live_session");
    expect((await catalog.resolve({ ...params, agentId: null })).commands).not.toContainEqual(goal);
    agent.nativeRef = { executor: "goose", nativeId: "two" };
    expect((await catalog.resolve(params)).origin).toBe("workspace_probe");
    expect(listCommands).toHaveBeenCalledTimes(1);
    catalog.recordLive(agent, [goal]);
    switchAccount();
    expect((await catalog.resolve(params)).commands).not.toContainEqual(goal);
    expect(listCommands).toHaveBeenCalledTimes(2);
  });
  it("prefers a live update over an older in-flight probe, even an authoritative empty catalog", async () => {
    const { catalog, agent, listCommands } = create();
    let finish!: (value: SlashCommand[]) => void;
    listCommands.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = catalog.resolve(params);
    catalog.recordLive(agent, []);
    finish([goal]);
    expect(await pending).toMatchObject({ origin: "live_session" });
    expect((await catalog.resolve(params)).commands).not.toContainEqual(goal);
  });
  it("reopens immediately after cancellation and ignores late completion of the old CLI", async () => {
    const { catalog, listCommands } = create();
    let finishOld!: (commands: SlashCommand[]) => void;
    let finishNext!: (commands: SlashCommand[]) => void;
    const old = new Promise<SlashCommand[]>((resolve) => {
      finishOld = resolve;
    });
    const next = new Promise<SlashCommand[]>((resolve) => {
      finishNext = resolve;
    });
    listCommands.mockReturnValueOnce(old).mockReturnValueOnce(next);
    const controller = new AbortController();
    const closed = catalog.resolve({ ...params, signal: controller.signal });
    controller.abort();
    await expect(closed).rejects.toMatchObject({ name: "AbortError" });
    const reopened = catalog.resolve(params);
    expect(listCommands).toHaveBeenCalledTimes(2);
    finishOld([]);
    await old;
    const concurrent = catalog.resolve(params);
    finishNext([goal]);
    for (const read of [reopened, concurrent, catalog.resolve(params)]) {
      expect((await read).commands).toContainEqual(goal);
    }
    expect(listCommands).toHaveBeenCalledTimes(2);
  });
  it("revalidates changed grammar under the same name, without leaking native paths", async () => {
    const { catalog, listCommands, onBackgroundUpdate, expire } = create();
    listCommands
      .mockResolvedValueOnce([goal])
      .mockResolvedValueOnce([{ ...goal, goalActions: ["clear"], nativePath: "/private" }]);
    await catalog.resolve(params);
    expire();
    expect((await catalog.resolve(params)).commands).toContainEqual(goal);
    await vi.waitFor(() => expect(onBackgroundUpdate).toHaveBeenCalledOnce());
    expect(onBackgroundUpdate.mock.calls[0]?.[0].commands).toContainEqual({ ...goal, goalActions: ["clear"] });
  });
});

describe("mergeSlashCommands", () => {
  it("exposes structured goals only for capable sessions and preserves native command syntax elsewhere", () => {
    const goal: SlashCommand = {
      id: "agent:goal",
      source: "agent_builtin",
      name: "goal",
      execution: "prompt",
      behavior: "arm_command",
      description: "clear with /goal off",
    };
    const merge = (goals: boolean, nativeCommands: SlashCommand[]) =>
      mergeSlashCommands({
        executor: "fake",
        execInfo: makeExec("fake", { goals }),
        adoption: null,
        nativeCommands,
      }).filter((c) => c.name === "goal");
    expect(merge(true, [goal])).toMatchObject([
      { execution: "host_action", hostAction: "goal", requiresConversation: false },
    ]);
    expect(merge(false, [goal])).toMatchObject([goal]);
    expect(merge(false, [])).toEqual([]);
  });

  it("keeps namespaced skills separate and never adopts skill aliases for Host actions", () => {
    const skill: SlashCommand = {
      id: "pi:skill:goal",
      name: "goal",
      description: "user skill",
      aliases: ["personal"],
      invokeText: "/skill:goal",
      source: "agent_skill",
      behavior: "insert_chip",
      execution: "structured_skill",
    };
    const native: SlashCommand = {
      id: "pi:extension:goal",
      name: "goal",
      source: "agent_extension",
      execution: "prompt",
      behavior: "arm_command",
      description: "native goal",
    };
    const pi = mergeSlashCommands({
      executor: "pi",
      execInfo: makeExec("pi", {}),
      adoption: null,
      nativeCommands: [skill, native],
    });
    expect(pi.filter((c) => c.name === "goal")).toEqual([native, skill]);
    const codex = mergeSlashCommands({
      executor: "codex",
      execInfo: makeExec("codex", { goals: true }),
      adoption: null,
      nativeCommands: [{ ...skill, invokeText: "/goal" }],
    });
    expect(codex.find((c) => c.hostAction === "goal")?.aliases).toBeUndefined();
  });

  it("deduplicates overlapping Host actions and linked UI controls while merging aliases", () => {
    const exec = makeExec("claude", { compact: true, fork: true, resume: true, modelCatalog: true, fastTier: true }, [
      { id: "claude-sonnet", label: "Sonnet", efforts: ["low", "high"], defaultEffort: "high", isDefault: true },
    ]);
    const native: SlashCommand[] = [
      {
        id: "claude:compact",
        name: "compact",
        description: "Free up context",
        source: "agent_builtin",
        execution: "prompt",
        behavior: "arm_command",
      },
      {
        id: "claude:switch",
        name: "switch",
        description: "Switch session model",
        source: "agent_builtin",
        execution: "prompt",
        behavior: "arm_command",
      },
      {
        id: "claude:code-review",
        name: "code-review",
        aliases: ["review"],
        argumentHint: "[--fix]",
        description: "Review current diff",
        source: "agent_builtin",
        execution: "prompt",
        behavior: "arm_command",
      },
    ];
    const merged = mergeSlashCommands({ executor: "claude", execInfo: exec, nativeCommands: native, adoption: null });
    expect(merged.filter((c) => c.name === "compact")).toHaveLength(1);
    expect(merged.find((c) => c.name === "compact")?.execution).toBe("host_action");
    expect(merged.find((c) => c.name === "model")?.execution).toBe("ui_control");
    expect(merged.find((c) => c.name === "model")?.aliases).toContain("switch");
    expect(merged.some((c) => c.name === "switch")).toBe(false);
    expect(merged.find((c) => c.name === "code-review")?.execution).toBe("prompt");
  });

  it("keeps native /compact as prompt when executor does not declare Host compact capability", () => {
    const exec = makeExec("opencode", { compact: false, permissionModes: ["auto"], modelCatalog: false });
    const native: SlashCommand[] = [
      {
        id: "opencode:compact",
        name: "compact",
        description: "Compact the session",
        source: "agent_builtin",
        execution: "prompt",
        behavior: "arm_command",
      },
    ];
    const merged = mergeSlashCommands({ executor: "opencode", execInfo: exec, nativeCommands: native, adoption: null });
    const compact = merged.find((c) => c.name === "compact");
    expect(compact).toBeDefined();
    expect(compact?.execution).toBe("prompt");
    expect(compact?.source).toBe("agent_builtin");
    // Universal /fork is always exposed (falling back to context-carried fork when native fork is unavailable).
    const forkCmd = merged.find((c) => c.name === "fork");
    expect(forkCmd).toBeDefined();
    expect(forkCmd?.execution).toBe("host_action");
    expect(forkCmd?.hostAction).toBe("fork");
  });

  it("merges staged Library skills with native Pi /skill:<name> and strips nativePath from Codex skills", () => {
    const adoption: LibraryAdoption = {
      instructions: "",
      skills: [{ kind: "skill", name: "cua-driver", description: "Drive native GUI", text: "# SKILL" }],
      servers: [],
      hooks: [],
      guidanceScenario: "default",
    };
    const piExec = makeExec("pi", { compact: true, permissionModes: ["auto"] });
    const piMerged = mergeSlashCommands({
      executor: "pi",
      execInfo: piExec,
      nativeCommands: [
        {
          id: "pi:skill:cua-driver",
          name: "cua-driver",
          invokeText: "/skill:cua-driver",
          description: "Drive native GUI",
          source: "agent_skill",
          execution: "structured_skill",
          behavior: "insert_chip",
        },
      ],
      adoption,
    });
    expect(piMerged.filter((c) => c.name === "cua-driver")).toHaveLength(1);
    expect(piMerged.find((c) => c.name === "cua-driver")).toMatchObject({
      source: "library_skill",
      invokeText: "/skill:cua-driver",
    });

    const codexExec = makeExec("codex", { compact: true, review: true, fastTier: true });
    const codexMerged = mergeSlashCommands({
      executor: "codex",
      execInfo: codexExec,
      nativeCommands: [
        {
          id: "codex:skill:repo-audit",
          name: "repo-audit",
          description: "Audit repository",
          source: "agent_skill",
          execution: "structured_skill",
          nativePath: "/Users/secret/.codex/skills/repo-audit/SKILL.md",
          behavior: "insert_chip",
        },
      ],
      adoption: null,
    });
    expect(codexMerged.find((c) => c.name === "review")?.hostAction).toBe("review");
    const repoAudit = codexMerged.find((c) => c.name === "repo-audit");
    expect(repoAudit).toBeDefined();
    expect(repoAudit?.nativePath).toBeUndefined();
  });

  it("excludes built-in ramulus-* system skills and ramulus-env router from the slash command menu while preserving user Library skills", () => {
    const adoption: LibraryAdoption = {
      instructions: "## Ramulus Environment",
      skills: [
        { kind: "skill", name: "custom-lint", description: "Run custom lint", text: "# Lint", source: "library" },
        { kind: "skill", name: "ramulus-core", description: "Ramulus core", text: "# Core", source: "builtin" },
        { kind: "skill", name: "ramulus-spec", description: "Ramulus spec", text: "# Spec", source: "builtin" },
      ],
      servers: [],
      hooks: [],
      guidanceScenario: "default",
    };
    const codexExec = makeExec("codex", { compact: true, permissionModes: ["auto"] });
    const custom = mergeSlashCommands({
      executor: "codex",
      execInfo: codexExec,
      adoption,
      nativeCommands: [
        {
          id: "codex:skill:ramulus-core",
          name: "ramulus-core",
          description: "Personal override",
          nativePath: "/profile/skills/ramulus-core/SKILL.md",
          source: "agent_skill",
          execution: "structured_skill",
          behavior: "insert_chip",
        },
      ],
    });
    expect(custom.find((cmd) => cmd.name === "ramulus-core")?.description).toBe("Personal override");
    const merged = mergeSlashCommands({
      executor: "codex",
      execInfo: codexExec,
      nativeCommands: [
        {
          id: "codex:skill:ramulus-core",
          name: "ramulus-core",
          description: "Ramulus core",
          nativePath: "/staged/skills/ramulus-core/SKILL.md",
          source: "agent_skill",
          execution: "structured_skill",
          behavior: "insert_chip",
        },
        {
          id: "codex:skill:ramulus-env",
          name: "ramulus-env",
          description: "Internal system skill router",
          source: "agent_skill",
          execution: "structured_skill",
          behavior: "insert_chip",
        },
        {
          id: "codex:skill:user-native",
          name: "user-native",
          description: "User native skill",
          source: "agent_skill",
          execution: "structured_skill",
          behavior: "insert_chip",
        },
      ],
      adoption,
    });
    expect(merged.some((c) => c.name === "custom-lint" && c.source === "library_skill")).toBe(true);
    expect(merged.some((c) => c.name === "user-native" && c.source === "agent_skill")).toBe(true);
    expect(merged.some((c) => c.name === "ramulus-core")).toBe(false);
    expect(merged.some((c) => c.name === "ramulus-spec")).toBe(false);
    expect(merged.some((c) => c.name === "ramulus-env")).toBe(false);
    expect(merged.find((c) => c.name === "genui")).toMatchObject({
      id: "host:genui",
      source: "ramulus_action",
      execution: "prompt",
      behavior: "arm_command",
      requiresConversation: false,
      aliases: ["visual", "chart"],
    });
  });
});
