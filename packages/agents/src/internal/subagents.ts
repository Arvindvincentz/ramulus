// Unified Subagent renderer across all 8 native-subagent-capable executors
// (Claude Code, Codex, OpenCode, Gemini CLI, Grok Build, Copilot CLI, Oh My Pi, Antigravity).
import type { LibraryAdoption } from "@ramulus/core";
import type { NativeSubagentFormat } from "../native-sync-spec.ts";

export type SubagentSpec = NonNullable<LibraryAdoption["subagents"]>[number];

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlMultiline(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"""', '\\"\\"\\"');
  return `"""\n${escaped}\n"""`;
}

export function renderSubagentFile(format: NativeSubagentFormat, sub: SubagentSpec): string {
  const body = sub.text.trim();
  switch (format) {
    case "codex-toml": {
      const lines = [
        `# Managed by Ramulus Library`,
        `name = ${tomlString(sub.name)}`,
        `description = ${tomlString(sub.description)}`,
      ];
      if (sub.model) lines.push(`model = ${tomlString(sub.model)}`);
      if (sub.effort) lines.push(`model_reasoning_effort = ${tomlString(sub.effort)}`);
      lines.push(`developer_instructions = ${tomlMultiline(body)}`);
      return `${lines.join("\n")}\n`;
    }
    case "droid-md":
    case "claude-md": {
      const front: string[] = [`name: ${sub.name}`, `description: ${yamlScalar(sub.description)}`];
      if (sub.model) front.push(`model: ${yamlScalar(sub.model)}`);
      if (format === "claude-md" && sub.effort) front.push(`effort: ${yamlScalar(sub.effort)}`);
      if (format === "claude-md" && sub.skills?.length) {
        front.push(`skills:`);
        for (const sk of sub.skills) front.push(`  - ${sk}`);
      }
      if (sub.mcpServers?.length) {
        front.push(`mcpServers:`);
        for (const m of sub.mcpServers) front.push(`  - ${yamlScalar(m)}`);
      }
      return `---\n${front.join("\n")}\n---\n\n${body}\n`;
    }
    case "opencode-md": {
      const front = [
        `description: ${yamlScalar(sub.description)}`,
        `mode: subagent`,
        ...(sub.model ? [`model: ${yamlScalar(sub.model)}`] : []),
      ];
      return `---\n${front.join("\n")}\n---\n\n${body}\n`;
    }
    case "omp-md": {
      const front = [
        `name: ${sub.name}`,
        `description: ${yamlScalar(sub.description)}`,
        ...(sub.model ? [`model: ${yamlScalar(sub.model)}`] : []),
      ];
      return `---\n${front.join("\n")}\n---\n\n${body}\n`;
    }
    case "agy-md": {
      const front = [
        `name: ${sub.name}`,
        `description: ${yamlScalar(sub.description)}`,
        `subagent: true`,
        `mainAgent: false`,
      ];
      return `---\n${front.join("\n")}\n---\n\n${body}\n`;
    }
    case "grok-md": {
      const front = [
        `name: ${sub.name}`,
        `description: ${yamlScalar(sub.description)}`,
        ...(sub.model ? [`model: ${yamlScalar(sub.model)}`] : []),
      ];
      return `---\n${front.join("\n")}\n---\n\n${body}\n`;
    }
    case "gemini-md":
    case "copilot-md": {
      const front = [`name: ${sub.name}`, `description: ${yamlScalar(sub.description)}`];
      return `---\n${front.join("\n")}\n---\n\n${body}\n`;
    }
  }
}
