import type { Spec } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  buildSpecImplementBundle,
  buildSpecRevisePrompt,
  buildSpecScaffold,
  buildSpecVerifyPrompt,
  classifySpecFileRole,
  extractSpecLinks,
  parseSpecMarkdown,
  slugifySpecName,
  sortSpecFiles,
  toggleSpecTask,
  updateFrontmatter,
  validateSpec,
} from "./index.ts";

const sampleSpec: Spec = {
  id: "spc-1",
  scope: "project",
  projectId: "p-1",
  workspaceId: "w-1",
  repoKey: "repo-1",
  storageKind: "managed",
  rootPath: "/tmp/specs/auth-flow",
  slug: "auth-flow",
  title: "Auth Flow",
  status: "active",
  linkedAgentIds: [],
  coordinationId: null,
  taskTotal: 2,
  taskDone: 1,
  lastVerify: null,
  updatedAt: 1000,
};

describe("@ramulus/spec", () => {
  it("parses frontmatter, headings, checklists, Mermaid blocks, and toggles tasks losslessly", () => {
    const md = `---
title: "Auth Flow"
status: active
---

# Ignored H1

## Acceptance Criteria

- [ ] [#T1] Add token refresh
- [x] Verify expiry

\`\`\`mermaid
flowchart LR
  A["Client"] --> B["Host"]
\`\`\`
`;
    const parsed = parseSpecMarkdown(md);
    expect(parsed.title).toBe("Auth Flow");
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.tasks[0]?.explicitId).toBe("T1");
    expect(parsed.tasks[0]?.checked).toBe(false);
    expect(parsed.tasks[1]?.checked).toBe(true);
    expect(parsed.mermaidBlocks[0]?.valid).toBe(true);

    const toggled = toggleSpecTask(md, { taskKey: "T1" }, true);
    expect(toggled.updated).toBe(true);
    expect(toggled.content).toContain("- [x] [#T1] Add token refresh");

    const fmUpdated = updateFrontmatter(md, { status: "archived" });
    expect(fmUpdated).toContain("status: archived");
    expect(fmUpdated).toContain('title: "Auth Flow"');
  });

  it("extracts relative doc links & code anchors while ignoring inline and fenced code", () => {
    const md = `# Design

See [Proposal](./proposal.md) and [Missing](./missing.md) and [Server](apps/host/src/server.ts#L10-L25).
Inline \`[Fake](./fake.md)\` should be ignored.
\`\`\`md
[Fenced](./fenced.md)
\`\`\`
`;
    const { docLinks, codeAnchors } = extractSpecLinks(md, "design.md");
    expect(docLinks.map((l) => l.targetPath)).toEqual(["proposal.md", "missing.md"]);
    expect(codeAnchors).toHaveLength(1);
    expect(codeAnchors[0]).toMatchObject({
      targetPath: "apps/host/src/server.ts",
      lineStart: 10,
      lineEnd: 25,
    });
  });

  it("scaffolds both single-file and standard multi-file Spec formats and sorts roles canonically", () => {
    const single = buildSpecScaffold({ title: "Quick Fix", template: "single", summary: "Fix edge case" });
    expect(single.slug).toBe("quick-fix");
    expect(single.files.map((f) => f.relPath)).toEqual(["spec.md"]);

    const standard = buildSpecScaffold({ title: "Companion V2", template: "standard" });
    expect(standard.files.map((f) => f.relPath)).toEqual(["proposal.md", "design.md", "spec.md", "tasks.md"]);

    const sorted = sortSpecFiles(
      ["notes.md", "tasks.md", "design.md", "proposal.md", "spec.md"].map((relPath) => ({
        relPath,
        role: classifySpecFileRole(relPath),
      })),
    );
    expect(sorted.map((f) => f.relPath)).toEqual(["proposal.md", "design.md", "spec.md", "tasks.md", "notes.md"]);
    expect(slugifySpecName("  Hello / World! ")).toBe("hello-world");

    const escaped = buildSpecScaffold({ title: 'Path C:\\tmp "quoted"\ninjected: true', template: "single" });
    expect(escaped.files[0]?.content).toContain('title: "Path C:\\\\tmp \\"quoted\\" injected: true"');
  });

  it("validates Specs with the 4 practical rules (non-empty, Mermaid, links/code anchors, acceptance)", () => {
    const report = validateSpec({
      spec: { id: "spc-1", status: "archived" },
      files: [
        {
          relPath: "design.md",
          content: `# Design
See [Missing](./nope.md) and [Code](src/missing.ts#L10) and [Short](src/short.ts#L99).
\`\`\`mermaid
unsupportedDiagram
  A --> B
\`\`\`
- [ ] [#T1] Pending task
`,
        },
      ],
      resolveCodeAnchor: (p) => (p === "src/short.ts" ? { exists: true, lineCount: 20 } : { exists: false }),
    });

    expect(report.ok).toBe(false);
    expect(report.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["invalid_mermaid", "broken_link", "unchecked_tasks"]),
    );
    expect(report.issues.filter((i) => i.code === "broken_link")).toHaveLength(3);
  });

  it("builds implement ContextBundle, revise prompt, and verify reviewer prompt", () => {
    const files = [
      { relPath: "spec.md", content: "# Auth Flow\n\n## Acceptance Criteria\n- Token rotates cleanly." },
      { relPath: "tasks.md", content: "- [ ] [#T1] Implement rotation\n- [x] [#T2] Write docs" },
    ];
    const bundle = buildSpecImplementBundle({ spec: sampleSpec, files });
    expect(bundle.objective).toBe("Implement Spec: Auth Flow");
    expect(bundle.acceptanceCriteria).toHaveLength(1);
    expect(bundle.acceptanceCriteria[0]).toContain("T1");
    expect(bundle.refs).toHaveLength(2);

    const revise = buildSpecRevisePrompt({ spec: sampleSpec, relPath: "design.md", instructions: "Simplify schema" });
    expect(revise).toContain("Planning Boundary ACTIVE");
    expect(revise).toContain("Simplify schema");

    const verify = buildSpecVerifyPrompt({ spec: sampleSpec, files });
    expect(verify).toContain("Independent Reviewer");
    expect(verify).toContain("ramulus spec verify-record spc-1");
    expect(verify).toContain("T1");
  });
});
