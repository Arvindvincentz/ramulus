// Automated contract test verifying that every `ramulus <family> [subcmd] [--flags]`
// example across `builtins/skills/**` and `builtins/suites/**` matches the live CommandRegistry.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createCliRegistry } from "./cli.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const GLOBAL_FLAGS = new Set([
  "full",
  "output-version",
  "json",
  "quiet",
  "q",
  "host",
  "hosts",
  "all-hosts",
  "command-id",
  "timeout",
  "help",
  "h",
  "version",
]);

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkMarkdown(full));
    } else if (name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

function extractCliExamples(md: string): string[] {
  const lines: string[] = [];
  // Inline code spans containing `ramulus ...` or `"$RAMULUS_CLI_BIN" ...`
  for (const m of md.matchAll(/`([^`\n]+)`/g)) {
    const snippet = m[1]?.trim() ?? "";
    if (/^(?:"?\$RAMULUS_CLI_BIN"?|ramulus)\s+[a-z]/.test(snippet)) {
      lines.push(snippet);
    }
  }
  // Fenced code blocks
  for (const block of md.matchAll(/```(?:sh|bash|zsh|shell)?\n([\s\S]*?)```/g)) {
    for (const rawLine of (block[1] ?? "").split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (/^(?:"?\$RAMULUS_CLI_BIN"?|ramulus)\s+[a-z]/.test(trimmed)) {
        lines.push(trimmed);
      }
    }
  }
  return lines;
}

function tokenizeExample(line: string): string[] {
  const normalized = line
    .replace(/^(?:"?\$RAMULUS_CLI_BIN"?|ramulus)\s+/, "")
    .replace(/\\$/, "")
    .trim();
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&") break;
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

describe("Built-in Skills & Suites CLI contract verification", () => {
  it("every documented ramulus command and flag in builtins/skills and builtins/suites matches CommandRegistry", async () => {
    const registry = createCliRegistry();
    await registry.exportCatalog();

    const files = [
      ...walkMarkdown(join(repoRoot, "builtins/skills")),
      ...walkMarkdown(join(repoRoot, "builtins/suites")),
      ...walkMarkdown(join(repoRoot, "builtins/topics")),
      ...walkMarkdown(join(repoRoot, "builtins/profiles")),
    ];
    expect(files.length).toBeGreaterThan(10);

    const violations: string[] = [];

    for (const file of files) {
      const rel = relative(repoRoot, file);
      const md = readFileSync(file, "utf8");
      for (const example of extractCliExamples(md)) {
        const tokens = tokenizeExample(example);
        if (tokens.length === 0) continue;
        const first = tokens[0]!.replace(/^\[|\]$/g, "");
        if (first.startsWith("<") || first.startsWith("-")) continue;
        if (first === "help") continue;

        const fam = registry.resolveFamily(first);
        if (!fam) {
          violations.push(`${rel}: unknown family "${first}" in \`${example}\``);
          continue;
        }

        const second =
          tokens[1] && !tokens[1].startsWith("-") && !tokens[1].startsWith("[") && !tokens[1].startsWith("<")
            ? tokens[1]
            : null;
        const third =
          second && tokens[2] && !tokens[2].startsWith("-") && !tokens[2].startsWith("[") && !tokens[2].startsWith("<")
            ? tokens[2]
            : null;

        // Bare family references (e.g. `ramulus spec` or `ramulus design <subcommand>`) are valid H1 family mentions.
        if (
          !second &&
          (tokens.length === 1 || tokens[1] === "--help" || tokens[1]?.startsWith("<") || tokens[1]?.startsWith("["))
        ) {
          continue;
        }

        const twoWord = second && third ? registry.findCommand(fam.name, `${second} ${third}`) : null;
        const oneWord = second ? registry.findCommand(fam.name, second) : null;
        const defaultCmd = registry.findCommand(fam.name, "");
        const familyCmds = registry.listCommands(fam.name);
        const isPrefixGroup = second ? familyCmds.some((c) => c.subcommand.startsWith(`${second} `)) : false;

        const matched =
          twoWord ?? oneWord ?? (!second || !familyCmds.some((c) => c.subcommand !== "") ? defaultCmd : null);
        if (!matched && !isPrefixGroup) {
          violations.push(`${rel}: unknown subcommand "${fam.name} ${second ?? ""}" in \`${example}\``);
          continue;
        }

        if (matched) {
          const allowed = new Set<string>(GLOBAL_FLAGS);
          for (const f of matched.flags ?? []) {
            allowed.add(f.name.replace(/^--+/, ""));
            for (const a of f.aliases ?? []) allowed.add(a.replace(/^--+/, ""));
          }
          if (matched.usage) {
            for (const m of matched.usage.matchAll(/--([a-z][a-z0-9-]*)/g)) {
              if (m[1]) allowed.add(m[1]);
            }
          }
          for (const tok of tokens.slice(1)) {
            const cleaned = tok.replace(/^\[+|\]+$/g, "");
            if (!cleaned.startsWith("--") || cleaned === "--") continue;
            const flagName = cleaned.slice(2).split("=")[0] ?? "";
            if (!flagName || flagName.includes("<")) continue;
            if (!allowed.has(flagName)) {
              violations.push(
                `${rel}: unknown flag "--${flagName}" for \`ramulus ${matched.family} ${matched.subcommand}\` in \`${example}\``,
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
