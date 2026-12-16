import { describe, expect, it } from "vitest";
import {
  computeCriticalPath,
  detectDagCycles,
  extractInlineRamulusReport,
  formatAssignmentPrompt,
} from "./orchestration.ts";
import { estimateTokens } from "./skills.ts";

describe("orchestration DAG rules and prompt formatting", () => {
  it("detects direct and transitive cycles cleanly", () => {
    expect(
      detectDagCycles([
        { id: "a", dependsOn: [] },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["a", "b"] },
      ]),
    ).toBeNull();

    const cycle = detectDagCycles([
      { id: "t1", dependsOn: ["t2"] },
      { id: "t2", dependsOn: ["t3"] },
      { id: "t3", dependsOn: ["t1"] },
    ]);
    expect(cycle).not.toBeNull();
    expect(cycle?.at(0)).toBe(cycle?.at(-1));
  });

  it("computes longest critical path on acyclic DAG", () => {
    const path = computeCriticalPath([
      { id: "explore", dependsOn: [], weight: 2 },
      { id: "api", dependsOn: ["explore"], weight: 5 },
      { id: "ui", dependsOn: ["explore"], weight: 2 },
      { id: "verify", dependsOn: ["api", "ui"], weight: 3 },
    ]);
    expect(path).toEqual(["explore", "api", "verify"]);
  });

  it("formats compact reference-first assignment prompt without duplicating full conversations", () => {
    const prompt = formatAssignmentPrompt({
      assignmentId: "asgn_1",
      coordinationId: "cord_1",
      fromAgentId: "a_coord",
      depth: 1,
      profile: "worker",
      suiteName: "coding",
      context: {
        objective: "Implement auth middleware",
        background: "Use AgentAccessService",
        decisions: ["No raw fetch in CLI"],
        constraints: ["Keep user home untouched"],
        acceptanceCriteria: ["Tests pass"],
        refs: [
          { kind: "file", workspaceId: "w_1", path: "apps/host/src/server.ts", lines: [285, 310] },
          { kind: "report", assignmentId: "asgn_0", reportId: "rpt_0" },
        ],
      },
    });
    expect(prompt).toContain("id=asgn_1");
    expect(prompt).toContain('"$RAMULUS_CLI_BIN" agent reports --report rpt_0 --json');
    expect(prompt).toContain('"$RAMULUS_CLI_BIN" agent report --status');
    expect(estimateTokens(prompt)).toBeLessThan(250);

    const roPrompt = formatAssignmentPrompt({
      assignmentId: "asgn_ro",
      coordinationId: "cord_1",
      fromAgentId: "a_coord",
      depth: 1,
      profile: "researcher",
      suiteName: "parallel-fanout",
      permissionMode: "read-only",
      context: {
        objective: "Inspect exports",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
    });
    expect(roPrompt).toContain("```ramulus-report");
    expect(prompt).toContain("```ramulus-report");
    expect(
      extractInlineRamulusReport(
        'Summary text\n```ramulus-report\n{"status":"done","summary":"Found add, multiply, slugify","findings":[{"severity":"info","title":"Exports","detail":"3 functions"}]}\n```',
      ),
    ).toEqual({
      status: "done",
      summary: "Found add, multiply, slugify",
      findings: [{ severity: "info", title: "Exports", detail: "3 functions" }],
      artifacts: [],
      nextAction: null,
    });

    // Inline upstream report summary + derived worktree location rendered directly on Turn 1
    const hydratedPrompt = formatAssignmentPrompt({
      assignmentId: "asgn_rev",
      coordinationId: "cord_1",
      fromAgentId: "a_coord",
      depth: 1,
      profile: "reviewer",
      suiteName: "coding",
      permissionMode: "read-only",
      context: {
        objective: "Review reverse() implementation",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [
          {
            kind: "report",
            assignmentId: "asgn_build",
            reportId: "rpt_build",
            status: "done",
            summary: "Added reverse() in src/index.ts; 12/12 tests passing",
            branch: "feat/add-reverse",
            workspacePath: "/tmp/wt/add-reverse",
          },
        ],
      },
    });
    expect(hydratedPrompt).toContain("upstream report (done): Added reverse() in src/index.ts; 12/12 tests passing");
    expect(hydratedPrompt).toContain("[worktree feat/add-reverse @ /tmp/wt/add-reverse]");
    expect(hydratedPrompt).toContain('"$RAMULUS_CLI_BIN" agent reports --report rpt_build --json');

    // extractInlineRamulusReport normalizes status aliases & accepts string shorthand for findings/artifacts
    expect(
      extractInlineRamulusReport(
        '```ramulus-report\n{"status":"completed","summary":"Built reverse()","findings":["All 12 tests pass"],"artifacts":["src/index.ts","test/index.test.ts"]}\n```',
      ),
    ).toEqual({
      status: "done",
      summary: "Built reverse()",
      findings: [{ severity: "info", title: "All 12 tests pass", detail: "" }],
      artifacts: [
        { kind: "file", label: "src/index.ts", ref: "src/index.ts" },
        { kind: "file", label: "test/index.test.ts", ref: "test/index.test.ts" },
      ],
      nextAction: null,
    });
    expect(
      extractInlineRamulusReport('```ramulus-report\n{"status":"error","summary":"Build failed"}\n```'),
    ).toMatchObject({ status: "failed", summary: "Build failed" });
  });
});
