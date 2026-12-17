import { cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { flagBool, flagStr, type ParsedArgs } from "./args.ts";
import { CliError, EXIT_USAGE } from "./envelope.ts";
import type { CommandOutcome } from "./registry.ts";

export interface Summary {
  data: unknown;
  text?: string;
}

export function outputMode(parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  const version = flagStr(parsed, "output-version") ?? env.RAMULUS_CLI_OUTPUT_VERSION;
  if (
    (parsed.flags.has("output-version") && !flagStr(parsed, "output-version")) ||
    (version !== undefined && version !== "1" && version !== "2")
  ) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_output_version",
      message: cliText("Choose output version 1 or 2.", "请选择输出版本 1 或 2。", env),
    });
  }
  const full = flagBool(parsed, "full");
  const json = flagBool(parsed, "json");
  return { full, summary: !full && (version === "2" || (!version && !json)), legacy: version === "1" && !full };
}

const segments = new Intl.Segmenter("en", { granularity: "grapheme" });

// Approximate terminal cells while preserving full IDs and grapheme clusters.
function fitTitle(prefix: string, title: string, columns: number): string {
  let width = 0;
  const available = Math.max(8, columns - prefix.length - 2);
  for (const { segment, index } of segments.segment(title)) {
    const cells =
      /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}\uFF01-\uFF60]/u.test(
        segment,
      )
        ? 2
        : 1;
    if (width + cells > available - 1 && index + segment.length < title.length) return `${title.slice(0, index)}…`;
    width += cells;
  }
  return title;
}

export function preview(value: string, max = 72) {
  const text = terminalText(value.replace(/\s+/gu, " ").trim());
  if (text.length <= max) return text;
  let end = 0;
  for (const { segment, index } of segments.segment(text)) {
    if (index + segment.length > max - 1) break;
    end = index + segment.length;
  }
  return `${text.slice(0, end)}…`;
}

export function listLimit(parsed: ParsedArgs): number | undefined {
  if (!parsed.flags.has("limit")) return undefined;
  const value = flagStr(parsed, "limit");
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_limit", message: "--limit > 0" });
  return Number(value);
}

export interface Row {
  id: string;
  status?: string;
  title?: string;
  attention?: string | null;
  hostLabel?: string;
  workspaceId?: string | null;
}

// Only declared list views opt in. Preserve raw data and ordering for legacy clients.
export function listing<T, R extends Row>(
  rows: readonly T[],
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  scope: string,
  project: (item: T) => R,
  opts: { priority?: (item: T) => number; updated?: (item: T) => number; line?: (item: R) => string } = {},
): Pick<CommandOutcome, "data" | "summary" | "quietValue"> {
  const limit = listLimit(parsed);
  const ordered = opts.priority
    ? [...rows].sort(
        (a, b) =>
          (opts.priority?.(a) ?? 0) - (opts.priority?.(b) ?? 0) || (opts.updated?.(b) ?? 0) - (opts.updated?.(a) ?? 0),
      )
    : rows;
  const selected = ordered.slice(0, limit ?? 10);
  return {
    data: limit === undefined ? rows : selected,
    quietValue: () =>
      (limit === undefined ? ordered : selected)
        .map(project)
        .map((r) => r.id)
        .join("\n"),
    summary: () => {
      const items = selected.map(project);
      const truncated = items.length < rows.length;
      const omittedAttention =
        opts.priority && truncated ? ordered.slice(items.length).filter((r) => opts.priority?.(r) === 0).length : 0;
      const header = [
        terminalText(scope),
        `${items.length}/${rows.length}`,
        omittedAttention
          ? cliText(`${omittedAttention} more need attention`, `另有 ${omittedAttention} 项待处理`, env)
          : "",
        truncated ? `--limit ${Math.min(rows.length, items.length * 2)}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const columns = Number(env.COLUMNS) || process.stdout.columns || 80;
      const lines = items.map((r) => {
        const line = terminalText(
          opts.line?.(r) ?? [r.hostLabel, r.id, r.attention || r.status, r.title].filter(Boolean).join("  "),
        );
        if (!r.title || !line.endsWith(r.title)) return line;
        const prefix = line.slice(0, -r.title.length);
        return prefix + fitTitle(prefix, r.title, columns);
      });
      return {
        data: { scope, total: rows.length, truncated, omittedAttention, items },
        text: [header, ...lines].join("\n"),
      };
    },
  };
}

export function receiptSummary(outcome: CommandOutcome, env: NodeJS.ProcessEnv): Summary | undefined {
  const r = outcome.receipt;
  if (!r || r.status !== "accepted" || outcome.renderText || outcome.data !== r.result) return;
  const entries = Object.entries(r.result ?? {});
  // Never guess which fields can be discarded from an arbitrary receipt.
  const text = [
    cliText("Accepted", "已受理", env),
    ...entries.map(([k, v]) => `${terminalText(k)}=${terminalText(v)}`),
    `commandId=${terminalText(r.commandId)}`,
  ].join(" · ");
  return { data: r.result, text };
}
