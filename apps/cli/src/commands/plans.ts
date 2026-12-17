// Plan & WorkRun CLI commands.
import { permissionModeAvailable, ScheduleCadence, ScheduleSpec } from "@ramulus/core";
import { flagBool, flagInt, flagStr, readTextOption } from "../framework/args.ts";
import { requireHostMethod, resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";

export function registerPlanRunCommands(registry: CommandRegistry): void {
  // ── plan & run ──
  const buildScheduleCadence = (parsed: Parameters<typeof flagStr>[0]) => {
    const kind = flagStr(parsed, "cadence") ?? "daily";
    const minute = flagInt(parsed, "minute") ?? 0;
    const hour = flagInt(parsed, "hour") ?? 9;
    const weekday = flagInt(parsed, "weekday") ?? 1;
    const raw =
      kind === "hourly"
        ? { kind: "hourly" as const, minute }
        : kind === "weekdays"
          ? { kind: "weekdays" as const, hour, minute }
          : kind === "weekly"
            ? { kind: "weekly" as const, weekday, hour, minute }
            : { kind: kind as "daily", hour, minute };
    const checked = ScheduleCadence.safeParse(raw);
    if (!checked.success) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_cadence",
        message: checked.error.issues.map((i) => `${i.path.join(".") || "cadence"}: ${i.message}`).join("; "),
      });
    }
    return checked.data;
  };

  registry.register({
    family: "plan",
    subcommand: "list",
    view: "list",
    summary: "List scheduled Plans",
    usage: "ramulus plan list [--workspace <wsId>] [--json]",
    flags: [{ name: "workspace", type: "string", description: "Filter Plans by Workspace ID" }],
    requiredCapabilities: ["schedule.read"],
    handler: async ({ parsed, env }) => {
      const wsFilter = flagStr(parsed, "workspace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const rows = (snap.schedules ?? []).filter((s) => !wsFilter || s.workspaceId === wsFilter);
        return {
          ...listing(rows, parsed, env, wsFilter ?? target.label, (s) => ({
            id: s.id,
            status: s.enabled ? "on" : "off",
            title: preview(s.title),
            revision: s.revision,
            workspaceId: s.workspaceId,
          })),
          renderText: (data) =>
            (data as typeof rows)
              .map((s) => `${s.id}  ${s.enabled ? "ON " : "OFF"}  rev=${s.revision}  ${s.title}`)
              .join("\n") || "No plans.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "plan",
    subcommand: "create",
    view: "summary",
    summary: "Create a scheduled Plan in a Workspace",
    usage:
      "ramulus plan create --title <title> --prompt <text> [--workspace <wsId>] [--cadence hourly|daily|weekdays|weekly] [--hour 9] [--minute 0] [--weekday 1] [--timezone <iana>] [--missed skip|catchup] [--executor <id> | --agent <agentId>] [--disabled]",
    flags: [
      { name: "workspace", type: "string", description: "Target Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "title", type: "string", required: true, description: "Plan display title" },
      {
        name: "prompt",
        aliases: ["text"],
        type: "string",
        required: true,
        description: "Prompt text to send when triggered",
      },
      { name: "text-file", type: "string", description: "Read prompt text from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read prompt text from stdin" },
      {
        name: "cadence",
        type: "string",
        description: "Schedule cadence: hourly | daily (default) | weekdays | weekly",
      },
      { name: "hour", type: "integer", description: "Hour of day (0-23, default 9)" },
      { name: "minute", type: "integer", description: "Minute of hour (0-59, default 0)" },
      { name: "weekday", type: "integer", description: "Weekday for weekly cadence (0=Sun..6=Sat, default 1)" },
      { name: "timezone", type: "string", description: "IANA time zone (defaults to local system time zone)" },
      {
        name: "missed",
        aliases: ["missed-policy"],
        type: "string",
        description: "Missed occurrence policy: skip (default) | catchup",
      },
      { name: "agent", type: "string", description: "Existing Agent ID to reuse (mutually exclusive with --executor)" },
      { name: "executor", type: "string", description: "Executor ID for new-agent target (default codex)" },
      { name: "model", type: "string", description: "Model ID for new-agent target" },
      { name: "effort", type: "string", description: "Reasoning effort for new-agent target" },
      {
        name: "permission-mode",
        aliases: ["permission"],
        type: "string",
        description:
          "Permission mode for new-agent target: read-only | ask | auto | full (default: auto, then ask or read-only)",
      },
      { name: "disabled", type: "boolean", description: "Create the Plan initially disabled" },
    ],
    mutating: true,
    requiredCapabilities: ["schedule.manage"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const title = flagStr(parsed, "title") ?? args[0];
      const text = readTextOption(parsed, flagStr(parsed, "prompt", "text") ?? args.slice(1).join(" ").trim());
      if (!workspaceId || !title || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus plan create --workspace <wsId> --title <title> --prompt <text>",
        });
      }
      const cadence = buildScheduleCadence(parsed);
      const timeZone = flagStr(parsed, "timezone") ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
      const missedPolicy = flagStr(parsed, "missed", "missed-policy") ?? "skip";
      const existingAgentId = flagStr(parsed, "agent");
      const requestedMode = flagStr(parsed, "permission-mode", "permission");
      const targetSpec = existingAgentId
        ? { kind: "agent" as const, agentId: existingAgentId, text }
        : {
            kind: "new" as const,
            executor: flagStr(parsed, "executor") ?? "codex",
            model: flagStr(parsed, "model") ?? null,
            effort: flagStr(parsed, "effort") ?? null,
            permissionMode: requestedMode ?? "auto",
            text,
          };
      const specChecked = ScheduleSpec.safeParse({
        title,
        timeZone,
        cadence,
        missedPolicy,
        target: targetSpec,
      });
      if (!specChecked.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_plan_spec",
          message: specChecked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
      }
      const enabled = !flagBool(parsed, "disabled");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const planTarget = specChecked.data.target;
        if (planTarget.kind === "new" && requestedMode === undefined) {
          const { executors } = await target.client.snapshot();
          const caps = executors.find((entry) => entry.id === planTarget.executor)?.capabilities;
          if (caps) {
            // Only an explicit request can grant full access.
            const mode = (["auto", "ask", "read-only"] as const).find((m) => permissionModeAvailable(caps, m));
            if (!mode) {
              throw new CliError({
                exitCode: EXIT_USAGE,
                code: "invalid_plan_spec",
                message: `No safe default permission mode for ${planTarget.executor}. Specify --permission-mode.`,
              });
            }
            planTarget.permissionMode = mode;
          }
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "schedule.create",
            { workspaceId, spec: specChecked.data, enabled },
            flagStr(parsed, "command-id"),
          ),
          "plan create",
        );
        const destination = targetSpec.kind === "agent" ? targetSpec.agentId : targetSpec.executor;
        return {
          data: receipt.result,
          receipt,
          summary: () => ({
            data: { ...receipt.result, workspaceId, destination, enabled, cadence, timeZone, missedPolicy },
            text: [
              receipt.result?.scheduleId,
              workspaceId,
              destination,
              enabled ? "ON" : "OFF",
              timeZone,
              JSON.stringify(cadence),
              receipt.commandId,
            ]
              .filter(Boolean)
              .map((x) => preview(x ?? "", 120))
              .join(" · "),
          }),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "plan",
    subcommand: "remove",
    summary: "Remove a scheduled Plan",
    usage: "ramulus plan remove <planId> [--revision <rev>]",
    flags: [
      { name: "id", type: "string", description: "Plan ID (or pass as first positional argument)" },
      { name: "revision", type: "integer", description: "Expected Plan revision for optimistic concurrency" },
    ],
    mutating: true,
    requiredCapabilities: ["schedule.manage"],
    handler: async ({ parsed, args, env }) => {
      const scheduleId = args[0] ?? flagStr(parsed, "id");
      if (!scheduleId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus plan remove <planId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const plan = (snap.schedules ?? []).find((s) => s.id === scheduleId);
        if (!plan)
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Plan ${scheduleId} not found` });
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "schedule.remove",
            { scheduleId, revision: flagInt(parsed, "revision") ?? plan.revision },
            flagStr(parsed, "command-id"),
          ),
          "plan remove",
        );
        return { data: { scheduleId, removed: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "plan",
    subcommand: "forecast",
    summary: "Forecast the next three scheduled run times for a cadence",
    usage:
      "ramulus plan forecast [--workspace <wsId>] [--cadence hourly|daily|weekdays|weekly] [--hour 9] [--minute 0] [--weekday 1] [--timezone <iana>] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      {
        name: "cadence",
        type: "string",
        description: "Schedule cadence: hourly | daily (default) | weekdays | weekly",
      },
      { name: "hour", type: "integer", description: "Hour of day (0-23, default 9)" },
      { name: "minute", type: "integer", description: "Minute of hour (0-59, default 0)" },
      { name: "weekday", type: "integer", description: "Weekday for weekly cadence (0=Sun..6=Sat, default 1)" },
      { name: "timezone", type: "string", description: "IANA time zone (defaults to local system time zone)" },
    ],
    requiredCapabilities: ["schedule.read"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide --workspace <wsId> or set RAMULUS_WORKSPACE_ID",
        });
      const cadence = buildScheduleCadence(parsed);
      const timeZone = flagStr(parsed, "timezone") ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const forecast = await requireHostMethod(target.client, "scheduleForecast")(workspaceId, {
          timeZone,
          cadence,
        });
        return {
          data: forecast,
          renderText: () =>
            `Forecast (${forecast.timeZone}):\n${forecast.upcoming.map((ts) => `  - ${new Date(ts).toISOString()}`).join("\n")}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "plan",
    subcommand: "run",
    summary: "Trigger an existing Plan immediately",
    usage: "ramulus plan run <planId> [--revision <rev>]",
    flags: [
      { name: "id", type: "string", description: "Plan ID (or pass as first positional argument)" },
      { name: "revision", type: "integer", description: "Expected Plan revision" },
    ],
    mutating: true,
    requiredCapabilities: ["schedule.trigger"],
    handler: async ({ parsed, args, env }) => {
      const scheduleId = args[0] ?? flagStr(parsed, "id");
      if (!scheduleId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus plan run <planId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const plan = (snap.schedules ?? []).find((s) => s.id === scheduleId);
        if (!plan)
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Plan ${scheduleId} not found` });
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "schedule.run",
            { scheduleId, revision: flagInt(parsed, "revision") ?? plan.revision },
            flagStr(parsed, "command-id"),
          ),
          "plan run",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "plan",
    subcommand: "enable",
    summary: "Enable or disable (--disable) a Plan",
    usage: "ramulus plan enable <planId> [--disable]",
    flags: [
      { name: "id", type: "string", description: "Plan ID" },
      { name: "disable", type: "boolean", description: "Disable the Plan instead of enabling it" },
    ],
    mutating: true,
    requiredCapabilities: ["schedule.manage"],
    handler: async ({ parsed, args, env }) => {
      const scheduleId = args[0] ?? flagStr(parsed, "id");
      if (!scheduleId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus plan enable <planId> [--disable]",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const plan = (snap.schedules ?? []).find((s) => s.id === scheduleId);
        if (!plan)
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Plan ${scheduleId} not found` });
        const enabled = !flagBool(parsed, "disable");
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "schedule.enable",
            { scheduleId, revision: plan.revision, enabled },
            flagStr(parsed, "command-id"),
          ),
          "plan enable",
        );
        return { data: { scheduleId, enabled }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "plan",
    subcommand: "set-execution",
    summary: "Authorize or revoke autonomous execution for a Plan (human operator only)",
    usage: "ramulus plan set-execution <planId> [--revoke] [--revision <rev>]",
    flags: [
      { name: "id", type: "string", description: "Plan ID" },
      { name: "revoke", type: "boolean", description: "Revoke autonomous execution instead of authorizing it" },
      { name: "revision", type: "integer", description: "Expected Plan revision" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const scheduleId = args[0] ?? flagStr(parsed, "id");
      if (!scheduleId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus plan set-execution <planId> [--revoke]",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const plan = (snap.schedules ?? []).find((s) => s.id === scheduleId);
        const revision = flagInt(parsed, "revision") ?? plan?.revision ?? 1;
        const allowed = !flagBool(parsed, "revoke");
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "schedule.setExecution",
            { scheduleId, revision, allowed },
            flagStr(parsed, "command-id"),
          ),
          "plan set-execution",
        );
        return { data: { scheduleId, allowed }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "run",
    subcommand: "list",
    view: "list",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID" }],
    summary: "List recent WorkRuns",
    requiredCapabilities: ["schedule.read"],
    handler: async ({ parsed, env }) => {
      const wsFilter = flagStr(parsed, "workspace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const runs = (snap.runs ?? []).filter((r) => !wsFilter || r.workspaceId === wsFilter);
        return {
          ...listing(runs, parsed, env, wsFilter ?? target.label, (r) => ({
            id: r.id,
            status: r.status,
            workspaceId: r.workspaceId,
            agentId: r.agentId,
            title: r.agentId ?? r.workspaceId ?? "—",
          })),
          renderText: (data) =>
            (data as typeof runs)
              .map((r) => `${r.id}  [${r.status}]  ws=${r.workspaceId}  agent=${r.agentId ?? "—"}`)
              .join("\n") || "No runs.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "run",
    subcommand: "cancel",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Cancel a running or queued WorkRun",
    mutating: true,
    requiredCapabilities: ["schedule.trigger"],
    handler: async ({ parsed, args, env }) => {
      const runId = args[0] ?? flagStr(parsed, "id");
      if (!runId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus run cancel <runId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const run = (snap.runs ?? []).find((r) => r.id === runId);
        if (!run)
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Run ${runId} not found` });
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "workRun.cancel",
            { runId, revision: run.revision },
            flagStr(parsed, "command-id"),
          ),
          "run cancel",
        );
        return { data: { runId, cancelled: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "run",
    subcommand: "release",
    summary: "Release an unresolved unknown WorkRun so new work can continue (human operator only)",
    usage: "ramulus run release <runId> [--revision <rev>]",
    flags: [
      { name: "id", type: "string", description: "WorkRun ID (or pass as first positional argument)" },
      { name: "revision", type: "integer", description: "Expected WorkRun revision for optimistic concurrency" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const runId = args[0] ?? flagStr(parsed, "id");
      if (!runId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus run release <runId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const run = (snap.runs ?? []).find((r) => r.id === runId);
        if (!run)
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Run ${runId} not found` });
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "workRun.release",
            { runId, revision: flagInt(parsed, "revision") ?? run.revision },
            flagStr(parsed, "command-id"),
          ),
          "run release",
        );
        return { data: { runId, released: true }, receipt };
      } finally {
        target.close();
      }
    },
  });
}
