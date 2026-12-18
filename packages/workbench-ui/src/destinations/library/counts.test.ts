import type {
  ComposioStatus,
  LibraryEntry,
  LibraryPluginEntry,
  NativeInventorySnapshot,
  ProfilePackage,
  SkillPackage,
  SuitePackage,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { computeLibrarySectionCounts } from "./counts.ts";

function makeEntry(id: string, resource: LibraryEntry["resource"]): LibraryEntry {
  return {
    id,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    resource,
    targets: [],
  };
}

function makeSkillPkg(name: string, source: "builtin" | "library" = "builtin"): SkillPackage {
  return {
    kind: "skill",
    name,
    source,
    version: "1.0.0",
    digest: `sha256:${"0".repeat(64)}`,
    description: `${name} desc`,
    domain: "core",
    entryMarkdown: `# ${name}`,
    references: {},
    readOnly: source === "builtin",
  };
}

function makeProfilePkg(name: string, source: "builtin" | "library" = "builtin"): ProfilePackage {
  return {
    kind: "profile",
    name,
    source,
    version: "1.0.0",
    digest: `sha256:${"0".repeat(64)}`,
    description: `${name} desc`,
    category: "delivery",
    entryMarkdown: `# ${name}`,
    references: {},
    bundledSkills: [],
    bundledMcp: [],
    optionalLibrarySkills: [],
    optionalLibraryMcp: [],
    access: "workspace",
    archetype: "builder",
    nativeSubagentEligible: true,
    readOnly: source === "builtin",
  };
}

function makeSuitePkg(name: string, source: "builtin" | "library" = "builtin"): SuitePackage {
  return {
    kind: "suite",
    name,
    source,
    version: "1.0.0",
    digest: `sha256:${"0".repeat(64)}`,
    description: `${name} desc`,
    category: "delivery",
    entryMarkdown: `# ${name}`,
    orchestration: {
      schemaVersion: 1,
      mode: "worktree-fanout",
      entryProfile: "coordinator",
      delegationRules: [],
      acceptanceGates: [],
      worktreePolicy: "optional",
    },
    profiles: [],
    sharedSkills: [],
    references: {},
    templates: {},
    readOnly: source === "builtin",
  };
}

describe("computeLibrarySectionCounts", () => {
  it("counts built-in catalog items, deduplicated native inventory, plugins, and connected connectors accurately", () => {
    const inventory: NativeInventorySnapshot = {
      scannedAt: 100,
      items: [
        // Same skill in 3 agents -> counts as 1 discovered skill
        {
          executor: "shared-agents",
          kind: "skill",
          name: "cua-driver",
          path: "/home/.agents/skills/cua-driver",
          summary: "Drive GUI",
          managedByRamulus: false,
          libraryEntryId: null,
          homeOriginEligible: true,
        },
        {
          executor: "claude",
          kind: "skill",
          name: "cua-driver",
          path: "/home/.claude/skills/cua-driver",
          summary: "Drive GUI",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        {
          executor: "codex",
          kind: "skill",
          name: "cua-driver",
          path: "/home/.codex/skills/cua-driver",
          summary: "Drive GUI",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        // Symlinked external skill -> still counted as 1 discovered skill
        {
          executor: "claude",
          kind: "skill",
          name: "agent-protocol-review",
          path: "/home/.claude/skills/agent-protocol-review",
          summary: "Review protocol",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        // Built-in skill present natively -> excluded from discovered so never double-counted with built-ins
        {
          executor: "claude",
          kind: "skill",
          name: "ramulus-core",
          path: "/home/.claude/skills/ramulus-core",
          summary: "Core",
          managedByRamulus: false,
          libraryEntryId: null,
          meta: { builtinSkill: "true" },
        },
        // Duplicate MCP server across 2 agents -> counts as 1
        {
          executor: "claude",
          kind: "mcp",
          name: "github",
          path: "/home/.claude.json",
          summary: "npx -y @modelcontextprotocol/server-github",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        {
          executor: "codex",
          kind: "mcp",
          name: "github",
          path: "/home/.codex/config.toml",
          summary: "npx -y @modelcontextprotocol/server-github",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        // Native instruction file
        {
          executor: "claude",
          kind: "instruction",
          name: "claude-instructions",
          path: "/home/.claude/CLAUDE.md",
          summary: "Always write tests",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        // Native hook
        {
          executor: "claude",
          kind: "hook",
          name: "PreToolUse #1",
          path: "/home/.claude/settings.json",
          summary: "PreToolUse · echo ok",
          managedByRamulus: false,
          libraryEntryId: null,
          meta: { event: "before-tool" },
        },
      ],
      plugins: [
        {
          format: "claude",
          name: "superpowers",
          path: "/home/.claude/plugins/superpowers",
          enabled: true,
          managedByRamulus: false,
          version: "1.0.0",
          description: "Superpowers",
        },
        {
          format: "claude",
          name: "managed-plug",
          path: "/home/.claude/plugins/managed-plug",
          enabled: true,
          managedByRamulus: true,
          version: "1.0.0",
          description: "Already managed",
        },
      ],
    };

    const managedPlugins: LibraryPluginEntry[] = [
      {
        name: "managed-plug",
        title: "Managed Plug",
        description: "Already managed",
        format: "claude",
        source: "github:org/managed-plug",
        version: "1.0.0",
        installedAt: 1,
        updatedAt: 1,
        disabled: false,
        dirPath: "/home/.ramulus/plugins/managed-plug",
        nativeDoubleLoadWarning: null,
        entryIds: [],
        counts: { skills: 1, mcp: 0, hooks: 0, profiles: 0, instructions: 0 },
      },
    ];

    const composioStatus: ComposioStatus = {
      connected: true,
      mode: "oauth",
      entryId: "lib-comp",
      accountLabel: "user@example.com",
      accountEmail: "user@example.com",
      toolCount: 42,
      healthStatus: "ok",
      error: null,
      toolkits: [],
      connectedCount: 3,
      checkedAt: 100,
    };

    const counts = computeLibrarySectionCounts({
      entries: [],
      activeInstructionSetId: "default",
      inventory,
      skillsCatalog: [makeSkillPkg("ramulus-core"), makeSkillPkg("ramulus-spec")],
      profilesCatalog: [makeProfilePkg("reviewer"), makeProfilePkg("builder"), makeProfilePkg("coordinator")],
      suitesCatalog: [makeSuitePkg("parallel-fanout"), makeSuitePkg("pipeline")],
      managedPlugins,
      composioStatus,
    });

    expect(counts.skills).toEqual({ total: 4, managed: 0, discovered: 2, builtin: 2 });
    expect(counts.mcp).toEqual({ total: 1, managed: 0, discovered: 1, builtin: 0 });
    expect(counts.connectors).toEqual({ total: 3, managed: 3, discovered: 0, builtin: 0 });
    expect(counts.market).toBeNull();
    expect(counts.instructions).toEqual({ total: 1, managed: 0, discovered: 1, builtin: 0 });
    expect(counts.hooks).toEqual({ total: 1, managed: 0, discovered: 1, builtin: 0 });
    // managed-plug deduplicated with nativePlugins, leaving 1 managed + 1 native = 2
    expect(counts.plugins).toEqual({ total: 2, managed: 1, discovered: 1, builtin: 0 });
    expect(counts.suites).toEqual({ total: 2, managed: 0, discovered: 0, builtin: 2 });
    expect(counts.profiles).toEqual({ total: 3, managed: 0, discovered: 0, builtin: 3 });
  });

  it("never double-counts newly managed entries before nativeInventory revalidates and scopes instructions by active set", () => {
    const entries: LibraryEntry[] = [
      makeEntry("e1", { kind: "skill", name: "cua-driver", description: "Drive GUI", text: "# cua" }),
      makeEntry("e2", { kind: "instruction", name: "claude instructions", order: 1, text: "rule 1", setId: "default" }),
      makeEntry("e3", { kind: "instruction", name: "work rule", order: 2, text: "rule 2", setId: "work" }),
    ];

    const inventory: NativeInventorySnapshot = {
      scannedAt: 100,
      items: [
        // Still stale in inventory without libraryEntryId set yet
        {
          executor: "claude",
          kind: "skill",
          name: "cua-driver",
          path: "/home/.claude/skills/cua-driver",
          summary: "Drive GUI",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        {
          executor: "claude",
          kind: "instruction",
          name: "claude-instructions",
          path: "/home/.claude/CLAUDE.md",
          summary: "rule 1",
          managedByRamulus: false,
          libraryEntryId: null,
        },
      ],
      plugins: [],
    };

    const countsDefault = computeLibrarySectionCounts({
      entries,
      activeInstructionSetId: "default",
      inventory,
      skillsCatalog: [makeSkillPkg("ramulus-core")],
    });

    // cua-driver is managed -> excluded from discovered -> 1 managed + 0 discovered + 1 builtin = 2
    expect(countsDefault.skills).toEqual({ total: 2, managed: 1, discovered: 0, builtin: 1 });
    // "claude instructions" slug matches "claude-instructions" -> excluded from discovered; only active set "default" counted -> 1
    expect(countsDefault.instructions).toEqual({ total: 1, managed: 1, discovered: 0, builtin: 0 });

    const countsWork = computeLibrarySectionCounts({
      entries,
      activeInstructionSetId: "work",
      inventory,
    });
    expect(countsWork.instructions).toEqual({ total: 1, managed: 1, discovered: 0, builtin: 0 });
  });

  it("keeps gallery total aligned with built-in + custom without inflating profiles with discovered native subagents", () => {
    const inventory: NativeInventorySnapshot = {
      scannedAt: 200,
      items: [
        {
          executor: "claude",
          kind: "profile",
          name: "local-reviewer",
          path: "/home/.claude/agents/local-reviewer.md",
          summary: "Local subagent",
          managedByRamulus: false,
          libraryEntryId: null,
        },
      ],
      plugins: [],
    };

    const counts = computeLibrarySectionCounts({
      entries: [
        makeEntry("p1", {
          kind: "profile",
          name: "my-builder",
          description: "Custom builder",
          text: "# Builder",
          access: "workspace",
        }),
      ],
      activeInstructionSetId: "default",
      inventory,
      profilesCatalog: [makeProfilePkg("reviewer"), makeProfilePkg("builder"), makeProfilePkg("coordinator")],
      suitesCatalog: [makeSuitePkg("parallel-fanout"), makeSuitePkg("pipeline")],
    });

    // Profiles gallery shows 1 custom + 3 built-in = 4; unmanaged native subagent stays tracked separately in `discovered`
    expect(counts.profiles).toEqual({ total: 4, managed: 1, discovered: 1, builtin: 3 });
    expect(counts.suites).toEqual({ total: 2, managed: 0, discovered: 0, builtin: 2 });
  });
});

it("counts native resources within the selected scope, including paused entries", () => {
  const value = {
    kind: "environment",
    name: "REGION",
    variable: "RAMULUS_EXPORT_REGION",
    executors: ["codex"],
    disabled: true,
  } as const;
  const counts = computeLibrarySectionCounts({
    entries: [],
    activeInstructionSetId: "default",
    workspaceId: "desk",
    assets: [
      { ...value, executors: ["codex"], workspaceId: null },
      { ...value, executors: ["codex"], workspaceId: "desk" },
    ],
  });
  expect(counts.environment?.total).toBe(1);
  expect(counts.command?.total).toBe(0);
});
