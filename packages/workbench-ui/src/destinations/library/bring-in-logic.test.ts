import type { LibraryEntry, LibraryPluginEntry, NativeInventoryItem, NativePluginInventoryItem } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import {
  describeBringInOutcome,
  executeNativeBringIn,
  filterUnmanagedNativeItems,
  isNativePluginManaged,
  partitionBringInGroups,
} from "./bring-in.ts";

describe("bring-in shared orchestration helpers", () => {
  it("deduplicates managed Claude name@marketplace plugins and matching importSource cleanly", () => {
    const managed: LibraryPluginEntry[] = [
      {
        name: "frontend-design",
        title: "Frontend Design",
        description: "",
        format: "claude",
        version: "1.0.0",
        source: "/home/.claude/plugins/cache/frontend-design",
        repo: null,
        ref: null,
        subpath: null,
        commit: null,
        installedAt: 1,
        updatedAt: 1,
        disabled: false,
        dirPath: "/data/plugins/frontend-design",
        entryIds: [],
        counts: { skills: 1, mcp: 0, hooks: 0, profiles: 0, instructions: 0 },
        nativeDoubleLoadWarning: null,
      },
    ];
    const nativeMatchBySlug: NativePluginInventoryItem = {
      format: "claude",
      name: "frontend-design@claude-plugins-official",
      version: "1.0.0",
      path: "/other/path",
      enabled: true,
      managedByRamulus: false,
      description: "",
      importSource: "/other/path",
    };
    const nativeUnrelated: NativePluginInventoryItem = {
      format: "codex",
      name: "security-audit",
      version: "0.2.0",
      path: "/home/.codex/plugins/security-audit",
      enabled: true,
      managedByRamulus: false,
      description: "",
      importSource: "/home/.codex/plugins/security-audit",
    };
    expect(isNativePluginManaged(nativeMatchBySlug, managed)).toBe(true);
    expect(isNativePluginManaged(nativeUnrelated, managed)).toBe(false);
  });

  it("filters unmanaged native items by kind and executor, and batches handOver + importBatch + plugins in executeNativeBringIn", async () => {
    const items: NativeInventoryItem[] = [
      {
        executor: "shared-agents",
        kind: "skill",
        name: "release-check",
        path: "/home/.agents/skills/release-check",
        summary: "Release checklist",
        managedByRamulus: false,
        libraryEntryId: null,
        homeOriginEligible: true,
      },
      {
        executor: "claude",
        kind: "mcp",
        name: "context7",
        path: "/home/.claude.json",
        summary: "https://mcp.context7.com/mcp",
        managedByRamulus: false,
        libraryEntryId: null,
      },
      {
        executor: "claude",
        kind: "hook",
        name: "guard/PreToolUse#1",
        path: "/home/.claude/settings.json",
        summary: "PreToolUse · Bash · echo ok",
        managedByRamulus: false,
        libraryEntryId: null,
        meta: { nativeEvent: "PreToolUse", event: "before-tool" },
      },
      {
        executor: "codex",
        kind: "mcp",
        name: "already-in-lib",
        path: "/home/.codex/config.toml",
        summary: "https://already.example/mcp",
        managedByRamulus: false,
        libraryEntryId: null,
      },
    ];
    const entries: LibraryEntry[] = [
      {
        id: "lib-existing",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        targets: [],
        resource: {
          kind: "mcp",
          name: "already-in-lib",
          server: { transport: "http", url: "https://already.example/mcp", bearerTokenEnv: null },
        },
      },
    ];

    const allGroups = filterUnmanagedNativeItems(items, entries);
    expect(allGroups.map((g) => g.name).sort()).toEqual(["context7", "guard/PreToolUse#1", "release-check"]);

    const claudeOnly = filterUnmanagedNativeItems(items, entries, { executor: "claude" });
    expect(claudeOnly.map((g) => g.name).sort()).toEqual(["context7", "guard/PreToolUse#1"]);

    const handOverSpy = vi.fn(async () => ({
      handedOver: [{ entryId: "lib-1", name: "release-check", homeOrigin: "/home/.agents/skills/release-check" }],
      status: {} as never,
    }));
    const batchSpy = vi.fn(async (specs) => ({
      imported: specs.map((s: { kind: string; name: string }, i: number) => ({
        entryId: `lib-b-${i}`,
        kind: s.kind,
        name: s.name,
      })),
      skipped: [],
      status: null,
    }));
    const pluginSpy = vi.fn(async () => ({ installed: [{ name: "audit" } as never], skipped: [] }));

    const client = {
      libraryNativeHandOver: handOverSpy,
      libraryNativeImportBatch: batchSpy,
      libraryPluginsInstall: pluginSpy,
    };

    const part = partitionBringInGroups(allGroups, client);
    expect(part.handOverGroups).toHaveLength(1);
    expect(part.importGroups).toHaveLength(2);
    expect(part.actionableCount).toBe(3);

    const outcome = await executeNativeBringIn({
      client,
      groups: allGroups,
      plugins: [
        {
          format: "codex",
          name: "audit",
          version: "1.0.0",
          path: "/home/.codex/plugins/audit",
          enabled: true,
          managedByRamulus: false,
          description: "",
          importSource: "/home/.codex/plugins/audit",
        },
        {
          format: "claude",
          name: "readonly@official",
          version: null,
          path: "/home/.claude/settings.json",
          enabled: true,
          managedByRamulus: false,
          description: "",
          importSource: null,
        },
      ],
    });

    expect(handOverSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(pluginSpy).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      movedCount: 1,
      importedCount: 2,
      pluginCount: 1,
      skippedCount: 0,
      hooksImported: 1,
      errors: [],
    });

    const t = ((key: string, params?: Record<string, unknown>) =>
      `${key}:${JSON.stringify(params ?? {})}`) as unknown as Parameters<typeof describeBringInOutcome>[1];
    expect(describeBringInOutcome(outcome, t).okMessage).toContain("library.found.bringAllDone");
    expect(
      describeBringInOutcome(
        { movedCount: 0, importedCount: 2, pluginCount: 0, skippedCount: 0, hooksImported: 2, errors: [] },
        t,
      ).okMessage,
    ).toContain("library.found.bringAllHooksDone");
  });
});

it("aggregates identical same-name variants while keeping divergent variants safe", () => {
  const native: NativeInventoryItem = {
    kind: "skill",
    name: "review",
    executor: "codex",
    summary: "Local copy",
    path: "codex/skills/review",
    homeOriginEligible: true,
    managedByRamulus: false,
    libraryEntryId: "existing",
    meta: { skillVariant: "library", skillChangeCount: "1", skillChanges: "SKILL.md", fingerprint: "copy-a" },
  };
  const groups = filterUnmanagedNativeItems(
    [
      native,
      { ...native, executor: "claude", path: "claude/skills/review" },
      {
        ...native,
        executor: "gemini",
        path: "gemini/skills/review",
        meta: { ...native.meta, fingerprint: "copy-b" },
      },
      { ...native, managedByRamulus: true, executor: "shared-agents" },
    ],
    [],
  );
  expect(groups).toHaveLength(2);
  expect(groups.find((g) => g.occurrences.length === 2)?.sources).toEqual(["claude", "codex"]);
  const legacy = { skillVariant: "library", skillChangeCount: "1", skillChanges: "SKILL.md" };
  expect(
    filterUnmanagedNativeItems(
      [
        { ...native, meta: legacy },
        { ...native, executor: "claude", path: "claude/skills/review", meta: legacy },
      ],
      [],
    ),
  ).toHaveLength(2);
  expect(groups.every((g) => !g.canHandOver)).toBe(true);
  expect(
    partitionBringInGroups(groups, { libraryNativeHandOver: vi.fn(), libraryNativeImport: vi.fn() }).actionableCount,
  ).toBe(0);
});

it("bounds native requests, keeps copies together and retains earlier successes after a later failure", async () => {
  const items: NativeInventoryItem[] = Array.from({ length: 401 }, (_, i) => ({
    executor: "codex",
    kind: "mcp",
    name: `server-${i}`,
    path: "config.toml",
    summary: "server",
    managedByRamulus: false,
    libraryEntryId: null,
  }));
  const groups = filterUnmanagedNativeItems(items, []);
  const calls: number[] = [];
  const result = await executeNativeBringIn({
    groups,
    client: {
      libraryNativeImportBatch: async (specs) => {
        calls.push(specs.length);
        if (calls.length === 3) throw new Error("Last chunk failed");
        return {
          imported: specs.map((s) => ({ entryId: s.name, name: s.name, kind: s.kind })),
          skipped: [],
          status: null,
        };
      },
    },
  });
  expect(calls).toEqual([200, 200, 1]);
  expect(result.importedCount).toBe(400);
  expect(result.errors).toEqual(["Last chunk failed"]);
  const moves: number[] = [];
  const skills = filterUnmanagedNativeItems(
    items.slice(0, 67).flatMap((item) =>
      ["codex", "claude", "pi"].map((executor) => ({
        ...item,
        kind: "skill" as const,
        homeOriginEligible: true,
        executor,
        path: `/${executor}/skills/${item.name}`,
      })),
    ),
    [],
  );
  const outcome = await executeNativeBringIn({
    groups: skills,
    client: {
      libraryNativeHandOver: async (payload) => {
        moves.push(payload.length);
        const unique = new Set(payload.map((i) => i.name));
        expect(unique.size * 3).toBe(payload.length);
        return {
          handedOver: [...unique].map((name) => ({ entryId: name, name, homeOrigin: name })),
          status: {} as never,
        };
      },
    },
  });
  expect(moves).toEqual([198, 3]);
  expect(outcome.movedCount).toBe(67);
});
