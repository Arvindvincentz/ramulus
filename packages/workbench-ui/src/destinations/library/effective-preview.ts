import { type EffectiveLibraryPreview, estimateTokens } from "@ramulus/core";
import { diffLineArrays, splitDiffTextLines } from "../../workbench/preview/diff.ts";

type Block = EffectiveLibraryPreview["instructionBlocks"][number];
export type FilePreview = {
  file: Block;
  expected: string;
  managed: string | null;
  state: "external" | "same" | "different" | "unknown";
};

// Recognize only the Host's complete, unambiguous marker pair. Never infer
// ownership from a substring of a user's text or from a previous write receipt.
const begin = "<!-- ramulus:begin · managed by Ramulus Library -->";
const end = "<!-- ramulus:end -->";
const normalized = (text: string) => text.replaceAll("\r\n", "\n").trim();

function compareFile(file: Block, expected: string): FilePreview {
  const text = normalized(file.text);
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start < 0 && stop < 0) return { file, expected, managed: null, state: "external" };
  if (start < 0 || stop < start + begin.length || text.lastIndexOf(begin) !== start || text.lastIndexOf(end) !== stop)
    return { file, expected, managed: null, state: "unknown" };
  const managed = text.slice(start + begin.length, stop).trim();
  return { file, expected, managed, state: managed === expected ? "same" : "different" };
}

export function previewSources(preview: EffectiveLibraryPreview) {
  const assignments = preview.instructionBlocks.filter(
    (b) => b.source !== "global_native_file" && b.source !== "native_file",
  );
  const scopeText = (source: "workspace" | "global") =>
    assignments
      .filter((b) => b.source === source)
      .map((b) => normalized(b.text))
      .filter(Boolean)
      .join("\n\n");
  const global = scopeText("global"),
    workspace = scopeText("workspace");
  const files = preview.instructionBlocks.flatMap((b) =>
    b.source === "global_native_file"
      ? [compareFile(b, global)]
      : b.source === "native_file"
        ? [compareFile(b, workspace)]
        : [],
  );
  const attention = files.filter((f) => f.state === "unknown" || f.state === "different");
  // Match the Library reader, token estimate and clipboard to one source. Native
  // files include their own prose and may belong to multiple Agent runtimes.
  const text = preview.instructions;
  const unverified = preview.deduplicatedByNativeSync.some((item) => {
    if (item.kind !== "instruction") return false;
    const assignment = assignments.find((b) => b.label === item.name);
    const source = assignment?.source === "workspace" ? "native_file" : "global_native_file";
    return !files.some((f) => f.file.source === source && (f.state === "same" || f.state === "different"));
  });
  return { assignments, files, attention, text, tokens: estimateTokens(text), unverified };
}

/** An explicit write uses all assigned instructions, while background project
 * writes only use the workspace assignments. Never compare a different path. */
export function previewWrite(preview: EffectiveLibraryPreview, path: string) {
  const file = preview.instructionBlocks.find((b) => b.source === "native_file" && b.label === path);
  return file ? compareFile(file, normalized(preview.instructions)) : null;
}

export function previewDiff(file: FilePreview) {
  if (file.state !== "different" || file.managed === null) return null;
  const before = splitDiffTextLines(file.managed);
  const after = splitDiffTextLines(file.expected);
  // Keep huge generated files usable in the raw reader.
  if (before.length + after.length > 4000) return null;
  return diffLineArrays(before, after, 128);
}
