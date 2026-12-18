import { type LibraryEntry, NativeSyncExecutorStatus, NativeSyncStatus } from "@ramulus/core";
import { expect, it } from "vitest";
import { inheritsParentTarget, readsSharedSkill, targetDetails } from "./target-catalog.ts";

const skill: LibraryEntry = {
  id: "host~review",
  createdAt: 10,
  revision: 2,
  targets: [{ executor: "claude", workspaceId: null }],
  resource: { kind: "skill", name: "review", text: "Review", description: "Review" },
};
const target = (workspaceId: string | null, shared?: boolean) => ({
  installed: true,
  id: "codex",
  logo: "codex",
  name: "Codex",
  native: NativeSyncExecutorStatus.parse({
    executor: "codex",
    enabled: true,
    readsSharedSkills: true,
    supportedKinds: ["skill"],
    paths: {},
    appliedCount: 1,
    lastSyncedAt: 15,
    appliedItems: [{ kind: "skill", entryId: "review", entryKey: "review", workspaceId, syncedAt: 15, shared }],
  }),
});
it("recognizes shared receipts only in their scope, separately from direct assignments", () => {
  expect(readsSharedSkill(skill, target(null, true), true)).toBe(true);
  expect(readsSharedSkill(skill, target(null, false), true)).toBe(false);
  expect(readsSharedSkill(skill, target(null), true)).toBe(true);
  expect(readsSharedSkill(skill, target(null), false)).toBe(false);
  expect(readsSharedSkill(skill, target("one", true), false, "host~one")).toBe(true);
  expect(readsSharedSkill(skill, target("one", true), true, "host~two")).toBe(false);
  expect(readsSharedSkill(skill, target("one", true), true)).toBe(false);
  expect(readsSharedSkill({ ...skill, createdAt: 16 }, target(null, true), true)).toBe(false);
});
it("uses the parent Agent's effective targets for a launch profile", () => {
  const profile = { installed: true, id: "@profile/claude/team", logo: "claude", name: "Claude · Team", profile: true };
  expect(inheritsParentTarget(skill, profile)).toBe(true);
  expect(
    inheritsParentTarget(
      { ...skill, targets: [...skill.targets, { executor: "claude", workspaceId: "one", mode: "disable" }] },
      profile,
      "one",
    ),
  ).toBe(false);
  expect(inheritsParentTarget(skill, { ...profile, profile: false })).toBe(false);
});

it("associates a file-level issue with all affected instruction targets only in their active workspace and set", () => {
  const entry: LibraryEntry = {
    ...skill,
    resource: { kind: "instruction", name: "Design", text: "Keep it simple", order: 1, setId: "team" },
    targets: [
      { workspaceId: "host~one", executor: "pi" },
      { workspaceId: "host~two", executor: "pi" },
    ],
  };
  const pi = { ...target("one"), id: "pi", logo: "pi", name: "Pi" };
  const file = "/project/AGENTS.override.md";
  const status = NativeSyncStatus.parse({
    enabled: true,
    lastSyncedAt: null,
    backups: [],
    backupsDir: "",
    executors: [pi.native],
    problems: [
      {
        id: "test-conflict",
        kind: "instruction",
        executor: "codex",
        affectedExecutors: ["codex", "pi"],
        instructionIssue: "shared_path",
        entryId: null,
        path: file,
        workspaceId: "one",
        name: "AGENTS.override.md",
        message: "A conflicting target",
        code: "unsupported_format",
        detectedAt: 16,
      },
    ],
  });
  const details = (workspace: string, setId: string) =>
    targetDetails((key) => key, pi, entry.resource, workspace, status, entry, setId);
  expect(details("host~one", "team")).toMatchObject({ problem: "library.protect.shared", path: file });
  expect(details("host~two", "team").problem).toBeUndefined();
  expect(details("host~one", "other").problem).toBeUndefined();
  for (const issue of status.problems) issue.affectedExecutors = ["codex"];
  expect(details("host~one", "team").problem).toBeUndefined();
});

it("resolves a workspace file from its exact instruction-set record and a Skill path from its own receipt", () => {
  const entry: LibraryEntry = {
    ...skill,
    resource: { kind: "instruction", name: "Design", text: "Keep it simple", order: 1, setId: "team" },
    targets: [{ workspaceId: "host~one", executor: "codex" }],
  };
  const agent = target("one");
  const file = "/project/AGENTS.override.md";
  const status = NativeSyncStatus.parse({
    enabled: true,
    lastSyncedAt: null,
    backups: [],
    backupsDir: "",
    executors: [agent.native],
    problems: [],
    instructionFiles: [
      { executor: "codex", workspaceId: "two", setId: "team", path: "wrong-scope" },
      { executor: "codex", workspaceId: "one", setId: "default", path: "wrong-set" },
      { executor: "pi", workspaceId: "one", setId: "team", path: "wrong-agent" },
      { executor: "codex", workspaceId: "one", setId: "team", path: file },
    ],
  });
  expect(targetDetails((k) => k, agent, entry.resource, "host~one", status, entry, "team").path).toBe(file);
  expect(targetDetails((k) => k, agent, entry.resource, "host~one", status, entry, "default").path).toBeUndefined();
  expect(
    targetDetails(
      (k) => k,
      agent,
      entry.resource,
      "host~one",
      { ...status, instructionFiles: undefined },
      entry,
      "team",
    ).path,
  ).toBeUndefined();
  const item = agent.native.appliedItems?.[0];
  if (!item) throw Error("Missing fixture receipt");
  item.path = "/project/.agents/skills/review";
  expect(
    targetDetails((k) => k, agent, skill.resource, "host~one", status, { ...skill, targets: entry.targets }).path,
  ).toBe(item.path);
});
