import { describe, expect, it } from "vitest";
import { classifyApprovalRisk } from "./approval.ts";

describe("classifyApprovalRisk", () => {
  it("classifies read operations as low risk", () => {
    const view = classifyApprovalRisk({
      title: "Read file",
      toolKind: "read",
      paths: ["/Users/demo/project/report.xlsx"],
    });
    expect(view.riskTier).toBe("read");
    expect(view.actionKind).toBe("read_file");
    expect(view.summaryKey).toBe("approval.summary.readFiles");
    expect(view.summaryParams).toEqual({ count: 1, target: "report.xlsx" });
  });

  it("classifies file edits as write tier", () => {
    const view = classifyApprovalRisk({
      title: "Edit files",
      toolKind: "edit",
      paths: ["/tmp/a.md", "/tmp/b.md"],
    });
    expect(view.riskTier).toBe("write");
    expect(view.actionKind).toBe("edit_file");
    expect(view.summaryParams).toEqual({ count: 2, target: "a.md" });
  });

  it("classifies normal shell commands as execute tier", () => {
    const view = classifyApprovalRisk({
      title: "Run command",
      toolKind: "execute",
      command: "pnpm test",
      cwd: "/Users/demo/app",
    });
    expect(view.riskTier).toBe("execute");
    expect(view.actionKind).toBe("run_command");
    expect(view.command).toBe("pnpm test");
    expect(view.cwd).toBe("/Users/demo/app");
  });

  it("escalates destructive commands and sensitive paths to high_risk", () => {
    const rmView = classifyApprovalRisk({
      title: "Execute bash",
      command: "rm -rf /tmp/build",
    });
    expect(rmView.riskTier).toBe("high_risk");

    const sshView = classifyApprovalRisk({
      title: "Read file",
      toolKind: "read",
      paths: ["/Users/demo/.ssh/id_ed25519"],
    });
    expect(sshView.riskTier).toBe("high_risk");
    expect(sshView.actionKind).toBe("system");
  });
});

describe("command approval summaries", () => {
  const setup = `export PATH="/opt/bin:${"/usr/bin:".repeat(16)}$PATH" TMPDIR=/tmp/checks`;
  it.each(["gh issue view 328 --json title", "pnpm install --frozen-lockfile"])(
    "shows %s and the redirection",
    (action) => {
      const command = `/bin/zsh -lc '${setup}; ${action} > /tmp/check.log 2>&1'`;
      const risk = classifyApprovalRisk({ title: command, command, detail: "Save a diagnostic log" });
      expect(risk.command).toBe(command);
      expect(risk.targetPaths).toEqual(["/tmp/check.log"]);
      expect(risk.summaryParams?.command).toBe(`PATH=… TMPDIR=…; ${action} > /tmp/check.log 2>&1`);
      expect(risk.summaryFallback).toContain(action);
      expect(risk.technicalDetail).toBe("Save a diagnostic log");
    },
  );
  it.each([
    ["sudo rm -rf build && gh issue view 328", "sudo rm -rf"],
    ["export PATH=$(sudo whoami); pnpm install", "$(sudo whoami)"],
    ["export TMPDIR=/tmp > /etc/profile; pnpm install", "> /etc/profile"],
    ["echo start; git reset --hard | tee log", "git reset --hard | tee"],
    ["pnpm install\nsudo rm -rf dist", "↵ sudo rm"],
    [`${setup}; gh issue view 328 || sudo rm -rf build`, "|| sudo rm -rf"],
  ])("preserves dangerous operations in %s", (body, fragment) => {
    const command = `/bin/zsh -lc '${body}'`;
    const risk = classifyApprovalRisk({ title: command, command });
    expect(risk.riskTier).toBe("high_risk");
    expect(risk.summaryParams?.command).toContain(fragment);
    expect(risk.command).toBe(command);
  });
  it("keeps separate setup statements, multiline continuations and destructive middle operations visible", () => {
    const detail =
      "command: /bin/bash -c export PATH=" +
      "/opt/bin:".repeat(30) +
      "$PATH; export TMPDIR=/tmp/test; pnpm install\n" +
      "echo ok && ".repeat(22) +
      "sudo rm -rf dist; " +
      "echo ok && ".repeat(24) +
      "gh issue view 328 > /tmp/out";
    const view = classifyApprovalRisk({ title: "Shell", detail });
    expect(view.riskTier).toBe("high_risk");
    expect(view.command).toBe(detail.slice(9));
    expect(view.summaryFallback).toContain("PATH=…; TMPDIR=…; pnpm install ↵");
    expect(view.summaryFallback).toContain("sudo rm -rf dist");
    expect(view.summaryFallback).toContain("gh issue view 328 > /tmp/out");
  });
  it("checks sensitive command targets even when PATH fills the preview path budget", () => {
    const command = `export PATH=${Array.from({ length: 16 }, (_, i) => `/tmp/dir${i}`).join(":")}; cat /etc/hosts`;
    const risk = classifyApprovalRisk({ title: "Shell", command });
    expect(risk.targetPaths).toEqual(["/etc/hosts"]);
    expect(risk.riskTier).toBe("high_risk");
  });
  it("masks credentials in all command fields without dropping subsequent operations", () => {
    const command =
      'API_TOKEN="hidden value"; curl -H "Authorization: Bearer abcdefg" https://user:pass@example.com --password hunter2 && sudo rm -rf dist';
    const risk = classifyApprovalRisk({ title: command, command, detail: "secret=not-public" });
    expect(JSON.stringify(risk)).not.toMatch(/hidden value|abcdefg|user:pass|hunter2|not-public/);
    expect(risk.riskTier).toBe("high_risk");
    expect(risk.summaryParams?.command).toContain("&& sudo rm -rf dist");
  });
});
