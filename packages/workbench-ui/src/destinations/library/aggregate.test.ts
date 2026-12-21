import type { NativeInventoryItem, ProjectOwnItem } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { aggregateNativeInventory, aggregateProjectOwnItems, formatCompactCount } from "./aggregate.ts";

describe("aggregateNativeInventory", () => {
  it("aggregates identical skills across shared-agents and multiple agents into one row", () => {
    const raw: NativeInventoryItem[] = [
      {
        executor: "codex",
        kind: "skill",
        name: "cua-driver",
        path: "~/.codex/skills/cua-driver",
        summary: "Drive native macOS GUI apps",
        managedByRamulus: false,
        libraryEntryId: null,
        homeOriginEligible: true,
      },
      {
        executor: "shared-agents",
        kind: "skill",
        name: "cua-driver",
        path: "~/.agents/skills/cua-driver",
        summary: "Drive native macOS GUI apps via cua-driver",
        managedByRamulus: false,
        libraryEntryId: null,
        homeOriginEligible: true,
      },
      {
        executor: "claude",
        kind: "skill",
        name: "CUA_Driver",
        path: "~/.claude/skills/CUA_Driver",
        summary: "Drive native macOS GUI apps",
        managedByRamulus: false,
        libraryEntryId: null,
        homeOriginEligible: true,
      },
    ];

    const grouped = aggregateNativeInventory(raw);
    expect(grouped).toHaveLength(1);
    const first = grouped[0]!;
    expect(first.primary.executor).toBe("shared-agents");
    expect(first.sources).toEqual(["shared-agents", "claude", "codex"]);
    expect(first.targetExecutors).toEqual(["claude", "codex"]);
    expect(first.occurrences).toHaveLength(3);
    expect(first.canHandOver).toBe(true);
    expect(first.aliases).toEqual(["CUA_Driver"]);
  });

  it("aggregates identical MCP servers by name and by matching endpoint URL", () => {
    const raw: NativeInventoryItem[] = [
      {
        executor: "claude",
        kind: "mcp",
        name: "context7",
        path: "~/.claude.json",
        summary: "https://mcp.context7.com/mcp",
        managedByRamulus: false,
        libraryEntryId: null,
      },
      {
        executor: "codex",
        kind: "mcp",
        name: "context7-docs",
        path: "~/.codex/config.toml",
        summary: "https://mcp.context7.com/mcp/",
        managedByRamulus: false,
        libraryEntryId: null,
      },
      {
        executor: "gemini",
        kind: "mcp",
        name: "context7",
        path: "~/.gemini/settings.json",
        summary: "https://mcp.context7.com/mcp",
        managedByRamulus: false,
        libraryEntryId: null,
      },
    ];

    const grouped = aggregateNativeInventory(raw);
    expect(grouped).toHaveLength(1);
    const first = grouped[0]!;
    expect(first.sources).toEqual(["claude", "codex", "gemini"]);
    expect(first.targetExecutors).toEqual(["claude", "codex", "gemini"]);
    expect(first.aliases).toEqual(["context7-docs"]);
  });

  it("keeps same-name MCP servers separate when their endpoints differ", () => {
    const raw: NativeInventoryItem[] = [
      {
        executor: "claude",
        kind: "mcp",
        name: "docs",
        path: "claude.json",
        summary: "https://one.example/mcp",
        managedByRamulus: false,
        libraryEntryId: null,
      },
      {
        executor: "codex",
        kind: "mcp",
        name: "docs",
        path: "codex.toml",
        summary: "https://two.example/mcp",
        managedByRamulus: false,
        libraryEntryId: null,
      },
    ];
    expect(aggregateNativeInventory(raw)).toHaveLength(2);
    expect(aggregateNativeInventory([raw[0]!, { ...raw[1]!, summary: "https://one.example/MCP" }])).toHaveLength(2);
  });

  it("aggregates same-content instructions and profiles across Agents", () => {
    const raw: NativeInventoryItem[] = [
      {
        executor: "claude",
        kind: "instruction",
        name: "claude-instructions",
        path: "CLAUDE.md",
        summary: "Shared rules",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { fingerprint: "sha256:same" },
      },
      {
        executor: "codex",
        kind: "instruction",
        name: "codex-instructions",
        path: "AGENTS.md",
        summary: "Shared rules",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { fingerprint: "sha256:same" },
      },
      {
        executor: "claude",
        kind: "profile",
        name: "reviewer",
        path: "reviewer.md",
        summary: "Review role",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { fingerprint: "sha256:profile" },
      },
      {
        executor: "codex",
        kind: "profile",
        name: "reviewer",
        path: "reviewer.toml",
        summary: "Review role",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { fingerprint: "sha256:profile" },
      },
    ];
    const grouped = aggregateNativeInventory(raw);
    expect(grouped.find((g) => g.kind === "instruction")?.sources).toEqual(["claude", "codex"]);
    expect(grouped.find((g) => g.kind === "profile")?.sources).toEqual(["claude", "codex"]);
  });

  it("aggregates identical hooks by event and summary while keeping per-agent instructions distinct", () => {
    const raw: NativeInventoryItem[] = [
      {
        executor: "claude",
        kind: "hook",
        name: "PreToolUse#1",
        path: "~/.claude/settings.json",
        summary: "PreToolUse · Bash · ./guard.sh",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { event: "before-tool" },
      },
      {
        executor: "agy",
        kind: "hook",
        name: "user-guard/PreToolUse#1",
        path: "~/.gemini/config/hooks.json",
        summary: "PreToolUse · Bash · ./guard.sh",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { event: "before-tool" },
      },
      {
        executor: "claude",
        kind: "instruction",
        name: "claude-instructions",
        path: "~/.claude/CLAUDE.md",
        summary: "Claude rules",
        managedByRamulus: false,
        libraryEntryId: null,
      },
      {
        executor: "codex",
        kind: "instruction",
        name: "codex-instructions",
        path: "~/.codex/AGENTS.md",
        summary: "Codex rules",
        managedByRamulus: false,
        libraryEntryId: null,
      },
    ];

    const grouped = aggregateNativeInventory(raw);
    expect(grouped.filter((g) => g.kind === "hook")).toHaveLength(1);
    expect(grouped.find((g) => g.kind === "hook")?.sources).toEqual(["claude", "agy"]);
    expect(grouped.filter((g) => g.kind === "instruction")).toHaveLength(2);
  });
});

describe("aggregateProjectOwnItems", () => {
  it("groups duplicate project-level assets across agent folders", () => {
    const raw: ProjectOwnItem[] = [
      { kind: "skill", executor: "claude", name: "deploy", path: ".claude/skills/deploy", summary: "Deploy app" },
      {
        kind: "skill",
        executor: "shared-agents",
        name: "deploy",
        path: ".agents/skills/deploy",
        summary: "Deploy app",
      },
    ];
    const grouped = aggregateProjectOwnItems(raw);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.sources).toEqual(["shared-agents", "claude"]);
    expect(grouped[0]?.paths).toEqual([".claude/skills/deploy", ".agents/skills/deploy"]);
  });
});

describe("formatCompactCount", () => {
  it("formats install counts concisely", () => {
    expect(formatCompactCount(4_710_083)).toBe("4.7M");
    expect(formatCompactCount(12_300_000)).toBe("12M");
    expect(formatCompactCount(966_885)).toBe("967k");
    expect(formatCompactCount(12_400)).toBe("12.4k");
    expect(formatCompactCount(850)).toBe("850");
    expect(formatCompactCount(null)).toBeNull();
  });
});
