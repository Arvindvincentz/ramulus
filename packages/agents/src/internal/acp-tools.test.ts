import { describe, expect, it } from "vitest";
import {
  classifyAcpToolKind,
  computeAcpOutputDelta,
  extractAcpContentText,
  extractAcpRawOutput,
  extractAcpToolContentText,
  parseAcpPlanUpdate,
} from "./acp-tools.ts";

describe("acp-tools", () => {
  describe("classifyAcpToolKind", () => {
    it("prioritizes subagent and MCP conventions before generic ACP kinds", () => {
      expect(classifyAcpToolKind({ isSubagent: true, kind: "other", name: "task" })).toBe("agent");
      expect(classifyAcpToolKind({ name: "mcp__github__list_issues", kind: "other" })).toBe("mcp");
      expect(classifyAcpToolKind({ name: "mcp/linear/search", kind: "search" })).toBe("mcp");
      expect(classifyAcpToolKind({ title: "mcp:db:query" })).toBe("mcp");
      expect(classifyAcpToolKind({ name: "read_mcp_resource" })).toBe("mcp");
      expect(classifyAcpToolKind({ name: "list_mcp_resources_templates" })).toBe("mcp");
    });

    it("maps explicit ACP kinds directly", () => {
      expect(classifyAcpToolKind({ kind: "read" })).toBe("read");
      expect(classifyAcpToolKind({ kind: "edit" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "delete" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "move" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "write" })).toBe("write");
      expect(classifyAcpToolKind({ kind: "search" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "execute" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "fetch" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "mcp" })).toBe("mcp");
      expect(classifyAcpToolKind({ kind: "agent" })).toBe("agent");
    });

    it("classifies accurately from tool name/title/rawInput when kind is missing, other, think, or switch_mode", () => {
      expect(classifyAcpToolKind({ kind: "other", name: "read_file" })).toBe("read");
      expect(classifyAcpToolKind({ kind: undefined, name: "viewFile" })).toBe("read");
      expect(classifyAcpToolKind({ kind: "other", title: "cat package.json" })).toBe("read");

      expect(classifyAcpToolKind({ kind: "other", name: "write_file" })).toBe("write");
      expect(classifyAcpToolKind({ kind: "other", name: "write_to_file" })).toBe("write");
      expect(classifyAcpToolKind({ kind: undefined, name: "createFile" })).toBe("write");

      expect(classifyAcpToolKind({ kind: "other", name: "edit_file" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "other", name: "search_replace" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "other", name: "apply_patch" })).toBe("edit");
      expect(classifyAcpToolKind({ kind: "other", name: "replace_file_content" })).toBe("edit");

      expect(classifyAcpToolKind({ kind: "other", name: "grep" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "ripgrep" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "glob" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "find_by_name" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "other", name: "web_search" })).toBe("search");
      expect(classifyAcpToolKind({ kind: "think", name: "tool_search" })).toBe("search");

      expect(classifyAcpToolKind({ kind: "other", name: "bash" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "other", name: "run_command" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "other", name: "powershell" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "switch_mode", name: "terminal" })).toBe("execute");
      expect(classifyAcpToolKind({ kind: "other", title: "Step 1", rawInput: { command: "pnpm test" } })).toBe(
        "execute",
      );

      expect(classifyAcpToolKind({ kind: "other", name: "web_fetch" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "fetch_url" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "open_url" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "read_url_content" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", name: "browser" })).toBe("fetch");
      expect(classifyAcpToolKind({ kind: "other", title: "Inspect", rawInput: { url: "https://example.com" } })).toBe(
        "fetch",
      );

      expect(classifyAcpToolKind({ kind: "other", name: "invoke_subagent" })).toBe("agent");
      expect(classifyAcpToolKind({ kind: "other", name: "spawn_agent" })).toBe("agent");
      expect(classifyAcpToolKind({ kind: "other", title: "Delegate research" })).toBe("agent");

      expect(classifyAcpToolKind({ kind: "other", name: "custom_unknown_widget" })).toBe("other");
    });
  });

  describe("content and rawOutput extraction", () => {
    it("extracts all ACP ContentBlock variants cleanly", () => {
      expect(extractAcpContentText({ type: "text", text: "hello" })).toBe("hello");
      expect(
        extractAcpContentText({
          type: "resource",
          resource: { uri: "file:///a.ts", text: "export const x = 1;" },
        }),
      ).toBe("export const x = 1;");
      expect(
        extractAcpContentText({
          type: "resource",
          resource: { uri: "file:///doc.pdf", mimeType: "application/pdf" },
        }),
      ).toBe("[Resource: file:///doc.pdf (application/pdf)]");
      expect(
        extractAcpContentText({
          type: "resource_link",
          name: "Spec",
          uri: "https://example.com/spec",
        }),
      ).toBe("[Spec](https://example.com/spec)");
      expect(extractAcpContentText({ type: "image", mimeType: "image/png" })).toBe("[Image: image/png]");
      expect(extractAcpContentText({ type: "audio", mimeType: "audio/wav" })).toBe("[Audio: audio/wav]");
      // Media labels are suppressed when text blocks are already present in an array.
      expect(
        extractAcpContentText([
          { type: "text", text: "Screenshot captured" },
          { type: "image", mimeType: "image/png" },
        ]),
      ).toBe("Screenshot captured");
    });

    it("extracts ToolCallContent including terminal blocks and skips diffs", () => {
      expect(
        extractAcpToolContentText([
          { type: "diff", path: "a.ts", oldText: "a", newText: "b" },
          { type: "content", content: { type: "text", text: "applied" } },
          { type: "terminal", terminalId: "term-1" },
          { type: "terminal", terminalId: "term-2", output: "PASS 4 tests" },
        ]),
      ).toBe("applied\n[Terminal: term-1]\nPASS 4 tests");
    });

    it("extracts rawOutput from combinedOutput, stdout/stderr, result fields, and bounded JSON fallback", () => {
      expect(extractAcpRawOutput({ combined_output: "all out", stdout: "ignored" })).toBe("all out");
      expect(extractAcpRawOutput({ stdout: "hello", stderr: "warn", exitCode: 0 })).toBe("hello\nwarn");
      expect(extractAcpRawOutput({ stderr: "boom", exit_code: 1 })).toBe("boom");
      expect(extractAcpRawOutput({ result: "ok" })).toBe("ok");
      expect(extractAcpRawOutput({ summary: "3 matches" })).toBe("3 matches");
      expect(extractAcpRawOutput({ exitCode: 0 })).toBeNull();
      expect(extractAcpRawOutput({})).toBeNull();
      expect(extractAcpRawOutput({ files: ["a.ts", "b.ts"], count: 2 })).toContain('"files"');
      const huge = extractAcpRawOutput({ payload: "x".repeat(500) }, 64);
      expect(huge).toBeTruthy();
      expect(huge!.endsWith("…")).toBe(true);
      expect(huge!.length).toBeLessThanOrEqual(66);
    });
  });

  describe("computeAcpOutputDelta", () => {
    it("computes incremental deltas for cumulative snapshots, chunks, and duplicates", () => {
      const s1 = computeAcpOutputDelta("", "line 1\n");
      expect(s1).toEqual({ delta: "line 1\n", tracked: "line 1\n" });

      // Cumulative update
      const s2 = computeAcpOutputDelta(s1.tracked, "line 1\nline 2\n");
      expect(s2).toEqual({ delta: "line 2\n", tracked: "line 1\nline 2\n" });

      // Duplicate snapshot
      const s3 = computeAcpOutputDelta(s2.tracked, "line 1\nline 2\n");
      expect(s3).toEqual({ delta: null, tracked: "line 1\nline 2\n" });

      // Incremental chunk
      const s4 = computeAcpOutputDelta(s3.tracked, "line 3\n");
      expect(s4).toEqual({ delta: "line 3\n", tracked: "line 1\nline 2\nline 3\n" });
    });
  });

  describe("parseAcpPlanUpdate", () => {
    it("parses structured items, markdown checklists, and file URIs", () => {
      expect(
        parseAcpPlanUpdate({
          type: "items",
          planId: "p1",
          entries: [
            { content: "Audit protocol", status: "completed" },
            { content: "Write tests", status: "in_progress" },
            { content: "Ship", status: "pending" },
          ],
        }),
      ).toEqual([
        { text: "Audit protocol", status: "completed" },
        { text: "Write tests", status: "in_progress" },
        { text: "Ship", status: "pending" },
      ]);

      expect(
        parseAcpPlanUpdate({
          type: "markdown",
          planId: "p2",
          content: "# Plan\n- [x] Read code\n- [-] Implement fix\n- [ ] Verify build\n",
        }),
      ).toEqual([
        { text: "Read code", status: "completed" },
        { text: "Implement fix", status: "in_progress" },
        { text: "Verify build", status: "pending" },
      ]);

      expect(
        parseAcpPlanUpdate({
          type: "file",
          planId: "p3",
          uri: "file:///workspace/PLAN.md",
        }),
      ).toEqual([{ text: "Plan: /workspace/PLAN.md", status: "in_progress" }]);

      expect(parseAcpPlanUpdate({ type: "items", entries: [] })).toEqual([]);
      expect(parseAcpPlanUpdate(null)).toBeNull();
    });
  });
});
