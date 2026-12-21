import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isHiddenInternalCommand,
  parseAcpCommands,
  parseClaudeCommands,
  parseCodexSkills,
  parsePiCommands,
  stripNativePaths,
  stripScopeSuffix,
} from "./slash-commands.ts";

describe("slash-commands normalization across all Agent protocols", () => {
  it("preserves native goal grammar and never derives controls for same-named skills or unknown versions", () => {
    const goal = { name: "goal", description: "Use /goal off" };
    const actions = (id: string, cmd: unknown) => parseAcpCommands(id, [cmd])[0]?.goalActions;
    expect(actions("goose", goal)).toEqual(["off"]);
    expect(actions("goose", { ...goal, _meta: { isSkill: true } })).toBeUndefined();
    expect(actions("other", goal)).toBeUndefined();
    expect(actions("codebuddy", goal)).toBeUndefined();
    expect(actions("codebuddy", { ...goal, description: "/goal clear" })).toEqual(["clear"]);
    expect(actions("opencode", { ...goal, input: { hint: "[pause|resume|clear]" } })).toEqual([
      "pause",
      "resume",
      "clear",
    ]);
    expect(parseClaudeCommands([{ ...goal, builtin: true }])[0]?.goalActions).toEqual(["clear"]);
    expect(parseClaudeCommands([goal])[0]?.goalActions).toBeUndefined();
    const ext = { ...goal, source: "extension" };
    expect(parsePiCommands([ext]).commands[0]?.goalActions).toBeUndefined();
    expect(
      parsePiCommands([{ ...ext, sourceInfo: { path: "/opt/node_modules/@schovest/pi-goal/src/index.ts" } }])
        .commands[0]?.goalActions,
    ).toEqual(["status", "pause", "resume", "clear", "stop"]);
  });

  it("strips scope suffixes cleanly and filters hidden internal commands", () => {
    expect(stripScopeSuffix("Review protocol framing (user)")).toEqual({
      description: "Review protocol framing",
      scope: "user",
    });
    expect(stripScopeSuffix("Run workspace helper (global)")).toEqual({
      description: "Run workspace helper",
      scope: "global",
    });
    expect(isHiddenInternalCommand("__remote-workflow")).toBe(true);
    expect(isHiddenInternalCommand("color")).toBe(true);
    expect(isHiddenInternalCommand("code-review")).toBe(false);
  });

  it("parses Claude Code initialize commands with aliases, argumentHint, builtins, and user skills", () => {
    const parsed = parseClaudeCommands([
      {
        name: "code-review",
        description: "Review the current diff",
        argumentHint: "[--fix] [<target>]",
        aliases: ["review"],
        builtin: true,
      },
      {
        name: "__remote-workflow",
        description: "internal",
        builtin: true,
      },
      {
        name: "color",
        description: "terminal bar color",
        builtin: true,
      },
      {
        name: "cua-driver",
        description: "Drive a native GUI app (user)",
        argumentHint: "",
      },
    ]);
    expect(parsed).toEqual([
      {
        id: "claude:code-review",
        name: "code-review",
        description: "Review the current diff",
        argumentHint: "[--fix] [<target>]",
        aliases: ["review"],
        source: "agent_builtin",
        execution: "prompt",
        scope: "builtin",
        behavior: "arm_command",
      },
      {
        id: "claude:cua-driver",
        name: "cua-driver",
        description: "Drive a native GUI app",
        source: "agent_skill",
        execution: "prompt",
        scope: "user",
        behavior: "insert_chip",
      },
    ]);
  });

  it("prefers user skills over canonical and linked Codex system paths in both discovery and structured mentions", () => {
    const library = {
      directory: resolve("library", "agents", "demo"),
      skills: [
        {
          kind: "skill" as const,
          name: "ramulus-worktree",
          source: "builtin" as const,
          description: "System",
          text: "# System",
        },
      ],
    };
    const name = "ramulus-worktree";
    const user = { name, path: resolve("home", ".codex", "skills", name, "SKILL.md"), description: "Custom" };
    for (const root of [resolve(library.directory, "skills"), resolve("library", ".system-skill-cache", "hash")]) {
      const builtin = { name, path: resolve(root, name, "SKILL.md"), description: "System" };
      for (const skills of [
        [builtin, user],
        [user, builtin],
      ]) {
        const result = parseCodexSkills({ data: [{ skills }] }, library);
        expect(result.skillsByName.get(name)?.path).toBe(user.path);
        expect(result.commands.map((x) => x.nativePath)).toEqual([user.path]);
        expect(result.discoveredSkills.map((x) => x.nativePath)).toEqual([user.path]);
      }
      const disabled = parseCodexSkills({ data: [{ skills: [{ ...user, enabled: false }, builtin] }] }, library);
      expect(disabled.skillsByName.get(name)?.path).toBe(builtin.path);
    }
  });

  it("parses Codex skills/list with structured skill paths and skips disabled skills", () => {
    const { commands, skillsByName } = parseCodexSkills({
      data: [
        {
          cwd: "/repo",
          skills: [
            {
              name: "agent-protocol-review",
              description: "Long description",
              shortDescription: "Short review summary",
              interface: { displayName: "Protocol Review" },
              path: "/Users/me/.codex/skills/agent-protocol-review/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "disabled-skill",
              description: "Should not appear",
              path: "/Users/me/.codex/skills/disabled/SKILL.md",
              scope: "user",
              enabled: false,
            },
          ],
        },
      ],
    });
    expect(skillsByName.get("agent-protocol-review")).toEqual({
      name: "agent-protocol-review",
      path: "/Users/me/.codex/skills/agent-protocol-review/SKILL.md",
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      name: "agent-protocol-review",
      displayName: "Protocol Review",
      description: "Short review summary",
      source: "agent_skill",
      execution: "structured_skill",
      scope: "user",
      nativePath: "/Users/me/.codex/skills/agent-protocol-review/SKILL.md",
      behavior: "insert_chip",
    });
    const safe = stripNativePaths(commands);
    expect(safe[0]?.nativePath).toBeUndefined();
    expect(commands[0]?.nativePath).toBe("/Users/me/.codex/skills/agent-protocol-review/SKILL.md");
  });

  it("parses Pi get_commands preserving /skill:<slug> invocation tokens", () => {
    const { commands, skillInvokeMap } = parsePiCommands([
      { name: "websearch", description: "Open web search", source: "extension", sourceInfo: { scope: "user" } },
      { name: "council", description: "Multi-model council", source: "prompt", sourceInfo: { scope: "user" } },
      { name: "skill:cua-driver", description: "Drive native GUI", source: "skill", sourceInfo: { scope: "user" } },
    ]);
    expect(skillInvokeMap.get("cua-driver")).toBe("/skill:cua-driver");
    expect(
      commands.map((c) => ({ name: c.name, invokeText: c.invokeText, source: c.source, behavior: c.behavior })),
    ).toEqual([
      { name: "websearch", invokeText: undefined, source: "agent_extension", behavior: "arm_command" },
      { name: "council", invokeText: undefined, source: "agent_prompt", behavior: "insert_chip" },
      { name: "cua-driver", invokeText: "/skill:cua-driver", source: "agent_skill", behavior: "insert_chip" },
    ]);
  });

  it("parses ACP available_commands_update including Goose/Devin _meta and Copilot/OMP hints", () => {
    const parsed = parseAcpCommands("devin", [
      {
        name: "workspace",
        description: "List workspace directories",
        _meta: { "cognition.ai/category": "System", "cognition.ai/aliases": ["workspaces"] },
      },
      {
        name: "ask",
        description: "Switch to Ask mode",
        input: { hint: "[question]" },
        _meta: { "cognition.ai/category": "Session" },
      },
      {
        name: "skills",
        description: "List installed skills",
        _meta: { commandType: "Builtin" },
      },
      {
        name: "simplify",
        description: "Simplify recent diff (global)",
      },
    ]);
    expect(parsed).toEqual([
      {
        id: "devin:workspace",
        name: "workspace",
        description: "List workspace directories",
        aliases: ["workspaces"],
        source: "agent_builtin",
        execution: "prompt",
        scope: "system",
        behavior: "arm_command",
      },
      {
        id: "devin:ask",
        name: "ask",
        description: "Switch to Ask mode",
        argumentHint: "[question]",
        source: "agent_builtin",
        execution: "prompt",
        scope: "session",
        behavior: "arm_command",
      },
      {
        id: "devin:skills",
        name: "skills",
        description: "List installed skills",
        source: "agent_builtin",
        execution: "prompt",
        scope: "builtin",
        behavior: "arm_command",
      },
      {
        id: "devin:simplify",
        name: "simplify",
        description: "Simplify recent diff",
        source: "agent_builtin",
        execution: "prompt",
        scope: "global",
        behavior: "arm_command",
      },
    ]);
  });
});
