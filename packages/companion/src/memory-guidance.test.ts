import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderDefaultMemoryMd } from "./memory.ts";
import { computeInstructionBudget, renderManagedAgentsSection, upsertManagedAgentsBlock } from "./workspace-files.ts";

function guide(role: "main" | "worker" | "delegate", file = "SKILL.md") {
  return readFileSync(new URL(`../../../builtins/skills/ramulus-companion-${role}/${file}`, import.meta.url), "utf8");
}

const managed = renderManagedAgentsSection({ companionName: "Maple", slug: "maple", genuiEnabled: false });
const reference = guide("main", "references/memory-gate.md");

// Either entry point can be the only guidance a runtime reads before answering.
describe.each([
  ["managed AGENTS.md", managed],
  ["Main role guide", guide("main")],
])("%s private memory guidance", (_, text) => {
  it("distinguishes contextual recall, automatic capture and direct user requests", () => {
    expect(text).toContain("private to this Companion");
    expect(text).toMatch(/start or resume/i);
    expect(text).toMatch(/durable preferences.*corrections.*project conventions.*this turn/);
    expect(text).toMatch(/skip one-time requests/i);
    expect(text).toMatch(/remember, update .*forget.*before replying.*automatic memory off/);
  });

  it("keeps partial updates and forgetting on the Host write path", () => {
    expect(text).toMatch(/read current content first.*merge duplicates.*preserve unrelated/i);
    expect(text).toContain("Never edit memory files directly");
    expect(text).toMatch(/never archive to forget.*read back/i);
    expect(text).not.toMatch(/or clean edits|--(?:un)?pin\b|--companion\b/);
  });

  it("preserves uncertain or protected content and finishes housekeeping silently", () => {
    expect(text).toMatch(/never save or repeat secrets/i);
    expect(text).toMatch(/if unsure, keep existing notes/i);
    expect(text).toContain("Never extract new facts from chat");
    expect(text).toMatch(/skip pinned topics, uncertain changes and large deletions/i);
    expect(text).toContain('"$RAMULUS_CLI_BIN" companion turn silence --reason');
    expect(text).not.toMatch(/surface major conflicts|interrupt the user/i);
  });
});

describe("Companion memory scope", () => {
  it("keeps command examples in the Main guide and points trusted turns to it", () => {
    expect(managed).toContain("ramulus-companion-main");
    expect(managed).toContain('"$RAMULUS_CLI_BIN" companion memory');
    const text = guide("main");
    expect(text).toContain('"$RAMULUS_CLI_BIN" companion memory read <slug> --json');
    expect(text).toContain('"$RAMULUS_CLI_BIN" companion memory list --tier warm --json');
    expect(text).toContain('"$RAMULUS_CLI_BIN" companion memory write --topic <slug>');
    expect(text).toContain('"$RAMULUS_CLI_BIN" companion memory write --tier hot --text-file - --json');
    expect(text).toContain('"$RAMULUS_CLI_BIN" companion memory delete <slug> --json');
    expect(text).toMatch(/only for a wholly unwanted topic/i);
  });

  it("leaves room for a 28 KiB persona with the default instructions and memory index", () => {
    const section = renderManagedAgentsSection({ companionName: "Ramulus", slug: "ramulus" });
    const agents = upsertManagedAgentsBlock("", section);
    if (!agents.ok) throw new Error("Could not render the default Companion instructions");
    const budget = computeInstructionBudget([
      { label: "AGENTS.md", textOrBytes: agents.content },
      { label: "SOUL.md", textOrBytes: 28 * 1024 },
      { label: "MEMORY.md", textOrBytes: renderDefaultMemoryMd() },
    ]);
    expect(budget.usedBytes).toBeLessThanOrEqual(budget.limitBytes);
  });

  it("uses the configured index path consistently in the managed block", () => {
    const text = renderManagedAgentsSection({ companionName: "Maple", slug: "maple", memoryRelPath: "INDEX.md" });
    expect(text).toContain("`INDEX.md`");
    expect(text).not.toContain("MEMORY.md");
  });

  it.each(["worker", "delegate"] as const)("keeps the %s away from every memory tier", (role) => {
    expect(guide(role)).toMatch(/never read or change private memory.*MEMORY\.md.*memory\/.*CLI/i);
  });

  it("shows scoped CLI examples without suggesting pin, approval or rollback shortcuts", () => {
    expect(reference).toContain("Never archive to forget");
    expect(reference).toContain("History and recovery snapshots remain");
    expect(reference).toMatch(/--text-file - --json <<'NOTE'/);
    expect(reference).toContain('"$RAMULUS_CLI_BIN" companion turn silence --reason');
    expect(reference).not.toMatch(/--(?:un)?pin\b|--companion\b|companion memory (?:pin|rollback|forget|search)\b/);
  });
});
