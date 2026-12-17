import type { Workspace } from "@ramulus/core";
import { cliText } from "../i18n.ts";
import type { TargetConnection } from "./client.ts";
import { CliError, EXIT_NOT_FOUND, EXIT_USAGE } from "./envelope.ts";

// Only for explicit read-only selectors. Writes keep their existing exact-ID semantics.
export async function selectWorkspace(
  selector: string,
  target: TargetConnection,
  env: NodeJS.ProcessEnv,
  workspaces?: readonly Workspace[],
) {
  if (selector === "current") {
    if (env.RAMULUS_WORKSPACE_ID && target.local) return env.RAMULUS_WORKSPACE_ID;
    const match =
      target.local && target.client.workspaceLocate
        ? (await target.client.workspaceLocate(process.cwd())).matchedWorkspace
        : null;
    if (match && !match.archived) return match.id;
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_workspace",
      message: cliText("Select a workspace by ID on this Host.", "请指定这台 Host 上的工作区 ID。", env),
    });
  }
  if (!selector.startsWith("branch:")) return selector;
  const rows = workspaces ?? (await target.client.snapshot()).workspaces;
  const matches = rows.filter((w) => !w.archived && w.branch === selector.slice(7));
  if (matches.length === 1 && matches[0]) return matches[0].id;
  const ids = matches.map((w) => w.id);
  throw new CliError({
    exitCode: matches.length ? EXIT_USAGE : EXIT_NOT_FOUND,
    code: matches.length ? "ambiguous_workspace" : "workspace_not_found",
    message: matches.length
      ? cliText("Several workspaces match. Specify an ID.", "匹配多个工作区，请指定 ID。", env)
      : cliText("No matching workspace.", "没有找到匹配的工作区。", env),
    detail: { candidates: ids },
    hint: ids.length ? ids.map((id) => `--workspace ${id}`).join(" · ") : "ramulus workspace list",
  });
}
