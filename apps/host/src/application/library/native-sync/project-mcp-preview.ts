import { getNativeSyncSpec, type NativeSyncTargetSpec } from "@ramulus/agents";
import { type ProjectMcpPreview, type ProjectMcpSelection, portableMcpServer } from "@ramulus/core";
import type { CommandStore } from "../../ports.ts";
import { formatProjectMcpJson } from "./project-sync.ts";
import { renderCodexMcpSection, renderGrokMcpSection } from "./toml-edit.ts";

/** Format only approved portable data. No source file, local override or secret vault reads. */
export function previewProjectMcp(
  repo: Pick<CommandStore, "libraryEntry">,
  selection: ProjectMcpSelection,
  installed: (spec: NativeSyncTargetSpec) => boolean,
): ProjectMcpPreview | null {
  const { executor, entries } = selection;
  const spec = getNativeSyncSpec(executor);
  const project = spec?.project?.mcp;
  const cap = spec?.mcp;
  if (!spec || !project || !cap || !installed(spec) || !spec.supportedKinds.includes("mcp")) return null;
  const toml = project.format === "codex-toml" || project.format === "grok-toml";
  const included: string[] = [];
  const skipped: ProjectMcpPreview["skipped"] = [];
  const sections: string[] = [];
  const json = new Map<string, unknown>();
  const tools = new Map<string, boolean>();
  const variables = new Set<string>();
  const seen = new Set<string>();
  for (const { entryId, revision } of entries) {
    if (seen.has(entryId)) return null;
    seen.add(entryId);
    const entry = repo.libraryEntry(entryId);
    const name = entry?.resource.name ?? "";
    if (!entry || entry.disabled || entry.offHere || entry.resource.kind !== "mcp") {
      skipped.push({ name, reason: "unavailable" });
      continue;
    }
    if (revision !== entry.revision) {
      skipped.push({ name, reason: "changed" });
      continue;
    }
    const raw = entry.resource.server;
    if (
      raw.transport !== "stdio" &&
      (raw.oauth ||
        raw.activeHeaderAccountId ||
        raw.headers?.some((h) => !h.credentialId && !/^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(h.value)))
    ) {
      skipped.push({ name, reason: "sensitive" });
      continue;
    }
    const server = portableMcpServer(raw, name);
    if (!server) {
      skipped.push({ name, reason: "sensitive" });
      continue;
    }
    const refs =
      server.transport === "stdio"
        ? server.env.map((e) => e.variable)
        : [
            ...(server.bearerTokenEnv ? [server.bearerTokenEnv] : []),
            ...(server.headers ?? []).flatMap((h) =>
              Array.from(h.value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g), (m) => m[1] ?? ""),
            ),
          ];
    if (
      (server.transport === "sse" && !cap.supportsSse) ||
      (server.transport === "http" && !cap.supportsHttp) ||
      (refs.length && !cap.supportsEnvPlaceholder) ||
      (server.disabledTools?.length && !cap.supportsDisabledTools) ||
      (server.startupTimeoutSec && (!cap.supportsStartupTimeout || (!toml && executor !== "pi")))
    ) {
      skipped.push({ name, reason: "unsupported" });
      continue;
    }
    for (const ref of refs) variables.add(ref);
    included.push(name);
    if (toml) {
      const render = project.format === "grok-toml" ? renderGrokMcpSection : renderCodexMcpSection;
      sections.push(render(name, server));
    } else {
      json.set(
        name,
        formatProjectMcpJson(project.format, server, {
          executor,
          supportsDisabledTools: cap.supportsDisabledTools,
          supportsStartupTimeout: cap.supportsStartupTimeout,
        }),
      );
      if (project.format === "opencode")
        for (const tool of server.disabledTools ?? []) tools.set(`${name}_${tool}`, false);
    }
  }
  const text = !included.length
    ? ""
    : toml
      ? sections.join("\n\n")
      : JSON.stringify(
          {
            [project.format === "opencode" ? "mcp" : "mcpServers"]: Object.fromEntries(json),
            ...(tools.size ? { tools: Object.fromEntries(tools) } : {}),
          },
          null,
          2,
        );
  return {
    executor,
    file: project.path,
    format: toml ? "toml" : "json",
    text,
    included,
    variables: [...variables].sort(),
    skipped,
  };
}
