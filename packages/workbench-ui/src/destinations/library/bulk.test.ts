import type { LibraryEntry } from "@ramulus/core";
import { expect, it } from "vitest";
import {
  assignmentPlan,
  bulkCandidates,
  changeSelection,
  entryChunks,
  needsHookApproval,
  portableLibraryItem,
  selectRange,
} from "./bulk.ts";

const skill = (id: string, options: Partial<LibraryEntry> = {}): LibraryEntry => ({
  id,
  revision: 1,
  createdAt: 1,
  targets: [],
  resource: { kind: "skill", name: id, text: id, description: id },
  ...options,
});
const agent = { name: "Codex", id: "codex", logo: "codex", installed: true };
const here = { workspaceId: "ws", executor: "codex" };
const global = { workspaceId: null, executor: "codex" };

it("selects only matches, preserving hidden picks through invert and deselect", () => {
  const selected = new Set(["hidden", "b"]);
  expect([...changeSelection(selected, ["a", "b", "a"], "invert")]).toEqual(["hidden", "a"]);
  expect([...changeSelection(selected, ["a", "b"], "remove")]).toEqual(["hidden"]);
  expect([...changeSelection(selected, ["b", "c"], "add")]).toEqual(["hidden", "b", "c"]);
  expect([...selected]).toEqual(["hidden", "b"]);
});
it("handles reverse ranges, shift deselect, and anchors filtered out of the visible order", () => {
  const order = ["one", "two", "three", "four"];
  const span = selectRange(new Set(["three"]), order, "one", "three");
  expect([...span].sort()).toEqual(["one", "three", "two"]);
  expect([...selectRange(span, order, "two", "one")]).toEqual(["three"]);
  expect([...selectRange(new Set(["a"]), order, "two", "a")]).toEqual(["a", "two"]);
});

it.each([0, 1, 199, 200, 201, 400, 401, 1001])(
  "partitions %i rows exactly once, keeping order and revision",
  (count) => {
    const entries = Array.from({ length: count }, (_, i) => ({ entryId: String(i), revision: i + 1 }));
    const parts = entryChunks(entries);
    expect(parts.length).toBe(Math.ceil(count / 200));
    expect(parts.every((p) => p.length > 0 && p.length <= 200)).toBe(true);
    expect(parts.flat()).toEqual(entries);
  },
);

it("keeps local and global pause independent and ignores no-op edits", () => {
  const entries = [
    skill("a"),
    skill("b", { disabled: true }),
    skill("c", { offHere: true }),
    skill("d", { disabled: true, offHere: true }),
  ];
  const ids = (a: Parameters<typeof bulkCandidates>[1]) => bulkCandidates(entries, a).map((e) => e.id);
  expect(ids("pause")).toEqual(["a", "c"]);
  expect(ids("resume")).toEqual(["b", "d"]);
  expect(ids("offHere")).toEqual(["a", "b"]);
  expect(ids("onHere")).toEqual(["c", "d"]);
  expect(ids("delete")).toHaveLength(4);
});
it("offers group assignment for an entirely ungrouped selection and skips unchanged entries", () => {
  const a = skill("a"),
    b = skill("b", { group: "Build" });
  expect(bulkCandidates([a], "group")).toEqual([a]);
  expect(bulkCandidates([a, b], "group", "Build")).toEqual([a]);
  expect(bulkCandidates([a, b], "ungroup")).toEqual([b]);
});
it("restores explicit enables and disables without touching inherited rows or a different workspace", () => {
  const rows = [
    skill("inherited", { targets: [global] }),
    skill("local", { targets: [here] }),
    skill("disabled", { targets: [global, { ...here, mode: "disable" }] }),
    skill("other", { targets: [{ ...here, workspaceId: "elsewhere" }] }),
    skill("paused", { targets: [here], disabled: true }),
    skill("local-off", { targets: [here], offHere: true }),
  ];
  const result = assignmentPlan(rows, agent, "ws", null, false);
  expect(result.inherit.map((e) => e.id)).toEqual(["local", "disabled"]);
  expect(result.disable.map((e) => e.id)).toEqual(["inherited", "local"]);
  expect(assignmentPlan(rows, agent, null, null, false).inherit).toEqual([]);
  expect(assignmentPlan(rows, { ...agent, installed: false }, "ws", null, false).enable).toEqual([]);
});
it("requires Hook approval on activation or when restoring global execution", () => {
  const hook = skill("hook", {
    resource: {
      kind: "hook",
      name: "check",
      command: "echo test",
      event: "before-tool",
      matcher: "",
      timeout: 15,
    },
    targets: [global, { ...here, mode: "disable" }],
  });
  expect(needsHookApproval(hook, "codex", "inherit")).toBe(true);
  expect(needsHookApproval(hook, "codex", "enable")).toBe(true);
  expect(needsHookApproval(hook, "codex", "disable")).toBe(false);
  expect(needsHookApproval({ ...hook, targets: [here] }, "codex", "inherit")).toBe(false);
});
it("exports selected Library content without local paths, grants, targets or named header credentials", () => {
  const item = skill("api", {
    targets: [here],
    resource: {
      kind: "mcp",
      name: "api",
      server: {
        transport: "http",
        url: "https://example.org",
        bearerTokenEnv: null,
        bearerCredentialId: "local-id",
        headers: [{ name: "X-Api-Key", value: "private" }],
        oauth: { mode: "app", clientSecretCredentialId: "private" },
        headerAccounts: [{ id: "private", label: "dev", headers: [{ name: "Auth", value: "private" }] }],
      },
    },
  });
  const portable = JSON.stringify(portableLibraryItem(item));
  expect(portable).not.toMatch(/private|credential|targets|local-id/i);
  expect(portable).toContain("X_Api_Key");
  expect(JSON.stringify(item)).toContain("private");
  expect(
    portableLibraryItem(
      skill("a", {
        resource: { kind: "skill", name: "a", description: "demo", text: "hello", linkedDir: "/host/skills" },
      }),
    )?.resource,
  ).not.toHaveProperty("linkedDir");
});

it("removes local bindings inside profiles and suites, skipping an unsafe enclosing item", () => {
  const linked = {
    kind: "skill" as const,
    name: "linked",
    description: "docs",
    text: "notes",
    linkedDir: "/sentinel/dir",
  };
  const server = {
    transport: "http" as const,
    url: "https://example.org/mcp",
    headers: [{ name: "Authorization", value: "sentinel-header" }],
    bearerTokenEnv: null,
    headerAccounts: [{ id: "sentinel-id", label: "private", headers: [] }],
  };
  const profile = {
    kind: "profile" as const,
    name: "owner",
    description: "Owner",
    text: "Role",
    bundledSkills: [linked],
    bundledMcp: [{ name: "issues", server }],
  };
  const suite = {
    kind: "suite" as const,
    name: "team",
    text: "Team",
    description: "Team",
    orchestration: {
      schemaVersion: 1 as const,
      mode: "single" as const,
      entryProfile: "owner",
      worktreePolicy: "optional" as const,
      acceptanceGates: [],
      delegationRules: [],
    },
    profiles: [profile],
    sharedSkills: [linked],
  };
  for (const resource of [suite, profile]) {
    const clean = portableLibraryItem(skill("test", { resource }));
    expect(clean).not.toBeNull();
    expect(JSON.stringify(clean)).not.toMatch(/sentinel|linkedDir|headerAccounts/);
  }
  server.url += "?token=sentinel";
  for (const resource of [suite, profile]) expect(portableLibraryItem(skill("test", { resource }))).toBeNull();
});
