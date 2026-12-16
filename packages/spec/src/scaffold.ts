// Lightweight Markdown scaffolds preserving Ramulus's clean single-file & multi-file Spec format.
import type { SpecTemplate } from "@ramulus/core";
import { slugifySpecName } from "./markdown.ts";

export interface SpecScaffoldFile {
  relPath: string;
  content: string;
}

export interface SpecScaffoldResult {
  slug: string;
  files: SpecScaffoldFile[];
}

export function buildSpecScaffold(input: {
  title: string;
  slug?: string | undefined;
  template?: SpecTemplate | undefined;
  summary?: string | undefined;
  initialContent?: string | undefined;
}): SpecScaffoldResult {
  const slug = slugifySpecName(input.slug || input.title);
  const template = input.template ?? "standard";
  const summary = input.summary?.trim() || "Describe the goal, scope, and expected outcome.";
  const safeTitle = input.title.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");

  if (template === "single" || input.initialContent !== undefined) {
    const content =
      input.initialContent ??
      `---
title: "${safeTitle}"
status: active
---

# ${input.title}

## Objective

${summary}

## Design

- Outline the architecture, data flow, and edge cases.

## Acceptance Criteria

- [ ] [#T1] Define measurable behavior and verification checks
- [ ] [#T2] Implement and verify changes end to end
`;
    return {
      slug,
      files: [{ relPath: "spec.md", content }],
    };
  }

  return {
    slug,
    files: [
      {
        relPath: "proposal.md",
        content: `---
title: "${safeTitle}"
status: active
---

# Proposal: ${input.title}

## Problem & Motivation

${summary}

## Scope

- In scope:
- Out of scope:
`,
      },
      {
        relPath: "design.md",
        content: `# Design: ${input.title}

## Architecture

\`\`\`mermaid
flowchart LR
  A["Trigger"] --> B["Core Logic"] --> C["Verified Outcome"]
\`\`\`

## Key Decisions

- Trade-offs, constraints, and migration notes.
`,
      },
      {
        relPath: "spec.md",
        content: `# Specification: ${input.title}

## Requirements

- Describe concrete user-visible behavior and contracts.

## Acceptance Criteria

- Define how an independent reviewer should verify completion.
`,
      },
      {
        relPath: "tasks.md",
        content: `# Tasks: ${input.title}

- [ ] [#T1] Confirm design boundaries and affected contracts
- [ ] [#T2] Implement core changes and unit tests
- [ ] [#T3] Verify acceptance criteria and record evidence
`,
      },
    ],
  };
}
