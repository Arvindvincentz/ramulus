// Single-source-of-truth declarative CommandRegistry powering dispatch, 4-level progressive Help
// (H0 Root / H1 Family / H2 Subcommand / H3 Topic), fuzzy suggestions, `commands --json`,
// `schema` (Zod JSON Schema), and shell completions.
import type { Receipt } from "@ramulus/core";
import type { HelpTopic } from "@ramulus/profile/topics";
import type { z } from "zod";
import { cliName } from "../i18n.ts";
import { flagBool, type ParseArgvOptions, type ParsedArgs, parseArgv } from "./args.ts";
import { CliError, EXIT_USAGE } from "./envelope.ts";

export interface FlagDoc {
  name: string;
  aliases?: readonly string[];
  type: "string" | "boolean" | "integer" | "string[]";
  required?: boolean;
  description: string;
}

export interface CommandOutcome {
  data: unknown;
  receipt?: Receipt | null;
  quietValue?: string | null;
  hostId?: string | null;
  dataEpoch?: string | null;
  warnings?: readonly string[];
  renderText?: (data: unknown) => string;
}

interface CommandContext {
  parsed: ParsedArgs;
  args: string[];
  json: boolean;
  quiet: boolean;
  env: NodeJS.ProcessEnv;
  registry: CommandRegistry;
}

export interface CommandDef {
  family: string;
  subcommand: string;
  aliases?: readonly string[];
  summary: string;
  description?: string;
  usage?: string;
  flags?: readonly FlagDoc[];
  examples?: readonly string[];
  mutating?: boolean;
  operatorOnly?: boolean;
  requiredCapabilities?: readonly string[];
  inputSchema?: z.ZodType;
  handler: (ctx: CommandContext) => Promise<CommandOutcome | void>;
}

export interface FamilyDef {
  name: string;
  aliases?: readonly string[];
  category: "introspection" | "workspace" | "orchestration" | "domains" | "packages" | "host";
  summary: string;
}

export interface CommandGroup {
  families: readonly FamilyDef[];
  load: () => Promise<(registry: CommandRegistry) => void>;
}

const CATEGORY_LABELS: Record<FamilyDef["category"], string> = {
  introspection: "Introspection & Help",
  workspace: "Projects, Workspaces & Git Worktrees",
  orchestration: "Agents, Recursive Delegation & Graph",
  packages: "Self-Contained Skills, Profiles & Suites",
  domains: "Plans, Terminals, Companion & Library",
  host: "Host, Multi-Host Peers, Executors & Extensions",
};

const GLOBAL_FLAGS = new Set([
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

function withCliName(text: string, command = cliName()): string {
  return text.replace(/\bramulus\b(?![-:])/g, command);
}

function collectCommandFlagOptions(cmd: CommandDef): ParseArgvOptions {
  const valueFlags = new Set<string>();
  const booleanFlags = new Set<string>();
  for (const f of cmd.flags ?? []) {
    const names = [f.name, ...(f.aliases ?? [])].map((n) => n.replace(/^--+/, "")).filter(Boolean);
    const target = f.type === "boolean" ? booleanFlags : valueFlags;
    for (const name of names) target.add(name);
  }
  return { valueFlags, booleanFlags };
}

function collectFamilyValueFlags(commands: readonly CommandDef[]): ReadonlySet<string> {
  const valueFlags = new Set<string>();
  const booleanFlags = new Set<string>();
  for (const cmd of commands) {
    for (const f of cmd.flags ?? []) {
      const names = [f.name, ...(f.aliases ?? [])].map((n) => n.replace(/^--+/, "")).filter(Boolean);
      const target = f.type === "boolean" ? booleanFlags : valueFlags;
      for (const name of names) target.add(name);
    }
  }
  for (const name of booleanFlags) valueFlags.delete(name);
  return valueFlags;
}

function suggestFlag(flag: string, candidates: readonly string[]): string | null {
  const lower = flag.toLowerCase();
  const maxDist = lower.length >= 6 ? 3 : 2;
  let best: { word: string; dist: number } | null = null;
  for (const word of candidates) {
    const dist = levenshtein(lower, word.toLowerCase());
    if (dist <= maxDist && (!best || dist < best.dist)) best = { word, dist };
  }
  if (best) return best.word;
  if (lower.length >= 3) {
    let subBest: string | null = null;
    for (const word of candidates) {
      const wl = word.toLowerCase();
      if (wl.startsWith(lower) || wl.includes(lower) || (wl.length >= 3 && lower.includes(wl))) {
        if (!subBest || word.length < subBest.length) subBest = word;
      }
    }
    if (subBest) return subBest;
  }
  return null;
}

function validateCommandFlags(cmd: CommandDef, parsed: ParsedArgs): void {
  if (!cmd.flags?.length) return;
  const allowed = new Set<string>(GLOBAL_FLAGS);
  const cmdFlagNames: string[] = [];
  for (const f of cmd.flags) {
    const primary = f.name.replace(/^--+/, "");
    allowed.add(primary);
    if (primary) cmdFlagNames.push(primary);
    for (const alias of f.aliases ?? []) allowed.add(alias.replace(/^--+/, ""));
  }
  if (cmd.usage) {
    for (const match of cmd.usage.matchAll(/--([a-z][a-z0-9-]*)/g)) {
      if (match[1]) allowed.add(match[1]);
    }
  }
  const cmdAllowed = [...allowed].filter((n) => !GLOBAL_FLAGS.has(n));
  const allAllowed = [...cmdAllowed, ...GLOBAL_FLAGS];
  for (const flag of parsed.flags.keys()) {
    if (!allowed.has(flag)) {
      const full = cmd.subcommand ? `ramulus ${cmd.family} ${cmd.subcommand}` : `ramulus ${cmd.family}`;
      const suggestion = suggestFlag(flag, cmdAllowed) ?? suggestFlag(flag, allAllowed);
      const validList = cmdFlagNames.map((n) => `--${n}`).join(", ");
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unknown_flag",
        message: `Unknown flag "--${flag}" for \`${full}\`.${suggestion ? ` Did you mean "--${suggestion}"?` : ""}`,
        hint: `Valid flags: ${validList}. Run \`${full} --help\` to inspect supported flags.`,
      });
    }
  }
}
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = new Array<number>(n + 1);
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = curr;
  }
  return prev[n] ?? 0;
}

export class CommandRegistry {
  private readonly groups: readonly CommandGroup[];
  private readonly families = new Map<string, FamilyDef>();
  private readonly familyAliases = new Map<string, string>();
  private readonly groupsByFamily = new Map<string, CommandGroup>();
  private readonly loadedGroups = new Map<CommandGroup, Promise<void>>();
  private readonly commands: CommandDef[] = [];

  constructor(groups: readonly CommandGroup[]) {
    this.groups = groups;
    for (const group of groups) {
      for (const family of group.families) {
        this.families.set(family.name, family);
        this.groupsByFamily.set(family.name, group);
        for (const alias of family.aliases ?? []) this.familyAliases.set(alias, family.name);
      }
    }
  }

  register(def: CommandDef): void {
    if (!this.families.has(def.family)) throw new Error(`Missing CLI family declaration: ${def.family}`);
    this.commands.push(def);
  }

  private loadGroup(group: CommandGroup): Promise<void> {
    const current = this.loadedGroups.get(group);
    if (current) return current;
    const loaded = group.load().then((register) => register(this));
    this.loadedGroups.set(group, loaded);
    return loaded;
  }

  private async loadFamily(name: string): Promise<void> {
    const family = this.resolveFamily(name);
    const group = family && this.groupsByFamily.get(family.name);
    if (group) await this.loadGroup(group);
  }

  resolveFamily(name: string): FamilyDef | null {
    const canonical = this.familyAliases.get(name) ?? name;
    return this.families.get(canonical) ?? null;
  }

  listFamilies(): FamilyDef[] {
    return [...this.families.values()];
  }

  listCommands(familyFilter?: string): CommandDef[] {
    if (!familyFilter) {
      return this.groups.flatMap((group) =>
        this.commands.filter((command) => this.groupsByFamily.get(command.family) === group),
      );
    }
    const resolved = this.resolveFamily(familyFilter)?.name ?? familyFilter;
    return this.commands.filter((c) => c.family === resolved);
  }

  findCommand(family: string, subcommand: string): CommandDef | null {
    const fam = this.resolveFamily(family)?.name ?? family;
    return (
      this.commands.find((c) => c.family === fam && (c.subcommand === subcommand || c.aliases?.includes(subcommand))) ??
      null
    );
  }

  suggest(token: string, candidates: readonly string[]): string | null {
    let best: { word: string; dist: number } | null = null;
    for (const word of candidates) {
      const dist = levenshtein(token.toLowerCase(), word.toLowerCase());
      if (dist <= 2 && (!best || dist < best.dist)) best = { word, dist };
    }
    return best?.word ?? null;
  }

  /** H0 Root Help */
  async renderRootHelp(env: NodeJS.ProcessEnv = process.env): Promise<string> {
    const { HELP_TOPICS } = await import("@ramulus/profile/topics");
    const lines = [
      "ramulus — Ramulus Workbench & Agent Orchestration CLI",
      "",
      "Usage:",
      "  ramulus [global flags] <family> [subcommand] [args...]",
      "",
      "Global Flags:",
      "  --json                 Structured JSON output envelope (recommended for Agents)",
      "  --quiet, -q            Minimal output (primary IDs/values only)",
      "  --host <local|alias>   Target a specific Host (forbidden in Pinned Agent Mode)",
      "  --hosts <a,b>          Query multiple Hosts (read-only commands)",
      "  --all-hosts            Query all enabled Hosts (read-only commands)",
      "  --command-id <id>      Explicit idempotency key for mutating commands",
      "  --timeout <duration>   Timeout (e.g. 30s, 5m)",
      "  -h, --help             Show progressive help (root / family / subcommand)",
    ];
    const categories: FamilyDef["category"][] = [
      "introspection",
      "workspace",
      "orchestration",
      "packages",
      "domains",
      "host",
    ];
    for (const cat of categories) {
      const items = this.listFamilies().filter((f) => f.category === cat);
      if (!items.length) continue;
      lines.push("", `${CATEGORY_LABELS[cat]}:`);
      for (const f of items) {
        lines.push(`  ${f.name.padEnd(16)} ${f.summary}`);
      }
    }
    lines.push(
      "",
      "Progressive Discovery:",
      "  ramulus <family> --help           Inspect all subcommands in a family",
      `  ramulus help <topic>              Deep guide (topics: ${HELP_TOPICS.map((t) => t.id).join(", ")})`,
      "  ramulus commands --json           Machine-readable command catalog",
      "  ramulus context --json            Inspect current actor, Host, workspace, and grant scope",
      "",
      "Links:",
      "  Website & Docs: https://ramulus.dev/docs/  ·  Web App: https://ramulus.app  ·  Source: https://github.com/ramulus-ai/ramulus",
    );
    return withCliName(lines.join("\n"), cliName(env));
  }

  /** H1 Family Help */
  renderFamilyHelp(familyName: string, command = cliName()): string {
    const fam = this.resolveFamily(familyName);
    if (!fam) {
      const suggestion = this.suggest(familyName, [...this.families.keys()]);
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unknown_family",
        message: `Unknown command family "${familyName}".${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
      });
    }
    const cmds = this.listCommands(fam.name);
    const lines = [
      `ramulus ${fam.name} — ${fam.summary}`,
      "",
      "Subcommands:",
      ...cmds.map((c) => {
        const label = c.subcommand || "(default)";
        const tag = c.operatorOnly ? " [operator]" : c.mutating ? " [mutating]" : "";
        return `  ${label.padEnd(20)} ${c.summary}${tag}`;
      }),
      "",
      `Run \`ramulus ${fam.name} <subcommand> --help\` for exact flags and examples.`,
    ];
    return withCliName(lines.join("\n"), command);
  }

  /** H2 Subcommand Help */
  renderSubcommandHelp(cmd: CommandDef, command = cliName()): string {
    const full = cmd.subcommand ? `ramulus ${cmd.family} ${cmd.subcommand}` : `ramulus ${cmd.family}`;
    const lines = [`${full} — ${cmd.summary}`];
    if (cmd.description) lines.push("", cmd.description);
    lines.push("", "Usage:", `  ${cmd.usage ?? `${full} [flags]`}`);
    if (cmd.flags?.length) {
      lines.push("", "Flags:");
      for (const f of cmd.flags) {
        lines.push(`  --${f.name.padEnd(20)} (${f.type}${f.required ? ", required" : ""}) ${f.description}`);
      }
    }
    if (cmd.requiredCapabilities?.length) {
      lines.push("", `Required Agent Capabilities: ${cmd.requiredCapabilities.join(", ")}`);
    }
    if (cmd.operatorOnly) {
      lines.push("", "Boundary: Local Host operator only (rejected in Pinned Agent Mode).");
    }
    if (cmd.examples?.length) {
      lines.push("", "Examples:", ...cmd.examples.map((e) => `  ${e}`));
    }
    return withCliName(lines.join("\n"), command);
  }

  /** H3 Topic Help */
  private renderTopicHelp(topics: readonly HelpTopic[], topicId: string | undefined, command: string): string {
    if (!topicId) {
      const lines = [
        "Available Help Topics (`ramulus help <topic>`):",
        "",
        ...topics.map((t) => `  ${t.id.padEnd(18)} ${t.title} — ${t.summary}`),
      ];
      return withCliName(lines.join("\n"), command);
    }
    const topic = topics.find(({ id }) => id === topicId);
    if (!topic) {
      const suggestion = this.suggest(
        topicId,
        topics.map((t) => t.id),
      );
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unknown_topic",
        message: `Unknown help topic "${topicId}".${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
      });
    }
    const fam = this.resolveFamily(topicId);
    const familyTip = fam ? `\n\nTip: run \`ramulus ${fam.name} --help\` for CLI subcommands.` : "";
    return withCliName(`# ${topic.title}\n\n${topic.body}${familyTip}`, command);
  }

  /** Builds a JSON Schema from explicit inputSchema or declarative flags[]. */
  private schemaForCommand(c: CommandDef): Record<string, unknown> | null {
    if (c.inputSchema) return c.inputSchema.toJSONSchema() as Record<string, unknown>;
    if (!c.flags?.length) return null;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const f of c.flags) {
      properties[f.name] =
        f.type === "string[]"
          ? { type: "array", items: { type: "string" }, description: f.description }
          : { type: f.type, description: f.description };
      if (f.required) required.push(f.name);
    }
    return {
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    };
  }

  /** Machine-readable command catalog for `ramulus commands [--json] [--schema]`. */
  async exportCatalog(options: { family?: string; includeSchema?: boolean } = {}) {
    if (options.family) {
      await this.loadFamily(options.family);
    } else {
      await Promise.all(this.groups.map((group) => this.loadGroup(group)));
    }
    return this.listCommands(options.family).map((c) => {
      const inputSchema = options.includeSchema ? this.schemaForCommand(c) : null;
      return {
        family: c.family,
        subcommand: c.subcommand,
        fullCommand: c.subcommand ? `${c.family} ${c.subcommand}` : c.family,
        summary: c.summary,
        mutating: Boolean(c.mutating),
        operatorOnly: Boolean(c.operatorOnly),
        requiredCapabilities: c.requiredCapabilities ?? [],
        flags: c.flags ?? [],
        ...(options.includeSchema && inputSchema ? { inputSchema } : {}),
      };
    });
  }

  async exportSchema(family: string, subcommand?: string): Promise<unknown> {
    let resolvedFamily = family.trim();
    let resolvedSub = subcommand?.trim();
    if (!resolvedSub && /\s+/.test(resolvedFamily)) {
      const parts = resolvedFamily.split(/\s+/);
      resolvedFamily = parts[0] ?? resolvedFamily;
      resolvedSub = parts.slice(1).join(" ") || undefined;
    }
    if (!resolvedSub) {
      return this.exportCatalog({ family: resolvedFamily, includeSchema: true });
    }
    await this.loadFamily(resolvedFamily);
    const cmd = this.findCommand(resolvedFamily, resolvedSub);
    if (!cmd) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unknown_command",
        message: `Unknown command "${resolvedFamily} ${resolvedSub}".`,
      });
    }
    return {
      command: `${cmd.family} ${cmd.subcommand}`.trim(),
      summary: cmd.summary,
      usage: cmd.usage ?? null,
      mutating: Boolean(cmd.mutating),
      operatorOnly: Boolean(cmd.operatorOnly),
      requiredCapabilities: cmd.requiredCapabilities ?? [],
      flags: cmd.flags ?? [],
      inputSchema: this.schemaForCommand(cmd),
    };
  }

  renderCompletion(shell: string, command = cliName()): string {
    const families = [...this.families.keys()].sort().join(" ");
    if (shell === "zsh") {
      return `#compdef ${command}\n_ramulus() {\n  local -a families=(${families})\n  _describe 'family' families\n}\ncompdef _ramulus ${command}\n`;
    }
    if (shell === "fish") {
      return this.listFamilies()
        .map((f) => `complete -c ${command} -n "__fish_use_subcommand" -a "${f.name}" -d ${JSON.stringify(f.summary)}`)
        .join("\n");
    }
    return `_ramulus_completions() {\n  COMPREPLY=($(compgen -W "${families}" -- "\${COMP_WORDS[COMP_CWORD]}"))\n}\ncomplete -F _ramulus_completions ${command}\n`;
  }

  /** Dispatches parsed CLI arguments with 4-level help resolution and fuzzy suggestions. */
  async dispatch(
    parsed: ParsedArgs,
    env: NodeJS.ProcessEnv = process.env,
    rawArgv?: readonly string[],
  ): Promise<{ commandName: string; outcome: CommandOutcome | null }> {
    const json = flagBool(parsed, "json");
    const quiet = flagBool(parsed, "quiet");
    const command = cliName(env);
    const wantHelp = flagBool(parsed, "help");
    let [rawFirst, rawSecond, ...rest] = parsed.positionals;

    const reparseForCommand = (
      cmd: CommandDef,
      consumedPositionals: number,
    ): { parsed: ParsedArgs; args: string[] } => {
      if (!rawArgv) {
        return { parsed, args: parsed.positionals.slice(consumedPositionals) };
      }
      const nextParsed = parseArgv(rawArgv, collectCommandFlagOptions(cmd));
      return { parsed: nextParsed, args: nextParsed.positionals.slice(consumedPositionals) };
    };

    if (!rawFirst && flagBool(parsed, "version")) {
      await this.loadFamily("version");
      const cmd = this.findCommand("version", "");
      if (cmd) {
        const res = await cmd.handler({ parsed, args: [], json, quiet, env, registry: this });
        return { commandName: "version", outcome: res ?? null };
      }
    }

    if (!rawFirst) {
      const text = await this.renderRootHelp(env);
      return {
        commandName: "help",
        outcome: { data: { help: text }, renderText: () => text },
      };
    }

    if (rawFirst === "help") {
      const { HELP_TOPICS, loadHelpTopics } = await import("@ramulus/profile/topics");
      const customDir = env.RAMULUS_BUILTINS_DIR?.trim();
      const topics = customDir ? loadHelpTopics(customDir) : HELP_TOPICS;
      if (rawSecond && !topics.some(({ id }) => id === rawSecond) && this.resolveFamily(rawSecond)) {
        await this.loadFamily(rawSecond);
        const text = this.renderFamilyHelp(rawSecond, command);
        return { commandName: `help ${rawSecond}`, outcome: { data: { help: text }, renderText: () => text } };
      }
      const text = this.renderTopicHelp(topics, rawSecond, command);
      return {
        commandName: rawSecond ? `help ${rawSecond}` : "help",
        outcome: { data: { topic: rawSecond ?? null, help: text }, renderText: () => text },
      };
    }

    const fam = this.resolveFamily(rawFirst);
    if (!fam) {
      const suggestion = this.suggest(rawFirst, [...this.families.keys(), ...this.familyAliases.keys()]);
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unknown_command",
        message: `Unknown command "${rawFirst}".${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
        hint: withCliName("Run `ramulus --help` or `ramulus commands --json`.", command),
      });
    }

    // Check if family has a default ("") command vs multiple named subcommands
    await this.loadFamily(fam.name);
    const familyCommands = this.listCommands(fam.name);
    if (rawArgv) {
      // Re-parse with unambiguous non-boolean flags declared by this family so newly added flags
      // placed before the subcommand still consume their value without shifting subcommand resolution.
      const famValueFlags = collectFamilyValueFlags(familyCommands);
      if (famValueFlags.size > 0) {
        const famParsed = parseArgv(rawArgv, { valueFlags: famValueFlags });
        [rawFirst, rawSecond, ...rest] = famParsed.positionals;
      }
    }
    const hasNamedSubcommands = familyCommands.some((c) => c.subcommand !== "");
    const defaultCmd = this.findCommand(fam.name, "");
    if (!rawSecond) {
      if (wantHelp) {
        const text =
          defaultCmd && !hasNamedSubcommands
            ? this.renderSubcommandHelp(defaultCmd, command)
            : this.renderFamilyHelp(fam.name, command);
        return { commandName: `${fam.name} --help`, outcome: { data: { help: text }, renderText: () => text } };
      }
      if (defaultCmd) {
        const resolved = reparseForCommand(defaultCmd, 1);
        validateCommandFlags(defaultCmd, resolved.parsed);
        const res = await defaultCmd.handler({
          parsed: resolved.parsed,
          args: resolved.args,
          json,
          quiet,
          env,
          registry: this,
        });
        return { commandName: fam.name, outcome: res ?? null };
      }
      const text = this.renderFamilyHelp(fam.name, command);
      return { commandName: fam.name, outcome: { data: { help: text }, renderText: () => text } };
    }

    // Try matching two-word subcommands (e.g. `design variant create`, `host peer list`, `library files read`),
    // unless a one-word subcommand also exists and the caller passed flags specific to that one-word command
    // (e.g. `ramulus companion publish --id op1 --intent answer receipt`, where "receipt" is <text>).
    const twoWord = rest[0] ? this.findCommand(fam.name, `${rawSecond} ${rest[0]}`) : null;
    const subCmd = this.findCommand(fam.name, rawSecond);
    const preferSubOverTwoWord = (() => {
      if (!twoWord || !subCmd) return false;
      const twoWordFlags = new Set((twoWord.flags ?? []).map((f) => f.name));
      const subCmdFlags = new Set((subCmd.flags ?? []).map((f) => f.name));
      for (const flag of parsed.flags.keys()) {
        if (subCmdFlags.has(flag) && !twoWordFlags.has(flag)) {
          return true;
        }
        if (flag === "command-id" && subCmd.mutating && !twoWord.mutating) {
          return true;
        }
      }
      return false;
    })();
    if (twoWord && !preferSubOverTwoWord) {
      if (wantHelp) {
        const text = this.renderSubcommandHelp(twoWord, command);
        return {
          commandName: `${fam.name} ${twoWord.subcommand} --help`,
          outcome: { data: { help: text }, renderText: () => text },
        };
      }
      const resolved = reparseForCommand(twoWord, 3);
      validateCommandFlags(twoWord, resolved.parsed);
      const res = await twoWord.handler({
        parsed: resolved.parsed,
        args: resolved.args,
        json,
        quiet,
        env,
        registry: this,
      });
      return { commandName: `${fam.name} ${twoWord.subcommand}`, outcome: res ?? null };
    }

    if (subCmd) {
      if (wantHelp) {
        const text = this.renderSubcommandHelp(subCmd, command);
        return {
          commandName: `${fam.name} ${subCmd.subcommand} --help`,
          outcome: { data: { help: text }, renderText: () => text },
        };
      }
      const resolved = reparseForCommand(subCmd, 2);
      validateCommandFlags(subCmd, resolved.parsed);
      const res = await subCmd.handler({
        parsed: resolved.parsed,
        args: resolved.args,
        json,
        quiet,
        env,
        registry: this,
      });
      return { commandName: `${fam.name} ${subCmd.subcommand}`, outcome: res ?? null };
    }

    // Prefix sub-group help (e.g. `ramulus host peer --help`, `ramulus design variant --help`, `ramulus companion memory`)
    const prefixMatches = familyCommands.filter((c) => c.subcommand.startsWith(`${rawSecond} `));
    if (prefixMatches.length && (wantHelp || rest.length === 0)) {
      const lines = [
        `ramulus ${fam.name} ${rawSecond} — Subcommands:`,
        "",
        ...prefixMatches.map((c) => {
          const tag = c.operatorOnly ? " [operator]" : c.mutating ? " [mutating]" : "";
          return `  ${c.subcommand.padEnd(20)} ${c.summary}${tag}`;
        }),
        "",
        `Run \`ramulus ${fam.name} <subcommand> --help\` for exact flags and examples.`,
      ];
      const text = withCliName(lines.join("\n"), command);
      return {
        commandName: `${fam.name} ${rawSecond} --help`,
        outcome: { data: { help: text }, renderText: () => text },
      };
    }

    // If family has ONLY a default command that accepts positional args (e.g. `schema <family>`, `commands [family]`, `completion <shell>`)
    if (defaultCmd && !hasNamedSubcommands) {
      if (wantHelp) {
        const text = this.renderSubcommandHelp(defaultCmd, command);
        return { commandName: `${fam.name} --help`, outcome: { data: { help: text }, renderText: () => text } };
      }
      const resolved = reparseForCommand(defaultCmd, 1);
      validateCommandFlags(defaultCmd, resolved.parsed);
      const res = await defaultCmd.handler({
        parsed: resolved.parsed,
        args: resolved.args,
        json,
        quiet,
        env,
        registry: this,
      });
      return { commandName: fam.name, outcome: res ?? null };
    }

    const candidates = familyCommands.map((c) => c.subcommand).filter(Boolean);
    const suggestion = this.suggest(rawSecond, candidates);
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "unknown_subcommand",
      message: withCliName(
        `Unknown subcommand "${rawSecond}" for \`ramulus ${fam.name}\`.${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
        command,
      ),
      hint: withCliName(`Run \`ramulus ${fam.name} --help\`.`, command),
    });
  }
}
