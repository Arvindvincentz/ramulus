import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGenuiDirective } from "@ramulus/core";
import { McpClientPool } from "@ramulus/mcp-client";
import { afterEach, describe, expect, it } from "vitest";
import { buildSystemPrompt } from "./index.ts";
import { executeEngineTool, isToolParallelSafe, isToolReadOnly } from "./tools.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("ramulus-genui Engine create_genui tool", () => {
  it("classifies create_genui as read-only and parallel-safe and invokes onPublishGenui", async () => {
    expect(isToolReadOnly("create_genui")).toBe(true);
    expect(isToolParallelSafe("create_genui")).toBe(true);

    const cwd = mkdtempSync(join(tmpdir(), "ramulus-engine-genui-"));
    tempDirs.push(cwd);

    const res = await executeEngineTool(
      "create_genui",
      {
        title: "Interactive Calculator",
        kind: "interactive",
        libs: ["chart"],
        summary: "Estimates monthly spend",
        html: '<div class="rm-card"><button class="rm-btn is-primary">Go</button></div>',
        height_hint: 320,
      },
      {
        cwd,
        env: { RAMULUS_AGENT_ID: "a-1", RAMULUS_AGENT_TOKEN: "tok-1" },
        mcpPool: new McpClientPool(),
        signal: new AbortController().signal,
        onPublishGenui: async (input) => ({
          id: "gen_test_1",
          ownerKind: "agent",
          ownerId: "a-1",
          workspaceId: "w-1",
          turnId: null,
          title: input.title,
          summary: input.summary ?? null,
          kind: input.kind,
          libs: input.libs,
          heightHint: input.heightHint ?? null,
          sha256: "a".repeat(64),
          sizeBytes: input.html.length,
          createdAt: 1000,
          ref: formatGenuiDirective("gen_test_1", input.title),
        }),
      },
    );

    expect(res.isError).toBe(false);
    const parsed = JSON.parse(res.output) as { id: string; ref: string; libs: string[] };
    expect(parsed.id).toBe("gen_test_1");
    expect(parsed.ref).toBe('::genui{id="gen_test_1" title="Interactive Calculator"}');
    expect(parsed.libs).toEqual(["chart"]);
  });

  it("includes explicit proactive create_genui guidance in both general and coding assistant modes", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ramulus-engine-prompt-"));
    tempDirs.push(cwd);

    const generalPrompt = buildSystemPrompt({
      cwd,
      permissionMode: "auto",
      model: null,
      effort: null,
      assistantMode: "general",
    });
    const codingPrompt = buildSystemPrompt({
      cwd,
      permissionMode: "auto",
      model: null,
      effort: null,
      assistantMode: "coding",
    });

    expect(generalPrompt).toContain("call create_genui and embed its returned");
    expect(generalPrompt).toContain("bare Markdown line outside code fences");
    expect(generalPrompt).toContain("short video replays");
    expect(generalPrompt).toContain("exact absolute paths via `data-rm-img`");
    expect(codingPrompt).toContain("call create_genui and embed its returned");
    expect(codingPrompt).toContain("bare Markdown line outside code fences");
    expect(codingPrompt).toContain("architecture/data-flow diagram");
    expect(codingPrompt).toContain("short video replay (`data-rm-video`)");
    expect(codingPrompt).toContain("supporting images that aid understanding");
    expect(codingPrompt).toContain("exact absolute paths via `data-rm-img`");
  });

  it("surfaces actionable path warnings when create_genui receives raw <img src> or relative media paths", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ramulus-engine-genui-warn-"));
    tempDirs.push(cwd);

    const res = await executeEngineTool(
      "create_genui",
      {
        title: "Broken Media Card",
        kind: "report",
        html: '<div class="rm-card"><img src="./shot.png" /><figure data-rm-shot data-src="shots/a.png"></figure></div>',
      },
      {
        cwd,
        env: { RAMULUS_AGENT_ID: "a-1", RAMULUS_AGENT_TOKEN: "tok-1" },
        mcpPool: new McpClientPool(),
        signal: new AbortController().signal,
        onPublishGenui: async (input) => ({
          id: "gen_warn_1",
          ownerKind: "agent",
          ownerId: "a-1",
          workspaceId: "w-1",
          turnId: null,
          title: input.title,
          summary: null,
          kind: input.kind,
          libs: input.libs,
          heightHint: null,
          sha256: "b".repeat(64),
          sizeBytes: input.html.length,
          createdAt: 1000,
          ref: formatGenuiDirective("gen_warn_1", input.title),
        }),
      },
    );

    expect(res.isError).toBe(false);
    const parsed = JSON.parse(res.output) as { warnings?: string[]; instruction: string };
    expect(parsed.warnings?.some((w) => w.includes("[raw_local_media_src]"))).toBe(true);
    expect(parsed.warnings?.some((w) => w.includes("[relative_media_path]"))).toBe(true);
    expect(parsed.instruction).toContain("Review warnings above");
  });
});
