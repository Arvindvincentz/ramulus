// Minimal, non-blocking 4-rule static validation for Specs:
// 1. Non-empty content
// 2. Valid Mermaid syntax
// 3. Valid relative doc links & workspace source code anchors
// 4. Acceptance criteria presence & unchecked checklist reminder on archive
import type { Spec, SpecValidationIssue, SpecValidationReport } from "@ramulus/core";
import { extractSpecLinks, parseSpecMarkdown } from "./markdown.ts";

export interface CodeAnchorCheckResult {
  exists: boolean;
  lineCount?: number | undefined;
}

export function validateSpec(input: {
  spec: Pick<Spec, "id" | "status">;
  files: ReadonlyArray<{ relPath: string; content: string }>;
  resolveCodeAnchor?: ((targetPath: string) => CodeAnchorCheckResult) | undefined;
}): SpecValidationReport {
  const issues: SpecValidationIssue[] = [];
  const fileSet = new Set(input.files.map((f) => f.relPath.replace(/\\/g, "/")));
  let totalWords = 0;
  let taskTotal = 0;
  let taskDone = 0;
  let hasAcceptance = false;

  for (const file of input.files) {
    const parsed = parseSpecMarkdown(file.content, file.relPath);
    totalWords += parsed.words;
    taskTotal += parsed.tasks.length;
    taskDone += parsed.tasks.filter((t) => t.checked).length;

    if (
      parsed.headings.some((h) => /acceptance|criteria|verification|验收|验证|测试/i.test(h.text)) ||
      parsed.tasks.length > 0
    ) {
      hasAcceptance = true;
    }

    // Rule 2: Mermaid syntax
    for (const block of parsed.mermaidBlocks) {
      if (!block.valid) {
        issues.push({
          severity: "warning",
          code: "invalid_mermaid",
          relPath: file.relPath,
          line: block.lineStart,
          message: block.error ?? "Invalid Mermaid diagram block",
        });
      }
    }

    // Rule 3: Relative doc links & workspace code anchors
    const { docLinks, codeAnchors } = extractSpecLinks(file.content, file.relPath);
    for (const link of docLinks) {
      if (!link.targetPath || !fileSet.has(link.targetPath)) {
        issues.push({
          severity: "warning",
          code: "broken_link",
          relPath: file.relPath,
          line: link.line,
          message: `Broken document link: ${link.raw}`,
        });
      }
    }
    if (input.resolveCodeAnchor) {
      for (const anchor of codeAnchors) {
        const res = input.resolveCodeAnchor(anchor.targetPath);
        if (!res.exists) {
          issues.push({
            severity: "warning",
            code: "broken_link",
            relPath: file.relPath,
            line: anchor.line,
            message: `Broken code link: ${anchor.raw} (file not found)`,
          });
        } else if (
          anchor.lineStart !== null &&
          res.lineCount !== undefined &&
          (anchor.lineStart > res.lineCount || (anchor.lineEnd !== null && anchor.lineEnd > res.lineCount))
        ) {
          issues.push({
            severity: "warning",
            code: "broken_link",
            relPath: file.relPath,
            line: anchor.line,
            message: `Broken code link: ${anchor.raw} (line exceeds file length ${res.lineCount})`,
          });
        }
      }
    }
  }

  // Rule 1: Non-empty content
  if (totalWords < 8) {
    issues.push({
      severity: "warning",
      code: "thin_content",
      relPath: input.files[0]?.relPath ?? null,
      line: 1,
      message: "Spec content is very short; add concrete goals or design notes before implementation.",
    });
  }

  // Rule 4: Acceptance criteria & checklist completeness
  if (!hasAcceptance) {
    issues.push({
      severity: "info",
      code: "missing_acceptance",
      relPath: input.files[0]?.relPath ?? null,
      line: null,
      message: "Add an Acceptance Criteria section or checklist tasks so implementation can be verified.",
    });
  }

  if (input.spec.status === "archived" && taskTotal > 0 && taskDone < taskTotal) {
    issues.push({
      severity: "warning",
      code: "unchecked_tasks",
      relPath: null,
      line: null,
      message: `${taskTotal - taskDone} of ${taskTotal} checklist task(s) are still unchecked.`,
    });
  }

  return {
    specId: input.spec.id,
    ok: issues.every((i) => i.severity !== "warning"),
    issues,
    taskTotal,
    taskDone,
  };
}
