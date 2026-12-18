import { type InstructionSetPreview, NativeSyncStatus } from "@ramulus/core";
import { expect, it } from "vitest";
import { switchOutcome } from "./ConfigurationReview.tsx";

const base: InstructionSetPreview["changes"][number] = {
  executor: "codex",
  workspaceId: "ws",
  workspaceName: "Demo",
  file: "/project/AGENTS.md",
  state: "write",
  added: ["New"],
  removed: ["Old"],
};
const mirror = { ...base, file: "/other/AGENTS.md" };
const status = NativeSyncStatus.parse({
  enabled: true,
  executors: [],
  lastSyncedAt: 5,
  backupsDir: "",
  backups: [],
  projects: [],
  problems: [],
  instructionFiles: [{ path: base.file, setId: "next", executor: "codex", workspaceId: "ws" }],
});
it("never promotes a primary write to a mirror, another set or a withdrawn path", () => {
  expect(switchOutcome(base, "next", status)).toBe("written");
  expect(switchOutcome(base, "previous", status)).toBe("unverified");
  expect(switchOutcome(mirror, "next", status)).toBe("unverified");
  expect(switchOutcome({ ...mirror, state: "withdraw" }, "next", status)).toBe("unverified");
  expect(
    switchOutcome({ ...mirror, state: "withdraw" }, "next", { ...status, withdrawnInstructionFiles: [mirror.file] }),
  ).toBe("withdrawn");
});
it("keeps errors scoped to the exact path, and distinguishes local control from delivery", () => {
  const failed = {
    ...status,
    problems: [
      {
        executor: "codex",
        path: mirror.file,
        kind: "instruction" as const,
        id: "missing",
        workspaceId: "ws",
        name: "AGENTS.md",
        entryId: null,
        code: "io_error" as const,
        message: "failure",
        detectedAt: 123,
      },
    ],
  };
  expect(switchOutcome(mirror, "next", failed)).toBe("conflict");
  expect(switchOutcome(base, "next", failed)).toBe("written");
  expect(switchOutcome({ ...base, state: "local" }, "next", status)).toBe("local");
});
