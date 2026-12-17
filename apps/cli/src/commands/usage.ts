// Usage analytics, estimated spend, live quotas, and monthly budget CLI commands.
import { UsageRange, UsageSourceScope } from "@ramulus/core";
import { flagBool, flagInt, flagStr } from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";

export function registerUsageCommands(registry: CommandRegistry): void {
  // ── usage (aggregate tokens, cost, quotas & monthly budget) ──
  registry.register({
    family: "usage",
    subcommand: "summary",
    view: "summary",
    flags: [
      { name: "range", type: "string", description: "Usage period" },
      { name: "source", type: "string", description: "Usage source" },
      { name: "refresh", type: "boolean", description: "Refresh usage data" },
    ],
    summary: "Show token usage, estimated spend, cache efficiency, breakdowns, and live quotas",
    handler: async ({ parsed, env }) => {
      const range = UsageRange.parse(flagStr(parsed, "range") ?? "30d");
      const source = UsageSourceScope.parse(flagStr(parsed, "source") ?? "ramulus");
      const refresh = flagBool(parsed, "refresh");
      const tzOffsetMinutes = -new Date().getTimezoneOffset();
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.getUsageSummary) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "usage_unavailable",
            message: "Usage analytics are not available on this Host",
          });
        }
        const report = await target.client.getUsageSummary({ range, source, tzOffsetMinutes, refresh });
        return {
          data: report,
          summary: () => ({
            data: {
              range: report.range,
              source: report.source,
              totals: report.totals,
              currentMonthCostUsd: report.currentMonthCostUsd,
              budget: report.budget,
              budgetAlert: report.budgetAlert,
              activeDays: report.activeDays,
              cacheHitRate: report.cacheHitRate,
              quotas: report.quotas.map((q) => ({ executor: q.executorLabel, status: q.status })),
            },
          }),
          renderText: () => {
            const fmtUsd = (n: number) => (n >= 100 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`);
            const fmtTok = (n: number) =>
              n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n);
            const lines = [
              `Usage (${report.range}, source=${report.source})`,
              `  Cost:    ${fmtUsd(report.totals.estimatedCostUsd)} (${report.totals.costSource})  thisMonth=${fmtUsd(report.currentMonthCostUsd)}${report.budget.monthlyLimitUsd ? ` / ${fmtUsd(report.budget.monthlyLimitUsd)} [${report.budgetAlert}]` : ""}`,
              `  Tokens:  ${fmtTok(report.totals.inputTokens + report.totals.outputTokens)} (in=${fmtTok(report.totals.inputTokens)}, out=${fmtTok(report.totals.outputTokens)}, cacheRead=${fmtTok(report.totals.cacheReadTokens)}, hit=${Math.round(report.cacheHitRate * 100)}%, saved=${fmtUsd(report.totals.estimatedCacheSavingsUsd)})`,
              `  Volume:  ${report.totals.turns} turns · ${report.totals.sessions} sessions · ${report.activeDays} active days`,
            ];
            if (report.byExecutor.length > 0) {
              lines.push("  By Agent:");
              for (const row of report.byExecutor.slice(0, 8)) {
                lines.push(
                  `    ${row.label.padEnd(18)} ${String(row.turns).padStart(5)} turns  ${fmtTok(row.inputTokens + row.outputTokens).padStart(8)} tok  ${fmtUsd(row.estimatedCostUsd).padStart(8)}`,
                );
              }
            }
            if (report.quotas.length > 0) {
              lines.push("  Quotas:");
              for (const q of report.quotas) {
                const winText = q.windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(", ");
                lines.push(`    ${q.executorLabel}${q.plan ? ` (${q.plan})` : ""}: ${winText || q.status}`);
              }
            }
            return lines.join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "usage",
    subcommand: "budget",
    flags: [
      { name: "clear", type: "boolean", description: "Clear the current setting" },
      { name: "limit", type: "string", description: "Monthly budget limit" },
      { name: "warn", type: "string", description: "Budget warning threshold" },
    ],
    summary: "Inspect or update monthly soft budget alert (--limit <usd> | --clear, --warn <pct>)",
    mutating: true,
    handler: async ({ parsed, env }) => {
      const clear = flagBool(parsed, "clear");
      const rawLimit = flagStr(parsed, "limit");
      const warn = flagInt(parsed, "warn");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.getUsageSummary || !target.client.updateUsageBudget) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "usage_unavailable",
            message: "Usage budget controls are not available on this Host",
          });
        }
        if (!clear && rawLimit === undefined && warn === undefined) {
          const summary = await target.client.getUsageSummary({ range: "30d", source: "ramulus" });
          return {
            data: summary.budget,
            renderText: () =>
              summary.budget.monthlyLimitUsd != null
                ? `Monthly budget: $${summary.budget.monthlyLimitUsd.toFixed(2)} (warn at ${summary.budget.warnAtPercent}%, spent this month: $${summary.currentMonthCostUsd.toFixed(2)}, status: ${summary.budgetAlert})`
                : `Monthly budget: disabled (warn threshold: ${summary.budget.warnAtPercent}%)`,
          };
        }
        const current = (await target.client.getUsageSummary({ range: "7d", source: "ramulus" })).budget;
        let monthlyLimitUsd: number | null = current.monthlyLimitUsd;
        if (clear) {
          monthlyLimitUsd = null;
        } else if (rawLimit !== undefined) {
          const parsedLimit = Number(rawLimit);
          if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_limit",
              message: "Provide a positive USD number for --limit or pass --clear",
            });
          }
          monthlyLimitUsd = Number(parsedLimit.toFixed(2));
        }
        const warnAtPercent = warn !== undefined ? Math.max(10, Math.min(100, warn)) : current.warnAtPercent;
        const updated = await target.client.updateUsageBudget({ monthlyLimitUsd, warnAtPercent });
        return {
          data: updated,
          renderText: () =>
            updated.monthlyLimitUsd != null
              ? `Updated monthly budget: $${updated.monthlyLimitUsd.toFixed(2)} (warn at ${updated.warnAtPercent}%)`
              : `Disabled monthly budget limit (warn at ${updated.warnAtPercent}%)`,
        };
      } finally {
        target.close();
      }
    },
  });
}
