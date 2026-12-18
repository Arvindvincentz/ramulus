import { type EffectiveLibraryPreview, estimateTokens } from "@ramulus/core";
import { expect, it } from "vitest";
import { previewDiff, previewSources, previewWrite } from "./effective-preview.ts";

const begin = "<!-- ramulus:begin · managed by Ramulus Library -->";
const end = "<!-- ramulus:end -->";
const managed = (body: string) => ["Personal text", begin, body, end].join("\r\n");
type Block = EffectiveLibraryPreview["instructionBlocks"][number];
const block = (source: Block["source"], label: string, text: string): Block => ({
  source,
  label,
  text,
  bytes: text.length,
  tokens: estimateTokens(text),
});
const base: EffectiveLibraryPreview = {
  workspaceId: "ws",
  executor: "codex",
  activeInstructionSetId: "default",
  instructions: "Global\n\nWorkspace",
  instructionBlocks: [block("global", "guide", "Global"), block("workspace", "tests", "Workspace")],
  skills: [],
  servers: [],
  hooks: [],
  subagents: [],
  deduplicatedByNativeSync: [{ kind: "instruction", name: "guide" }],
};
const read = (...files: Block[]) =>
  previewSources({ ...base, instructionBlocks: [...files, ...base.instructionBlocks] });

it("counts the same text once per assignment even with both native files and private prose", () => {
  const result = read(
    block("global_native_file", "~/.codex/AGENTS.md", managed("Global")),
    block("native_file", "AGENTS.override.md", managed("Workspace")),
  );
  expect(result.text).toBe(base.instructions);
  expect(result.tokens).toBe(estimateTokens(base.instructions));
  expect(result.assignments.map((b) => b.label)).toEqual(["guide", "tests"]);
  expect(result.files.map((f) => f.state)).toEqual(["same", "same"]);
  expect(result.attention).toEqual([]);
});

it("compares the corresponding scope only and never includes unrelated user prose in a diff", () => {
  const result = read(
    block("global_native_file", "global.md", managed("Global\n\nDisabled here")),
    block("native_file", "AGENTS.md", managed("Other Agent")),
  );
  expect(result.attention).toHaveLength(2);
  expect(result.text).toBe(base.instructions);
  const item = result.attention[1];
  if (!item) throw Error("Missing project mismatch");
  expect(previewDiff(item)?.map((op) => [op.kind, op.text])).toEqual([
    ["del", "Other Agent"],
    ["add", "Workspace"],
  ]);
});

it("does not treat partial string matches, stale receipts or ambiguous markers as proof of delivery", () => {
  const result = read(
    block("global_native_file", "manual", "Global notes"),
    block("native_file", "a", begin),
    block("native_file", "b", managed("Workspace") + managed("Workspace")),
    block("native_file", "c", managed("Workspace changed")),
  );
  expect(result.files.map((f) => f.state)).toEqual(["external", "unknown", "unknown", "different"]);
  expect(result.assignments).toHaveLength(2);
  expect(read().text).toBe(base.instructions);
  expect(read().unverified).toBe(true);
  expect(result.unverified).toBe(true);
});

it("keeps file-only previews separate from the Library copy and caps large comparisons", () => {
  const item = block("native_file", "AGENTS.md", managed("note\n".repeat(4500)));
  const result = previewSources({ ...base, instructions: "", instructionBlocks: [item] });
  expect(result.tokens).toBe(0);
  expect(result.text).toBe("");
  expect(result.files[0]?.file.text).toBe(item.text);
  const file = result.files[0];
  if (!file) throw Error("Missing large file");
  expect(previewDiff(file)).toBeNull();
});

it("compares explicit writes against the full requested block of the selected workspace file only", () => {
  const file = block("native_file", "AGENTS.override.md", managed("Workspace"));
  const preview = { ...base, instructionBlocks: [file, ...base.instructionBlocks] };
  expect(previewSources(preview).files[0]?.state).toBe("same");
  expect(previewWrite(preview, "AGENTS.md")).toBeNull();
  expect(previewWrite(preview, file.label)).toMatchObject({
    state: "different",
    expected: "Global\n\nWorkspace",
    managed: "Workspace",
  });
});

it("uses the matching project file when verifying a workspace delivery", () => {
  const preview = { ...base, deduplicatedByNativeSync: [{ kind: "instruction" as const, name: "tests" }] };
  const native = block("native_file", "AGENTS.override.md", managed("Workspace"));
  expect(previewSources({ ...preview, instructionBlocks: [...base.instructionBlocks, native] }).unverified).toBe(false);
  expect(
    previewSources({
      ...preview,
      instructionBlocks: [...base.instructionBlocks, block("global_native_file", "AGENTS.md", managed("Global"))],
    }).unverified,
  ).toBe(true);
});
