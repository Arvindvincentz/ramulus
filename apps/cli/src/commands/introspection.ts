// L3 Introspection & diagnostic commands: version, commands, schema, context, receipt, status, doctor, completion.

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  classifyPrefixedEntityId,
  formatNativeSessionUri,
  formatRamulusSessionUri,
  formatRamulusUri,
  parseRamulusUri,
  parseSessionIdentifier,
  splitHostScope,
} from "@ramulus/core";
import { ramulusHostPort, resolveRamulusDistribution } from "@ramulus/host-service/paths";
import { flagBool, flagStr } from "../framework/args.ts";
import { CliError, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { outputMode } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliName, cliProductName, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";

const CLI_VERSION = process.env.RAMULUS_RELEASE_VERSION ?? "0.0.1";

export function registerIntrospectionCommands(registry: CommandRegistry): void {
  registry.register({
    family: "version",
    subcommand: "",
    summary: "Print CLI version and schema version",
    handler: async ({ env }) => {
      const version = CLI_VERSION;
      const buildSha =
        env.RAMULUS_BUILD_SHA && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(env.RAMULUS_BUILD_SHA)
          ? env.RAMULUS_BUILD_SHA
          : undefined;
      return {
        data: {
          version,
          schemaVersion: 1,
          node: process.version,
          product: cliProductName(env),
          command: cliName(env),
          ...(buildSha ? { buildSha } : {}),
        },
        renderText: () => `${cliName(env)} ${version} (schema v1, node ${process.version})`,
      };
    },
  });

  registry.register({
    family: "commands",
    view: "summary",
    examples: ["ramulus commands agent", "ramulus commands --full"],
    subcommand: "",
    summary: "List registered commands for machine or human discovery",
    usage: "ramulus commands [family] [--json] [--schema]",
    flags: [{ name: "schema", type: "boolean", description: "Include JSON Schema for command inputs" }],
    handler: async ({ parsed, args, registry: reg, env }) => {
      const family = args[0];
      const includeSchema = flagBool(parsed, "schema");
      if (!family && !includeSchema && outputMode(parsed, env).summary) {
        const families = reg.listFamilies().map(({ name, aliases, category }) => ({ name, aliases, category }));
        const groups = new Map<string, string[]>();
        for (const f of families) {
          const names = groups.get(f.category) ?? [];
          names.push(f.name);
          groups.set(f.category, names);
        }
        const text = [
          ...[...groups.values()].map((names) => names.join(" · ")),
          "",
          cliText(
            "Use commands <family> or commands --full for the full catalog.",
            "使用 commands <命令族> 查看子命令，或用 commands --full 展开全部。",
            env,
          ),
        ].join("\n");
        return { data: families, summary: () => ({ data: { families }, text }) };
      }
      const items = await reg.exportCatalog({ ...(family ? { family } : {}), includeSchema });
      return {
        data: items,
        ...(family && !includeSchema
          ? {
              summary: () => ({
                data: {
                  commands: items.map((c) => ({
                    command: c.fullCommand,
                    summaryVersion: c.summaryVersion,
                    operatorOnly: c.operatorOnly,
                    mutating: c.mutating,
                    flags: c.flags.map((f) => f.name),
                  })),
                },
                text: reg.renderFamilyHelp(family, false, env),
              }),
            }
          : {}),
        renderText: () => items.map((c) => `${c.fullCommand.padEnd(28)} ${c.summary}`).join("\n"),
      };
    },
  });

  registry.register({
    family: "schema",
    subcommand: "",
    summary: "Output JSON Schema for one family or subcommand",
    usage: "ramulus schema <family> [subcommand]",
    handler: async ({ args, registry: reg }) => {
      const [family, ...subParts] = args;
      if (!family) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus schema <family> [subcommand]",
        });
      }
      const subcommand = subParts.length ? subParts.join(" ") : undefined;
      const schema = await reg.exportSchema(family, subcommand);
      return {
        data: schema,
        renderText: () => JSON.stringify(schema, null, 2),
      };
    },
  });

  registry.register({
    family: "context",
    view: "summary",
    examples: ["ramulus context", "ramulus context --offline"],
    subcommand: "",
    summary: "Inspect effective actor, Host, workspace, permission scope, and peers",
    usage: "ramulus context [--offline] [--json]",
    flags: [
      {
        name: "offline",
        type: "boolean",
        description: "Read local environment variables only without contacting Host",
      },
    ],
    handler: async ({ parsed, env }) => {
      if (flagBool(parsed, "offline")) {
        const offline = {
          offline: true,
          agentMode: Boolean(env.RAMULUS_AGENT_TOKEN?.trim()),
          hostUrl:
            env.RAMULUS_HOST_URL?.trim() ||
            `http://127.0.0.1:${env.RAMULUS_HOST_PORT?.trim() || ramulusHostPort(resolveRamulusDistribution(env))}`,
          agentId: env.RAMULUS_AGENT_ID ?? null,
          workspaceId: env.RAMULUS_WORKSPACE_ID ?? null,
          projectId: env.RAMULUS_PROJECT_ID ?? null,
          skillsDir: env.RAMULUS_SKILLS_DIR ?? null,
          cliBin: env.RAMULUS_CLI_BIN ?? null,
          cwd: process.cwd(),
        };
        return {
          data: offline,
          summary: () => ({ data: offline }),
          renderText: () =>
            `mode=${offline.agentMode ? "agent-pinned" : "operator"} host=${offline.hostUrl} agent=${offline.agentId ?? "—"} workspace=${offline.workspaceId ?? "—"}`,
        };
      }
      const { requireHostMethod, resolveSingleTarget } = await import("../framework/client.ts");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const ctx = await requireHostMethod(target.client, "context")();
        return {
          data: ctx,
          summary: () => {
            const { actor, host, scope, workspaceSummary: ws, runtimeSurfaces: s } = ctx;
            const data = {
              actor,
              host,
              scope: {
                workspaceId: scope.workspaceId,
                projectId: scope.projectId,
                readOnly: scope.readOnly,
                projectScope: scope.projectScope,
                depth: scope.depth,
                scopeFence: scope.scopeFence,
                computerScope: scope.computerScope,
                specId: scope.specId,
                allowedWorkspaceCount: scope.allowedWorkspaceIds?.length ?? null,
                allowedPeerHostCount: scope.allowedPeerHostIds?.length ?? null,
              },
              workspace: ws && { name: ws.name, branch: ws.branch, siblings: ws.siblingWorktreeCount },
              peers: ctx.peers.length,
              surfaces: s && {
                terminals: s.terminals.length,
                browsers: s.browsers.length,
                computers: s.computers.length,
              },
            };
            return {
              data,
              text: [
                [
                  host.name,
                  actor.kind,
                  actor.authorityId,
                  actor.permissionMode,
                  scope.readOnly ? "read-only" : null,
                  scope.scopeFence?.kind,
                ]
                  .filter(Boolean)
                  .join(" · "),
                [
                  scope.workspaceId,
                  ws?.name,
                  ws?.branch,
                  scope.projectId,
                  scope.projectScope,
                  `depth=${scope.depth ?? "—"}`,
                ]
                  .filter(Boolean)
                  .join(" · "),
                ...(s
                  ? [`terminal=${s.terminals.length}  browser=${s.browsers.length}  computer=${s.computers.length}`]
                  : []),
              ]
                .map(terminalText)
                .join("\n"),
            };
          },
          hostId: ctx.host.id,
          dataEpoch: ctx.host.dataEpoch,
          renderText: () =>
            [
              `Actor:     ${ctx.actor.kind} (${ctx.actor.authorityId})${ctx.actor.permissionMode ? ` [${ctx.actor.permissionMode}]` : ""}`,
              ...(ctx.actor.executor
                ? [
                    `Runtime:   ${ctx.actor.executor} · ${ctx.actor.model ?? "default"}${ctx.actor.effort ? ` (effort=${ctx.actor.effort})` : ""}${ctx.actor.fast ? " [fast]" : ""}${ctx.actor.profile || ctx.actor.suite ? ` · ${[ctx.actor.suite, ctx.actor.profile].filter(Boolean).join("/")}` : ""}`,
                  ]
                : []),
              `Host:      ${ctx.host.name} (${ctx.host.id}) v${ctx.host.version}`,
              `Workspace: ${ctx.scope.workspaceId ?? "—"} (project=${ctx.scope.projectId ?? "—"}, repoKey=${ctx.scope.repoKey ?? "—"})`,
              ...(ctx.workspaceSummary
                ? [
                    `Topology:  ${ctx.workspaceSummary.name} · branch=${ctx.workspaceSummary.branch ?? "none"}${ctx.workspaceSummary.isWorktree ? ` [worktree depth=${ctx.workspaceSummary.worktreeDepth}${ctx.workspaceSummary.baseRef ? ` <- ${ctx.workspaceSummary.baseRef}` : ""}]` : ctx.workspaceSummary.isPrimary ? " [primary]" : ""} · siblings=${ctx.workspaceSummary.siblingWorktreeCount} · projectWorkspaces=${ctx.workspaceSummary.projectWorkspaceCount}`,
                  ]
                : []),
              `Access:    ${ctx.scope.readOnly ? "read-only" : "workspace"}${ctx.scope.projectScope ? ` · scope=${ctx.scope.projectScope}` : ""}${ctx.actor.kind === "agent" && ctx.scope.allowedProjectIds ? ` (${ctx.scope.allowedProjectIds.length} ${ctx.scope.allowedProjectIds.length === 1 ? "project" : "projects"}, ${ctx.scope.allowedWorkspaceIds?.length ?? 0} ${(ctx.scope.allowedWorkspaceIds?.length ?? 0) === 1 ? "workspace" : "workspaces"})` : ""}${ctx.scope.scopeFence ? ` (fence=${ctx.scope.scopeFence.kind})` : ""}`,
              `Depth:     ${ctx.scope.depth ?? "—"}`,
              `Peers:     ${ctx.peers.length}`,
              ...(ctx.runtimeSurfaces &&
              (ctx.runtimeSurfaces.terminals.length > 0 ||
                ctx.runtimeSurfaces.browsers.length > 0 ||
                ctx.runtimeSurfaces.computers.length > 0)
                ? [
                    `Surfaces:  ${ctx.runtimeSurfaces.terminals.length} terminals · ${ctx.runtimeSurfaces.browsers.length} browsers · ${ctx.runtimeSurfaces.computers.length} computer sessions`,
                  ]
                : []),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "receipt",
    examples: ["ramulus receipt get <commandId> --json"],
    subcommand: "get",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Fetch durable receipt by original commandId",
    usage: "ramulus receipt get <commandId> [--json]",
    requiredCapabilities: ["receipt.read"],
    handler: async ({ parsed, args, env }) => {
      const commandId = args[0] ?? flagStr(parsed, "command-id", "id");
      if (!commandId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus receipt get <commandId>",
        });
      }
      const { requireHostMethod, resolveSingleTarget } = await import("../framework/client.ts");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await requireHostMethod(target.client, "getReceipt")(commandId);
        if (!receipt) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "receipt_not_found",
            message: `No receipt found for ${commandId}`,
          });
        }
        return {
          data: receipt,
          receipt,
          renderText: () =>
            `${receipt.commandId} · ${receipt.status}${receipt.error ? ` · ${receipt.error.code}: ${receipt.error.message}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "status",
    view: "summary",
    examples: ["ramulus status", "ramulus status --json --output-version 2"],
    subcommand: "",
    summary: "Show Host status, executor readiness, and workspace count (supports --all-hosts)",
    usage: "ramulus status [--all-hosts | --hosts a,b | --host name] [--json]",
    handler: async ({ parsed, env }) => {
      const { resolveTargets } = await import("../framework/client.ts");
      const targets = await resolveTargets(parsed, env);
      try {
        const snapshots = await Promise.all(
          targets.map(async (t) => {
            const snap = await t.client.snapshot();
            return { label: t.label, local: t.local, snapshot: snap };
          }),
        );
        const first = snapshots[0]?.snapshot;
        return {
          data: snapshots.length === 1 ? first : snapshots.map((s) => ({ label: s.label, ...s.snapshot })),
          summary: () => {
            const items = snapshots.map(({ label, snapshot: s }) => ({
              label,
              hostId: s.host.id,
              name: s.host.name,
              status: s.host.status,
              version: s.host.version,
              executors: {
                ready: s.executors.filter((e) => e.readiness.status === "ready").length,
                total: s.executors.length,
              },
              workspaces: s.workspaces.filter((w) => !w.archived).length,
              running: s.agents.filter((a) => !a.archived && a.state === "running").length,
              waiting: s.agents.filter((a) => !a.archived && a.state === "waiting").length,
              attention: s.agents.filter((a) => !a.archived && a.attention).length,
            }));
            return {
              data: items.length === 1 ? items[0] : items,
              text: items
                .map((i) =>
                  terminalText(
                    `${i.name} [${i.label}] · ${i.status} · v${i.version} · ${cliText("executors", "执行器", env)} ${i.executors.ready}/${i.executors.total} · ${cliText("workspaces", "工作区", env)} ${i.workspaces} · ${cliText("running", "运行中", env)} ${i.running} · ${cliText("waiting", "等待", env)} ${i.waiting} · ${cliText("attention", "待处理", env)} ${i.attention}`,
                  ),
                )
                .join("\n"),
            };
          },
          hostId: first?.host.id ?? null,
          dataEpoch: first?.host.dataEpoch ?? null,
          renderText: () =>
            snapshots
              .map(({ label, snapshot }) => {
                const ready = snapshot.executors.filter((e) => e.readiness.status === "ready").length;
                const active = snapshot.agents.filter(
                  (a) => !a.archived && (a.state === "running" || a.state === "waiting"),
                ).length;
                return terminalText(
                  `${snapshot.host.name} [${label}] · ${snapshot.host.status} · v${snapshot.host.version} · executors ${ready}/${snapshot.executors.length} · workspaces ${snapshot.workspaces.filter((w) => !w.archived).length} · active agents ${active}`,
                );
              })
              .join("\n"),
        };
      } finally {
        for (const t of targets) t.close();
      }
    },
  });

  registry.register({
    family: "doctor",
    subcommand: "",
    summary: "Diagnose CLI environment, auth mode, token, and Host reachability",
    handler: async ({ parsed, env }) => {
      const { isAgentMode, localBaseUrl, ramulusHome, requireHostMethod, resolveSingleTarget } = await import(
        "../framework/client.ts"
      );
      const home = ramulusHome(env);
      const agentMode = isAgentMode(env);
      const tokenPath = join(home, "host", "token");
      const checks: { name: string; ok: boolean; detail: string }[] = [
        { name: "node", ok: true, detail: process.version },
        { name: "auth_mode", ok: true, detail: agentMode ? "agent-pinned (RAMULUS_AGENT_TOKEN)" : "operator" },
        { name: "host_url", ok: true, detail: localBaseUrl(env) },
      ];
      if (!agentMode) {
        checks.push({ name: "operator_token_file", ok: existsSync(tokenPath), detail: tokenPath });
      }
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          const ctx = await requireHostMethod(target.client, "context")();
          checks.push({
            name: "host_reachable",
            ok: true,
            detail: `${ctx.host.name} (${ctx.host.id}) v${ctx.host.version}`,
          });
          if (!agentMode && target.client.getCliInstallStatus) {
            try {
              const cliSt = await target.client.getCliInstallStatus();
              const cliOk = cliSt.ramulus.status === "installed" && cliSt.installDirOnPath;
              checks.push({
                name: "cli_path",
                ok: cliOk,
                detail: cliOk
                  ? `${cliSt.ramulus.targetPath}${cliSt.computer.status === "installed" ? ` (+ ${cliSt.computer.command})` : ""}`
                  : `${cliSt.ramulus.status}${cliSt.pathHint ? ` — ${cliSt.pathHint}` : cliSt.ramulus.detail ? ` — ${cliSt.ramulus.detail}` : ""}`,
              });
              checks.push({
                name: "builtins_catalog",
                ok: cliSt.builtins.skills > 0,
                detail: `${cliSt.builtins.skills} skills · ${cliSt.builtins.profiles} profiles · ${cliSt.builtins.suites} suites · ${cliSt.builtins.topics} topics`,
              });
            } catch {
              // Optional on older/remote hosts
            }
          }
        } finally {
          target.close();
        }
      } catch (err) {
        checks.push({ name: "host_reachable", ok: false, detail: err instanceof Error ? err.message : String(err) });
      }
      const ok = checks.every((c) => c.ok);
      return {
        data: { ok, checks },
        renderText: () => checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name.padEnd(22)} ${c.detail}`).join("\n"),
      };
    },
  });

  registry.register({
    family: "resolve",
    subcommand: "",
    summary: "Parse and resolve any Ramulus entity ID, Native Session ID, or ramulus:// URI",
    usage: "ramulus resolve <id-or-uri> [--offline] [--json]",
    flags: [
      {
        name: "offline",
        type: "boolean",
        description: "Parse syntactically without querying the Host for live metadata",
      },
    ],
    handler: async ({ parsed, args, env }) => {
      const input = args.join(" ").trim();
      if (!input) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus resolve <id-or-uri> [--offline] [--json]",
        });
      }

      const uri = parseRamulusUri(input);
      const session =
        uri?.kind === "session"
          ? uri.session
          : !uri
            ? parseSessionIdentifier(input, { allowBareAgentId: false, allowUnknownExecutorPrefix: false })
            : null;
      const classified = !uri && !session ? classifyPrefixedEntityId(input) : null;
      const scoped = splitHostScope(input);

      let kind: string = uri?.kind ?? (session ? "session" : (classified?.kind ?? "unknown"));
      let canonicalUri: string | null = uri
        ? formatRamulusUri(uri)
        : session
          ? session.kind === "ramulus"
            ? formatRamulusSessionUri(session.agentId, session.hostId)
            : formatNativeSessionUri(session.executor, session.nativeId, session.hostId)
          : null;
      let resolved: Record<string, unknown> | null = null;
      let hostId: string | undefined;
      let dataEpoch: string | undefined;

      if (!flagBool(parsed, "offline")) {
        const { resolveSingleTarget } = await import("../framework/client.ts");
        const target = await resolveSingleTarget(parsed, env);
        try {
          const snap = await target.client.snapshot();
          hostId = snap.host.id;
          dataEpoch = snap.host.dataEpoch;
          const findAgentById = (id: string) =>
            snap.agents.find((a) => a.id === id || splitHostScope(a.id).rawId === splitHostScope(id).rawId);
          const findAgentByNative = (exec: string | null, nativeId: string) => {
            const execLow = exec?.toLowerCase() ?? null;
            return (
              snap.agents.find(
                (a) =>
                  a.nativeRef?.nativeId === nativeId && (!execLow || a.nativeRef.executor.toLowerCase() === execLow),
              ) ??
              snap.agents.find(
                (a) => a.nativeSubagent?.nativeId === nativeId && (!execLow || a.executor.toLowerCase() === execLow),
              ) ??
              snap.agents.find((a) =>
                (a.nativeSessions ?? []).some(
                  (s) => s.nativeId === nativeId && (!execLow || s.executor.toLowerCase() === execLow),
                ),
              )
            );
          };

          if (uri?.kind === "agent" || classified?.kind === "agent") {
            const id = uri?.kind === "agent" ? uri.agentId : (classified?.rawId ?? input);
            const ag = findAgentById(id);
            if (ag) {
              kind = "agent";
              canonicalUri = formatRamulusUri({ kind: "agent", agentId: ag.id });
              resolved = {
                id: ag.id,
                title: ag.title,
                state: ag.state,
                executor: ag.executor,
                workspaceId: ag.workspaceId,
                nativeRef: ag.nativeRef,
                priorNativeSessionCount: (ag.nativeSessions ?? []).length,
              };
            }
          } else if (session?.kind === "ramulus") {
            const ag = findAgentById(session.agentId);
            if (ag) {
              canonicalUri = formatRamulusSessionUri(ag.id);
              resolved = {
                id: ag.id,
                title: ag.title,
                state: ag.state,
                executor: ag.executor,
                workspaceId: ag.workspaceId,
                nativeRef: ag.nativeRef,
              };
            }
          } else if (session?.kind === "native") {
            const ag = findAgentByNative(session.executor, session.nativeId);
            if (ag) {
              resolved = {
                binding:
                  ag.nativeRef?.nativeId === session.nativeId
                    ? "active"
                    : ag.nativeSubagent?.nativeId === session.nativeId
                      ? "subagent"
                      : "prior",
                agentId: ag.id,
                title: ag.title,
                state: ag.state,
                executor: session.executor,
                nativeId: session.nativeId,
                workspaceId: ag.workspaceId,
              };
            }
          } else if (uri?.kind === "workspace" || classified?.kind === "workspace") {
            const id = uri?.kind === "workspace" ? uri.workspaceId : (classified?.rawId ?? input);
            const ws = snap.workspaces.find((w) => w.id === id);
            if (ws) {
              kind = "workspace";
              canonicalUri = formatRamulusUri({ kind: "workspace", workspaceId: ws.id });
              resolved = { id: ws.id, name: ws.name, path: ws.path, branch: ws.branch, projectId: ws.projectId };
            }
          } else if (uri?.kind === "project" || classified?.kind === "project") {
            const id = uri?.kind === "project" ? uri.projectId : (classified?.rawId ?? input);
            const p = snap.projects.find((x) => x.id === id);
            if (p) {
              kind = "project";
              canonicalUri = formatRamulusUri({ kind: "project", projectId: p.id });
              resolved = { id: p.id, name: p.name };
            }
          } else if (uri?.kind === "plan" || classified?.kind === "plan") {
            const id = uri?.kind === "plan" ? uri.scheduleId : classified?.rawId;
            const s = id ? snap.schedules?.find((x) => x.id === id) : undefined;
            if (s) {
              kind = "plan";
              canonicalUri = formatRamulusUri({ kind: "plan", scheduleId: s.id });
              resolved = { id: s.id, title: s.title, enabled: s.enabled, workspaceId: s.workspaceId };
            }
          } else if (uri?.kind === "run" || classified?.kind === "run") {
            const id = uri?.kind === "run" ? uri.runId : (classified?.rawId ?? input);
            const r = snap.runs?.find((x) => x.id === id);
            if (r) {
              kind = "run";
              canonicalUri = formatRamulusUri({
                kind: "run",
                runId: r.id,
                ...(r.scheduleId ? { scheduleId: r.scheduleId } : {}),
              });
              resolved = { id: r.id, status: r.status, scheduleId: r.scheduleId, agentId: r.agentId };
            }
          } else if (uri?.kind === "terminal" || classified?.kind === "terminal") {
            const id = uri?.kind === "terminal" ? uri.terminalId : (classified?.rawId ?? input);
            const t = snap.terminals?.find(
              (x) => x.id === id || splitHostScope(x.id).rawId === splitHostScope(id).rawId,
            );
            if (t) {
              kind = "terminal";
              canonicalUri = formatRamulusUri({ kind: "terminal", terminalId: t.id });
              resolved = {
                id: t.id,
                workspaceId: t.workspaceId,
                title: t.customTitle || t.oscTitle || t.title,
                name: t.name ?? null,
                running: t.running,
                exitCode: t.exitCode,
                ownerKind: t.ownerKind ?? "user",
                agentId: t.agentId ?? null,
              };
            }
          } else if (uri?.kind === "browser" || classified?.kind === "browser") {
            const id = uri?.kind === "browser" ? uri.sessionId : (classified?.rawId ?? input);
            const b = snap.browserSessions?.find(
              (x) => x.id === id || splitHostScope(x.id).rawId === splitHostScope(id).rawId,
            );
            if (b) {
              kind = "browser";
              canonicalUri = formatRamulusUri({ kind: "browser", sessionId: b.id });
              resolved = {
                id: b.id,
                workspaceId: b.workspaceId,
                url: b.url,
                title: b.customTitle || b.title,
                name: b.name,
                state: b.state,
                ownerKind: b.ownerKind,
                agentId: b.agentId,
              };
            }
          } else if (uri?.kind === "computer" || classified?.kind === "computer") {
            const id = uri?.kind === "computer" ? uri.sessionId : (classified?.rawId ?? input);
            const cs = snap.computerSessions?.find(
              (x) => x.id === id || splitHostScope(x.id).rawId === splitHostScope(id).rawId,
            );
            if (cs) {
              kind = "computer";
              canonicalUri = formatRamulusUri({ kind: "computer", sessionId: cs.id });
              resolved = {
                id: cs.id,
                workspaceId: cs.workspaceId,
                targetId: cs.targetId,
                label: cs.customTitle || cs.target.label,
                state: cs.state,
                ownerKind: cs.ownerKind ?? "user",
                agentId: cs.agentId,
              };
            }
          } else if (!uri && !session && !classified) {
            // Bare native session UUID / ID fallback against live Host agents
            const ag = findAgentByNative(null, scoped.rawId);
            if (ag) {
              const matchedExec =
                ag.nativeRef?.nativeId === scoped.rawId
                  ? ag.nativeRef.executor
                  : ag.nativeSubagent?.nativeId === scoped.rawId
                    ? ag.executor
                    : (ag.nativeSessions?.find((s) => s.nativeId === scoped.rawId)?.executor ?? ag.executor);
              kind = "session";
              canonicalUri = formatNativeSessionUri(matchedExec, scoped.rawId);
              resolved = {
                binding:
                  ag.nativeRef?.nativeId === scoped.rawId
                    ? "active"
                    : ag.nativeSubagent?.nativeId === scoped.rawId
                      ? "subagent"
                      : "prior",
                agentId: ag.id,
                title: ag.title,
                state: ag.state,
                executor: matchedExec,
                nativeId: scoped.rawId,
                workspaceId: ag.workspaceId,
              };
            }
          }
        } finally {
          target.close();
        }
      }

      if (!uri && !session && !classified && !resolved) {
        throw new CliError({
          exitCode: EXIT_NOT_FOUND,
          code: "unresolved_identifier",
          message: `Unrecognized Ramulus identifier or URI: "${input}"`,
        });
      }

      return {
        data: {
          input,
          kind,
          canonicalUri,
          sourceScope: scoped.sourceKey,
          parsed: uri ?? session ?? classified ?? null,
          resolved,
        },
        ...(hostId ? { hostId } : {}),
        ...(dataEpoch ? { dataEpoch } : {}),
        renderText: () =>
          [
            `Kind:      ${kind}`,
            `Canonical: ${canonicalUri ?? "—"}`,
            ...(resolved
              ? [
                  `Resolved:  ${String(resolved.title ?? resolved.name ?? resolved.id ?? resolved.agentId ?? "")}${resolved.state ? ` [${String(resolved.state)}]` : ""}${resolved.binding ? ` (${String(resolved.binding)})` : ""}`,
                ]
              : ["Resolved:  (syntactic match only)"]),
          ].join("\n"),
      };
    },
  });

  registry.register({
    family: "completion",
    subcommand: "",
    summary: "Print shell completion script for zsh, bash, or fish",
    usage: "ramulus completion <zsh|bash|fish>",
    handler: async ({ args, registry: reg, env }) => {
      const shell = args[0] ?? "zsh";
      if (!["zsh", "bash", "fish"].includes(shell)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_shell",
          message: "Supported shells: zsh, bash, fish",
        });
      }
      const script = await reg.renderCompletion(shell, cliName(env));
      return { data: { shell, script }, renderText: () => script };
    },
  });
}
