// Reference-first handoff prompt & ContextBundle builders for Spec revise, implement, and verify flows.
import type { ContextBundle, Spec } from "@ramulus/core";
import { parseSpecMarkdown } from "./markdown.ts";

export interface SpecHandoffFile {
  relPath: string;
  content: string;
}

/** Builds a compact, reference-first ContextBundle for implementation dispatch (single agent, worktree, or suite). */
export function buildSpecImplementBundle(input: {
  spec: Spec;
  files: readonly SpecHandoffFile[];
  taskKeys?: readonly string[] | undefined;
  instructions?: string | undefined;
}): ContextBundle {
  const allTasks = input.files.flatMap((f) =>
    parseSpecMarkdown(f.content, f.relPath).tasks.map((t) => ({ ...t, relPath: f.relPath })),
  );
  const selectedTasks =
    input.taskKeys && input.taskKeys.length > 0
      ? allTasks.filter(
          (t) => input.taskKeys?.includes(t.key) || (t.explicitId && input.taskKeys?.includes(t.explicitId)),
        )
      : allTasks.filter((t) => !t.checked);

  const refs: ContextBundle["refs"] = input.files.map((f) => ({
    kind: "spec",
    specId: input.spec.id,
    relPath: f.relPath,
    note: `Spec file ${f.relPath}`,
  }));

  const criteria = selectedTasks.map((t) => `[${t.explicitId ?? t.key}] (${t.relPath}:${t.line}) ${t.text}`);
  if (criteria.length === 0) {
    criteria.push("Implement the requirements described in the Spec and verify with tests.");
  }

  const backgroundLines = [
    `Spec: "${input.spec.title}" (id=${input.spec.id}, scope=${input.spec.scope})`,
    `Read Spec files on demand via \`ramulus spec read ${input.spec.id} <file>\` or directly under \`${input.spec.rootPath}\`.`,
  ];
  if (input.instructions?.trim()) {
    backgroundLines.push(`Additional instructions: ${input.instructions.trim()}`);
  }

  return {
    objective: `Implement Spec: ${input.spec.title}`,
    background: backgroundLines.join("\n"),
    decisions: [],
    constraints: [
      "Keep edits aligned with the Spec design and existing repository conventions.",
      `Check off completed tasks ONLY after verifying them via \`ramulus spec task check ${input.spec.id} <task-key> --done\`.`,
      "Do not archive the Spec; archiving is human-only.",
    ],
    acceptanceCriteria: criteria,
    refs,
    expectedReportFormat: "Summarize implemented changes, verified checklist items, and any remaining gaps.",
  };
}

/** Builds a Planning Boundary revision prompt (read codebase freely, edit only Spec files). */
export function buildSpecRevisePrompt(input: {
  spec: Spec;
  relPath?: string | undefined;
  instructions?: string | undefined;
}): string {
  const lines = [
    `[Ramulus Spec Revision · Planning Boundary ACTIVE (allowCodeWrite=false)]`,
    `Spec: ${input.spec.title} (id=${input.spec.id})`,
    input.relPath ? `Focus file: ${input.relPath}` : `Spec directory: ${input.spec.rootPath}`,
    "",
    "Rules:",
    "- You may inspect repository code freely to ground design decisions in real facts.",
    "- Do NOT modify production source code; only update Spec Markdown files under this Spec.",
    "- Keep the Spec clear, concise, and verifiable with concrete Acceptance Criteria and checklist tasks (`- [ ]`).",
    `- Read/save Spec files via \`ramulus spec read ${input.spec.id} <file>\` / \`ramulus spec save ${input.spec.id} <file>\` (or direct edits inside \`${input.spec.rootPath}\`).`,
  ];
  if (input.instructions?.trim()) {
    lines.push("", "Operator instructions:", input.instructions.trim());
  }
  return lines.join("\n");
}

/**
 * Builds an independent read-only Reviewer verification prompt grounded in the Spec's
 * Acceptance Criteria, checklist tasks, and real evidence boundaries.
 */
export function buildSpecVerifyPrompt(input: {
  spec: Spec;
  files: readonly SpecHandoffFile[];
  instructions?: string | undefined;
}): string {
  const allTasks = input.files.flatMap((f) =>
    parseSpecMarkdown(f.content, f.relPath).tasks.map((t) => ({ ...t, relPath: f.relPath })),
  );
  const checklistLines =
    allTasks.length > 0
      ? allTasks.map(
          (t) => `- [${t.checked ? "x" : " "}] [${t.explicitId ?? t.key}] (${t.relPath}:${t.line}) ${t.text}`,
        )
      : ["- (No checklist tasks found — inspect Acceptance Criteria in the Spec files directly.)"];

  const fileList = input.files.map((f) => `- ${f.relPath}`).join("\n");

  const lines = [
    `[Ramulus Spec Verification · Independent Reviewer (allowCodeWrite=false)]`,
    `Spec: ${input.spec.title} (id=${input.spec.id})`,
    `Spec files:\n${fileList}`,
    "",
    "Checklist:",
    ...checklistLines,
    "",
    "Verification protocol:",
    `1. Read the Spec requirements & Acceptance Criteria (\`ramulus spec read ${input.spec.id} <file>\`) and inspect the current workspace changes (\`git diff\`, tests, or live UI/CLI checks as applicable).`,
    "2. Do NOT edit production source code — you are an independent verifier.",
    "3. Require real observed evidence for every item (command exit codes, test output, or rendered verification). Never mark an item passed by assumption.",
    `4. For each item you directly verify as passing, check it off: \`ramulus spec task check ${input.spec.id} <task-key> --done\`. If an already-checked item fails verification, uncheck it with \`--todo\`.`,
    `5. Record your final verdict before concluding: \`ramulus spec verify-record ${input.spec.id} --outcome <passed|issues_found> --summary "<concise evidence summary>"\`.`,
    "6. Never archive the Spec — leave final archival to the human operator.",
  ];
  if (input.instructions?.trim()) {
    lines.push("", "Additional verification focus:", input.instructions.trim());
  }
  return lines.join("\n");
}
