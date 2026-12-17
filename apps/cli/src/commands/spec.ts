// Minimal `ramulus spec` CLI command family routing exclusively through @ramulus/client.
// Honors RAMULUS_SPEC_ID, Pinned Agent Mode, and unified file I/O via `specfs_<specId>`.
import type { HostClient } from "@ramulus/client/host-client";
import {
  SpecDispatchMode,
  SpecImplementTarget,
  SpecScope,
  SpecStatus,
  SpecStorageKind,
  SpecTemplate,
  SpecVerifyOutcome,
  specFsWorkspaceId,
} from "@ramulus/core";
import { flagBool, flagInt, flagList, flagStr, type ParsedArgs, readPayloadText } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_AUTH, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";

function requireSpecsClient(client: HostClient): NonNullable<HostClient["specs"]> {
  if (!client.specs) {
    throw new CliError({
      exitCode: EXIT_ERROR,
      code: "unsupported",
      message: "The Host does not expose specs",
    });
  }
  return client.specs;
}

function requireOperatorMode(env: NodeJS.ProcessEnv, action: string): void {
  if (isAgentMode(env)) {
    throw new CliError({
      exitCode: EXIT_AUTH,
      code: "human_only",
      message: `Command "${action}" is restricted to human operators in Pinned Agent Mode.`,
    });
  }
}

function needSpecId(parsed: ParsedArgs, args: string[], env: NodeJS.ProcessEnv, argIndex = 0): string {
  const value = flagStr(parsed, "spec") ?? args[argIndex] ?? env.RAMULUS_SPEC_ID;
  if (!value?.trim()) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: "Missing required specId. Pass --spec <id> or positional <specId>.",
    });
  }
  return value.trim();
}

function readContentArg(parsed: ParsedArgs): string | undefined {
  const inline = flagStr(parsed, "content");
  if (inline !== undefined) return inline;
  const file = flagStr(parsed, "file");
  if (file) return readPayloadText(file);
  if (flagBool(parsed, "stdin")) return readPayloadText("-");
  return undefined;
}

export function registerSpecCommands(registry: CommandRegistry): void {
  registry.register({
    family: "spec",
    subcommand: "list",
    view: "list",
    flags: [
      { name: "scope", type: "string", description: "project | global" },
      { name: "status", type: "string", description: "active | archived" },
    ],
    summary: "List Specs across global and project scopes",
    usage: "ramulus spec list [--scope project|global] [--status active|archived]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, env }) => {
      const scopeFilter = flagStr(parsed, "scope");
      const statusFilter = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        let rows = await requireSpecsClient(target.client).list();
        if (scopeFilter) rows = rows.filter((s) => s.scope === scopeFilter);
        if (statusFilter) rows = rows.filter((s) => s.status === statusFilter);
        return {
          ...listing(
            rows,
            parsed,
            env,
            scopeFilter ?? target.label,
            (s) => ({
              id: s.id,
              status: s.status,
              scope: s.scope,
              title: preview(s.title),
              done: s.taskDone,
              total: s.taskTotal,
              verify: s.lastVerify?.outcome,
            }),
            { line: (s) => [s.id, s.status, `${s.done}/${s.total}`, s.title].join("  ") },
          ),
          renderText: (data) =>
            (data as typeof rows).length === 0
              ? "No Specs found."
              : rows
                  .map(
                    (s) =>
                      `${s.id}  [${s.status}]  [${s.scope}/${s.storageKind}]  ${s.title}  (${s.taskDone}/${s.taskTotal} tasks)${s.lastVerify ? `  [verify:${s.lastVerify.outcome}]` : ""}`,
                  )
                  .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "show",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "workspace", type: "string", description: "Workspace ID" },
    ],
    summary: "Show a Spec's metadata, file list, task progress, and last verification verdict",
    usage: "ramulus spec show <specId>",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireSpecsClient(target.client).files(specId, {
          workingCopyWorkspaceId: flagStr(parsed, "workspace") ?? null,
        });
        return {
          data: res,
          renderText: () => {
            const lines = [
              `${res.spec.title} (${res.spec.id})`,
              `Status: ${res.spec.status} · Scope: ${res.spec.scope} (${res.spec.storageKind})`,
              `Path: ${res.spec.rootPath}`,
              `Tasks: ${res.spec.taskDone}/${res.spec.taskTotal}`,
            ];
            if (res.spec.lastVerify) {
              lines.push(`Last Verify: [${res.spec.lastVerify.outcome}] ${res.spec.lastVerify.summary}`);
            }
            lines.push("", "Files:");
            for (const f of res.files) {
              lines.push(`  - ${f.relPath} (${f.role}, ${f.taskDone}/${f.taskTotal} tasks)`);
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
    family: "spec",
    subcommand: "create",
    flags: [
      { name: "title", type: "string", description: "Title" },
      { name: "scope", type: "string", description: "project | global" },
      { name: "global", type: "boolean", description: "Apply globally" },
      { name: "template", type: "string", description: "Spec template" },
      { name: "in-repo", type: "boolean", description: "Store in the repository" },
      { name: "project", type: "string", description: "Project ID" },
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "subpath", type: "string", description: "Repository subdirectory" },
      { name: "slug", type: "string", description: "Spec slug" },
      { name: "summary", type: "string", description: "Short summary" },
    ],
    summary: "Create a new Spec (single-file or standard proposal/design/spec/tasks folder)",
    usage:
      "ramulus spec create <title> [--scope project|global] [--workspace <id>] [--in-repo] [--subpath specs] [--template standard|single] [--summary <text>]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const title = flagStr(parsed, "title") ?? args[0];
      if (!title?.trim()) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide a Spec title." });
      }
      const scopeRaw = flagStr(parsed, "scope") ?? (flagBool(parsed, "global") ? "global" : "project");
      const scope = SpecScope.safeParse(scopeRaw);
      const template = SpecTemplate.safeParse(flagStr(parsed, "template") ?? "standard");
      const storageKind = SpecStorageKind.safeParse(flagBool(parsed, "in-repo") ? "in_repo" : "managed");
      if (!scope.success || !template.success || !storageKind.success) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: "Invalid create flags." });
      }
      const initialContent = readContentArg(parsed);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.create", {
          scope: scope.data,
          projectId: flagStr(parsed, "project") ?? null,
          workspaceId: flagStr(parsed, "workspace") ?? null,
          storageKind: storageKind.data,
          ...(flagStr(parsed, "subpath") ? { inRepoSubPath: flagStr(parsed, "subpath") } : {}),
          title: title.trim(),
          ...(flagStr(parsed, "slug") ? { slug: flagStr(parsed, "slug") } : {}),
          template: template.data,
          summary: flagStr(parsed, "summary") ?? "",
          ...(initialContent !== undefined ? { initialContent } : {}),
        });
        assertReceiptAccepted(receipt, "spec create");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "read",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "path", type: "string", description: "File or directory path" },
    ],
    summary: "Read a Markdown file inside a Spec",
    usage: "ramulus spec read <specId> [relPath]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env, 0);
      const target = await resolveSingleTarget(parsed, env);
      try {
        let relPath = flagStr(parsed, "path") ?? args[1];
        if (!relPath) {
          const listing = await requireSpecsClient(target.client).files(specId);
          relPath = listing.files[0]?.relPath;
          if (!relPath) {
            throw new CliError({ exitCode: EXIT_ERROR, code: "not_found", message: "Spec has no Markdown files." });
          }
        }
        const doc = await target.client.readFile(specFsWorkspaceId(specId), relPath);
        return {
          data: { specId, relPath: doc.path, version: doc.version, text: doc.text },
          renderText: () => doc.text ?? "",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "save",
    flags: [
      { name: "version", type: "string", description: "Expected file version for an update" },
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "path", type: "string", description: "File or directory path" },
      { name: "create", type: "boolean", description: "Create a new file" },
      { name: "content", type: "string", description: "Inline content" },
      { name: "file", type: "string", description: "Input file" },
      { name: "stdin", type: "boolean", description: "Read from stdin" },
    ],
    summary: "Write or create a Markdown file inside a Spec (honors Planning Boundary)",
    usage: "ramulus spec save <specId> <relPath> (--content <text> | --file <path> | --stdin) [--create]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env, 0);
      const relPath = flagStr(parsed, "path") ?? args[1];
      const content = readContentArg(parsed);
      if (!relPath || content === undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Provide <relPath> and one of --content, --file, or --stdin.",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const wsId = specFsWorkspaceId(specId);
        if (flagBool(parsed, "create")) {
          const created = await target.client.createFile(wsId, relPath, "file", { text: content });
          return { data: { specId, relPath: created.entry.path } };
        }
        try {
          const expectedVersion = flagStr(parsed, "version");
          const saved = await target.client.writeFile(
            wsId,
            relPath,
            content,
            expectedVersion ? { expectedVersion } : undefined,
          );
          return { data: { specId, relPath: saved.path, version: saved.version } };
        } catch (err) {
          if (err && typeof err === "object" && "status" in err && (err as { status?: number }).status === 404) {
            const created = await target.client.createFile(wsId, relPath, "file", { text: content });
            return { data: { specId, relPath: created.entry.path } };
          }
          throw err;
        }
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "validate",
    summary: "Run lightweight 4-rule validation on a Spec (non-empty, Mermaid, links/code anchors, acceptance)",
    usage: "ramulus spec validate <specId>",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const report = await requireSpecsClient(target.client).validate(specId);
        return {
          data: report,
          renderText: () => {
            const head = `Spec ${report.specId}: ${report.ok ? "OK" : "WARNINGS"} (${report.taskDone}/${report.taskTotal} tasks)`;
            if (report.issues.length === 0) return head;
            return [
              head,
              ...report.issues.map(
                (i) =>
                  `  [${i.severity}] ${i.code}${i.relPath ? ` (${i.relPath}${i.line ? `:${i.line}` : ""})` : ""}: ${i.message}`,
              ),
            ].join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "task",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "task", type: "string", description: "Task key" },
      { name: "todo", type: "boolean", description: "Mark unfinished" },
      { name: "done", type: "boolean", description: "Mark complete" },
    ],
    summary: "Check or uncheck a Spec checklist task (sub-action: check)",
    usage: "ramulus spec task check <specId> <taskKey> [--done|--todo]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const sub = args[0];
      if (sub !== "check") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Usage: ramulus spec task check <specId> <taskKey> [--done|--todo]",
        });
      }
      const specId = needSpecId(parsed, args, env, 1);
      const taskKey = flagStr(parsed, "task") ?? args[2];
      if (!taskKey) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <taskKey>." });
      }
      const checked = !flagBool(parsed, "todo");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.task.toggle", { specId, taskKey, checked });
        assertReceiptAccepted(receipt, "spec task check");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "status",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "status", type: "string", description: "active | archived" },
    ],
    summary: "Set Spec status (active or archived; archiving is operator-only)",
    usage: "ramulus spec status <specId> <active|archived>",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env, 0);
      const statusRaw = flagStr(parsed, "status") ?? args[1];
      const status = SpecStatus.safeParse(statusRaw);
      if (!status.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Provide status: active or archived.",
        });
      }
      if (status.data === "archived") requireOperatorMode(env, "spec status archived");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.update", { specId, status: status.data });
        assertReceiptAccepted(receipt, "spec status");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "dispatch",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "mode", type: "string", description: "Dispatch mode" },
      { name: "target", type: "string", description: "Implementation target" },
      { name: "task", type: "string[]", description: "Task key" },
      { name: "workspace", type: "string", description: "Workspace ID" },
      { name: "path", type: "string", description: "File or directory path" },
      { name: "suite", type: "string", description: "Suite name" },
      { name: "branch", type: "string", description: "Branch name" },
      { name: "instructions", type: "string", description: "Task instructions" },
    ],
    summary: "Launch an Agent for a Spec (revise under Planning Boundary, implement, or verify)",
    usage:
      "ramulus spec dispatch <specId> [--mode implement|verify|revise] [--target worktree_agent|single_agent|suite_dag|draft] [--workspace <id>] [--instructions <text>]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env, 0);
      const mode = SpecDispatchMode.safeParse(flagStr(parsed, "mode") ?? "implement");
      const implTarget = SpecImplementTarget.safeParse(flagStr(parsed, "target") ?? "worktree_agent");
      if (!mode.success || !implTarget.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Invalid dispatch mode or target.",
        });
      }
      const taskKeys = flagList(parsed, "task");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.dispatch", {
          specId,
          mode: mode.data,
          target: implTarget.data,
          workspaceId: flagStr(parsed, "workspace") ?? null,
          ...(flagStr(parsed, "path") ? { relPath: flagStr(parsed, "path") } : {}),
          ...(taskKeys.length > 0 ? { taskKeys } : {}),
          suiteName: flagStr(parsed, "suite") ?? null,
          branch: flagStr(parsed, "branch") ?? null,
          instructions: flagStr(parsed, "instructions") ?? "",
        });
        assertReceiptAccepted(receipt, "spec dispatch");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "verify-record",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "outcome", type: "string", description: "passed | issues_found" },
      { name: "summary", type: "string", description: "Short summary" },
    ],
    summary: "Record an independent verification verdict and summary on a Spec",
    usage: 'ramulus spec verify-record <specId> --outcome <passed|issues_found> --summary "<evidence summary>"',
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const specId = needSpecId(parsed, args, env, 0);
      const outcome = SpecVerifyOutcome.safeParse(flagStr(parsed, "outcome"));
      const summary = flagStr(parsed, "summary")?.trim();
      if (!outcome.success || !summary) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Provide --outcome <passed|issues_found> and --summary <text>.",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.verify.record", {
          specId,
          outcome: outcome.data,
          summary,
        });
        assertReceiptAccepted(receipt, "spec verify-record");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "delete",
    flags: [
      { name: "spec", type: "string", description: "Spec ID" },
      { name: "delete-files", type: "boolean", description: "Also delete managed files" },
    ],
    summary: "Delete a Spec record (operator-only; optionally delete managed files)",
    usage: "ramulus spec delete <specId> [--delete-files]",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env, "spec delete");
      const specId = needSpecId(parsed, args, env, 0);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.delete", {
          specId,
          deleteFiles: flagBool(parsed, "delete-files"),
        });
        assertReceiptAccepted(receipt, "spec delete");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "search",
    flags: [
      { name: "query", type: "string", description: "Search text" },
      { name: "scope", type: "string", description: "project | global" },
      { name: "limit", type: "integer", description: "Result limit" },
    ],
    summary: "Search Spec Markdown content across visible Specs",
    usage: "ramulus spec search <query> [--scope project|global] [--limit <n>]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const query = flagStr(parsed, "query") ?? args.join(" ").trim();
      if (!query) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide a search query." });
      }
      const scopeRaw = flagStr(parsed, "scope");
      const scope = scopeRaw ? SpecScope.safeParse(scopeRaw) : null;
      if (scope && !scope.success) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: "Invalid --scope value." });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const hits = await requireSpecsClient(target.client).search(query, {
          ...(scope?.success ? { scope: scope.data } : {}),
          limit: flagInt(parsed, "limit") ?? 30,
        });
        return {
          data: hits,
          renderText: () =>
            hits.length === 0
              ? "No matching Spec content found."
              : hits.map((h) => `${h.specId}  ${h.relPath}:${h.line}  ${h.snippet}`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
}
