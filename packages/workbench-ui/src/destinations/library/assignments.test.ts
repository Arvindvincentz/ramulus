import {
  type AgentProfile,
  EXECUTOR_DISPLAY_ORDER,
  type ExecutorInfo,
  type LibraryEntry,
  libraryProfileExecutor,
  NativeSyncStatus,
} from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { type Assignment, AssignmentQueue, rowChanges } from "./assignments.ts";
import { libraryAgents, targetEligibility } from "./target-catalog.ts";

const exec = (id: string, status: ExecutorInfo["readiness"]["status"] = "ready") =>
  ({
    id,
    name: id,
    kind: "external",
    readiness: { status },
    capabilities: { mcpCapabilities: { sse: false }, nativeSubagents: id === "claude" },
  }) as ExecutorInfo;
const entry: LibraryEntry = {
  id: "review",
  createdAt: 1,
  revision: 1,
  resource: { kind: "skill", name: "review", description: "Review", text: "Review carefully" },
  targets: [],
};
const status = NativeSyncStatus.parse({
  supportsAssignment: true,
  enabled: true,
  lastSyncedAt: null,
  backups: [],
  backupsDir: "",
  problems: [],
  executors: [
    {
      executor: "unregistered",
      installed: true,
      enabled: true,
      supportedKinds: ["skill"],
      appliedCount: 0,
      lastSyncedAt: null,
      paths: {},
    },
  ],
});
describe("Library assignment eligibility", () => {
  it("keeps launch profiles, custom executors and removable stale assignments beyond the fifth Agent", () => {
    const profile = { id: "work", executor: "codex", name: "Work" } as AgentProfile;
    const catalog = libraryAgents(
      [
        ...EXECUTOR_DISPLAY_ORDER.map((id) => exec(id)),
        exec("host~custom%2Fwriter"),
        exec("not-here", "not-installed"),
      ],
      status,
      [profile],
    );
    expect(catalog.get("custom/writer")?.name).toBe("host~custom%2Fwriter");
    expect(rowChanges(entry, catalog, null, status, true).map((c) => c.executor)).toEqual([
      ...EXECUTOR_DISPLAY_ORDER,
      "custom/writer",
      libraryProfileExecutor("codex", "work"),
    ]);
    expect(
      rowChanges({ ...entry, targets: [{ executor: "gone", workspaceId: null }] }, catalog, null, status, false),
    ).toEqual([{ executor: "gone", enabled: false }]);
    expect(rowChanges({ ...entry, disabled: true }, catalog, null, status, true)).toEqual([]);
    expect(
      rowChanges(
        { ...entry, targets: [{ executor: "codex", workspaceId: null, pinnedRevision: 1 }] },
        catalog,
        "ws",
        status,
        true,
      ).some((c) => c.executor === "codex"),
    ).toBe(false);
  });
  it("separates native config capability from session transport and preflights each resource", () => {
    const agents = libraryAgents([exec("claude"), exec("codex")], status);
    expect([...agents.keys()]).toEqual(["codex", "claude"]);
    const stale = libraryAgents([exec("unregistered", "not-installed")], status);
    expect(rowChanges(entry, stale, null, status, true)).toEqual([]);
    expect(targetEligibility(agents.get("codex"), { kind: "mcp", server: { transport: "sse" } }, null, status)).toBe(
      "library.delivery.transport",
    );
    expect(
      targetEligibility(agents.get("codex"), { kind: "mcp", server: { transport: "stdio" } }, null, status),
    ).toBeUndefined();
    expect(targetEligibility(agents.get("claude"), { kind: "profile" }, null, status)).toBeUndefined();
    expect(targetEligibility(agents.get("codex"), { kind: "profile" }, null, status)).toBe(
      "library.delivery.unsupported",
    );
  });
  it("waits for the first receipt, coalesces by slot and aborts on refusal", async () => {
    const writes: Assignment[][] = [];
    const finish = vi.fn();
    let accepted = true;
    const q = new AssignmentQueue(async (batch) => {
      writes.push(batch);
      return accepted;
    }, finish);
    const on = { executor: "codex", enabled: true },
      off = { ...on, enabled: false },
      other = { executor: "claude", enabled: true };
    const pending = q.push([on]);
    void q.push([other, on]);
    void q.push([off]);
    expect(writes).toEqual([[on]]);
    await pending;
    expect(writes).toEqual([[on], [other, off]]);
    accepted = false;
    const rejected = q.push([on]);
    void q.push([off]);
    await rejected;
    expect(writes).toEqual([[on], [other, off], [on]]);
    expect(finish).toHaveBeenCalledTimes(2);
  });
});
