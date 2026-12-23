// Project, Workspace, and Git Worktree CLI commands.
import { posix, resolve, win32 } from "node:path";
import {
  type ChangeArea,
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  normalizePathComparisonKey,
} from "@ramulus/core";
import { flagBool, flagInt, flagList, flagStr } from "../framework/args.ts";
import { resolveSingleTarget, resolveTargets, type TargetConnection } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { terminalText } from "../terminal-text.ts";
import { worktreePs } from "./worktree-ps.ts";

/** A paired Host can use a different path syntax from the machine running the CLI. */
function hostPath(target: TargetConnection, raw: string): string {
  if (!target.local && (posix.isAbsolute(raw) || win32.isAbsolute(raw))) return raw;
  return resolve(raw);
}

function discoveryPathKey(target: TargetConnection, raw: string): string {
  const path = hostPath(target, raw);
  if (/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path)) {
    return normalizePathComparisonKey(win32.normalize(path), true);
  }
  return posix.resolve(path);
}

export function registerProjectWorkspaceCommands(registry: CommandRegistry): void {
  // ── project ──
  const projectListHandler: Parameters<CommandRegistry["register"]>[0]["handler"] = async ({ parsed, env }) => {
    const targets = await resolveTargets(parsed, env);
    try {
      const snaps = await Promise.all(targets.map(async (t) => ({ label: t.label, snap: await t.client.snapshot() })));
      const allProjects = snaps.flatMap((s) =>
        s.snap.projects.map((p) => ({ ...p, hostLabel: s.label, hostId: s.snap.host.id })),
      );
      const allWorkspaces = snaps.flatMap((s) => s.snap.workspaces);
      const { buildCompositeProjects } = await import("@ramulus/client");
      const composites = buildCompositeProjects(
        snaps.flatMap((s) => s.snap.projects),
        allWorkspaces,
      );
      return {
        data: { projects: allProjects, compositeProjects: composites },
        quietValue: () => allProjects.map((p) => p.id).join("\n"),
        summary: () => {
          const items = snaps.flatMap(({ label, snap }) => {
            const counts = new Map<string, number>();
            for (const w of snap.workspaces)
              if (!w.archived) counts.set(w.projectId, (counts.get(w.projectId) ?? 0) + 1);
            return snap.projects.map((p) => ({
              id: p.id,
              hostId: snap.host.id,
              hostLabel: label,
              name: preview(p.name),
              workspaces: counts.get(p.id) ?? 0,
            }));
          });
          return {
            data: { items, total: items.length, truncated: false },
            text:
              items
                .map((p) => terminalText([p.hostLabel, p.id, p.name, `workspaces=${p.workspaces}`].join("  ")))
                .join("\n") || "0",
          };
        },
        hostId: snaps[0]?.snap.host.id ?? null,
        dataEpoch: snaps[0]?.snap.host.dataEpoch ?? null,
        renderText: () =>
          snaps
            .map(({ label, snap }) =>
              snap.projects
                .map((p) => {
                  const wsLines = snap.workspaces
                    .filter((w) => w.projectId === p.id && !w.archived)
                    .map((w) => `  ${w.id}  ${w.name}${w.branch ? ` ⎇ ${w.branch}` : ""}  ${w.path}`);
                  return terminalText(
                    [
                      `${p.id}  ${p.name}${p.groupKey ? ` [${p.groupKey}]` : ""}${targets.length > 1 ? ` @${label}` : ""}`,
                      ...wsLines,
                    ].join("\n"),
                  );
                })
                .join("\n"),
            )
            .join("\n"),
      };
    } finally {
      for (const t of targets) t.close();
    }
  };

  registry.register({
    family: "project",
    subcommand: "",
    summary: "List Projects and Workspaces",
    view: "summary",
    handler: projectListHandler,
  });
  registry.register({
    family: "project",
    subcommand: "list",
    summary: "List Projects and CompositeProjects",
    view: "summary",
    handler: projectListHandler,
  });

  registry.register({
    family: "project",
    subcommand: "create",
    flags: [
      { name: "name", type: "string", description: "Display name" },
      { name: "group", aliases: ["group-key"], type: "string", description: "Project group key" },
    ],
    summary: "Create a new Project",
    usage: "ramulus project create <name> [--group <groupKey>] [--json]",
    mutating: true,
    requiredCapabilities: ["project.manage"],
    handler: async ({ parsed, args, env }) => {
      const name = args[0] ?? flagStr(parsed, "name");
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus project create <name>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("project.create", { name }, flagStr(parsed, "command-id")),
          "project create",
        );
        const groupKey = flagStr(parsed, "group", "group-key");
        if (groupKey && receipt.result?.projectId) {
          assertReceiptAccepted(
            await target.client.command("project.setGroupKey", { projectId: receipt.result.projectId, groupKey }),
            "project set-group",
          );
        }
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "project",
    subcommand: "rename",
    flags: [
      { name: "project", type: "string", description: "Project ID" },
      { name: "name", type: "string", description: "Display name" },
    ],
    summary: "Rename a Project",
    usage: "ramulus project rename <projectId> <newName>",
    mutating: true,
    requiredCapabilities: ["project.manage"],
    handler: async ({ parsed, args, env }) => {
      const [projectId, name] = [args[0] ?? flagStr(parsed, "project"), args[1] ?? flagStr(parsed, "name")];
      if (!projectId || !name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus project rename <projectId> <newName>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("project.rename", { projectId, name }, flagStr(parsed, "command-id")),
          "project rename",
        );
        return { data: { projectId, name }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "project",
    subcommand: "set-group",
    flags: [
      { name: "project", type: "string", description: "Project ID" },
      { name: "group", aliases: ["group-key"], type: "string", description: "Project group key" },
      { name: "clear", type: "boolean", description: "Clear the current setting" },
    ],
    summary: "Set or clear a Project's cross-Host logical groupKey",
    usage: "ramulus project set-group <projectId> <groupKey|--clear>",
    mutating: true,
    requiredCapabilities: ["project.manage"],
    handler: async ({ parsed, args, env }) => {
      const projectId = args[0] ?? flagStr(parsed, "project");
      const groupKey = flagBool(parsed, "clear") ? null : (args[1] ?? flagStr(parsed, "group", "group-key") ?? null);
      if (!projectId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus project set-group <projectId> <groupKey|--clear>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("project.setGroupKey", { projectId, groupKey }, flagStr(parsed, "command-id")),
          "project set-group",
        );
        return { data: { projectId, groupKey }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "project",
    subcommand: "delete",
    summary:
      "Delete a non-personal Project and cascade-delete all its Workspaces, Agents, and Schedules (operator only)",
    usage: "ramulus project delete <projectId> [--keep-worktrees]",
    flags: [
      {
        name: "keep-worktrees",
        type: "boolean",
        description: "Keep derived Git worktree checkouts on disk instead of removing them",
      },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const projectId = args[0] ?? flagStr(parsed, "project");
      if (!projectId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus project delete <projectId>",
        });
      const removeWorktrees = !flagBool(parsed, "keep-worktrees");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("project.delete", { projectId, removeWorktrees }, flagStr(parsed, "command-id")),
          "project delete",
        );
        return { data: { projectId, deleted: true, ...(receipt.result ?? {}) }, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ── workspace ──
  registry.register({
    family: "workspace",
    subcommand: "list",
    view: "list",
    flags: [
      { name: "project", type: "string", description: "Project ID" },
      { name: "archived", type: "boolean", description: "Include archived entries" },
    ],
    summary: "List Workspaces (supports --project, --archived, --all-hosts)",
    handler: async ({ parsed, env }) => {
      const projectFilter = flagStr(parsed, "project");
      const includeArchived = flagBool(parsed, "archived");
      const targets = await resolveTargets(parsed, env);
      try {
        const rows = (
          await Promise.all(
            targets.map(async (t) => {
              const snap = await t.client.snapshot();
              return snap.workspaces
                .filter((w) => (includeArchived || !w.archived) && (!projectFilter || w.projectId === projectFilter))
                .map((w) => ({ ...w, hostLabel: t.label }));
            }),
          )
        ).flat();
        return {
          ...listing(rows, parsed, env, projectFilter ?? targets.map((t) => t.label).join(", "), (w) => ({
            id: w.id,
            hostId: w.hostId,
            hostLabel: w.hostLabel,
            projectId: w.projectId,
            status: w.archived ? "archived" : (w.branch ?? "—"),
            title: preview(w.name),
          })),
          renderText: (data) =>
            (data as typeof rows)
              .map((w) => `${w.id.padEnd(18)} ${w.name.padEnd(20)} ${(w.branch ?? "—").padEnd(18)} ${w.path}`)
              .join("\n"),
        };
      } finally {
        for (const t of targets) t.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "locate",
    flags: [{ name: "path", type: "string", description: "File or directory path" }],
    summary: "Locate owning Project, Workspace, Git repoKey, and sibling Worktrees for a path",
    usage: "ramulus workspace locate [path] [--json]",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const p = hostPath(target, args[0] ?? flagStr(parsed, "path") ?? process.cwd());
        if (!target.client.workspaceLocate) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Workspace locate is not supported by this Host",
          });
        }
        const res = await target.client.workspaceLocate(p);
        return {
          data: res,
          renderText: () =>
            res.matchedWorkspace
              ? `${res.matchedWorkspace.id} (${res.matchedWorkspace.name}) · project=${res.matchedWorkspace.projectName} · branch=${res.branch ?? "—"} · siblings=${res.siblingWorktrees.length}`
              : `No registered Workspace contains ${p}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "add",
    flags: [
      { name: "path", type: "string", description: "File or directory path" },
      { name: "project", type: "string", description: "Project ID" },
      { name: "name", type: "string", description: "Display name" },
    ],
    summary: "Register an existing local directory as a Workspace",
    usage: "ramulus workspace add <path> [--project <id>] [--name <name>]",
    mutating: true,
    requiredCapabilities: ["workspace.register"],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const path = hostPath(target, args[0] ?? flagStr(parsed, "path") ?? process.cwd());
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "workspace.add",
            { projectId: flagStr(parsed, "project") ?? null, path, name: flagStr(parsed, "name") ?? null },
            flagStr(parsed, "command-id"),
          ),
          "workspace add",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "scan",
    summary: "Scan a root folder to discover Git repositories, unmanaged worktrees, and subfolders",
    usage: "ramulus workspace scan <rootPath> [--depth 1|2] [--include-hidden] [--json]",
    flags: [
      { name: "path", type: "string", description: "Root directory path to scan" },
      { name: "depth", type: "integer", description: "Scan depth: 1 (default) or 2" },
      { name: "include-hidden", type: "boolean", description: "Include hidden dotfiles/directories" },
    ],
    requiredCapabilities: ["workspace.register"],
    handler: async ({ parsed, args, env }) => {
      const depthRaw = flagInt(parsed, "depth");
      const maxDepth = depthRaw === 2 ? 2 : 1;
      const includeHidden = flagBool(parsed, "include-hidden");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const rootPath = hostPath(target, args[0] ?? flagStr(parsed, "path") ?? process.cwd());
        if (!target.client.fsScan) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Directory scan is not supported by this Host",
          });
        }
        const res = await target.client.fsScan(rootPath, { maxDepth, includeHidden });
        return {
          data: res,
          renderText: () =>
            res.entries
              .map(
                (e) =>
                  `${e.kind.padEnd(13)} ${(e.branch ?? "—").padEnd(18)} ${e.alreadyRegistered ? "[registered] " : ""}${e.relativePath}`,
              )
              .join("\n") || `No child directories found under ${res.rootPath}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "add-batch",
    summary: "Register up to 50 folders into an existing or newly created Project in one transaction",
    usage:
      "ramulus workspace add-batch <paths...> [--project <id> | --create-project <name>] [--group-key <key>] [--json]",
    flags: [
      { name: "project", type: "string", description: "Existing target Project ID" },
      { name: "create-project", type: "string", description: "Create a new Project inline with this name" },
      { name: "group-key", type: "string", description: "Optional cross-Host groupKey when creating a Project inline" },
    ],
    mutating: true,
    requiredCapabilities: ["workspace.register"],
    handler: async ({ parsed, args, env }) => {
      if (args.length === 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace add-batch <paths...> [--project <id> | --create-project <name>]",
        });
      }
      const projectId = flagStr(parsed, "project") ?? null;
      const createName = flagStr(parsed, "create-project");
      const groupKey = flagStr(parsed, "group-key") ?? null;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "workspace.addBatch",
            {
              projectId,
              createProject: !projectId && createName ? { name: createName, groupKey } : null,
              items: args.map((p) => ({ path: hostPath(target, p) })),
            },
            flagStr(parsed, "command-id"),
          ),
          "workspace add-batch",
        );
        return { data: receipt.result, receipt, quietValue: receipt.result?.projectId ?? null };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "create",
    summary: "Create a new empty/git-init or cloned Workspace on disk and register it",
    usage:
      "ramulus workspace create <path> --mode empty|git-init|clone [--url <remote>] [--branch <b>] [--depth <n>] [--project <id>] [--name <name>]",
    flags: [
      { name: "path", type: "string", description: "Absolute target directory path" },
      { name: "mode", type: "string", description: "Creation mode: empty (default) | git-init | clone" },
      { name: "url", aliases: ["remote"], type: "string", description: "Git remote URL (required for clone mode)" },
      { name: "branch", type: "string", description: "Default branch (git-init) or branch to clone" },
      { name: "depth", type: "integer", description: "Shallow clone depth (clone mode)" },
      { name: "git-init", type: "boolean", description: "Initialize a Git repository (alias for --mode git-init)" },
      { name: "project", type: "string", description: "Target Project ID" },
      { name: "name", type: "string", description: "Display name for the registered Workspace" },
    ],
    mutating: true,
    requiredCapabilities: ["workspace.register"],
    handler: async ({ parsed, args, env }) => {
      const path = args[0] ?? flagStr(parsed, "path");
      if (!path)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace create <path> --mode empty|git-init|clone",
        });
      const modeKind = flagStr(parsed, "mode") ?? "empty";
      if (modeKind !== "empty" && modeKind !== "git-init" && modeKind !== "clone") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --mode "${modeKind}". Expected empty | git-init | clone.`,
          ...(modeKind === "attach"
            ? { hint: "Use `ramulus workspace add <path>` to register an existing folder." }
            : {}),
        });
      }
      const url = flagStr(parsed, "url", "remote");
      const branch = flagStr(parsed, "branch");
      const depth = flagInt(parsed, "depth");
      const mode =
        modeKind === "clone"
          ? {
              kind: "clone" as const,
              url:
                url ??
                (() => {
                  throw new CliError({
                    exitCode: EXIT_USAGE,
                    code: "missing_url",
                    message: "--url is required for clone mode",
                  });
                })(),
              ...(branch ? { branch } : {}),
              ...(depth ? { depth } : {}),
            }
          : {
              kind: "empty" as const,
              initGit: modeKind === "git-init" || flagBool(parsed, "git-init"),
              ...(branch ? { defaultBranch: branch } : {}),
            };
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "workspace.create",
            {
              projectId: flagStr(parsed, "project") ?? null,
              path: path.startsWith("~") ? path : hostPath(target, path),
              name: flagStr(parsed, "name") ?? null,
              mode,
            },
            flagStr(parsed, "command-id"),
          ),
          "workspace create",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "reconcile",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Reconcile an interrupted/fenced workspace creation operation",
    usage: "ramulus workspace reconcile <operationId>",
    mutating: true,
    requiredCapabilities: ["workspace.register"],
    handler: async ({ parsed, args, env }) => {
      const operationId = args[0] ?? flagStr(parsed, "id");
      if (!operationId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace reconcile <operationId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("workspace.reconcile", { operationId }, flagStr(parsed, "command-id")),
          "workspace reconcile",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "rename",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "name", type: "string", description: "Display name" },
    ],
    summary: "Rename a Workspace",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const [workspaceId, name] = [args[0] ?? flagStr(parsed, "workspace"), args[1] ?? flagStr(parsed, "name")];
      if (!workspaceId || !name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace rename <workspaceId> <name>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("workspace.rename", { workspaceId, name }, flagStr(parsed, "command-id")),
          "workspace rename",
        );
        return { data: { workspaceId, name }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "move",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "project", type: "string", description: "Project ID" },
    ],
    summary: "Move a Workspace to another Project",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const [workspaceId, projectId] = [args[0] ?? flagStr(parsed, "workspace"), args[1] ?? flagStr(parsed, "project")];
      if (!workspaceId || !projectId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace move <workspaceId> <projectId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("workspace.move", { workspaceId, projectId }, flagStr(parsed, "command-id")),
          "workspace move",
        );
        return { data: { workspaceId, projectId }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "archive",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "restore", type: "boolean", description: "Restore the archived workspace" },
    ],
    summary: "Archive or restore (--restore) a Workspace",
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace");
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace archive <workspaceId> [--restore]",
        });
      const archived = !flagBool(parsed, "restore");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("workspace.archive", { workspaceId, archived }, flagStr(parsed, "command-id")),
          "workspace archive",
        );
        return { data: { workspaceId, archived }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "files",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "path", type: "string", description: "File or directory path" },
    ],
    summary: "List files in a Workspace directory",
    usage: "ramulus workspace files <workspaceId> [--path <relPath>]",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or set RAMULUS_WORKSPACE_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const entries = await target.client.listFiles(wsId, flagStr(parsed, "path") ?? "");
        return {
          data: entries,
          renderText: () => entries.map((e) => `${e.kind === "dir" ? "d" : "-"}  ${e.path}`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "read",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "path", type: "string", description: "File or directory path" },
    ],
    summary: "Read a file from a Workspace through Host projection",
    usage: "ramulus workspace read <workspaceId> --path <relPath>",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const rel = flagStr(parsed, "path") ?? args[1];
      if (!wsId || !rel)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus workspace read <workspaceId> --path <relPath>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const content = await target.client.readFile(wsId, rel);
        return { data: content, renderText: () => content.text ?? "[binary or too large]" };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "changes",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID" }],
    summary: "List uncommitted Git changes in a Workspace",
    usage: "ramulus workspace changes [workspaceId]",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <workspaceId>" });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const changes = await target.client.workspaceChanges(wsId);
        return {
          data: changes,
          renderText: () =>
            changes.files.length
              ? changes.files.map((f) => `${f.status} [${f.area}] ${f.path}`).join("\n")
              : "Working tree clean.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "workspace",
    subcommand: "diff",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "path", type: "string", description: "File or directory path" },
      { name: "area", type: "string", description: "unstaged | staged" },
    ],
    summary: "Read Git diff for a file in a Workspace",
    usage: "ramulus workspace diff <workspaceId> --path <relPath> [--area unstaged|staged]",
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const filePath = flagStr(parsed, "path") ?? args[1] ?? "";
      const area = (flagStr(parsed, "area") === "staged" ? "staged" : "unstaged") as ChangeArea;
      if (!wsId)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <workspaceId>" });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const diff = await target.client.workspaceDiff(wsId, filePath, area);
        return { data: diff, renderText: () => diff.patch ?? "" };
      } finally {
        target.close();
      }
    },
  });

  // ── worktree ──
  registry.register(worktreePs);
  registry.register({
    family: "worktree",
    subcommand: "list",
    summary: "List all Git Worktrees in a Workspace's repository family",
    usage: "ramulus worktree list [workspaceId] [--json]",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" }],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or set RAMULUS_WORKSPACE_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.workspaceWorktrees) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Worktree listing is not supported by this Host",
          });
        }
        const list = await target.client.workspaceWorktrees(wsId);
        return {
          data: list,
          renderText: () =>
            list
              .map(
                (e) =>
                  `${(e.workspaceId ?? "(unregistered)").padEnd(18)} ${(e.branch ?? "detached").padEnd(22)} ${e.primary ? "PRIMARY" : "WORKTREE"} dirty=${e.dirtyCount} agents=${e.activeAgents.length} ${e.path}`,
              )
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "status",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID" }],
    summary: "Alias for `worktree list` showing dirty counts and active agents per worktree",
    usage: "ramulus worktree status [workspaceId] [--json]",
    handler: async (ctx) => {
      const cmd = registry.findCommand("worktree", "list");
      if (!cmd) {
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "unsupported",
          message: "worktree list command is not registered",
        });
      }
      return cmd.handler(ctx);
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "create",
    summary: "Atomically create a sibling Git Worktree and register it as a Workspace",
    usage: "ramulus worktree create <branch> [--workspace <baseWs>] [--from <ref>] [--path <dir>] [--name <title>]",
    flags: [
      {
        name: "workspace",
        aliases: ["source", "base"],
        type: "string",
        description: "Source Workspace ID (defaults to RAMULUS_WORKSPACE_ID)",
      },
      { name: "branch", type: "string", description: "Branch to create or check out (or pass as first argument)" },
      { name: "existing-branch", type: "boolean", description: "Check out an existing branch instead of creating one" },
      {
        name: "from",
        aliases: ["base-ref"],
        type: "string",
        description: "Base Git ref to branch from (alias --base-ref)",
      },
      { name: "path", type: "string", description: "Custom directory path for the Worktree" },
      { name: "name", type: "string", description: "Display name for the registered Workspace" },
      { name: "project", type: "string", description: "Project ID to attach the Worktree Workspace to" },
      {
        name: "carry-changes",
        type: "string",
        description: "Carry uncommitted changes from source workspace: none (default) | copy | move",
      },
      { name: "no-untracked", type: "boolean", description: "Exclude untracked files when carrying changes" },
      {
        name: "no-bootstrap",
        type: "boolean",
        description: "Skip automatic worktree bootstrap (.env copy / trusted setup)",
      },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const sourceWorkspaceId = flagStr(parsed, "workspace", "source", "base") ?? env.RAMULUS_WORKSPACE_ID;
      const branch = flagStr(parsed, "branch") ?? args[0];
      if (!sourceWorkspaceId || !branch) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree create --workspace <baseWs> --branch <name>",
        });
      }
      const carryRaw = flagStr(parsed, "carry-changes") ?? "none";
      if (carryRaw !== "none" && carryRaw !== "copy" && carryRaw !== "move") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_carry_changes",
          message: `Invalid --carry-changes "${carryRaw}". Expected none | copy | move.`,
        });
      }
      const pathFlag = flagStr(parsed, "path");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.create",
            {
              sourceWorkspaceId,
              branch,
              createBranch: !flagBool(parsed, "existing-branch"),
              baseRef: flagStr(parsed, "from", "base-ref") ?? null,
              path: pathFlag ? hostPath(target, pathFlag) : null,
              name: flagStr(parsed, "name") ?? null,
              projectId: flagStr(parsed, "project") ?? null,
              grantToCaller: true,
              carryChanges: carryRaw,
              includeUntracked: !flagBool(parsed, "no-untracked"),
              runBootstrap: !flagBool(parsed, "no-bootstrap"),
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree create",
        );
        return { data: receipt.result, receipt, quietValue: receipt.result?.workspaceId ?? null };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "transfer",
    summary:
      "Transfer and continue an Agent session inside a new or existing sibling Worktree (optionally carrying dirty changes)",
    usage:
      "ramulus worktree transfer [sourceAgentId] (--new-worktree <branch> | --to-workspace <wsId>) [--from <ref>] [--carry-changes none|copy|move] [--mode auto|native|context_carry] [--preset compact|standard|full] [--prompt <text>]",
    flags: [
      { name: "agent", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
      {
        name: "to-workspace",
        aliases: ["target-workspace"],
        type: "string",
        description: "Existing target Worktree Workspace ID",
      },
      {
        name: "new-worktree",
        aliases: ["branch"],
        type: "string",
        description: "Create a new Worktree on this branch and transfer into it",
      },
      {
        name: "workspace",
        aliases: ["source"],
        type: "string",
        description: "Base Workspace ID when creating a new worktree",
      },
      {
        name: "existing-branch",
        type: "boolean",
        description: "Check out an existing branch when creating the new worktree",
      },
      {
        name: "from",
        aliases: ["base-ref"],
        type: "string",
        description: "Base Git ref when creating the new worktree",
      },
      { name: "path", type: "string", description: "Custom directory path for the new worktree" },
      { name: "name", type: "string", description: "Display name for the new worktree workspace" },
      { name: "carry-changes", type: "string", description: "Dirty changes handling: none (default) | copy | move" },
      { name: "no-untracked", type: "boolean", description: "Exclude untracked files when carrying changes" },
      { name: "no-bootstrap", type: "boolean", description: "Skip worktree bootstrap on creation" },
      { name: "turn", type: "string", description: "Optional source Turn ID to transfer from" },
      { name: "mode", type: "string", description: "Transfer fork mode: auto (default) | native | context_carry" },
      { name: "preset", type: "string", description: "Context carry budget preset: compact | standard | full" },
      { name: "executor", type: "string", description: "Optional target Executor ID" },
      { name: "model", type: "string", description: "Optional target model ID" },
      { name: "title", type: "string", description: "Optional title for the transferred Agent" },
      { name: "summary", type: "string", description: "Optional concise transfer summary note" },
      {
        name: "prompt",
        aliases: ["text"],
        type: "string",
        description: "Optional immediate first prompt to run in the transferred session",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn", "worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const sourceAgentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const targetWorkspaceId = flagStr(parsed, "to-workspace", "target-workspace");
      const newBranch = flagStr(parsed, "new-worktree", "branch");
      if (!sourceAgentId || (!targetWorkspaceId && !newBranch)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree transfer [sourceAgentId] (--new-worktree <branch> | --to-workspace <wsId>)",
        });
      }
      const carryRaw = flagStr(parsed, "carry-changes") ?? "none";
      if (carryRaw !== "none" && carryRaw !== "copy" && carryRaw !== "move") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_carry_changes",
          message: `Invalid --carry-changes "${carryRaw}". Expected none | copy | move.`,
        });
      }
      const modeRaw = flagStr(parsed, "mode");
      if (modeRaw && modeRaw !== "auto" && modeRaw !== "native" && modeRaw !== "context_carry") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --mode "${modeRaw}". Expected auto | native | context_carry.`,
        });
      }
      const presetRaw = flagStr(parsed, "preset");
      if (presetRaw && presetRaw !== "compact" && presetRaw !== "standard" && presetRaw !== "full") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_preset",
          message: `Invalid --preset "${presetRaw}". Expected compact | standard | full.`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.transfer",
            {
              sourceAgentId,
              targetWorkspaceId: targetWorkspaceId ?? null,
              createWorktree: newBranch
                ? {
                    sourceWorkspaceId: flagStr(parsed, "workspace", "source") ?? null,
                    branch: newBranch,
                    createBranch: !flagBool(parsed, "existing-branch"),
                    baseRef: flagStr(parsed, "from", "base-ref") ?? null,
                    path: (() => {
                      const pathArg = flagStr(parsed, "path");
                      return pathArg ? hostPath(target, pathArg) : null;
                    })(),
                    name: flagStr(parsed, "name") ?? null,
                    carryChanges: carryRaw,
                    includeUntracked: !flagBool(parsed, "no-untracked"),
                    runBootstrap: !flagBool(parsed, "no-bootstrap"),
                  }
                : null,
              ...(flagStr(parsed, "turn") ? { fromTurnId: flagStr(parsed, "turn") } : {}),
              ...(modeRaw ? { mode: modeRaw as "auto" | "native" | "context_carry" } : {}),
              ...(presetRaw ? { contextPreset: presetRaw as "compact" | "standard" | "full" } : {}),
              ...(flagStr(parsed, "executor") ? { targetExecutor: flagStr(parsed, "executor") } : {}),
              ...(flagStr(parsed, "model") ? { targetModel: flagStr(parsed, "model") } : {}),
              ...(flagStr(parsed, "title") ? { title: flagStr(parsed, "title") } : {}),
              ...(flagStr(parsed, "summary") ? { summary: flagStr(parsed, "summary") } : {}),
              ...(flagStr(parsed, "prompt", "text") ? { initialPrompt: flagStr(parsed, "prompt", "text") } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree transfer",
        );
        return { data: receipt.result, receipt, quietValue: receipt.result?.agentId ?? null };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "link",
    summary: "Link an existing Agent to a worktree without moving the conversation",
    usage: "ramulus worktree link <workspaceId> (--agent <agentId> | --clear)",
    flags: [
      { name: "agent", type: "string", description: "Existing Agent ID" },
      { name: "clear", type: "boolean", description: "Remove the link" },
    ],
    requiredCapabilities: ["worktree.manage"],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0];
      const agentId = flagStr(parsed, "agent");
      if (!workspaceId || args.length !== 1 || Boolean(agentId) === flagBool(parsed, "clear")) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Usage: ramulus worktree link <workspaceId> (--agent <agentId> | --clear)",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const payload = { workspaceId, agentId: agentId ?? null };
        const receipt = assertReceiptAccepted(
          await target.client.command("worktree.linkAgent", payload, flagStr(parsed, "command-id")),
          "worktree link",
        );
        return { data: payload, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "adopt",
    summary: "Adopt an existing unmanaged Git Worktree into Ramulus",
    usage: "ramulus worktree adopt <path> --workspace <sourceWs> [--name <name>] [--project <id>]",
    flags: [
      { name: "path", type: "string", description: "Path to the existing Git Worktree directory" },
      {
        name: "workspace",
        aliases: ["source"],
        type: "string",
        description: "Source repository Workspace ID (defaults to RAMULUS_WORKSPACE_ID)",
      },
      { name: "name", type: "string", description: "Display name for the adopted Workspace" },
      { name: "project", type: "string", description: "Target Project ID" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const path = args[0] ?? flagStr(parsed, "path");
      const sourceWorkspaceId = flagStr(parsed, "workspace", "source") ?? env.RAMULUS_WORKSPACE_ID;
      if (!path || !sourceWorkspaceId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree adopt <path> --workspace <sourceWs>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.adopt",
            {
              sourceWorkspaceId,
              path: hostPath(target, path),
              name: flagStr(parsed, "name") ?? null,
              projectId: flagStr(parsed, "project") ?? null,
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree adopt",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "discover",
    summary: "Fast zero-subprocess discovery of unmanaged Git Worktrees across Projects",
    usage: "ramulus worktree discover [--project <id>] [--refresh] [--json]",
    flags: [
      { name: "project", type: "string", description: "Limit discovery to a specific Project ID" },
      {
        name: "refresh",
        type: "boolean",
        description: "Bypass hot cache and trigger auto-adopt for auto-mode projects",
      },
    ],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.worktreeDiscovery) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Connected Host does not support worktree auto-discovery",
          });
        }
        const projectId = flagStr(parsed, "project");
        const refresh = flagBool(parsed, "refresh");
        const snap = await target.client.worktreeDiscovery({
          ...(projectId ? { projectId } : {}),
          ...(refresh ? { refresh: true } : {}),
        });
        return {
          data: snap,
          renderText: () => {
            if (snap.projects.length === 0) return "No eligible Git Projects found.";
            const lines: string[] = [];
            for (const p of snap.projects) {
              lines.push(
                `${p.projectId}  mode=${snap.settings.mode}  repos=${p.repoCount}  candidates=${p.candidates.length}  ignored=${p.ignored.length}  (${p.scanDurationMs}ms)`,
              );
              for (const c of p.candidates) {
                lines.push(`  + ${c.branch ?? "(detached)"}  ${c.path}`);
              }
            }
            return terminalText(lines.join("\n"));
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "discovery-config",
    summary: "Inspect or update unified Host-wide Worktree auto-discovery settings",
    usage:
      "ramulus worktree discovery-config [--mode off|suggest|auto] [--watch on|off] [--detached on|off] [--ignore <path>] [--unignore <path>] [--no-adopt-existing] [--reset] [--json]",
    flags: [
      { name: "mode", type: "string", description: "Discovery mode: off | suggest | auto" },
      { name: "watch", type: "string", description: "Live watcher: on | off" },
      { name: "detached", type: "string", description: "Include detached HEAD worktrees: on | off" },
      { name: "ignore", type: "string", description: "Add worktree path(s) to ignored list (repeatable)" },
      { name: "unignore", type: "string", description: "Restore worktree path(s) from ignored list (repeatable)" },
      {
        name: "no-adopt-existing",
        type: "boolean",
        description: "When switching to auto, ignore currently discovered worktrees and only auto-add future ones",
      },
      { name: "reset", type: "boolean", description: "Reset unified Worktree discovery settings to defaults" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.getWorktreeDiscoverySettings || !target.client.updateWorktreeDiscoverySettings) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Connected Host does not support worktree discovery settings",
          });
        }
        const modeRaw = flagStr(parsed, "mode");
        const watchRaw = flagStr(parsed, "watch");
        const detachedRaw = flagStr(parsed, "detached");
        const ignorePaths = flagList(parsed, "ignore");
        const unignorePaths = flagList(parsed, "unignore");
        const reset = flagBool(parsed, "reset");
        const noAdoptExisting = flagBool(parsed, "no-adopt-existing");

        const parseOnOff = (raw: string | undefined, name: string): boolean | undefined => {
          if (raw === undefined) return undefined;
          if (raw === "on" || raw === "true") return true;
          if (raw === "off" || raw === "false") return false;
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_flag",
            message: `Invalid --${name} "${raw}". Expected on | off.`,
          });
        };

        const current = await target.client.getWorktreeDiscoverySettings();
        const hasMutation =
          modeRaw !== undefined ||
          watchRaw !== undefined ||
          detachedRaw !== undefined ||
          ignorePaths.length > 0 ||
          unignorePaths.length > 0 ||
          reset;

        if (!hasMutation) {
          return {
            data: current,
            renderText: () =>
              terminalText(
                `mode=${current.mode}  watchLive=${current.watchLive}  includeDetached=${current.includeDetached}  ignored=${current.ignoredPaths.length}`,
              ),
          };
        }

        if (modeRaw && modeRaw !== "off" && modeRaw !== "suggest" && modeRaw !== "auto") {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_mode",
            message: `Invalid --mode "${modeRaw}". Expected off | suggest | auto.`,
          });
        }
        const watchVal = parseOnOff(watchRaw, "watch");
        const detachedVal = parseOnOff(detachedRaw, "detached");

        let nextIgnored = current.ignoredPaths;
        if (ignorePaths.length > 0) {
          const keys = new Set(nextIgnored.map((p) => discoveryPathKey(target, p)));
          nextIgnored = [...nextIgnored];
          for (const p of ignorePaths) {
            const key = discoveryPathKey(target, p);
            if (keys.has(key)) continue;
            keys.add(key);
            nextIgnored.push(hostPath(target, p));
          }
        }
        if (unignorePaths.length > 0) {
          const drop = new Set(unignorePaths.map((p) => discoveryPathKey(target, p)));
          nextIgnored = nextIgnored.filter((p) => !drop.has(discoveryPathKey(target, p)));
        }

        const next: HostWorktreeDiscoverySettingsUpdate = reset
          ? { ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS }
          : {
              mode: (modeRaw as HostWorktreeDiscoverySettings["mode"] | undefined) ?? current.mode,
              watchLive: watchVal !== undefined ? watchVal : current.watchLive,
              includeDetached: detachedVal !== undefined ? detachedVal : current.includeDetached,
              ignoredPaths: nextIgnored,
            };
        if (noAdoptExisting) next.adoptExisting = false;
        const saved = await target.client.updateWorktreeDiscoverySettings(next);
        return { data: saved };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "adopt-batch",
    summary: "Atomically adopt multiple discovered unmanaged Git Worktrees into a Project",
    usage: "ramulus worktree adopt-batch --project <id> (--all-discovered | --path <dir> [--path <dir> ...]) [--json]",
    flags: [
      { name: "project", type: "string", required: true, description: "Target Project ID" },
      { name: "path", type: "string", description: "Worktree directory path to adopt (repeatable)" },
      {
        name: "all-discovered",
        type: "boolean",
        description: "Adopt all currently discovered candidates for this Project",
      },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, env }) => {
      const projectId = flagStr(parsed, "project");
      const allDiscovered = flagBool(parsed, "all-discovered");
      const explicitPaths = flagList(parsed, "path");
      if (!projectId || (!allDiscovered && explicitPaths.length === 0)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree adopt-batch --project <id> (--all-discovered | --path <dir> ...)",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.worktreeDiscovery) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Connected Host does not support worktree auto-discovery",
          });
        }
        const snap = await target.client.worktreeDiscovery({ projectId, refresh: true });
        const proj = snap.projects[0];
        if (!proj) {
          throw new CliError({ exitCode: EXIT_ERROR, code: "not_found", message: `Project ${projectId} not found` });
        }
        const allItems = [...proj.candidates, ...proj.ignored];
        const chosen = allDiscovered
          ? proj.candidates
          : explicitPaths.map((p) => {
              const key = discoveryPathKey(target, p);
              const found = allItems.find((item) => discoveryPathKey(target, item.path) === key);
              if (!found) {
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "not_found",
                  message: `Discovered worktree not found for path: ${p}`,
                });
              }
              return found;
            });
        if (chosen.length === 0) {
          return { data: { projectId, adoptedCount: "0" }, renderText: () => "No discovered worktrees to adopt." };
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.adoptBatch",
            {
              projectId,
              items: chosen.slice(0, 50).map((item) => ({
                sourceWorkspaceId: item.sourceWorkspaceId,
                path: item.path,
                name: item.suggestedName,
              })),
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree adopt-batch",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "diff",
    summary: "Diff two sibling Worktrees without modifying either working tree",
    usage: "ramulus worktree diff <baseWs> <targetWs> [--mode three-dot|two-dot] [--stat] [--path <file>]",
    flags: [
      { name: "base", type: "string", description: "Base Workspace ID" },
      { name: "target", type: "string", description: "Target Workspace ID" },
      { name: "mode", type: "string", description: "Diff mode: three-dot (default) | two-dot" },
      { name: "stat", type: "boolean", description: "Show diffstat summary instead of full patch" },
      { name: "path", type: "string", description: "Limit diff to a specific file path" },
    ],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const baseWs = args[0] ?? flagStr(parsed, "base");
      const targetWs = args[1] ?? flagStr(parsed, "target");
      if (!baseWs || !targetWs)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree diff <baseWs> <targetWs>",
        });
      const modeRaw = flagStr(parsed, "mode");
      if (modeRaw && modeRaw !== "three-dot" && modeRaw !== "two-dot") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --mode "${modeRaw}". Expected three-dot | two-dot.`,
        });
      }
      const mode: "three-dot" | "two-dot" | undefined =
        modeRaw === "three-dot" || modeRaw === "two-dot" ? modeRaw : undefined;
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.worktreeDiff) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Worktree diff is not supported by this Host",
          });
        }
        const pathArg = flagStr(parsed, "path");
        const diff = await target.client.worktreeDiff(baseWs, targetWs, {
          ...(mode ? { mode } : {}),
          stat: flagBool(parsed, "stat"),
          ...(pathArg ? { path: pathArg } : {}),
        });
        return {
          data: diff,
          renderText: () => (flagBool(parsed, "stat") ? diff.stat : (diff.patch ?? diff.stat)),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "check-conflicts",
    summary: "Zero-side-effect merge conflict probe using `git merge-tree --write-tree`",
    usage: "ramulus worktree check-conflicts <sourceWs> --into <targetWs> [--json]",
    flags: [
      { name: "source", type: "string", description: "Source Worktree Workspace ID" },
      {
        name: "into",
        aliases: ["target"],
        type: "string",
        description: "Target Worktree Workspace ID (alias --target)",
      },
    ],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const sourceWs = args[0] ?? flagStr(parsed, "source");
      const targetWs = flagStr(parsed, "into", "target") ?? args[1];
      if (!sourceWs || !targetWs)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree check-conflicts <sourceWs> --into <targetWs>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.worktreeCheckConflicts) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Worktree conflict check is not supported by this Host",
          });
        }
        const report = await target.client.worktreeCheckConflicts(sourceWs, targetWs);
        return {
          data: report,
          renderText: () =>
            report.clean
              ? `✓ Clean merge (${report.sourceWorkspaceId} -> ${report.targetWorkspaceId})`
              : `✗ Conflicts (${report.conflictedFiles.length}): ${report.conflictedFiles.join(", ")}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "sync",
    summary: "Sync a Worktree onto its base reference (or explicit ref) via rebase or merge",
    usage:
      "ramulus worktree sync [workspaceId] [--from <ref>] [--strategy rebase|merge] [--dry-run] [--leave-conflicts]",
    flags: [
      {
        name: "workspace",
        type: "string",
        description: "Target Worktree Workspace ID (defaults to RAMULUS_WORKSPACE_ID)",
      },
      {
        name: "from",
        aliases: ["from-ref"],
        type: "string",
        description: "Source Git ref (defaults to worktree baseRef or primary branch)",
      },
      { name: "strategy", type: "string", description: "Sync strategy: rebase (default) | merge" },
      { name: "dry-run", type: "boolean", description: "Probe conflicts without modifying the working tree" },
      { name: "leave-conflicts", type: "boolean", description: "Leave conflict markers in place for resolution" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const strategyRaw = flagStr(parsed, "strategy") ?? "rebase";
      if (strategyRaw !== "rebase" && strategyRaw !== "merge") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_strategy",
          message: `Invalid --strategy "${strategyRaw}". Expected rebase | merge.`,
        });
      }
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree sync <workspaceId> [--from <ref>]",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        let fromRef = flagStr(parsed, "from", "from-ref");
        if (!fromRef) {
          const snap = await target.client.snapshot();
          const ws = snap.workspaces.find((w) => w.id === workspaceId);
          const origin = ws?.originWorkspaceId ? snap.workspaces.find((w) => w.id === ws.originWorkspaceId) : null;
          const primary = ws?.git?.repoKey
            ? snap.workspaces.find((w) => !w.archived && w.primary && w.git?.repoKey === ws.git?.repoKey)
            : null;
          fromRef = ws?.baseRef ?? origin?.branch ?? primary?.branch ?? "main";
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.sync",
            {
              workspaceId,
              fromRef,
              strategy: strategyRaw,
              dryRun: flagBool(parsed, "dry-run"),
              leaveConflicts: flagBool(parsed, "leave-conflicts"),
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree sync",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "merge",
    summary: "Merge a source Worktree branch into a target Worktree",
    usage:
      "ramulus worktree merge <sourceWs> --into <targetWs> [--strategy ff|merge|squash] [--delete-source] [--delete-branch]",
    flags: [
      { name: "source", type: "string", description: "Source Worktree Workspace ID" },
      {
        name: "into",
        aliases: ["target"],
        type: "string",
        description: "Target Worktree Workspace ID (alias --target)",
      },
      { name: "strategy", type: "string", description: "Merge strategy: ff | merge (default) | squash" },
      { name: "message", type: "string", description: "Custom merge/squash commit message" },
      { name: "delete-source", type: "boolean", description: "Remove source Worktree after clean merge" },
      { name: "delete-branch", type: "boolean", description: "Delete source branch after clean merge" },
      {
        name: "children",
        type: "string",
        description: "Child worktree policy when removing source: reparent (default) | block",
      },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const sourceWorkspaceId = args[0] ?? flagStr(parsed, "source");
      const targetWorkspaceId = flagStr(parsed, "into", "target") ?? args[1];
      if (!sourceWorkspaceId || !targetWorkspaceId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree merge <sourceWs> --into <targetWs>",
        });
      }
      const stratRaw = flagStr(parsed, "strategy") ?? "merge";
      if (stratRaw !== "ff" && stratRaw !== "merge" && stratRaw !== "squash") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_strategy",
          message: `Invalid --strategy "${stratRaw}". Expected ff | merge | squash.`,
        });
      }
      const childrenRaw = flagStr(parsed, "children") ?? "reparent";
      if (childrenRaw !== "reparent" && childrenRaw !== "block") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_children_policy",
          message: `Invalid --children "${childrenRaw}". Expected reparent | block.`,
        });
      }
      const strategy = stratRaw;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.merge",
            {
              sourceWorkspaceId,
              targetWorkspaceId,
              strategy,
              message: flagStr(parsed, "message") ?? null,
              deleteSource: flagBool(parsed, "delete-source"),
              deleteBranch: flagBool(parsed, "delete-branch"),
              childWorktreePolicy: childrenRaw,
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree merge",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "remove",
    summary:
      "Remove a derived Worktree immediately (stops active tasks, removes checkout/branch, cascades children by default)",
    usage:
      "ramulus worktree remove <workspaceId> [--keep-branch] [--no-force-dirty] [--no-force-unmerged] [--children cascade|reparent|block]",
    flags: [
      { name: "workspace", type: "string", description: "Worktree Workspace ID to remove" },
      { name: "delete-branch", type: "boolean", description: "Also delete the Worktree's Git branch (default true)" },
      { name: "keep-branch", type: "boolean", description: "Keep the Worktree's local Git branch" },
      {
        name: "force-dirty",
        type: "boolean",
        description: "Allow removing a Worktree with uncommitted changes (default true)",
      },
      { name: "no-force-dirty", type: "boolean", description: "Refuse removing a Worktree with uncommitted changes" },
      { name: "force-unmerged", type: "boolean", description: "Allow deleting an unmerged branch (default true)" },
      { name: "no-force-unmerged", type: "boolean", description: "Refuse deleting an unmerged branch" },
      { name: "children", type: "string", description: "Child worktree policy: cascade (default) | reparent | block" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace");
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree remove <workspaceId>",
        });
      const childrenRaw = flagStr(parsed, "children") ?? "cascade";
      if (childrenRaw !== "cascade" && childrenRaw !== "reparent" && childrenRaw !== "block") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_children_policy",
          message: `Invalid --children "${childrenRaw}". Expected cascade | reparent | block.`,
        });
      }
      const deleteBranch = parsed.flags.has("keep-branch")
        ? !flagBool(parsed, "keep-branch")
        : parsed.flags.has("delete-branch")
          ? flagBool(parsed, "delete-branch")
          : true;
      const forceDirty = parsed.flags.has("no-force-dirty")
        ? !flagBool(parsed, "no-force-dirty")
        : parsed.flags.has("force-dirty")
          ? flagBool(parsed, "force-dirty")
          : true;
      const forceUnmerged = parsed.flags.has("no-force-unmerged")
        ? !flagBool(parsed, "no-force-unmerged")
        : parsed.flags.has("force-unmerged")
          ? flagBool(parsed, "force-unmerged")
          : true;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.remove",
            {
              workspaceId,
              deleteBranch,
              forceDirty,
              forceUnmerged,
              childWorktreePolicy: childrenRaw,
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree remove",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "ops",
    summary: "List durable Worktree operations (inspect pending/unknown fenced operations)",
    usage: "ramulus worktree ops [--pending] [--workspace <wsId>] [--json]",
    flags: [
      { name: "pending", type: "boolean", description: "Show only unresolved pending or unknown operations" },
      { name: "workspace", type: "string", description: "Filter operations by source or target Workspace ID" },
    ],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, env }) => {
      const onlyPending = flagBool(parsed, "pending");
      const wsFilter = flagStr(parsed, "workspace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const ops = (snap.worktreeOps ?? []).filter(
          (op) =>
            (!onlyPending || op.status === "pending" || op.status === "unknown") &&
            (!wsFilter || op.workspaceId === wsFilter || op.sourceWorkspaceId === wsFilter),
        );
        return {
          data: ops,
          renderText: () =>
            ops.length
              ? ops
                  .map(
                    (op) =>
                      `${op.id.padEnd(18)} ${op.kind.padEnd(16)} ${op.status.padEnd(11)} ${(op.branch ?? "—").padEnd(20)} ${op.targetPath}${op.error ? ` — ${op.error}` : ""}`,
                  )
                  .join("\n")
              : "No worktree operations found.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "reconcile",
    summary: "Reconcile an interrupted/fenced Worktree operation",
    usage: "ramulus worktree reconcile <operationId>",
    flags: [{ name: "id", type: "string", description: "Worktree operation ID (wtop-...)" }],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const operationId = args[0] ?? flagStr(parsed, "id");
      if (!operationId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus worktree reconcile <operationId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("worktree.reconcile", { operationId }, flagStr(parsed, "command-id")),
          "worktree reconcile",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ── Git branches, remote sync & Pull Requests ───────────────────────────
  registry.register({
    family: "git",
    subcommand: "branches",
    summary: "List local & remote Git branches for a Workspace",
    usage: "ramulus git branches [workspaceId] [--json]",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" }],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or set RAMULUS_WORKSPACE_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.gitBranches) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Git branches listing is not supported by this Host",
          });
        }
        const res = await target.client.gitBranches(workspaceId);
        return {
          data: res,
          renderText: () =>
            res.local
              .map(
                (b) =>
                  `${b.current ? "*" : " "} ${b.name.padEnd(28)} ${b.upstream ? `-> ${b.upstream}` : ""}${b.ahead || b.behind ? ` (+${b.ahead ?? 0}/-${b.behind ?? 0})` : ""}`,
              )
              .join("\n") || "No local branches.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "git",
    subcommand: "fetch",
    summary: "Fetch updates from Git remote(s) without mutating working trees",
    usage: "ramulus git fetch [workspaceId] [--remote <name>] [--no-prune]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "remote", type: "string", description: "Remote name (default: all remotes)" },
      { name: "no-prune", type: "boolean", description: "Skip pruning deleted remote-tracking branches" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or set RAMULUS_WORKSPACE_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "git.fetch",
            { workspaceId, remote: flagStr(parsed, "remote") ?? null, prune: !flagBool(parsed, "no-prune") },
            flagStr(parsed, "command-id"),
          ),
          "git fetch",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "git",
    subcommand: "push",
    summary: "Push a Workspace branch to remote (supports --force-with-lease; never raw --force)",
    usage: "ramulus git push [workspaceId] [--remote origin] [--branch <name>] [--no-upstream] [--force-with-lease]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "remote", type: "string", description: "Remote name (default: origin)" },
      { name: "branch", type: "string", description: "Branch name (default: current checked-out branch)" },
      { name: "no-upstream", type: "boolean", description: "Do not pass --set-upstream" },
      { name: "force-with-lease", type: "boolean", description: "Use safe --force-with-lease" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or set RAMULUS_WORKSPACE_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "git.push",
            {
              workspaceId,
              remote: flagStr(parsed, "remote") ?? null,
              branch: flagStr(parsed, "branch") ?? null,
              setUpstream: !flagBool(parsed, "no-upstream"),
              forceWithLease: flagBool(parsed, "force-with-lease"),
            },
            flagStr(parsed, "command-id"),
          ),
          "git push",
        );
        return { data: receipt.result, receipt, quietValue: receipt.result?.branch ?? null };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "git",
    subcommand: "pr status",
    summary: "Check Pull Request & upstream tracking status (3-minute coalesced cache; --refresh to bypass)",
    usage: "ramulus git pr status [workspaceId] [--refresh] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "refresh", type: "boolean", description: "Force fresh probe bypassing the 3-minute TTL cache" },
    ],
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!workspaceId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <workspaceId> or set RAMULUS_WORKSPACE_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.gitPrStatus) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Git PR status is not supported by this Host",
          });
        }
        const res = await target.client.gitPrStatus(workspaceId, { refresh: flagBool(parsed, "refresh") });
        return {
          data: res,
          quietValue: res.pr?.url ?? res.compareUrl ?? null,
          renderText: () =>
            res.pr
              ? `PR #${res.pr.number} [${res.pr.state}${res.pr.isDraft ? " draft" : ""}] ${res.pr.title}\n${res.pr.url}`
              : `No PR for ${res.branch ?? "HEAD"} (gh: ${res.ghStatus})${res.compareUrl ? `\nCompare: ${res.compareUrl}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "git",
    subcommand: "pr create",
    summary: "Push branch and create a Pull Request (uses `gh` when ready, or returns GitHub Compare URL)",
    usage:
      "ramulus git pr create [workspaceId] --title <title> [--body <text>] [--base <branch>] [--draft] [--no-push]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "title", type: "string", required: true, description: "Pull Request title" },
      { name: "body", type: "string", description: "Pull Request description body" },
      { name: "base", type: "string", description: "Target base branch (defaults to stacked baseRef / main)" },
      { name: "draft", type: "boolean", description: "Create as a draft Pull Request" },
      { name: "no-push", type: "boolean", description: "Skip pushing branch before opening PR" },
    ],
    mutating: true,
    requiredCapabilities: ["worktree.manage"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const title = flagStr(parsed, "title")?.trim();
      if (!workspaceId || !title) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus git pr create [workspaceId] --title <title> [--body <text>] [--base <branch>]",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "git.pr.create",
            {
              workspaceId,
              title,
              body: flagStr(parsed, "body") ?? "",
              baseBranch: flagStr(parsed, "base") ?? null,
              draft: flagBool(parsed, "draft"),
              pushFirst: !flagBool(parsed, "no-push"),
            },
            flagStr(parsed, "command-id"),
          ),
          "git pr create",
        );
        return {
          data: receipt.result,
          receipt,
          quietValue: receipt.result?.prUrl ?? receipt.result?.fallbackCompareUrl ?? null,
        };
      } finally {
        target.close();
      }
    },
  });
}
