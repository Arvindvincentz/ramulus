import { flagBool, flagStr } from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import { listLimit, preview } from "../framework/output.ts";
import type { CommandDef } from "../framework/registry.ts";
import { selectWorkspace } from "../framework/workspace-selector.ts";
import { cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";

function since(value: string | undefined) {
  if (!value) return 0;
  const m = /^([1-9]\d*)(m|h|d|w)$/.exec(value);
  const ms = m && Number(m[1]) * ({ m: 60000, h: 3600000, d: 86400000, w: 604800000 }[m[2] ?? ""] ?? 0);
  if (!ms || !Number.isSafeInteger(ms))
    throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_duration", message: "--since 30m | 12h | 1d | 2w" });
  return Date.now() - ms;
}

export const worktreePs: CommandDef = {
  family: "worktree",
  subcommand: "ps",
  view: "list",
  summary: "Show worktree activity and outstanding attention on the selected Host",
  usage: "ramulus worktree ps [workspaceId] [--since 1d] [--limit 10] [--full]",
  examples: ["ramulus worktree ps", "ramulus worktree ps --since 1d --json"],
  requiredCapabilities: ["workspace.read"],
  flags: [
    { name: "workspace", type: "string", description: "Workspace ID, current or branch:<name> (default current)" },
    {
      name: "since",
      type: "string",
      description: "Recent Agent activity or workspace creation, retaining active and waiting work",
    },
  ],
  handler: async ({ parsed, args, env }) => {
    const explicit = flagStr(parsed, "workspace");
    if (args[0] && explicit && explicit !== args[0])
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "conflicting_workspace",
        message: "[workspaceId] | --workspace <id>",
      });
    const selector = explicit ?? args[0] ?? "current";
    if (parsed.flags.has("since") && !flagStr(parsed, "since"))
      throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_duration", message: "--since 30m | 12h | 1d | 2w" });
    const after = since(flagStr(parsed, "since"));
    const limit = listLimit(parsed) ?? 10;
    const full = flagBool(parsed, "full");
    const target = await resolveSingleTarget(parsed, env);
    try {
      const client = target.client;
      if (!client.workspaceWorktrees)
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "unsupported",
          message: cliText("This Host lacks worktree listing.", "此 Host 不支持工作树列表。", env),
        });
      // WorktreeEntry contains live state but no activity clock. Only pay for the snapshot for a temporal query or branch lookup.
      const snapshot = after || selector.startsWith("branch:") ? await client.snapshot() : null;
      const workspaceId = await selectWorkspace(selector, target, env, snapshot?.workspaces);
      const activity = new Map<string, number>();
      if (snapshot && after) {
        for (const w of snapshot.workspaces) activity.set(w.id, w.createdAt);
        for (const a of snapshot.agents)
          if (!a.archived) activity.set(a.workspaceId, Math.max(a.updatedAt, activity.get(a.workspaceId) ?? 0));
      }
      const trees = await client.workspaceWorktrees(workspaceId);
      const matches = trees
        .map((t) => {
          const updatedAt = t.workspaceId ? activity.get(t.workspaceId) : undefined;
          const running = t.activeAgents.filter((a) => a.state === "running" || a.state === "pending").length;
          const waiting = t.activeAgents.filter((a) => a.state === "waiting").length;
          const focus = t.activeAgents.find((a) => a.attention) ?? t.activeAgents[0];
          return {
            workspaceId: t.workspaceId,
            branch: t.branch,
            name: t.name,
            dirty: t.dirtyCount,
            attention: t.attentionCount,
            running,
            waiting,
            updatedAt,
            agentCount: t.activeAgents.length,
            focus: focus && {
              id: focus.id,
              title: preview(focus.title, 46),
              state: focus.state,
              attention: focus.attention,
            },
            ...(full ? { details: t } : {}),
          };
        })
        .filter((t) => !after || t.attention || t.running || t.waiting || (t.updatedAt ?? 0) >= after)
        .sort(
          (a, b) =>
            b.attention - a.attention ||
            b.waiting - a.waiting ||
            b.running - a.running ||
            (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
        );
      const items = matches.slice(0, limit);
      const attention = matches.reduce((n, t) => n + t.attention, 0);
      const omittedAttention = matches.slice(limit).reduce((n, t) => n + t.attention, 0);
      const truncated = matches.length > items.length;
      const data = {
        host: target.label,
        workspaceId,
        total: matches.length,
        truncated,
        attention,
        omittedAttention,
        items,
      };
      return {
        data,
        summary: () => ({ data }),
        quietValue: items.flatMap((t) => (t.workspaceId ? [t.workspaceId] : [])).join("\n"),
        renderText: () =>
          [
            terminalText(
              [
                target.label,
                workspaceId,
                `${items.length}/${matches.length}`,
                `${cliText("attention", "待处理", env)}=${attention}`,
                omittedAttention
                  ? cliText(`${omittedAttention} pending outside this page`, `另有 ${omittedAttention} 项待处理`, env)
                  : "",
                truncated ? `--limit ${matches.length}` : "",
              ]
                .filter(Boolean)
                .join(" · "),
            ),
            ...items.flatMap((t) => [
              terminalText(
                [
                  t.workspaceId ?? "—",
                  t.branch ?? t.name ?? "—",
                  `!${t.attention}`,
                  `${cliText("running", "运行中", env)}=${t.running}`,
                  `${cliText("waiting", "等待", env)}=${t.waiting}`,
                  t.focus?.title,
                ].join("  "),
              ),
              ...(t.details
                ? [
                    terminalText(`  ${t.details.path}  dirty=${t.dirty}`),
                    ...t.details.activeAgents.map((a) =>
                      terminalText(`  ${a.id}  ${a.attention ?? a.state}  ${a.title}`),
                    ),
                  ]
                : []),
            ]),
          ].join("\n"),
      };
    } finally {
      target.close();
    }
  },
};
