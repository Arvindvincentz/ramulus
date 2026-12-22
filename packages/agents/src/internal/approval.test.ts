import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildApprovalRiskView,
  defaultPermissionOptionLabel,
  extractApprovalCommand,
  extractApprovalCwd,
  extractApprovalPaths,
  normalizeApprovalToolKind,
} from "./approval.ts";

const SRC_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function walkProductionTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkProductionTs(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("approval risk classification helpers", () => {
  it("classifies read, write, execute, and high_risk requests with structured metadata and technicalDetail JSON", () => {
    const readView = buildApprovalRiskView({
      title: "Read: src/app.ts",
      toolKind: normalizeApprovalToolKind("read", "Read"),
      cwd: "/w",
      paths: extractApprovalPaths({ file_path: "/w/src/app.ts" }),
      rawPayload: { file_path: "/w/src/app.ts" },
    });
    expect(readView).toMatchObject({
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: ["/w/src/app.ts"],
      command: null,
      cwd: "/w",
      summaryKey: "approval.summary.readFiles",
    });
    expect(readView.technicalDetail).toContain('"file_path": "/w/src/app.ts"');

    const writeView = buildApprovalRiskView({
      title: "Write: src/new.ts",
      detail: "Create new helper",
      toolKind: normalizeApprovalToolKind("write", "Write"),
      cwd: "/w",
      paths: extractApprovalPaths({ file_path: "/w/src/new.ts" }),
      rawPayload: { file_path: "/w/src/new.ts", content: "rm -rf not-a-shell-command" },
    });
    expect(writeView).toMatchObject({
      riskTier: "write",
      actionKind: "edit_file",
      targetPaths: ["/w/src/new.ts"],
      command: null,
      summaryKey: "approval.summary.editFiles",
    });
    expect(writeView.technicalDetail).toContain("Create new helper");
    expect(writeView.technicalDetail).toContain('"file_path": "/w/src/new.ts"');

    const execView = buildApprovalRiskView({
      title: "pnpm test",
      toolKind: normalizeApprovalToolKind("execute", "Bash"),
      command: extractApprovalCommand({ command: ["pnpm", "test"] }),
      cwd: extractApprovalCwd({ workdir: "/w/pkg" }),
      rawPayload: { command: ["pnpm", "test"], workdir: "/w/pkg" },
    });
    expect(execView).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      command: "pnpm test",
      cwd: "/w/pkg",
      summaryKey: "approval.summary.runCommand",
    });

    const highRiskCmd = buildApprovalRiskView({
      title: "Run shell command",
      toolKind: "execute",
      command: "git push origin main --force",
      cwd: "/w",
      rawPayload: { command: "git push origin main --force" },
    });
    expect(highRiskCmd).toMatchObject({
      riskTier: "high_risk",
      actionKind: "run_command",
      command: "git push origin main --force",
      summaryKey: "approval.summary.highRiskCommand",
    });

    const highRiskPath = buildApprovalRiskView({
      title: "Read: .env",
      toolKind: "read",
      paths: ["/w/.env"],
      rawPayload: { file_path: "/w/.env" },
    });
    expect(highRiskPath).toMatchObject({
      riskTier: "high_risk",
      actionKind: "system",
      targetPaths: ["/w/.env"],
      summaryKey: "approval.summary.highRiskPath",
    });

    const deleteView = buildApprovalRiskView({
      title: "Delete old.ts",
      toolKind: normalizeApprovalToolKind("delete"),
      paths: ["/w/old.ts"],
    });
    expect(deleteView).toMatchObject({
      riskTier: "high_risk",
      actionKind: "delete_file",
      targetPaths: ["/w/old.ts"],
      summaryKey: "approval.summary.deleteFiles",
    });
  });

  it("redacts secrets in technicalDetail and distinguishes local search tools from network search", () => {
    const view = buildApprovalRiskView({
      title: "Grep: token",
      toolKind: normalizeApprovalToolKind("search", "Grep"),
      paths: ["/w/src"],
      rawPayload: { path: "/w/src", header: "Bearer sk-ant-secretvalue1234567890" },
    });
    expect(view.riskTier).toBe("read");
    expect(view.actionKind).toBe("read_file");
    expect(view.technicalDetail).not.toContain("sk-ant-secretvalue1234567890");
    expect(view.technicalDetail).toContain("[REDACTED]");

    for (const localTool of ["search_files", "codebase_search", "list_files", "find_files", "ripgrep"]) {
      expect(normalizeApprovalToolKind("search", localTool), localTool).toBe("read");
    }
    expect(normalizeApprovalToolKind("search", "web_search")).toBe("search");
  });

  it("provides clean English fallback labels for every permission option kind", () => {
    expect(defaultPermissionOptionLabel("allow_once")).toBe("Allow once");
    expect(defaultPermissionOptionLabel("allow_always")).toBe("Allow always");
    expect(defaultPermissionOptionLabel("reject_once")).toBe("Deny");
    expect(defaultPermissionOptionLabel("reject_always")).toBe("Deny always");
  });
});

describe("@ramulus/agents i18n hygiene", () => {
  it("contains zero hardcoded Han characters in production source files", () => {
    const hanRe = /[\u4e00-\u9fff]/;
    const violations: string[] = [];
    for (const file of walkProductionTs(SRC_ROOT).sort()) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (hanRe.test(line)) {
          violations.push(`${file.slice(SRC_ROOT.length + 1)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});

it("redacts quoted assignments, credentials and raw payload fields without swallowing shell operators", () => {
  const command = 'export API_TOKEN="private string";gh issue view 328 > out.log';
  const view = buildApprovalRiskView({ title: command, command, rawPayload: { command, password: "private string" } });
  expect(JSON.stringify(view)).not.toContain("private string");
  expect(view.command).toContain(";gh issue view 328 > out.log");
});
