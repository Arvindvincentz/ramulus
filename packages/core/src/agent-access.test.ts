import { describe, expect, it } from "vitest";
import {
  AgentAccessSummary,
  COMPUTER_CAPACITY_TAGS,
  isCompanionPrincipalReadOnly,
  resolveCompanionWorkspaceAccess,
} from "./agent-access.ts";
import {
  AgentAccessMode,
  AgentAdoptionSummary,
  AgentScopeFence,
  GuidanceScenario,
  LibraryAdoption,
  PERMISSION_MODE_RANK,
  PermissionMode,
  RamulusEnvContext,
} from "./index.ts";

describe("unified permission mode, access summary, and companion capabilities", () => {
  it("orders PermissionMode monotonically from read-only to full and validates AgentScopeFence", () => {
    expect(PermissionMode.options).toEqual(["read-only", "ask", "auto", "full"]);
    expect(PERMISSION_MODE_RANK["read-only"]).toBeLessThan(PERMISSION_MODE_RANK.ask);
    expect(PERMISSION_MODE_RANK.ask).toBeLessThan(PERMISSION_MODE_RANK.auto);
    expect(PERMISSION_MODE_RANK.auto).toBeLessThan(PERMISSION_MODE_RANK.full);
    expect(AgentAccessMode.options).toEqual(["workspace", "read-only"]);

    const specFence = AgentScopeFence.parse({
      kind: "spec",
      allowedSourceIds: ["src_1"],
      allowedRelativePrefixes: ["changes/feat/"],
      allowCodeWrite: false,
      changeId: "chg_1",
    });
    expect(specFence).toEqual({
      kind: "spec",
      allowedSourceIds: ["src_1"],
      allowedRelativePrefixes: ["changes/feat/"],
      allowCodeWrite: false,
      changeId: "chg_1",
    });

    const summary = AgentAccessSummary.parse({
      readOnly: true,
      depth: 0,
      allowedPeerHostIds: [],
      scopeFence: specFence,
    });
    expect(summary.readOnly).toBe(true);
    expect(summary.scopeFence).toEqual(specFence);
    expect(COMPUTER_CAPACITY_TAGS).toContain("computer:ready");
  });

  it("validates GuidanceScenario, RamulusEnvContext, LibraryAdoption, and AgentAdoptionSummary contracts", () => {
    expect(GuidanceScenario.options).toEqual(expect.arrayContaining(["default", "spec", "orchestration", "companion"]));
    const envCtx = RamulusEnvContext.parse({
      hostName: "MacBook-Pro",
      workspaceName: "ramulus",
      isGit: true,
      gitBranch: "main",
      isWorktree: false,
      siblingWorktreeCount: 2,
      activeSpecChangeCount: 1,
      planCount: 3,
      peerHostCount: 2,
    });
    expect(envCtx.gitBranch).toBe("main");
    expect(() => RamulusEnvContext.parse({ activeSpecChangeCount: -1 })).toThrow();

    const parsedAdoption = LibraryAdoption.parse({
      instructions: "## Ramulus Environment",
      skills: [],
      servers: [],
    });
    expect(parsedAdoption.guidanceScenario).toBe("default");
    expect(parsedAdoption.hooks).toEqual([]);

    const parsedSummary = AgentAdoptionSummary.parse({
      adoptedAt: 1000,
      cliVersion: "0.1.0",
      suite: null,
      profile: null,
      skills: [],
      instructionBytes: 22,
      l0Tokens: 6,
      mcpNames: [],
      hookNames: [],
    });
    expect(parsedSummary.guidanceScenario).toBe("default");
    expect(parsedSummary.systemRouter).toBe(true);
  });

  it("resolves simplified 2-tier Companion workspace access and read-only triage clamping", () => {
    expect(isCompanionPrincipalReadOnly({ readOnly: false })).toBe(false);
    expect(isCompanionPrincipalReadOnly({ readOnly: true })).toBe(true);
    expect(isCompanionPrincipalReadOnly({ readOnly: false, untrustedSource: true })).toBe(true);
    expect(isCompanionPrincipalReadOnly({ readOnly: false, grantCap: "readonly_triage" })).toBe(true);

    expect(
      resolveCompanionWorkspaceAccess(
        [
          { scopeKind: "project", scopeId: "p-1", access: "read-only" },
          { scopeKind: "workspace", scopeId: "ws-1", access: "workspace" },
        ],
        { projectId: "p-1", workspaceId: "ws-1" },
      ),
    ).toBe("workspace");
    expect(resolveCompanionWorkspaceAccess([], { projectId: "p-1", workspaceId: "ws-2" }, "all_workspaces")).toBe(
      "workspace",
    );
    expect(resolveCompanionWorkspaceAccess([], { projectId: "p-1", workspaceId: "ws-2" }, "readonly_all")).toBe(
      "read-only",
    );
    expect(resolveCompanionWorkspaceAccess([], { projectId: "p-1", workspaceId: "ws-2" }, "deny_all")).toBe("none");
  });
});
