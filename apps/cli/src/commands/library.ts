// Workspace Library, MCP, Instructions, Skills, Plugins, and Project native-sync CLI commands.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CapabilityRoutingSettings,
  CapabilitySlotBinding,
  DEFAULT_LIBRARY_SETTINGS,
  ExecutorId,
  type LibraryEntry,
  type LibraryMcp,
  type LibrarySyncKind,
  type NativeInventorySource,
  PackageSlug,
  ProjectExportBundle,
  RoleArchetype,
} from "@ramulus/core";
import { flagBool, flagInt, flagStr, readJsonInput } from "../framework/args.ts";
import { isAgentMode, requireHostMethod, resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_AUTH, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";

export function registerLibraryCommands(registry: CommandRegistry): void {
  // ── library ──
  registry.register({
    family: "library",
    subcommand: "list",
    view: "list",
    flags: [{ name: "kind", type: "string", description: "Resource kind" }],
    summary: "List Workspace Library resources (instructions, skills, profiles, suites, mcp, hooks)",
    requiredCapabilities: ["library.read"],
    handler: async ({ parsed, env }) => {
      const kindFilter = flagStr(parsed, "kind");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const rows = snap.library.filter((e) => !kindFilter || e.resource.kind === kindFilter);
        return {
          ...listing(rows, parsed, env, kindFilter ?? target.label, (e) => ({
            id: e.id,
            status: e.resource.kind,
            title: preview(e.resource.name),
            targets: e.targets.length,
          })),
          renderText: (data) =>
            (data as typeof rows)
              .map((e) => `${e.id}  [${e.resource.kind.padEnd(11)}]  ${e.resource.name}  targets=${e.targets.length}`)
              .join("\n") || "Library empty.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "remove",
    summary: "Remove a Library resource entry (supports --put-back for handed-over skills)",
    usage: "ramulus library remove <entryId|name> [--put-back]",
    flags: [
      {
        name: "put-back",
        type: "boolean",
        description: "Restore a handed-over skill back to its original native folder",
      },
    ],
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const ref = args[0] ?? flagStr(parsed, "id");
      if (!ref)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library remove <entryId|name> [--put-back]",
        });
      const putBack = flagBool(parsed, "put-back");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const existing = snap.library.find((e) => e.id === ref || e.resource.name === ref);
        const entryId = existing?.id ?? ref;
        const revision = flagInt(parsed, "revision") ?? existing?.revision ?? 1;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.remove",
            { entryId, revision, ...(putBack ? { putBack: true } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "library remove",
        );
        return { data: { entryId, removed: true, putBack }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "files list",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID" }],
    summary: "Inspect explicit Agent instruction files (AGENTS.md, CLAUDE.md, GEMINI.md) in a Workspace",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <workspaceId>" });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const entries = await target.client.listFiles(wsId, "");
        const agentFiles = entries.filter((e) =>
          ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "GEMINI.md", ".goosehints", ".cursorrules"].includes(e.name),
        );
        return {
          data: agentFiles,
          renderText: () => agentFiles.map((f) => f.path).join("\n") || "No repo-root agent files detected.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "target",
    view: "summary",
    examples: ["ramulus library target <id> --executor <executor> --workspace <workspaceId>"],
    flags: [
      { name: "id", type: "string", description: "Resource ID" },
      { name: "executor", type: "string", description: "Executor ID" },
      { name: "global", type: "boolean", description: "Apply globally" },
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "inherit", type: "boolean", description: "Restore inherited behavior" },
      { name: "disable", type: "boolean", description: "Disable the target" },
    ],
    summary: "Enable, disable, or reset (inherit) a Library entry target for an executor globally or in a workspace",
    usage: "ramulus library target <entryId> --executor <exec> [--workspace <wsId> | --global] [--disable | --inherit]",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const entryId = args[0] ?? flagStr(parsed, "id");
      const executor = flagStr(parsed, "executor") as ExecutorId | undefined;
      if (!entryId || !executor) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library target <entryId> --executor <exec> [--workspace <wsId> | --global]",
        });
      }
      const isGlobal = flagBool(parsed, "global");
      if ((isGlobal && parsed.flags.has("workspace")) || (flagBool(parsed, "inherit") && flagBool(parsed, "disable"))) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "conflicting_flags",
          message: cliText("Choose one target and one action.", "请选择一个目标和一种操作。", env),
        });
      }
      const workspaceId = isGlobal ? null : (flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID ?? null);
      if (!isGlobal && !workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_workspace",
          message: cliText(
            "Choose --workspace <id> or explicitly select --global.",
            "请用 --workspace <id> 指定工作区，或显式选择 --global。",
            env,
          ),
        });
      const inherit = flagBool(parsed, "inherit");
      const enabled = !flagBool(parsed, "disable");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const existing = snap.library.find((e) => e.id === entryId);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.target",
            {
              entryId,
              target: { workspaceId, executor },
              enabled,
              ...(inherit ? { inherit: true } : {}),
              ...(existing?.resource.kind === "hook" && enabled ? { revision: existing.revision } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "library target",
        );
        const data = { entryId, workspaceId, executor, enabled, inherit };
        return {
          data,
          receipt,
          summary: () => ({
            data,
            text: terminalText(
              [
                entryId,
                executor,
                workspaceId ?? cliText("global", "全局", env),
                inherit
                  ? cliText("inherit", "继承", env)
                  : enabled
                    ? cliText("enabled", "已启用", env)
                    : cliText("disabled", "已停用", env),
                receipt.commandId,
              ].join(" · "),
            ),
          }),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "pause",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Pause a Library entry without losing its Agent target matrix",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const entryId = args[0] ?? flagStr(parsed, "id");
      if (!entryId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library pause <entryId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.setDisabled",
            { entryId, disabled: true },
            flagStr(parsed, "command-id"),
          ),
          "library pause",
        );
        return { data: { entryId, disabled: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "resume",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Resume a paused Library entry",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const entryId = args[0] ?? flagStr(parsed, "id");
      if (!entryId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library resume <entryId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.setDisabled",
            { entryId, disabled: false },
            flagStr(parsed, "command-id"),
          ),
          "library resume",
        );
        return { data: { entryId, disabled: false }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "effective",
    view: "summary",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "executor", type: "string", description: "Executor ID" },
    ],
    summary: "Preview effective Instructions, Skills, MCP servers, and Hooks for a Workspace and executor",
    usage: "ramulus library effective --workspace <wsId> --executor <exec>",
    requiredCapabilities: ["library.read"],
    handler: async ({ parsed, env }) => {
      const wsId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const executor = (flagStr(parsed, "executor") ?? "claude") as ExecutorId;
      if (!wsId)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide --workspace <wsId>" });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const preview = await requireHostMethod(target.client, "libraryEffective")(wsId, executor);
        return {
          data: preview,
          summary: () => ({
            data: {
              workspaceId: wsId,
              executor,
              instructionSetId: preview.activeInstructionSetId,
              instructions: preview.instructionBlocks.length,
              skills: preview.skills.map((s) => s.name),
              servers: preview.servers.map((s) => s.name),
              hooks: preview.hooks.map((s) => s.name),
            },
          }),
          renderText: () =>
            `Effective Library for ${executor} in ${wsId} (set=${preview.activeInstructionSetId}):\n` +
            `  Instructions: ${preview.instructionBlocks.length} blocks (${preview.instructionBlocks.reduce((s, b) => s + b.tokens, 0)} tokens)\n` +
            `  Skills: ${preview.skills.map((s) => s.name).join(", ") || "none"}\n` +
            `  MCP: ${preview.servers.map((m) => m.name).join(", ") || "none"}\n` +
            `  Hooks: ${preview.hooks.map((h) => h.name).join(", ") || "none"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "sync",
    summary: "Inspect or run opt-in Host Native Config Sync (status | run | on | off)",
    usage: "ramulus library sync [status|run|on|off] [--agents <claude,codex,...>] [--include-builtins|--no-builtins]",
    flags: [
      {
        name: "agents",
        type: "string",
        description: "Comma-separated external Agent IDs to enable for Native Sync (e.g. claude,codex)",
      },
      {
        name: "include-builtins",
        type: "boolean",
        description: "Also sync Ramulus built-in Skills to enabled external Agents",
      },
      {
        name: "no-builtins",
        type: "boolean",
        description: "Do not sync Ramulus built-in Skills to external Agents",
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const action = args[0] ?? "status";
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (action === "on" || action === "off") {
          const snap = await target.client.snapshot();
          const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
          const includeBuiltinSkills = flagBool(parsed, "include-builtins")
            ? true
            : flagBool(parsed, "no-builtins")
              ? false
              : cur.nativeSync.includeBuiltinSkills;
          const agentsFlag = flagStr(parsed, "agents", "agent");
          const executors = { ...cur.nativeSync.executors };
          if (agentsFlag) {
            const ids = agentsFlag
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean);
            for (const id of ids) {
              const existing = executors[id];
              executors[id] = {
                enabled: true,
                kinds: existing?.kinds ?? ["instruction", "mcp", "skill", "hook", "profile"],
                skillDelivery: existing?.skillDelivery ?? "inherit",
              };
            }
          }
          await target.client.command("library.settings.update", {
            settings: {
              ...cur,
              nativeSync: { ...cur.nativeSync, enabled: action === "on", includeBuiltinSkills, executors },
            },
          });
          const status = await requireHostMethod(target.client, "libraryNativeSyncRun")();
          return {
            data: status,
            renderText: () =>
              `Native sync ${status.enabled ? "enabled" : "disabled"} · builtins=${includeBuiltinSkills ? "on" : "off"} · problems=${status.problems.length}`,
          };
        }
        const status =
          action === "run"
            ? await requireHostMethod(target.client, "libraryNativeSyncRun")()
            : await requireHostMethod(target.client, "libraryNativeStatus")();
        return {
          data: status,
          renderText: () =>
            `Native sync: ${status.enabled ? "ON" : "OFF"} · backups=${status.backups.length} · problems=${status.problems.length}\n` +
            status.executors
              .filter((e) => e.enabled || e.appliedCount > 0)
              .map((e) => `  ${e.executor.padEnd(18)} enabled=${e.enabled} applied=${e.appliedCount}`)
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "native",
    summary: "Scan or import existing Host Agent native configs (scan | import <executor> <kind> <name>)",
    usage: "ramulus library native [scan | import <executor> <kind> <name>]",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const action = args[0] ?? "scan";
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (action === "import") {
          const [executor, kind, name] = [args[1], args[2], args[3]];
          if (!executor || !kind || !name) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "missing_argument",
              message: "Usage: ramulus library native import <executor> <kind> <name>",
            });
          }
          const res = await requireHostMethod(target.client, "libraryNativeImport")(
            executor as ExecutorId,
            kind as LibrarySyncKind,
            name,
          );
          return { data: res, renderText: () => `Imported ${kind} "${name}" from ${executor} -> ${res.entryId}` };
        }
        const inv = await requireHostMethod(target.client, "libraryNativeInventory")();
        return {
          data: inv,
          renderText: () =>
            inv.items
              .map(
                (i) =>
                  `${i.executor.padEnd(16)} [${i.kind.padEnd(11)}] ${i.name.padEnd(24)} ${i.managedByRamulus ? "(managed)" : ""} ${i.path}`,
              )
              .join("\n") || "No native items discovered.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Manage MCP health, market discovery, and MCP Router (health | check | market | router)",
    usage: "ramulus library mcp [health|check|market <query>|router [on|off]]",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const action = args[0] ?? "health";
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (action === "check") {
          const id = args[1] ?? flagStr(parsed, "id");
          const reports = await requireHostMethod(target.client, "libraryMcpCheck")(id ? [id] : undefined);
          return {
            data: reports,
            renderText: () =>
              reports
                .map((r) => `${r.name.padEnd(22)} ${r.status.padEnd(12)} tools=${r.tools.length} ${r.error ?? ""}`)
                .join("\n"),
          };
        }
        if (action === "market") {
          const items = await requireHostMethod(target.client, "libraryMcpMarket")(args.slice(1).join(" "));
          return {
            data: items,
            renderText: () => items.map((i) => `${i.name.padEnd(22)} [${i.source}] ${i.description}`).join("\n"),
          };
        }
        if (action === "router") {
          const modeArg = args[1];
          if (modeArg === "on" || modeArg === "off") {
            const snap = await target.client.snapshot();
            const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
            await target.client.command("library.settings.update", {
              settings: { ...cur, mcpRouter: { ...cur.mcpRouter, enabled: modeArg === "on" } },
            });
          }
          const st = await requireHostMethod(target.client, "libraryMcpRouterStatus")();
          return {
            data: st,
            renderText: () =>
              `MCP Router: ${st.enabled ? "ON" : "OFF"} · servers=${st.serverCount} · tools=${st.toolCount} · codeMode=${st.codeMode} · ${st.sharedEndpointPath}`,
          };
        }
        const reports = await requireHostMethod(target.client, "libraryMcpHealth")();
        return {
          data: reports,
          renderText: () =>
            reports.map((r) => `${r.name.padEnd(22)} ${r.status.padEnd(12)} tools=${r.tools.length}`).join("\n") ||
            "No MCP health records.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "skill",
    flags: [{ name: "replace", type: "boolean", description: "Replace an existing installation" }],
    summary: "Discover, install, update Skills or toggle Skill Router (market | probe | install | updates | router)",
    usage: "ramulus library skill [market <q>|probe <src>|install <src>|updates|router [on|off]]",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const action = args[0] ?? "updates";
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (action === "market") {
          const items = await requireHostMethod(target.client, "librarySkillsMarket")(args.slice(1).join(" "));
          return {
            data: items,
            renderText: () => items.map((i) => `${i.name.padEnd(24)} [${i.repo}] ${i.description}`).join("\n"),
          };
        }
        if (action === "probe") {
          const src = args[1];
          if (!src) throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <source>" });
          const res = await requireHostMethod(target.client, "librarySkillsProbe")(src);
          return {
            data: res,
            renderText: () =>
              res.candidates.map((c) => `${c.name.padEnd(24)} (${c.subpath || "."}) ${c.description}`).join("\n"),
          };
        }
        if (action === "install") {
          const src = args[1];
          if (!src) throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <source>" });
          const res = await requireHostMethod(
            target.client,
            "librarySkillsInstall",
          )({
            source: src,
            replaceExisting: flagBool(parsed, "replace"),
          });
          return {
            data: res,
            renderText: () =>
              `Installed ${res.installed.map((i) => i.name).join(", ") || "none"} (skipped=${res.skipped.length})`,
          };
        }
        if (action === "router") {
          const modeArg = args[1];
          const snap = await target.client.snapshot();
          const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
          if (modeArg === "on" || modeArg === "off") {
            await target.client.command("library.settings.update", {
              settings: { ...cur, skillRouter: { ...cur.skillRouter, enabled: modeArg === "on" } },
            });
          }
          const enabled = modeArg ? modeArg === "on" : cur.skillRouter.enabled;
          return {
            data: { enabled, generateSlashStubs: cur.skillRouter.generateSlashStubs },
            renderText: () =>
              `Skill Router: ${enabled ? "ON" : "OFF"} · slashStubs=${cur.skillRouter.generateSlashStubs}`,
          };
        }
        const report = await requireHostMethod(target.client, "librarySkillsUpdates")();
        return {
          data: report,
          renderText: () =>
            report.items
              .map(
                (i) =>
                  `${i.name.padEnd(24)} ${i.hasUpdate ? "UPDATE_AVAILABLE" : "up-to-date"} ${i.locallyModified ? "(local edits)" : ""}`,
              )
              .join("\n") || "All tracked Skills are up to date.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "hook test",
    flags: [
      { name: "id", type: "string", description: "Resource ID" },
      { name: "workspace", type: "string", description: "Workspace ID" },
    ],
    summary: "Dry-run a Library Hook against sample stdin JSON and print exit code, stdout, and stderr",
    usage: "ramulus library hook test <entryId> [--workspace <wsId>]",
    handler: async ({ parsed, args, env }) => {
      const entryId = args[0] ?? flagStr(parsed, "id");
      if (!entryId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library hook test <entryId> [--workspace <wsId>]",
        });
      }
      const wsId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "libraryHookTest")(entryId, wsId);
        return {
          data: res,
          renderText: () =>
            `Exit: ${res.timedOut ? "TIMEOUT" : String(res.exitCode)} (${res.durationMs}ms)\n` +
            (res.stdout ? `--- stdout ---\n${res.stdout}\n` : "") +
            (res.stderr ? `--- stderr ---\n${res.stderr}\n` : ""),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "files read",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "file", type: "string", description: "Input file" },
    ],
    summary: "Read a Workspace's explicit AGENTS.md / CLAUDE.md file",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const file = flagStr(parsed, "file") ?? args[0] ?? "AGENTS.md";
      if (!wsId)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide --workspace <wsId>" });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const content = await target.client.readFile(wsId, file);
        return { data: content, renderText: () => content.text ?? "" };
      } finally {
        target.close();
      }
    },
  });

  const formatRoutingText = (routing: CapabilityRoutingSettings): string => {
    const lines = [
      `Capability Routing: ${routing.enabled ? "ON" : "OFF"} · preferHeterogeneousReview=${routing.preferHeterogeneousReview ? "ON" : "OFF"}`,
      "Slots:",
    ];
    for (const arch of RoleArchetype.options) {
      const b = routing.slots[arch];
      lines.push(
        `  ${arch.padEnd(12)} ${
          b
            ? `${b.executor ?? "inherit"}${b.model ? ` model=${b.model}` : ""}${b.effort ? ` effort=${b.effort}` : ""} fallback=${b.fallback}`
            : "inherit"
        }`,
      );
    }
    const suiteEntries = Object.entries(routing.suiteOverrides);
    if (suiteEntries.length) {
      lines.push("Suite Overrides:");
      for (const [suiteSlug, roles] of suiteEntries) {
        for (const [roleSlug, b] of Object.entries(roles)) {
          lines.push(
            `  ${suiteSlug}/${roleSlug}: ${b.executor ?? "inherit"}${b.model ? ` model=${b.model}` : ""}${b.effort ? ` effort=${b.effort}` : ""} fallback=${b.fallback}`,
          );
        }
      }
    }
    return lines.join("\n");
  };

  registry.register({
    family: "library",
    subcommand: "routing get",
    summary: "Inspect Capability Routing settings (slots, per-suite overrides, heterogeneous review)",
    usage: "ramulus library routing get [--json]",
    requiredCapabilities: ["library.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const routing = snap.librarySettings?.capabilityRouting ?? DEFAULT_LIBRARY_SETTINGS.capabilityRouting;
        return {
          data: routing,
          renderText: () => formatRoutingText(routing),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "routing set",
    summary: "Configure Capability Routing slot bindings, per-suite overrides, or global flags (operator only)",
    usage:
      "ramulus library routing set [--slot <archetype> | --suite <slug> --role <slug>] [--executor <id|none>] [--model <id|none>] [--effort <level|none>] [--fallback <inherit|any-ready>] [--enabled <true|false>] [--heterogeneous <true|false>] [--json]",
    flags: [
      {
        name: "slot",
        type: "string",
        description: "Role archetype slot (planner | scout | builder | critic | chronicler)",
      },
      { name: "suite", type: "string", description: "Suite slug for a per-suite role override (pair with --role)" },
      { name: "role", type: "string", description: "Profile role slug within --suite for a per-suite override" },
      { name: "executor", type: "string", description: 'Executor ID to bind, or "none" to clear to inherit' },
      {
        name: "model",
        type: "string",
        description: 'Model ID override, or "none" to clear (defaults to null if omitted)',
      },
      {
        name: "effort",
        type: "string",
        description: 'Reasoning effort override, or "none" to clear (defaults to null if omitted)',
      },
      {
        name: "fallback",
        type: "string",
        description: "Fallback policy when bound Executor is unavailable: inherit | any-ready",
      },
      { name: "enabled", type: "string", description: "Enable or disable Capability Routing globally (true | false)" },
      {
        name: "heterogeneous",
        type: "string",
        description: "Prefer heterogeneous review across models/CLIs (true | false)",
      },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Capability Routing settings require local operator mode.",
        });
      }
      const parseBoolOpt = (name: string): boolean | undefined => {
        const vals = parsed.flags.get(name);
        if (!vals?.length) return undefined;
        const last = vals.at(-1);
        if (last === undefined) return undefined;
        if (typeof last === "boolean") return last;
        const norm = last.trim().toLowerCase();
        if (norm === "true" || norm === "1" || norm === "on") return true;
        if (norm === "false" || norm === "0" || norm === "off") return false;
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: `--${name} must be true or false (got "${last}")`,
        });
      };

      const slotRaw = flagStr(parsed, "slot");
      const suiteRaw = flagStr(parsed, "suite");
      const roleRaw = flagStr(parsed, "role");
      const executorRaw = flagStr(parsed, "executor");
      const modelRaw = flagStr(parsed, "model");
      const effortRaw = flagStr(parsed, "effort");
      const fallbackRaw = flagStr(parsed, "fallback");
      const enabledOpt = parseBoolOpt("enabled");
      const heteroOpt = parseBoolOpt("heterogeneous");

      if ((suiteRaw && !roleRaw) || (!suiteRaw && roleRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flags",
          message: "Provide both --suite <slug> and --role <slug> together for a per-suite override",
        });
      }
      if (slotRaw !== undefined && suiteRaw !== undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flags",
          message: "Specify either --slot <archetype> or --suite <slug> --role <slug>, not both",
        });
      }
      const hasBindingTarget = slotRaw !== undefined || suiteRaw !== undefined;
      const hasBindingFields =
        executorRaw !== undefined || modelRaw !== undefined || effortRaw !== undefined || fallbackRaw !== undefined;
      if (hasBindingFields && !hasBindingTarget) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Specify --slot <archetype> or --suite <slug> --role <slug> when setting a binding",
        });
      }
      if (!hasBindingTarget && enabledOpt === undefined && heteroOpt === undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus library routing set [--slot <archetype> | --suite <slug> --role <slug>] [--executor <id|none>] [--enabled <true|false>] [--heterogeneous <true|false>]",
        });
      }

      let slot: RoleArchetype | undefined;
      if (slotRaw !== undefined) {
        const parsedSlot = RoleArchetype.safeParse(slotRaw);
        if (!parsedSlot.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_slot",
            message: `Invalid --slot "${slotRaw}". Expected one of: ${RoleArchetype.options.join(", ")}`,
          });
        }
        slot = parsedSlot.data;
      }

      let suiteSlug: PackageSlug | undefined;
      let roleSlug: PackageSlug | undefined;
      if (suiteRaw !== undefined && roleRaw !== undefined) {
        const ps = PackageSlug.safeParse(suiteRaw);
        const pr = PackageSlug.safeParse(roleRaw);
        if (!ps.success || !pr.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_slug",
            message: "Provide valid lowercase kebab-case slugs for --suite and --role",
          });
        }
        suiteSlug = ps.data;
        roleSlug = pr.data;
      }

      let parsedExecutor: ExecutorId | null | undefined;
      if (executorRaw !== undefined) {
        if (executorRaw === "none") {
          parsedExecutor = null;
        } else {
          const pe = ExecutorId.safeParse(executorRaw);
          if (!pe.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_executor",
              message: `Invalid --executor "${executorRaw}"`,
            });
          }
          parsedExecutor = pe.data;
        }
      }

      const parsedModel = modelRaw === undefined ? null : modelRaw === "none" ? null : modelRaw.trim() || null;
      const parsedEffort = effortRaw === undefined ? null : effortRaw === "none" ? null : effortRaw.trim() || null;

      let parsedFallback: "inherit" | "any-ready" | undefined;
      if (fallbackRaw !== undefined) {
        const pf = CapabilitySlotBinding.shape.fallback.safeParse(fallbackRaw);
        if (!pf.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_fallback",
            message: `Invalid --fallback "${fallbackRaw}". Expected "inherit" or "any-ready"`,
          });
        }
        parsedFallback = pf.data;
      }

      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const curSettings = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
        const curRouting = curSettings.capabilityRouting ?? DEFAULT_LIBRARY_SETTINGS.capabilityRouting;

        const nextSlots = { ...curRouting.slots };
        const nextSuiteOverrides = { ...curRouting.suiteOverrides };

        if (slot !== undefined) {
          const existing = curRouting.slots[slot];
          const bindingCheck = CapabilitySlotBinding.safeParse({
            executor: parsedExecutor !== undefined ? parsedExecutor : (existing?.executor ?? null),
            model: parsedModel,
            effort: parsedEffort,
            fallback: parsedFallback ?? existing?.fallback ?? "inherit",
          });
          if (!bindingCheck.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_binding",
              message: bindingCheck.error.issues.map((i) => i.message).join("; "),
            });
          }
          nextSlots[slot] = bindingCheck.data;
        } else if (suiteSlug !== undefined && roleSlug !== undefined) {
          const existingSuiteRoles = { ...(curRouting.suiteOverrides[suiteSlug] ?? {}) };
          const existing = existingSuiteRoles[roleSlug];
          const bindingCheck = CapabilitySlotBinding.safeParse({
            executor: parsedExecutor !== undefined ? parsedExecutor : (existing?.executor ?? null),
            model: parsedModel,
            effort: parsedEffort,
            fallback: parsedFallback ?? existing?.fallback ?? "inherit",
          });
          if (!bindingCheck.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_binding",
              message: bindingCheck.error.issues.map((i) => i.message).join("; "),
            });
          }
          const b = bindingCheck.data;
          if (b.executor === null && b.model === null && b.effort === null && b.fallback === "inherit") {
            delete existingSuiteRoles[roleSlug];
          } else {
            existingSuiteRoles[roleSlug] = b;
          }
          if (Object.keys(existingSuiteRoles).length === 0) {
            delete nextSuiteOverrides[suiteSlug];
          } else {
            nextSuiteOverrides[suiteSlug] = existingSuiteRoles;
          }
        }

        const nextRouting: CapabilityRoutingSettings = {
          enabled: enabledOpt ?? curRouting.enabled,
          preferHeterogeneousReview: heteroOpt ?? curRouting.preferHeterogeneousReview,
          slots: nextSlots,
          suiteOverrides: nextSuiteOverrides,
        };
        const nextSettings = {
          ...curSettings,
          capabilityRouting: nextRouting,
        };
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.settings.update",
            { settings: nextSettings },
            flagStr(parsed, "command-id"),
          ),
          "library routing set",
        );
        return {
          data: nextRouting,
          receipt,
          renderText: () => formatRoutingText(nextRouting),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "routing recommend",
    summary: "Recommend Capability Routing slot bindings from ready Executors (optionally --apply)",
    usage: "ramulus library routing recommend [--apply] [--overwrite] [--json]",
    flags: [
      { name: "apply", type: "boolean", description: "Apply the recommended routing via library.settings.update" },
      { name: "overwrite", type: "boolean", description: "Overwrite existing ready slot bindings when recommending" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Capability Routing recommendations require local operator mode.",
        });
      }
      const apply = flagBool(parsed, "apply");
      const overwriteExisting = flagBool(parsed, "overwrite");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.recommendCapabilityRouting) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "routing_recommend_unavailable",
            message: "Capability Routing recommendation is not supported by this Host",
          });
        }
        const rec = await target.client.recommendCapabilityRouting({ overwriteExisting });
        let receipt = null;
        if (apply) {
          const snap = await target.client.snapshot();
          const curSettings = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
          receipt = assertReceiptAccepted(
            await target.client.command(
              "library.settings.update",
              { settings: { ...curSettings, capabilityRouting: rec.recommended } },
              flagStr(parsed, "command-id"),
            ),
            "library routing recommend",
          );
        }
        const renderText = () => {
          const lines = [
            `Ready Executors: ${rec.readyExecutors.join(", ") || "none"}${apply ? " (applied)" : " (preview)"}`,
            ...RoleArchetype.options.map((arch) => {
              const slot = rec.recommended.slots[arch];
              const reason = rec.rationale[arch];
              return `  ${arch.padEnd(12)} -> ${(slot?.executor ?? "inherit").padEnd(10)}${reason ? ` (${reason})` : ""}`;
            }),
          ];
          return lines.join("\n");
        };
        return apply ? { data: { ...rec, applied: true }, receipt, renderText } : { data: rec, renderText };
      } finally {
        target.close();
      }
    },
  });

  // ── Ergonomic WYSIWYG Library CLI commands (MCP, Instructions, Skills, Plugins, Projects) ──

  const parseAgentList = (raw: string | undefined): ExecutorId[] => {
    if (!raw?.trim()) return [];
    const out: ExecutorId[] = [];
    for (const tok of raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const parsedExec = ExecutorId.safeParse(tok);
      if (!parsedExec.success) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_executor", message: `Unknown agent "${tok}"` });
      }
      out.push(parsedExec.data);
    }
    return out;
  };

  const findLibraryEntry = (
    entries: readonly LibraryEntry[],
    kind: LibraryEntry["resource"]["kind"],
    ref: string,
  ): LibraryEntry => {
    const hit = entries.find((e) => e.resource.kind === kind && (e.id === ref || e.resource.name === ref));
    if (!hit) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "not_found",
        message: `No ${kind} entry found for "${ref}"`,
      });
    }
    return hit;
  };

  registry.register({
    family: "library",
    subcommand: "mcp add",
    summary: "Add an MCP server (HTTP/SSE via --url or stdio via --command) and target agents in one line",
    usage:
      "ramulus library mcp add <name> (--url <url> | --command <cmd> [--args 'a b']) [--agents claude,codex] [--local-only] [--direct]",
    flags: [
      { name: "url", type: "string", description: "Remote HTTP or SSE MCP URL" },
      { name: "sse", type: "boolean", description: "Use SSE transport for --url" },
      { name: "bearer-env", type: "string", description: "Bearer token environment variable name" },
      { name: "command", type: "string", description: "Local stdio executable command" },
      { name: "args", type: "string", description: "Space-separated stdio arguments" },
      { name: "agents", type: "string", description: "Comma-separated global target agents (e.g. claude,codex)" },
      {
        name: "local-only",
        type: "boolean",
        description: "Keep this MCP server on this machine only (omit from backups)",
      },
      { name: "direct", type: "boolean", description: "Keep direct per-agent entry instead of sharing via MCP Router" },
    ],
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const name = args[0]?.trim();
      if (!name) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library mcp add <name> (--url <url> | --command <cmd>)",
        });
      }
      const url = flagStr(parsed, "url");
      const command = flagStr(parsed, "command");
      if (!url && !command) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide --url <url> or --command <cmd>",
        });
      }
      const routerPolicy = flagBool(parsed, "direct") ? ("direct" as const) : undefined;
      const server: LibraryMcp = url
        ? {
            transport: flagBool(parsed, "sse") ? "sse" : "http",
            url,
            bearerTokenEnv: flagStr(parsed, "bearer-env") ?? null,
            ...(routerPolicy ? { routerPolicy } : {}),
          }
        : {
            transport: "stdio",
            command: command ?? "",
            args: (flagStr(parsed, "args") ?? "").split(/\s+/).filter(Boolean),
            env: [],
            ...(routerPolicy ? { routerPolicy } : {}),
          };
      const executors = parseAgentList(flagStr(parsed, "agents"));
      const localOnly = flagBool(parsed, "local-only");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.add",
            {
              resource: { kind: "mcp", name, server },
              targets: executors.map((executor) => ({ workspaceId: null, executor })),
              ...(localOnly ? { localOnly: true } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "library mcp add",
        );
        return { data: { entryId: receipt.result?.entryId ?? null, name, server, executors, localOnly }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp show",
    summary: "Show one Library MCP server configuration, targets, and health",
    usage: "ramulus library mcp show <name|id>",
    requiredCapabilities: ["library.read"],
    handler: async ({ parsed, args, env }) => {
      const ref = args[0]?.trim();
      if (!ref)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library mcp show <name|id>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const entry = findLibraryEntry(snap.library, "mcp", ref);
        return {
          data: entry,
          renderText: () => JSON.stringify(entry, null, 2),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp off",
    summary: "Turn an MCP server off (globally, or on this machine only with --here)",
    usage: "ramulus library mcp off <name|id> [--here]",
    flags: [{ name: "here", type: "boolean", description: "Turn off on this machine only (machine-local)" }],
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const ref = args[0]?.trim();
      if (!ref)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library mcp off <name|id> [--here]",
        });
      const here = flagBool(parsed, "here");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const entry = findLibraryEntry(snap.library, "mcp", ref);
        const receipt = here
          ? assertReceiptAccepted(
              await target.client.command(
                "library.setOffHere",
                { entryId: entry.id, offHere: true },
                flagStr(parsed, "command-id"),
              ),
              "library mcp off --here",
            )
          : assertReceiptAccepted(
              await target.client.command(
                "library.setDisabled",
                { entryId: entry.id, disabled: true },
                flagStr(parsed, "command-id"),
              ),
              "library mcp off",
            );
        return { data: { entryId: entry.id, name: entry.resource.name, offHere: here, disabled: !here }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp on",
    summary: "Turn an MCP server back on (clears pause and machine-local offHere)",
    usage: "ramulus library mcp on <name|id>",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const ref = args[0]?.trim();
      if (!ref)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library mcp on <name|id>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const entry = findLibraryEntry(snap.library, "mcp", ref);
        if (entry.offHere) {
          assertReceiptAccepted(
            await target.client.command("library.setOffHere", { entryId: entry.id, offHere: false }),
            "library mcp on (clear offHere)",
          );
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.setDisabled",
            { entryId: entry.id, disabled: false },
            flagStr(parsed, "command-id"),
          ),
          "library mcp on",
        );
        return { data: { entryId: entry.id, name: entry.resource.name, enabled: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp local",
    summary: "Mark or unmark an MCP server as machine-local only (omitted from backups)",
    usage: "ramulus library mcp local <name|id> [--clear]",
    flags: [{ name: "clear", type: "boolean", description: "Make this MCP server portable again" }],
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const ref = args[0]?.trim();
      if (!ref)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library mcp local <name|id> [--clear]",
        });
      const clear = flagBool(parsed, "clear");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const entry = findLibraryEntry(snap.library, "mcp", ref);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.update",
            { entryId: entry.id, revision: entry.revision, resource: entry.resource, localOnly: !clear },
            flagStr(parsed, "command-id"),
          ),
          "library mcp local",
        );
        return { data: { entryId: entry.id, name: entry.resource.name, localOnly: !clear }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp here",
    summary: "Set or clear a machine-local stdio command/args override for an MCP server",
    usage: "ramulus library mcp here <name|id> (--command <cmd> [--args '...'] | --clear)",
    flags: [
      { name: "command", type: "string", description: "Machine-local executable command override" },
      { name: "args", type: "string", description: "Space-separated machine-local arguments" },
      { name: "clear", type: "boolean", description: "Clear the machine-local override" },
    ],
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const ref = args[0]?.trim();
      if (!ref)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library mcp here <name|id> (--command <cmd> | --clear)",
        });
      const clear = flagBool(parsed, "clear");
      const command = flagStr(parsed, "command");
      if (!clear && !command)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide --command <cmd> or --clear",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const entry = findLibraryEntry(snap.library, "mcp", ref);
        if (entry.resource.kind !== "mcp" || entry.resource.server.transport !== "stdio") {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "unsupported",
            message: "Machine-local command overrides apply only to stdio MCP servers",
          });
        }
        const nextServer: LibraryMcp = {
          ...entry.resource.server,
          localOverride: clear
            ? null
            : { command: command ?? "", args: (flagStr(parsed, "args") ?? "").split(/\s+/).filter(Boolean) },
        };
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.update",
            { entryId: entry.id, revision: entry.revision, resource: { ...entry.resource, server: nextServer } },
            flagStr(parsed, "command-id"),
          ),
          "library mcp here",
        );
        return {
          data: { entryId: entry.id, name: entry.resource.name, localOverride: nextServer.localOverride },
          receipt,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "mcp router",
    summary: "Inspect or toggle MCP Router (--on / --off / --connect)",
    usage: "ramulus library mcp router [--on | --off | --connect]",
    flags: [
      { name: "on", type: "boolean", description: "Enable MCP Router" },
      { name: "off", type: "boolean", description: "Disable MCP Router" },
      {
        name: "connect",
        type: "boolean",
        description: "Show agent status and Grok Build/VS Code/Windsurf config snippets",
      },
    ],
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "MCP Router control requires local operator mode.",
        });
      }
      const turnOn = flagBool(parsed, "on");
      const turnOff = flagBool(parsed, "off");
      const showConnect = flagBool(parsed, "connect");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (turnOn || turnOff) {
          const snap = await target.client.snapshot();
          const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
          assertReceiptAccepted(
            await target.client.command("library.settings.update", {
              settings: { ...cur, mcpRouter: { ...cur.mcpRouter, enabled: turnOn } },
            }),
            "library mcp router",
          );
        }
        if (showConnect && target.client.libraryMcpRouterConnect) {
          const info = await target.client.libraryMcpRouterConnect();
          return {
            data: info,
            renderText: () =>
              [
                `MCP Router: ${info.enabled ? "ON" : "OFF"} (${info.serverCount} servers, ${info.toolCount} tools)`,
                `Shared URL: ${info.sharedEndpointUrl}`,
                ...info.agents.map((a) => `  agent ${a.executor.padEnd(10)} ${a.state.padEnd(14)} ${a.detail}`),
              ].join("\n"),
          };
        }
        const status = await requireHostMethod(target.client, "libraryMcpRouterStatus")();
        return {
          data: status,
          renderText: () =>
            `MCP Router: ${status.enabled ? "ON" : "OFF"} · ${status.serverCount} servers · ${status.toolCount} tools · ${status.sharedEndpointPath}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "instructions set",
    summary: "Create or update a Library Instruction from --text or --file and optionally set target agents",
    usage: "ramulus library instructions set <name> (--text <text> | --file <path>) [--agents claude,codex] [--link]",
    flags: [
      { name: "text", type: "string", description: "Instruction Markdown text" },
      { name: "file", type: "string", description: "Read instruction text from file path" },
      { name: "link", type: "boolean", description: "Link the instruction to --file so edits auto-sync" },
      { name: "agents", type: "string", description: "Comma-separated global target agents" },
    ],
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const name = args[0]?.trim();
      const fileOpt = flagStr(parsed, "file");
      const textOpt = flagStr(parsed, "text");
      if (!name || (!fileOpt && !textOpt)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library instructions set <name> (--text <text> | --file <path>)",
        });
      }
      const linkedFile = fileOpt && flagBool(parsed, "link") ? resolve(fileOpt) : undefined;
      const text = fileOpt && !textOpt ? readFileSync(resolve(fileOpt), "utf8") : (textOpt ?? "");
      const executors = parseAgentList(flagStr(parsed, "agents"));
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const existing = snap.library.find((e) => e.resource.kind === "instruction" && e.resource.name === name);
        if (existing && existing.resource.kind === "instruction") {
          const receipt = assertReceiptAccepted(
            await target.client.command(
              "library.update",
              {
                entryId: existing.id,
                revision: existing.revision,
                resource: {
                  ...existing.resource,
                  text,
                  ...(linkedFile ? { linkedFile } : {}),
                },
              },
              flagStr(parsed, "command-id"),
            ),
            "library instructions set",
          );
          return { data: { entryId: existing.id, name, updated: true }, receipt };
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.add",
            {
              resource: {
                kind: "instruction",
                name,
                order: 10,
                text,
                ...(linkedFile ? { linkedFile } : {}),
              },
              targets: executors.map((executor) => ({ workspaceId: null, executor })),
            },
            flagStr(parsed, "command-id"),
          ),
          "library instructions set",
        );
        return { data: { entryId: receipt.result?.entryId ?? null, name, created: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "skill hand-over",
    summary: "Move unmanaged native skills into Ramulus Library (Manage in Ramulus) with Put-back support",
    usage: "ramulus library skill hand-over (--all | <name> --executor <exec|shared-agents>)",
    flags: [
      { name: "all", type: "boolean", description: "Hand over all unmanaged native skills discovered in agents" },
      { name: "executor", type: "string", description: "Source agent or shared-agents" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Skill hand-over requires local operator mode.",
        });
      }
      const all = flagBool(parsed, "all");
      const name = args[0]?.trim();
      const execRaw = flagStr(parsed, "executor") ?? "shared-agents";
      const target = await resolveSingleTarget(parsed, env);
      try {
        let items: Array<{ executor: NativeInventorySource; name: string }> = [];
        if (all) {
          const inv = await requireHostMethod(target.client, "libraryNativeInventory")();
          items = inv.items
            .filter((i) => i.kind === "skill" && !i.managedByRamulus && i.homeOriginEligible)
            .map((i) => ({ executor: i.executor, name: i.name }));
        } else {
          if (!name)
            throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <name> or --all" });
          items = [{ executor: execRaw as NativeInventorySource, name }];
        }
        if (items.length === 0)
          return { data: { handedOver: [] }, renderText: () => "No unmanaged native skills to hand over." };
        const res = await requireHostMethod(target.client, "libraryNativeHandOver")(items);
        return {
          data: res,
          renderText: () =>
            res.handedOver.map((h) => `Managed ${h.name} (from ${h.homeOrigin})`).join("\n") || "Nothing handed over.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "skill rm-gone",
    summary: "Remove all skills flagged as removed upstream",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "librarySkillsRemoveGone")();
        return {
          data: res,
          renderText: () =>
            res.removed.length > 0
              ? `Removed ${res.removed.length} upstream-deleted skill(s): ${res.removed.map((r) => r.name).join(", ")}`
              : "No upstream-deleted skills found.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "skill where",
    summary: "Show or switch where skills are placed: agent folders ('agents') or shared ~/.agents/skills ('shared')",
    usage: "ramulus library skill where [agents|shared]",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const mode = args[0]?.trim().toLowerCase();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
        if (!mode) {
          const val = cur.nativeSync.sharedAgentsSkillsDir ? "shared" : "agents";
          return {
            data: { where: val },
            renderText: () => `Skills placement: ${val === "shared" ? "~/.agents/skills (shared)" : "Agent folders"}`,
          };
        }
        if (mode !== "agents" && mode !== "shared") {
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid", message: "Expected 'agents' or 'shared'" });
        }
        const shared = mode === "shared";
        const receipt = assertReceiptAccepted(
          await target.client.command("library.settings.update", {
            settings: { ...cur, nativeSync: { ...cur.nativeSync, sharedAgentsSkillsDir: shared } },
          }),
          "library skill where",
        );
        return { data: { where: mode }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "skill how",
    summary: "Show or switch skill delivery mode: symlink ('link') or copy ('copy')",
    usage: "ramulus library skill how [link|copy]",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const mode = args[0]?.trim().toLowerCase();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
        if (!mode) {
          return {
            data: { delivery: cur.nativeSync.skillDelivery },
            renderText: () => `Skill delivery: ${cur.nativeSync.skillDelivery}`,
          };
        }
        if (mode !== "link" && mode !== "copy") {
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid", message: "Expected 'link' or 'copy'" });
        }
        const receipt = assertReceiptAccepted(
          await target.client.command("library.settings.update", {
            settings: { ...cur, nativeSync: { ...cur.nativeSync, skillDelivery: mode } },
          }),
          "library skill how",
        );
        return { data: { delivery: mode }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "skill auto-update",
    summary: "Show or toggle automatic 12h updates for unmodified external skills (on|off)",
    usage: "ramulus library skill auto-update [on|off]",
    operatorOnly: true,
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const mode = args[0]?.trim().toLowerCase();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const cur = snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
        if (!mode) {
          return {
            data: { skillAutoUpdate: cur.nativeSync.skillAutoUpdate },
            renderText: () => `Skill auto-update: ${cur.nativeSync.skillAutoUpdate ? "on" : "off"}`,
          };
        }
        if (mode !== "on" && mode !== "off") {
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid", message: "Expected 'on' or 'off'" });
        }
        const receipt = assertReceiptAccepted(
          await target.client.command("library.settings.update", {
            settings: { ...cur, nativeSync: { ...cur.nativeSync, skillAutoUpdate: mode === "on" } },
          }),
          "library skill auto-update",
        );
        return { data: { skillAutoUpdate: mode === "on" }, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ── Plugins CLI ──
  registry.register({
    family: "library",
    subcommand: "plugin list",
    summary: "List installed Claude Code, Codex, and Pi plugin bundles in Library",
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const plugins = await requireHostMethod(target.client, "libraryPlugins")();
        return {
          data: plugins,
          renderText: () =>
            plugins
              .map(
                (p) =>
                  `${p.name.padEnd(24)} [${p.format}]  ${p.disabled ? "OFF" : "ON "}  skills=${p.counts.skills} mcp=${p.counts.mcp} hooks=${p.counts.hooks}`,
              )
              .join("\n") || "No plugin bundles installed.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "plugin import",
    summary: "Install a Claude Code, Codex, or Pi plugin (or marketplace) from GitHub, Git, or local directory",
    usage: "ramulus library plugin import <source> [--names a,b] [--agents claude,codex] [--replace]",
    flags: [
      { name: "names", type: "string", description: "Comma-separated plugin names to install from a marketplace" },
      { name: "agents", type: "string", description: "Comma-separated target agents" },
      { name: "replace", type: "boolean", description: "Replace already installed plugins with the same name" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const source = args[0]?.trim();
      if (!source)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library plugin import <source>",
        });
      const namesRaw = flagStr(parsed, "names");
      const names = namesRaw
        ? namesRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const executors = parseAgentList(flagStr(parsed, "agents"));
      const replaceExisting = flagBool(parsed, "replace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(
          target.client,
          "libraryPluginsInstall",
        )({
          source,
          ...(names?.length ? { names } : {}),
          ...(executors.length ? { executors } : {}),
          ...(replaceExisting ? { replaceExisting: true } : {}),
        });
        return {
          data: res,
          renderText: () =>
            res.installed
              .map((p) => `Installed plugin ${p.name} (${p.format}) · ${p.entryIds.length} entries`)
              .join("\n") || `Skipped: ${res.skipped.join(", ")}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "plugin on",
    summary: "Enable an installed Library plugin bundle",
    usage: "ramulus library plugin on <name>",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const name = args[0]?.trim();
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library plugin on <name>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "libraryPluginToggle")(name, false);
        return { data: res, renderText: () => `Enabled plugin ${res.name}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "plugin off",
    summary: "Disable an installed Library plugin bundle without removing it",
    usage: "ramulus library plugin off <name>",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const name = args[0]?.trim();
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library plugin off <name>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "libraryPluginToggle")(name, true);
        return { data: res, renderText: () => `Disabled plugin ${res.name}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "plugin update",
    summary: "Update an installed Library plugin bundle from its source",
    usage: "ramulus library plugin update <name>",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const name = args[0]?.trim();
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library plugin update <name>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "libraryPluginUpdate")(name);
        return { data: res, renderText: () => `Updated plugin ${res.name}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "plugin rm",
    summary: "Remove an installed Library plugin bundle and all its managed entries",
    usage: "ramulus library plugin rm <name>",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const name = args[0]?.trim();
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library plugin rm <name>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "libraryPluginRemove")(name);
        return { data: res, renderText: () => `Removed plugin ${name} (${res.removedEntries} entries)` };
      } finally {
        target.close();
      }
    },
  });

  // ── Projects (Workspace-level native sync & export/apply) CLI ──
  registry.register({
    family: "library",
    subcommand: "project list",
    summary: "List Workspaces with project-level native sync status, .git/info/exclude count, and project's own assets",
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const projects = await requireHostMethod(target.client, "libraryProjects")();
        return {
          data: projects,
          renderText: () =>
            projects
              .map(
                (p) =>
                  `${p.workspaceId}  ${p.name.padEnd(20)}  applied=${p.appliedCount}  excluded=${p.excludedCount}  own=${p.ownItems.length}  ${p.path}`,
              )
              .join("\n") || "No active Workspaces.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "project export",
    summary: "Export a Workspace's project-scoped Library targets & global-off overrides as portable JSON",
    usage: "ramulus library project export <workspaceId> [--out <file>]",
    flags: [{ name: "out", type: "string", description: "Write JSON bundle to file" }],
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <workspaceId>" });
      const outPath = flagStr(parsed, "out");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const bundle = await requireHostMethod(target.client, "libraryProjectExport")(wsId);
        const text = `${JSON.stringify(bundle, null, 2)}\n`;
        if (outPath) writeFileSync(resolve(outPath), text, "utf8");
        return { data: bundle, renderText: () => (outPath ? `Exported to ${resolve(outPath)}` : text) };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "library",
    subcommand: "project apply",
    summary: "Apply a portable project Library JSON bundle onto a Workspace and sync native files",
    usage: "ramulus library project apply <workspaceId> --file <bundle.json>",
    flags: [{ name: "file", type: "string", description: "Path to exported project JSON bundle" }],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env))
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Requires local operator mode.",
        });
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const filePath = flagStr(parsed, "file");
      if (!wsId || !filePath) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus library project apply <workspaceId> --file <bundle.json>",
        });
      }
      const raw = JSON.parse(readFileSync(resolve(filePath), "utf8"));
      const bundle = ProjectExportBundle.parse(raw);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHostMethod(target.client, "libraryProjectApply")(wsId, bundle);
        return {
          data: res,
          renderText: () => `Applied ${res.applied} targets (${res.created} new entries) to ${res.status.name}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // ── library add (generic JSON or inline skill/instruction) ──
  registry.register({
    family: "library",
    subcommand: "add",
    flags: [{ name: "input", type: "string", description: "JSON, file path or - for stdin" }],
    summary: "Add a Library resource from --input <resource.json>",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, env }) => {
      const resource = readJsonInput(parsed);
      if (!resource || typeof resource !== "object") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_input",
          message: "Provide --input <resource.json|->",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.add",
            { resource: resource as Parameters<typeof target.client.command<"library.add">>[1]["resource"] },
            flagStr(parsed, "command-id"),
          ),
          "library add",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });
}
