// Ramulus GenUI (`ramulus-genui`) CLI family: publish, list, and inspect inline visual surfaces.
// Works seamlessly for both Agent sessions (`RAMULUS_AGENT_ID`) and Companion turns (`RAMULUS_COMPANION_ID`)
// over HostClient (including owner-only AF_UNIX `RAMULUS_HOST_SOCKET` inside strict sandboxes).
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  GenuiKind,
  type GenuiLib,
  GenuiLib as GenuiLibSchema,
  type GenuiLintIssue,
  inferGenuiTitleFromHtml,
  lintGenuiHtml,
  normalizeLocalFileUri,
} from "@ramulus/core";
import { flagBool, flagInt, flagList, flagStr } from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";

function parseLibsFlags(parsed: Parameters<typeof flagList>[0]): GenuiLib[] {
  const raw = [...flagList(parsed, "libs"), ...flagList(parsed, "lib")];
  const out: GenuiLib[] = [];
  for (const item of raw) {
    for (const part of item.split(",")) {
      const trimmed = part.trim().toLowerCase();
      if (!trimmed) continue;
      const check = GenuiLibSchema.safeParse(trimmed);
      if (!check.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_lib",
          message: `Unsupported GenUI library "${trimmed}". Supported offline libs: chart, d3, katex, marked, react, three`,
        });
      }
      if (!out.includes(check.data)) out.push(check.data);
    }
  }
  return out;
}

function readGenuiHtmlInput(parsed: Parameters<typeof flagStr>[0]): {
  html: string;
  sourceFile: string | null;
} {
  const inlineHtml = flagStr(parsed, "html");
  if (inlineHtml !== undefined) {
    return { html: inlineHtml, sourceFile: null };
  }
  const fileFlag = flagStr(parsed, "file");
  if (fileFlag) {
    const abs = resolve(fileFlag);
    try {
      return { html: readFileSync(abs, "utf8"), sourceFile: abs };
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unreadable_file",
        message: `Unable to read HTML file "${fileFlag}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  const wantsStdin = flagBool(parsed, "stdin");
  if (wantsStdin || !process.stdin.isTTY) {
    try {
      return { html: readFileSync(0, "utf8"), sourceFile: null };
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "unreadable_stdin",
        message: `Unable to read HTML from stdin: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: "missing_html",
    message: "Provide GenUI HTML via --stdin (piped/heredoc), --file <path>, or --html <html>",
  });
}

function resolveOwner(
  parsed: Parameters<typeof flagStr>[0],
  env: NodeJS.ProcessEnv,
): { kind: "agent" | "companion"; id: string } {
  const explicitCompanion = flagStr(parsed, "companion");
  const explicitAgent = flagStr(parsed, "agent");
  if (explicitCompanion && explicitAgent) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "conflicting_owner",
      message: "Pass either --agent <agentId> or --companion <companionId>, not both",
    });
  }
  if (explicitCompanion) return { kind: "companion", id: explicitCompanion };
  if (explicitAgent) return { kind: "agent", id: explicitAgent };
  if (env.RAMULUS_AGENT_ID?.trim()) return { kind: "agent", id: env.RAMULUS_AGENT_ID.trim() };
  if (env.RAMULUS_COMPANION_ID?.trim()) return { kind: "companion", id: env.RAMULUS_COMPANION_ID.trim() };
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: "missing_owner",
    message: "Provide --agent <agentId> or --companion <companionId> (auto-detected inside managed sessions)",
  });
}

export function registerGenuiCommands(registry: CommandRegistry): void {
  registry.register({
    family: "genui",
    subcommand: "publish",
    summary: "Publish a self-contained HTML surface for inline GenUI expression and return its ::genui{...} directive",
    mutating: true,
    requiredCapabilities: ["genui.publish"],
    usage: "ramulus genui publish [--file <path> | --stdin | --html <markup>] [--title <title>]",
    flags: [
      {
        name: "title",
        type: "string",
        description: "Short human-readable title (<= 120 chars; auto-inferred from HTML if omitted)",
      },
      {
        name: "kind",
        type: "string",
        description: "Surface kind: chart|diagram|report|interactive|mockup|card|custom",
      },
      {
        name: "summary",
        type: "string",
        description: "Concise plain-text summary for history search and export fallback",
      },
      {
        name: "libs",
        aliases: ["lib"],
        type: "string[]",
        description: "Comma-separated offline libs to preload: chart, d3, katex, marked, react, three",
      },
      { name: "height", type: "integer", description: "Optional initial height hint in px (80-1200)" },
      { name: "file", type: "string", description: "Read HTML from a file path" },
      { name: "stdin", type: "boolean", description: "Read HTML from stdin (default when piped)" },
      { name: "html", type: "string", description: "Inline HTML string" },
      { name: "delete-source", type: "boolean", description: "Remove --file after successful publish" },
      {
        name: "no-bundle-assets",
        type: "boolean",
        description:
          "Keep local image/video paths unarchived (default archives referenced local assets into Host storage)",
      },
      { name: "op-id", type: "string", description: "Optional idempotency key" },
      { name: "turn", type: "string", description: "Optional owning turn ID" },
      { name: "agent", type: "string", description: "Target Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "companion", type: "string", description: "Target Companion ID (defaults to RAMULUS_COMPANION_ID)" },
    ],
    examples: [
      '"$RAMULUS_CLI_BIN" genui publish --title "Latency by region" --kind chart --libs chart --summary "US-East 42ms, EU 68ms, APAC 115ms" --stdin <<\'EOF\'\n...\nEOF',
    ],
    handler: async ({ parsed, env }) => {
      const kindRaw = flagStr(parsed, "kind") ?? "custom";
      const kindParsed = GenuiKind.safeParse(kindRaw);
      if (!kindParsed.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_kind",
          message: `Invalid --kind "${kindRaw}". Expected one of: chart, diagram, report, interactive, mockup, card, custom`,
        });
      }
      const libs = parseLibsFlags(parsed);
      const summary = flagStr(parsed, "summary")?.trim() || null;
      const heightHint = flagInt(parsed, "height") ?? null;
      const opId = flagStr(parsed, "op-id")?.trim() || null;
      const turnId = flagStr(parsed, "turn")?.trim() || null;
      const { html, sourceFile } = readGenuiHtmlInput(parsed);
      if (!html.trim()) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "empty_html",
          message: "GenUI HTML content must not be empty",
        });
      }
      const title = flagStr(parsed, "title")?.trim() || inferGenuiTitleFromHtml(html) || "Interactive view";
      const owner = resolveOwner(parsed, env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const payload = {
          title,
          html,
          summary,
          kind: kindParsed.data,
          libs,
          heightHint,
          opId,
          turnId,
          bundleAssets: !flagBool(parsed, "no-bundle-assets"),
        };
        const meta =
          owner.kind === "companion"
            ? await target.client.publishCompanionGenui?.(owner.id, payload)
            : await target.client.publishAgentGenui?.(owner.id, payload);
        if (!meta) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "genui_unavailable",
            message: "GenUI publishing is not supported by this Host client",
          });
        }
        if (sourceFile && flagBool(parsed, "delete-source")) {
          try {
            unlinkSync(sourceFile);
          } catch {
            // Best-effort cleanup of caller-requested temporary source file
          }
        }
        return {
          data: meta,
          quietValue: meta.ref,
          ...(meta.warnings?.length ? { warnings: meta.warnings } : {}),
          renderText: () => meta.ref,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "genui",
    subcommand: "list",
    summary: "List GenUI surfaces owned by an Agent or Companion",
    requiredCapabilities: ["genui.publish"],
    flags: [
      { name: "agent", type: "string", description: "Target Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "companion", type: "string", description: "Target Companion ID (defaults to RAMULUS_COMPANION_ID)" },
      { name: "limit", type: "integer", description: "Maximum number of items to return (default 50)" },
    ],
    handler: async ({ parsed, env }) => {
      const owner = resolveOwner(parsed, env);
      const limit = flagInt(parsed, "limit") ?? 50;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const items =
          (owner.kind === "companion"
            ? await target.client.listCompanionGenui?.(owner.id, { limit })
            : await target.client.listAgentGenui?.(owner.id, { limit })) ?? [];
        return {
          data: items,
          renderText: () =>
            items.map((item) => `${item.id}  [${item.kind}]  ${item.title}  (${item.sizeBytes} B)`).join("\n") ||
            "No GenUI surfaces.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "genui",
    subcommand: "get",
    summary: "Fetch a GenUI surface metadata and HTML document by ID",
    requiredCapabilities: ["genui.publish"],
    flags: [
      { name: "id", type: "string", description: "GenUI surface ID (optional if passed positionally)" },
      { name: "agent", type: "string", description: "Optional Agent ID context" },
      { name: "companion", type: "string", description: "Optional Companion ID context" },
      { name: "html-only", type: "boolean", description: "Output raw HTML only" },
    ],
    handler: async ({ parsed, args, env }) => {
      const id = args[0] ?? flagStr(parsed, "id");
      if (!id) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_id",
          message: "Provide a GenUI surface ID: ramulus genui get <genuiId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const doc = await target.client.getGenui?.(id, {
          agentId: flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID ?? null,
          companionId: flagStr(parsed, "companion") ?? env.RAMULUS_COMPANION_ID ?? null,
        });
        if (!doc) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "genui_unavailable",
            message: "GenUI reads are not supported by this Host client",
          });
        }
        const htmlOnly = flagBool(parsed, "html-only");
        return {
          data: doc,
          renderText: () =>
            htmlOnly ? doc.html : `${doc.ref}\n${doc.summary ? `${doc.summary}\n` : ""}(${doc.sizeBytes} B)`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "genui",
    subcommand: "validate",
    summary:
      "Offline static check for GenUI HTML (size, CSP/CDN, raw/relative media paths, fetch/links, Tailwind, micro-React)",
    requiredCapabilities: [],
    flags: [
      { name: "file", type: "string", description: "Read HTML from a file path" },
      { name: "stdin", type: "boolean", description: "Read HTML from stdin (default when piped)" },
      { name: "html", type: "string", description: "Inline HTML string" },
      { name: "cwd", type: "string", description: "Base directory for checking relative data-rm-img / media paths" },
    ],
    examples: ['"$RAMULUS_CLI_BIN" genui validate --file card.html --json'],
    handler: async ({ parsed }) => {
      const { html } = readGenuiHtmlInput(parsed);
      const cwdFlag = flagStr(parsed, "cwd");
      const baseDir = cwdFlag ? resolve(cwdFlag) : process.cwd();
      const diagnostics = validateGenuiHtmlOffline(html, baseDir);
      if (!diagnostics.ok) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "genui_validation_failed",
          message: diagnostics.errors.map((e) => `[${e.code}] ${e.message}`).join("; "),
          hint: diagnostics.warnings.length
            ? diagnostics.warnings.map((w) => `[${w.code}] ${w.message}`).join("; ")
            : null,
        });
      }
      return {
        data: diagnostics,
        renderText: () => {
          const lines = [`OK (${diagnostics.sizeBytes} B, title="${diagnostics.inferredTitle ?? "untitled"}")`];
          for (const w of diagnostics.warnings) lines.push(`WARN [${w.code}] ${w.message}`);
          return lines.join("\n");
        },
      };
    },
  });
}

export type GenuiValidationIssue = GenuiLintIssue;

export interface GenuiValidationReport {
  ok: boolean;
  sizeBytes: number;
  inferredTitle: string | null;
  errors: GenuiValidationIssue[];
  warnings: GenuiValidationIssue[];
  checkedLocalAssets: number;
}

export function validateGenuiHtmlOffline(html: string, baseDir: string): GenuiValidationReport {
  const lint = lintGenuiHtml(html);
  const errors: GenuiValidationIssue[] = [...lint.errors];
  const warnings: GenuiValidationIssue[] = [...lint.warnings];

  let checkedLocalAssets = 0;
  for (const raw of lint.localMediaRefs) {
    checkedLocalAssets++;
    const normalized = normalizeLocalFileUri(raw);
    const fullPath = isAbsolute(normalized) ? normalized : resolve(baseDir, normalized);
    if (!existsSync(fullPath)) {
      warnings.push({
        code: "missing_local_asset",
        message: `Referenced local asset not found on disk: ${raw}`,
      });
    } else {
      try {
        if (!statSync(fullPath).isFile()) {
          warnings.push({
            code: "non_file_asset",
            message: `Referenced local asset is not a regular file: ${raw}`,
          });
        }
      } catch {
        // Ignore stat error
      }
    }
  }

  return {
    ok: errors.length === 0,
    sizeBytes: lint.sizeBytes,
    inferredTitle: lint.inferredTitle,
    errors,
    warnings,
    checkedLocalAssets,
  };
}
