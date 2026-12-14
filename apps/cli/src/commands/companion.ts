// Complete `ramulus companion` v2.0 CLI command suite routing exclusively through @ramulus/client (`client.companion` & `client.command`).
// Supports `--json`, `--companion <companionId|slug>`, `--command-id <id>`, Pinned Agent Mode, and exit codes 0..6 (`EXIT_CONFLICT` on 409).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type {
  CompanionAvatarUploadPayload,
  CompanionClient,
  CompanionDelegationTarget,
  HostClient,
} from "@ramulus/client";
import {
  type CommandOf,
  CompanionAvatarFrameMode,
  CompanionAvatarMotionStyle,
  CompanionAvatarPackManifest,
  CompanionCustomAvatarKind,
  type CompanionMatter,
  type CompanionMemoryTier,
  CompanionMessageIntent,
  CompanionMessageRef,
  type CompanionRef,
  type CompanionSummary,
  type CompanionTriggerRuleInput,
  type CompanionTriggerSource,
} from "@ramulus/core";
import {
  flagBool,
  flagInt,
  flagList,
  flagStr,
  type ParsedArgs,
  readJsonInput,
  readPayloadText,
  readTextOption,
} from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".csv": "text/csv",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
};

function inferMimeFromPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function requireCompanionClient(client: HostClient): CompanionClient {
  if (!client.companion) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "companion_unavailable",
      message: "Connected Host client does not expose the Companion v2.0 API.",
    });
  }
  return client.companion;
}

function parseArtifactSpecs(
  parsed: ParsedArgs,
  flagName: "artifact" | "attachment",
): Array<{ path: string; name: string; mime: string }> {
  const paths = flagList(parsed, flagName);
  if (paths.length === 0) return [];
  const names = flagList(parsed, "name");
  const mimes = flagList(parsed, "mime");
  return paths.map((path, idx) => {
    const trimmed = path.trim();
    if (!trimmed) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_argument",
        message: `--${flagName} path cannot be empty`,
      });
    }
    return {
      path: trimmed,
      name: names[idx]?.trim() || basename(trimmed) || trimmed,
      mime: mimes[idx]?.trim() || inferMimeFromPath(trimmed),
    };
  });
}

function parseMessageRefs(parsed: ParsedArgs, env: NodeJS.ProcessEnv): CompanionMessageRef[] {
  const rawList = flagList(parsed, "ref");
  const out: CompanionMessageRef[] = [];
  for (const rawInput of rawList) {
    const raw = rawInput.trim();
    if (!raw) continue;
    if (raw.startsWith("{")) {
      try {
        const parsedJson = CompanionMessageRef.safeParse(JSON.parse(raw));
        if (!parsedJson.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_ref",
            message: `Invalid JSON --ref: ${parsedJson.error.issues.map((i) => i.message).join("; ")}`,
          });
        }
        out.push(parsedJson.data);
        continue;
      } catch (err) {
        if (err instanceof CliError) throw err;
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: `Invalid JSON --ref "${raw}": ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid --ref "${raw}". Expected <kind>:<id> (e.g. matter:pm_1, file:notes.md, coordination:c_1).`,
      });
    }
    const kind = raw.slice(0, colonIdx).trim();
    const rest = raw.slice(colonIdx + 1).trim();
    if (!rest) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid --ref "${raw}": missing identifier after "${kind}:"`,
      });
    }
    const parts = rest.split(":");
    const [p0 = "", p1, p2] = parts;
    const lastPart = parts.at(-1) ?? "";
    let refCandidate: unknown;
    switch (kind) {
      case "matter":
        refCandidate = {
          kind: "matter",
          matterId: p0,
          slug: p1 || p0,
          title: parts.slice(2).join(":") || p1 || p0,
        };
        break;
      case "coordination":
        refCandidate = { kind: "coordination", coordinationId: rest };
        break;
      case "diff":
        refCandidate = {
          kind: "diff",
          workspaceId: p0,
          ...(parts.length > 1 ? { path: parts.slice(1).join(":") } : {}),
        };
        break;
      case "file": {
        if (parts.length === 1) {
          refCandidate = { kind: "file", workspaceId: null, path: p0 };
        } else if (parts.length === 2 && p1 !== undefined && /^\d+$/.test(p1)) {
          refCandidate = { kind: "file", workspaceId: null, path: p0, line: Number.parseInt(p1, 10) };
        } else if (parts.length >= 3 && /^\d+$/.test(lastPart)) {
          refCandidate = {
            kind: "file",
            workspaceId: p0 || null,
            path: parts.slice(1, -1).join(":"),
            line: Number.parseInt(lastPart, 10),
          };
        } else {
          refCandidate = { kind: "file", workspaceId: p0 || null, path: parts.slice(1).join(":") };
        }
        break;
      }
      case "agent": {
        if (parts.length >= 3 && p1 !== undefined && p2 !== undefined) {
          refCandidate = {
            kind: "agent",
            hostId: p0,
            agentId: p1,
            workspaceId: p2,
            title: parts.slice(3).join(":") || p1,
          };
        } else {
          refCandidate = {
            kind: "agent",
            hostId: "local",
            agentId: p0,
            workspaceId: env.RAMULUS_WORKSPACE_ID || "unknown",
            title: p1 || p0,
          };
        }
        break;
      }
      case "spec": {
        if (parts.length >= 2 && p1 !== undefined) {
          refCandidate = {
            kind: "spec",
            sourceId: p0,
            relPath: p1,
            ...(p2 ? { changeId: p2 } : {}),
          };
        } else {
          refCandidate = {
            kind: "spec",
            sourceId: env.RAMULUS_SPEC_SOURCE_ID || "spec",
            relPath: p0,
          };
        }
        break;
      }
      case "delegation":
        refCandidate = {
          kind: "delegation",
          delegationId: p0,
          targetCompanionName: p1 || p0,
          targetHostId: p2 || "local",
        };
        break;
      default:
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: `Unsupported --ref kind "${kind}". Allowed: matter, agent, file, diff, coordination, spec, delegation.`,
        });
    }

    const validated = CompanionMessageRef.safeParse(refCandidate);
    if (!validated.success) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid --ref "${raw}": ${validated.error.issues.map((i) => i.message).join("; ")}`,
      });
    }
    out.push(validated.data);
  }
  return out;
}

function readJsonPayloadFlag(parsed: ParsedArgs, required = false): Record<string, unknown> | undefined {
  const dataFile = flagStr(parsed, "data-file");
  if (dataFile) {
    const raw = readPayloadText(dataFile);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: `Invalid JSON in --data-file ${dataFile}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: "--data-file must contain a JSON object",
      });
    }
    return parsedJson as Record<string, unknown>;
  }

  const fromInput = readJsonInput(parsed);
  if (fromInput !== null) {
    if (typeof fromInput !== "object" || Array.isArray(fromInput)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: "--input must contain a JSON object",
      });
    }
    return fromInput as Record<string, unknown>;
  }

  const inlineData = flagStr(parsed, "data");
  if (inlineData) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(inlineData);
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: `Invalid JSON in --data: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: "--data must be a JSON object",
      });
    }
    return parsedJson as Record<string, unknown>;
  }

  if (required) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: "Provide --data-file <json> (or --input <json> / --data <json>)",
    });
  }
  return undefined;
}

async function resolveCompanionId(client: HostClient, parsed: ParsedArgs, env: NodeJS.ProcessEnv): Promise<string> {
  const explicit = flagStr(parsed, "companion")?.trim();
  const companionClient = requireCompanionClient(client);
  if (explicit) {
    if (env.RAMULUS_COMPANION_ID && explicit === env.RAMULUS_COMPANION_ID) {
      return explicit;
    }
    const companions = await companionClient.list();
    const matched = companions.find((p) => p.companionId === explicit || p.slug === explicit);
    if (!matched) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "companion_not_found",
        message: `Companion not found: ${explicit}`,
      });
    }
    return matched.companionId;
  }

  if (env.RAMULUS_COMPANION_ID?.trim()) {
    return env.RAMULUS_COMPANION_ID.trim();
  }

  const companions = await companionClient.list();
  const scopedAgentId = env.RAMULUS_AGENT_ID?.trim();
  if (scopedAgentId) {
    const byAgentScope = companions.find((p) => p.companionId === scopedAgentId || p.slug === scopedAgentId);
    if (byAgentScope) return byAgentScope.companionId;
  }

  const primary =
    companions.find((p) => p.isPrimary && p.status !== "archived") ??
    companions.find((p) => p.status !== "archived") ??
    companions[0];
  if (!primary) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "companion_not_found",
      message: "No Companion exists on this Host. Create one in Ramulus first.",
    });
  }
  return primary.companionId;
}

async function resolveMatter(client: HostClient, companionId: string, idOrSlug: string): Promise<CompanionMatter> {
  const matters = await requireCompanionClient(client).matters(companionId);
  const found = matters.find((m) => m.matterId === idOrSlug || m.slug === idOrSlug);
  if (!found) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "not_found",
      message: `Matter not found: ${idOrSlug}`,
    });
  }
  return found;
}

async function resolveTrigger(
  client: HostClient,
  companionId: string,
  idOrSlug: string,
): Promise<{ triggerId: string; slug?: string }> {
  const triggers = await requireCompanionClient(client).triggers(companionId);
  const found = triggers.find((t) => t.triggerId === idOrSlug || t.slug === idOrSlug);
  if (!found) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "not_found",
      message: `Trigger not found: ${idOrSlug}`,
    });
  }
  return found;
}

async function resolveDelegationTarget(client: HostClient, rawTo: string): Promise<CompanionRef> {
  const trimmed = rawTo.trim();
  if (!trimmed) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: "Provide --to <hostId:companionId|slug>",
    });
  }
  const companionClient = requireCompanionClient(client);
  let targets: CompanionDelegationTarget[] = [];
  try {
    targets = await companionClient.delegationTargets();
  } catch {
    targets = [];
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const hostPart = trimmed.slice(0, colonIdx).trim();
    const companionPart = trimmed.slice(colonIdx + 1).trim();
    const match = targets.find(
      (t) => t.hostId === hostPart && (t.companionId === companionPart || t.slug === companionPart),
    );
    if (match) {
      return { hostId: match.hostId, dataEpoch: match.dataEpoch, companionId: match.companionId };
    }
    const localCompanions: CompanionSummary[] = await companionClient.list().catch(() => []);
    const localMatch = localCompanions.find(
      (p) => p.hostId === hostPart && (p.companionId === companionPart || p.slug === companionPart),
    );
    if (localMatch) {
      return { hostId: localMatch.hostId, dataEpoch: localMatch.dataEpoch, companionId: localMatch.companionId };
    }
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "target_not_found",
      message: `Delegation target not found: ${rawTo}`,
    });
  }

  const exactMatches = targets.filter((t) => t.companionId === trimmed || t.slug === trimmed);
  const [singleMatch] = exactMatches;
  if (exactMatches.length === 1 && singleMatch) {
    return { hostId: singleMatch.hostId, dataEpoch: singleMatch.dataEpoch, companionId: singleMatch.companionId };
  }
  if (exactMatches.length > 1) {
    const localMatch = exactMatches.find((t) => t.local);
    if (localMatch) {
      return { hostId: localMatch.hostId, dataEpoch: localMatch.dataEpoch, companionId: localMatch.companionId };
    }
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "ambiguous_target",
      message: `Multiple Companions match "${trimmed}" across Hosts. Disambiguate with <hostId>:<companionId|slug>.`,
    });
  }

  const localCompanions: CompanionSummary[] = await companionClient.list().catch(() => []);
  const localMatch = localCompanions.find((p) => p.companionId === trimmed || p.slug === trimmed);
  if (localMatch) {
    return { hostId: localMatch.hostId, dataEpoch: localMatch.dataEpoch, companionId: localMatch.companionId };
  }

  throw new CliError({
    exitCode: EXIT_NOT_FOUND,
    code: "target_not_found",
    message: `Delegation target not found: ${rawTo}`,
  });
}

function normalizeMemoryReadPath(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_path",
      message: `Invalid memory target "${raw}"`,
    });
  }
  if (trimmed.toUpperCase() === "MEMORY.MD") return "MEMORY.md";
  if (trimmed.startsWith("memory/.archive/")) {
    return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
  }
  const stem = (trimmed.startsWith("memory/") ? trimmed.slice("memory/".length) : trimmed).replace(/\.md$/i, "").trim();
  if (!stem || stem.includes("/")) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_path",
      message: `Invalid memory topic "${raw}"`,
    });
  }
  return `memory/${stem.replace(/\s+/g, "-")}.md`;
}

function splitCsvOrList(parsed: ParsedArgs, ...flagNames: string[]): string[] {
  return flagList(parsed, ...flagNames)
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

const COMPANION_FLAG = {
  name: "companion",
  type: "string" as const,
  description: "Target Companion ID or slug (defaults to Default Companion or scoped turn Companion)",
};

export function registerCompanionCommands(registry: CommandRegistry): void {
  // ═══════════════════════════════════════════════════════════════════════════
  // Turn & Publish
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "turn context",
    summary: "Read private turn context (turnId, sourceKind, grantCap, outputDirectory, attachments, triggerPayload)",
    usage: "ramulus companion turn context [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const ctx = await requireCompanionClient(target.client).turnContext(companionId);
        return {
          data: ctx,
          renderText: () =>
            `companion=${ctx.companionId} turn=${ctx.turnId} role=${ctx.role} priority=${ctx.priority} source=${ctx.sourceKind} grantCap=${ctx.grantCap}\noutputDirectory=${ctx.outputDirectory}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "publish",
    summary: "Publish a Companion message (and optional artifacts, refs, choices) to the Public Message Plane",
    usage:
      "ramulus companion publish [--id <opId>] --intent <progress|answer|question|alert|digest> [--mood <m>] [--artifact <path> --name <n> --mime <type>]... [--ref <kind:id>]... [--choice <label>]... [--matter <id>] [--urgency normal|urgent] <text>",
    flags: [
      COMPANION_FLAG,
      {
        name: "id",
        type: "string",
        description: "Idempotent publication operation ID (8..128 chars; auto-generated if omitted)",
      },
      { name: "intent", type: "string", required: true, description: "progress | answer | question | alert | digest" },
      { name: "mood", type: "string", description: "Optional Companion mood tag" },
      {
        name: "artifact",
        type: "string[]",
        description: "Artifact file path relative to <companionDir> or outputDirectory",
      },
      { name: "name", type: "string[]", description: "Display filename paired with --artifact" },
      { name: "mime", type: "string[]", description: "MIME type paired with --artifact" },
      { name: "ref", type: "string[]", description: "Deep-link reference (<kind:id> or JSON CompanionMessageRef)" },
      { name: "choice", type: "string[]", description: "Interactive choice button label (repeatable, max 8)" },
      { name: "matter", type: "string", description: "Associated Matter ID" },
      { name: "urgency", type: "string", description: "normal (default) | urgent" },
      { name: "turn", type: "string", description: "Explicit turnId (optional; Host resolves active turn from token)" },
      { name: "text", type: "string", description: "Message text (alternative to positional <text>)" },
      { name: "body", type: "string", description: "Alias for --text" },
      { name: "text-file", type: "string", description: "Read message text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.publish"],
    handler: async ({ parsed, args, env }) => {
      const opId = flagStr(parsed, "id")?.trim() || `pub-${randomBytes(8).toString("hex")}`;
      const rawIntent = flagStr(parsed, "intent")?.trim();
      const intentParsed = CompanionMessageIntent.safeParse(rawIntent);
      const text = readTextOption(parsed, flagStr(parsed, "body") ?? (args.join(" ").trim() || undefined));
      if (!intentParsed.success || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus companion publish [--id <opId>] --intent <progress|answer|question|alert|digest> <markdown text>",
        });
      }
      const urgencyRaw = flagStr(parsed, "urgency") ?? "normal";
      if (urgencyRaw !== "normal" && urgencyRaw !== "urgent") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--urgency must be "normal" or "urgent" (got "${urgencyRaw}")`,
        });
      }
      const artifacts = parseArtifactSpecs(parsed, "artifact");
      const refs = parseMessageRefs(parsed, env);
      const choices = flagList(parsed, "choice")
        .map((c) => c.trim())
        .filter(Boolean)
        .map((label) => {
          if (label.startsWith("{")) {
            try {
              const obj = JSON.parse(label) as { id?: string; label?: string };
              if (obj && typeof obj.label === "string") {
                return { ...(obj.id ? { id: obj.id } : {}), label: obj.label };
              }
            } catch {
              // treat as literal label
            }
          }
          return { label };
        });

      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const turnId = flagStr(parsed, "turn")?.trim() || undefined;
        const mood = flagStr(parsed, "mood") ?? null;
        const matterId = flagStr(parsed, "matter") ?? null;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.publish",
            {
              companionId,
              ...(turnId !== undefined ? { turnId } : {}),
              opId,
              intent: intentParsed.data,
              text,
              mood,
              ...(artifacts.length > 0 ? { artifacts } : {}),
              ...(refs.length > 0 ? { refs } : {}),
              ...(choices.length > 0 ? { choices } : {}),
              matterId,
              urgency: urgencyRaw,
            },
            flagStr(parsed, "command-id"),
          ),
          "companion publish",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => {
            const r = receipt.result ?? {};
            return `Published ${intentParsed.data} (${r.messageId ?? "ok"}, seq=${r.seq ?? "?"}${r.deduplicated === "true" ? ", deduplicated" : ""})`;
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "publish receipt",
    summary: "Inspect durable publication receipt for an --id <opId> (exit 6 recovery)",
    usage: "ramulus companion publish receipt --id <opId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "id", type: "string", required: true, description: "Publication opId" }],
    requiredCapabilities: ["receipt.read"],
    handler: async ({ parsed, args, env }) => {
      const opId = flagStr(parsed, "id") ?? args[0];
      if (!opId?.trim()) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion publish receipt --id <opId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const rec = await requireCompanionClient(target.client).publishReceipt(companionId, opId.trim());
        if (!rec) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Publish receipt not found for opId "${opId.trim()}"`,
          });
        }
        return {
          data: rec,
          renderText: () => `${rec.opId}  message=${rec.messageId}  createdAt=${rec.createdAt}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "turn silence",
    summary: "Explicitly silence a background turn without publishing to the public stream",
    usage: "ramulus companion turn silence [--id <opId>] --reason <text> [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      {
        name: "id",
        type: "string",
        description: "Idempotent operation ID (8..128 chars; auto-generated if omitted)",
      },
      { name: "reason", type: "string", required: true, description: "Audit reason for silencing the turn" },
      { name: "turn", type: "string", description: "Explicit turnId (optional; Host resolves active turn from token)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.publish"],
    handler: async ({ parsed, args, env }) => {
      const opId = flagStr(parsed, "id")?.trim() || `sil-${randomBytes(8).toString("hex")}`;
      const reason = flagStr(parsed, "reason")?.trim() || args.join(" ").trim();
      if (!reason) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion turn silence [--id <opId>] --reason <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const turnId = flagStr(parsed, "turn")?.trim() || undefined;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.turn.silence",
            { companionId, ...(turnId !== undefined ? { turnId } : {}), opId, reason },
            flagStr(parsed, "command-id"),
          ),
          "companion turn silence",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Turn silenced (${receipt.result?.turnId ?? opId}): ${reason}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "chat history",
    summary: "Read public message history for a Companion",
    usage:
      "ramulus companion chat history [--companion <companionId|slug>] [--limit <n>] [--before-seq <n>] [--after-seq <n>] [--matter <id>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "limit", type: "integer", description: "Max messages to return (default 50)" },
      { name: "before-seq", type: "integer", description: "Load messages strictly older than seq" },
      { name: "after-seq", type: "integer", description: "Load messages strictly newer than seq" },
      { name: "matter", type: "string", description: "Filter by Matter ID" },
    ],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const limit = flagInt(parsed, "limit");
      const beforeSeq = flagInt(parsed, "before-seq");
      const afterSeq = flagInt(parsed, "after-seq");
      const matterId = flagStr(parsed, "matter");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const page = await requireCompanionClient(target.client).messages(companionId, {
          ...(limit !== undefined ? { limit } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(matterId ? { matterId } : {}),
        });
        return {
          data: page,
          renderText: () =>
            page.messages
              .map(
                (m) => `#${m.seq} [${m.role}${m.intent ? `/${m.intent}` : ""}${m.mood ? `:${m.mood}` : ""}] ${m.text}`,
              )
              .join("\n") || "No messages.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Workers
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "worker start",
    summary: "Start an asynchronous background Companion Worker in an isolated scratch/<task>/<worker>/ dir",
    usage:
      "ramulus companion worker start --title <t> --brief <b> [--matter <id>] [--executor <id>] [--model <id>] [--effort <lvl>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "title", type: "string", required: true, description: "Short worker task title" },
      { name: "brief", type: "string", required: true, description: "Self-contained worker brief" },
      { name: "matter", type: "string", description: "Associated Matter ID" },
      { name: "task", type: "string", description: "Optional taskId grouping parallel workers" },
      { name: "coordination", type: "string", description: "Optional orchestration coordinationId" },
      { name: "executor", type: "string", description: "Override executor ID" },
      { name: "model", type: "string", description: "Override model ID" },
      { name: "effort", type: "string", description: "Override reasoning effort" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.worker"],
    handler: async ({ parsed, args, env }) => {
      const title = flagStr(parsed, "title")?.trim();
      const brief = flagStr(parsed, "brief")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      if (!title || !brief) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion worker start --title <t> --brief <b> [--matter <id>]",
        });
      }
      const taskId = flagStr(parsed, "task");
      const executor = flagStr(parsed, "executor");
      const model = flagStr(parsed, "model");
      const effort = flagStr(parsed, "effort");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.worker.start",
            {
              companionId,
              title,
              brief,
              ...(taskId ? { taskId } : {}),
              matterId: flagStr(parsed, "matter") ?? null,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              ...(executor ? { executor } : {}),
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion worker start",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () =>
            `Started worker ${receipt.result?.workerId ?? "?"} (scratch=${receipt.result?.scratchRelDir ?? ""})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "worker list",
    summary: "List Companion Worker sessions",
    usage:
      "ramulus companion worker list [--companion <companionId|slug>] [--matter <id>] [--status <status>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "matter", type: "string", description: "Filter by Matter ID" },
      { name: "status", type: "string", description: "Filter by worker status" },
    ],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const matterId = flagStr(parsed, "matter");
      const statusFilter = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const workers = await requireCompanionClient(target.client).workers(
          companionId,
          matterId ? { matterId } : undefined,
        );
        const filtered = statusFilter ? workers.filter((w) => w.status === statusFilter) : workers;
        return {
          data: filtered,
          renderText: () =>
            filtered
              .map((w) => `${w.workerId}  [${w.status}]  ${w.executor}  ${w.scratchRelDir}  ${w.title}`)
              .join("\n") || "No workers.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "worker status",
    summary: "Inspect status and report for one Companion Worker",
    usage: "ramulus companion worker status <workerId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "worker", type: "string", description: "Worker ID" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const workerId = args[0] ?? flagStr(parsed, "worker", "id");
      if (!workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion worker status <workerId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const workers = await requireCompanionClient(target.client).workers(companionId);
        const worker = workers.find((w) => w.workerId === workerId);
        if (!worker) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Companion worker not found: ${workerId}`,
          });
        }
        return {
          data: worker,
          renderText: () =>
            `${worker.workerId} [${worker.status}] ${worker.title}\nscratch=${worker.scratchRelDir}\nreport=${worker.reportSummary ?? worker.latestProgress ?? "—"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "worker send",
    summary: "Send a follow-up instruction to an active Companion Worker",
    usage: "ramulus companion worker send <workerId> <text> [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "worker", type: "string", description: "Worker ID" },
      { name: "text-file", type: "string", description: "Read follow-up text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.worker"],
    handler: async ({ parsed, args, env }) => {
      const hasPositionalId = Boolean(args[0]) && !flagStr(parsed, "worker", "id");
      const workerId = flagStr(parsed, "worker", "id") ?? args[0];
      const textFallback = (hasPositionalId ? args.slice(1) : args).join(" ").trim() || undefined;
      const text = readTextOption(parsed, textFallback);
      if (!workerId || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion worker send <workerId> <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.worker.send",
            { companionId, workerId, text },
            flagStr(parsed, "command-id"),
          ),
          "companion worker send",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "worker stop",
    summary: "Stop a running or queued Companion Worker",
    usage: "ramulus companion worker stop <workerId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "worker", type: "string", description: "Worker ID" }],
    mutating: true,
    requiredCapabilities: ["companion.worker"],
    handler: async ({ parsed, args, env }) => {
      const workerId = args[0] ?? flagStr(parsed, "worker", "id");
      if (!workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion worker stop <workerId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.worker.stop",
            { companionId, workerId },
            flagStr(parsed, "command-id"),
          ),
          "companion worker stop",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "worker archive",
    summary: "Archive a stopped or idle Companion Worker",
    usage: "ramulus companion worker archive <workerId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "worker", type: "string", description: "Worker ID" }],
    mutating: true,
    requiredCapabilities: ["companion.worker"],
    handler: async ({ parsed, args, env }) => {
      const workerId = args[0] ?? flagStr(parsed, "worker", "id");
      if (!workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion worker archive <workerId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.worker.archive",
            { companionId, workerId },
            flagStr(parsed, "command-id"),
          ),
          "companion worker archive",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "worker report",
    summary: "Submit a private Worker report back to the Companion Main Session",
    usage:
      "ramulus companion worker report --status <done|partial|failed> --summary <s> [--artifact <path>]... [--worker <id>] [--id <opId>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "status", type: "string", required: true, description: "done | partial | failed" },
      { name: "summary", type: "string", required: true, description: "Concise report summary and paths" },
      { name: "artifact", type: "string[]", description: "Produced file path relative to <companionDir> (repeatable)" },
      { name: "worker", type: "string", description: "Worker ID (defaults to RAMULUS_COMPANION_WORKER_ID)" },
      { name: "id", type: "string", description: "Optional idempotent opId" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.worker"],
    handler: async ({ parsed, args, env }) => {
      const status = flagStr(parsed, "status")?.trim();
      const summary = flagStr(parsed, "summary")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      const workerId = flagStr(parsed, "worker") ?? env.RAMULUS_COMPANION_WORKER_ID;
      if (!status || !["done", "partial", "failed"].includes(status) || !summary || !workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus companion worker report --status <done|partial|failed> --summary <s> [--artifact <path>]",
        });
      }
      const artifacts = flagList(parsed, "artifact")
        .map((a) => a.trim())
        .filter(Boolean);
      const opId = flagStr(parsed, "id")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.worker.report",
            {
              companionId,
              workerId,
              ...(opId ? { opId } : {}),
              status: status as CommandOf<"companion.worker.report">["status"],
              summary,
              ...(artifacts.length > 0 ? { artifacts } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion worker report",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "delegate targets",
    summary: "List local and authorized Peer-Host Companion delegation targets",
    usage: "ramulus companion delegate targets [--json]",
    requiredCapabilities: ["companion.delegate"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const targets = await requireCompanionClient(target.client).delegationTargets();
        return {
          data: targets,
          renderText: () =>
            targets
              .map(
                (t) =>
                  `${t.hostId}:${t.companionId}  (${t.slug})  [${t.status}]  ${t.local ? "local" : (t.transportModes?.join(",") ?? t.transportMode)}  ${t.eligible ? "eligible" : `ineligible: ${t.ineligibleReason ?? "no"}`}  ${t.name}`,
              )
              .join("\n") || "No delegation targets.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "delegate start",
    summary: "Delegate a bounded task to another same-Host or Peer-Host Companion",
    usage:
      "ramulus companion delegate start --to <hostId:companionId|slug> --title <t> --brief <b> [--attachment <path> --name <n> --mime <type>]... [--matter <id>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      {
        name: "to",
        type: "string",
        required: true,
        description: "Target Companion (<hostId:companionId|slug> or <companionId|slug>)",
      },
      { name: "title", type: "string", required: true, description: "Short delegation title" },
      { name: "brief", type: "string", required: true, description: "Self-contained delegation brief" },
      { name: "matter", type: "string", description: "Associated Matter ID" },
      { name: "coordination", type: "string", description: "Optional orchestration coordinationId" },
      { name: "attachment", type: "string[]", description: "Attachment file path (repeatable)" },
      { name: "name", type: "string[]", description: "Display name paired with --attachment" },
      { name: "mime", type: "string[]", description: "MIME type paired with --attachment" },
      { name: "id", type: "string", description: "Optional idempotent opId" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.delegate"],
    handler: async ({ parsed, args, env }) => {
      const toRaw = flagStr(parsed, "to")?.trim();
      const title = flagStr(parsed, "title")?.trim();
      const brief = flagStr(parsed, "brief")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      if (!toRaw || !title || !brief) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion delegate start --to <hostId:companionId|slug> --title <t> --brief <b>",
        });
      }
      const attachments = parseArtifactSpecs(parsed, "attachment");
      const opId = flagStr(parsed, "id")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const fromCompanionId = await resolveCompanionId(target.client, parsed, env);
        const toCompanion = await resolveDelegationTarget(target.client, toRaw);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.delegate.start",
            {
              fromCompanionId,
              toCompanion,
              ...(opId ? { opId } : {}),
              title,
              brief,
              matterId: flagStr(parsed, "matter") ?? null,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              ...(attachments.length > 0 ? { attachments } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion delegate start",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "delegate status",
    summary: "Show current status of a Companion delegation",
    usage: "ramulus companion delegate status <delegationId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "delegation", type: "string", description: "Delegation ID" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const delegationId = args[0] ?? flagStr(parsed, "delegation", "id");
      if (!delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion delegate status <delegationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const list = await requireCompanionClient(target.client).delegations(companionId);
        const del = list.find((d) => d.delegationId === delegationId);
        if (!del) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Delegation not found: ${delegationId}`,
          });
        }
        return {
          data: del,
          renderText: () =>
            `${del.delegationId}  [${del.status}]  mode=${del.transportMode}  v${del.version}  ${del.fromCompanion.companionId} -> ${del.toCompanion.hostId}:${del.toCompanion.companionId}  ${del.title}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "delegate result",
    summary: "Fetch summary and result artifacts of a Companion delegation",
    usage: "ramulus companion delegate result <delegationId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "delegation", type: "string", description: "Delegation ID" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const delegationId = args[0] ?? flagStr(parsed, "delegation", "id");
      if (!delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion delegate result <delegationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const list = await requireCompanionClient(target.client).delegations(companionId);
        const del = list.find((d) => d.delegationId === delegationId);
        if (!del) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Delegation not found: ${delegationId}`,
          });
        }
        const result = {
          delegationId: del.delegationId,
          status: del.status,
          resultSummary: del.resultSummary,
          needsInputPrompt: del.needsInputPrompt,
          resultArtifacts: del.resultArtifacts,
          fromCompanion: del.fromCompanion,
          toCompanion: del.toCompanion,
          updatedAt: del.updatedAt,
          endedAt: del.endedAt,
        };
        return {
          data: result,
          renderText: () =>
            `[${del.status}] ${del.resultSummary ?? del.needsInputPrompt ?? "Pending"}${del.resultArtifacts.length ? `\nArtifacts: ${del.resultArtifacts.map((a) => a.name).join(", ")}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "delegate reply",
    summary: "Reply to a `needs_input` Companion delegation",
    usage:
      "ramulus companion delegate reply <delegationId> <text> [--text <text>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "delegation", type: "string", description: "Delegation ID" },
      { name: "text", type: "string", description: "Reply text (alternative to positional <text>)" },
      { name: "text-file", type: "string", description: "Read reply text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.delegate"],
    handler: async ({ parsed, args, env }) => {
      const hasPositionalId = Boolean(args[0]) && !flagStr(parsed, "delegation", "id");
      const delegationId = flagStr(parsed, "delegation", "id") ?? args[0];
      const textFallback = (hasPositionalId ? args.slice(1) : args).join(" ").trim() || undefined;
      const text = readTextOption(parsed, textFallback);
      if (!delegationId || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion delegate reply <delegationId> <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.delegate.reply",
            { companionId, delegationId, text },
            flagStr(parsed, "command-id"),
          ),
          "companion delegate reply",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "delegate cancel",
    summary: "Cancel a pending or active Companion delegation",
    usage: "ramulus companion delegate cancel <delegationId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "delegation", type: "string", description: "Delegation ID" }],
    mutating: true,
    requiredCapabilities: ["companion.delegate"],
    handler: async ({ parsed, args, env }) => {
      const delegationId = args[0] ?? flagStr(parsed, "delegation", "id");
      if (!delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion delegate cancel <delegationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.delegate.cancel",
            { companionId, delegationId },
            flagStr(parsed, "command-id"),
          ),
          "companion delegate cancel",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "delegate report",
    summary: "Submit a structured result or `needs_input` prompt from a delegated Companion session",
    usage:
      "ramulus companion delegate report --status <completed|failed|needs_input> --summary <s> [--needs-input <prompt>] [--artifact <path> --name <n> --mime <type>]... [--delegation <id>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "status", type: "string", required: true, description: "completed | failed | needs_input" },
      { name: "summary", type: "string", required: true, description: "Self-contained result summary" },
      { name: "needs-input", type: "string", description: "Clarifying question when --status needs_input" },
      { name: "artifact", type: "string[]", description: "Result artifact file path (repeatable)" },
      { name: "name", type: "string[]", description: "Display name paired with --artifact" },
      { name: "mime", type: "string[]", description: "MIME type paired with --artifact" },
      {
        name: "delegation",
        type: "string",
        description: "Delegation ID (defaults to RAMULUS_COMPANION_DELEGATION_ID)",
      },
      { name: "id", type: "string", description: "Optional idempotent opId" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.delegate"],
    handler: async ({ parsed, args, env }) => {
      const status = flagStr(parsed, "status")?.trim();
      const summary = flagStr(parsed, "summary")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      const delegationId = flagStr(parsed, "delegation") ?? env.RAMULUS_COMPANION_DELEGATION_ID;
      const needsInputPrompt = flagStr(parsed, "needs-input")?.trim() ?? null;
      if (!status || !["completed", "failed", "needs_input"].includes(status) || !summary || !delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus companion delegate report --status <completed|failed|needs_input> --summary <s> [--needs-input <prompt>]",
        });
      }
      if (status === "needs_input" && !needsInputPrompt) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "--status needs_input requires --needs-input <prompt>",
        });
      }
      const artifacts = parseArtifactSpecs(parsed, "artifact");
      const opId = flagStr(parsed, "id")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.delegate.report",
            {
              companionId,
              delegationId,
              ...(opId ? { opId } : {}),
              status: status as CommandOf<"companion.delegate.report">["status"],
              summary,
              needsInputPrompt,
              ...(artifacts.length > 0 ? { artifacts } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion delegate report",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Matters
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "matter list",
    summary: "List Companion Matters",
    usage:
      "ramulus companion matter list [--companion <companionId|slug>] [--status active|blocked|resolved|archived] [--json]",
    flags: [COMPANION_FLAG, { name: "status", type: "string", description: "Filter by status" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const statusFilter = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const matters = await requireCompanionClient(target.client).matters(companionId);
        const filtered = statusFilter ? matters.filter((m) => m.status === statusFilter) : matters;
        return {
          data: filtered,
          renderText: () =>
            filtered.map((m) => `${m.matterId}  [${m.status}]  ${m.slug}  ${m.title}`).join("\n") || "No matters.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "matter create",
    summary: "Create a persistent Matter (backed by matters/<slug>/MATTER.md)",
    usage:
      "ramulus companion matter create --title <t> [--slug <s>] [--notes <md>] [--coordination <id>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "title", type: "string", required: true, description: "Matter title" },
      { name: "slug", type: "string", description: "Optional URL-safe slug" },
      { name: "notes", type: "string", description: "Initial Markdown notes" },
      { name: "coordination", type: "string", description: "Optional orchestration coordinationId" },
      { name: "text-file", type: "string", description: "Read notes from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const title = flagStr(parsed, "title")?.trim() ?? args.join(" ").trim();
      if (!title) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion matter create --title <t>",
        });
      }
      const notes = flagStr(parsed, "notes") ?? readTextOption(parsed);
      const slug = flagStr(parsed, "slug");
      const coordinationId = flagStr(parsed, "coordination");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.matter.create",
            {
              companionId,
              title,
              ...(slug ? { slug } : {}),
              ...(coordinationId ? { coordinationId } : {}),
              ...(notes !== undefined ? { notes } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion matter create",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "matter show",
    summary: "Show a Companion Matter and its MATTER.md notes",
    usage: "ramulus companion matter show <id|slug> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "matter", type: "string", description: "Matter ID or slug" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion matter show <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, companionId, idOrSlug);
        let markdown: string | null = null;
        try {
          const fileRes = await requireCompanionClient(target.client).files(companionId, matter.fileRelPath);
          if (fileRes.kind === "file") markdown = fileRes.file.text;
        } catch {
          // notes file optional if unavailable
        }
        return {
          data: { ...matter, markdown },
          renderText: () =>
            `${matter.matterId} (${matter.slug}) [${matter.status}] ${matter.title}\nfile=${matter.fileRelPath}${markdown ? `\n\n${markdown}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "matter update",
    summary: "Update a Companion Matter title, status, or notes",
    usage:
      "ramulus companion matter update <id|slug> [--title <t>] [--status active|blocked|resolved|archived] [--notes <md>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "matter", type: "string", description: "Matter ID or slug" },
      { name: "title", type: "string", description: "New title" },
      { name: "status", type: "string", description: "active | blocked | resolved | archived" },
      { name: "notes", type: "string", description: "Replacement Markdown notes" },
      { name: "text-file", type: "string", description: "Read notes from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion matter update <id|slug> [--title <t>] [--status <s>] [--notes <md>]",
        });
      }
      const title = flagStr(parsed, "title");
      const status = flagStr(parsed, "status");
      if (status && !["active", "blocked", "resolved", "archived"].includes(status)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--status must be active, blocked, resolved, or archived (got "${status}")`,
        });
      }
      const notes = flagStr(parsed, "notes") ?? readTextOption(parsed);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.matter.update",
            {
              companionId,
              matterId: matter.matterId,
              ...(title !== undefined ? { title } : {}),
              ...(status ? { status: status as CompanionMatter["status"] } : {}),
              ...(notes !== undefined ? { notes } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion matter update",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "matter resolve",
    summary: "Resolve a Companion Matter with an optional summary",
    usage: "ramulus companion matter resolve <id|slug> [--summary <text>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "matter", type: "string", description: "Matter ID or slug" },
      { name: "summary", type: "string", description: "Resolution summary appended to MATTER.md" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion matter resolve <id|slug> [--summary <text>]",
        });
      }
      const summary = flagStr(parsed, "summary") ?? (args.slice(1).join(" ").trim() || undefined);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.matter.resolve",
            { companionId, matterId: matter.matterId, ...(summary ? { summary } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "companion matter resolve",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "matter archive",
    summary: "Archive a Companion Matter",
    usage: "ramulus companion matter archive <id|slug> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "matter", type: "string", description: "Matter ID or slug" }],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion matter archive <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.matter.archive",
            { companionId, matterId: matter.matterId },
            flagStr(parsed, "command-id"),
          ),
          "companion matter archive",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Strictly Private Three-Tier Companion Memory
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "memory list",
    summary: "List strictly private Companion memory files (L1 MEMORY.md, L2 memory/*.md, L3 archive) and access heat",
    usage: "ramulus companion memory list [--tier hot|warm|archive] [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "tier", type: "string", description: "Filter by tier: hot | warm | archive" }],
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, env }) => {
      const tier = flagStr(parsed, "tier");
      if (tier && !["hot", "warm", "archive"].includes(tier)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--tier must be hot, warm, or archive (got "${tier}")`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const overview = await requireCompanionClient(target.client).memory(
          companionId,
          tier ? { tier: tier as CompanionMemoryTier } : undefined,
        );
        return {
          data: overview,
          renderText: () =>
            [
              `MEMORY.md: ${overview.hotBytes}/${overview.hotLimitBytes} bytes`,
              ...overview.files.map(
                (f) =>
                  `${f.relPath}  [${f.tier}${f.pinned ? "/pin" : ""}${f.expires ? `/exp:${f.expires}` : ""}]  (${f.sizeBytes}B · ${f.accessCount} reads)  ${f.title}`,
              ),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory read",
    summary: "Read MEMORY.md or a private topic Markdown file (memory/<topic>.md) and record access heat",
    usage: "ramulus companion memory read <topic|MEMORY.md> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "topic", type: "string", description: "Topic name or MEMORY.md" }],
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, args, env }) => {
      const rawTarget = args[0] ?? flagStr(parsed, "topic", "path");
      if (!rawTarget) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion memory read <topic|MEMORY.md>",
        });
      }
      const relPath = normalizeMemoryReadPath(rawTarget);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const file = await requireCompanionClient(target.client).memoryFile(companionId, relPath);
        return {
          data: file,
          renderText: () => file.content,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory write",
    summary: "Write or update private Companion Markdown memory (enforces secret scanner, budget & rollback snapshot)",
    usage:
      "ramulus companion memory write (--topic <slug> | --tier hot) --text <...> [--title <...>] [--mode replace|append] [--expires YYYY-MM-DD] [--pin] [--summary <...>] [--keywords <a,b>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "topic", type: "string", description: "Warm memory topic slug (creates memory/<topic>.md)" },
      { name: "path", type: "string", description: "Explicit relative path (MEMORY.md or memory/<topic>.md)" },
      { name: "tier", type: "string", description: "hot (MEMORY.md) | warm (default, memory/<topic>.md)" },
      { name: "title", type: "string", description: "Optional human-readable title in YAML frontmatter" },
      { name: "text", type: "string", description: "Clean Markdown content" },
      { name: "text-file", type: "string", description: "Read Markdown content from file (or - for stdin)" },
      { name: "mode", type: "string", description: "replace (default) | append" },
      { name: "expires", type: "string", description: "Optional hard-expiry date YYYY-MM-DD" },
      { name: "pin", type: "boolean", description: "Pin topic file against silent automated mutation" },
      { name: "summary", type: "string", description: "One-line summary to register in MEMORY.md topic index" },
      { name: "keywords", type: "string", description: "Comma-separated keywords for MEMORY.md topic index" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, args, env }) => {
      const tierRaw =
        flagStr(parsed, "tier") ?? (flagStr(parsed, "path")?.toUpperCase() === "MEMORY.MD" ? "hot" : "warm");
      if (tierRaw !== "hot" && tierRaw !== "warm") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--tier must be hot or warm (got "${tierRaw}")`,
        });
      }
      const topic = flagStr(parsed, "topic")?.trim();
      const relPath = flagStr(parsed, "path")?.trim();
      const content = readTextOption(parsed, flagStr(parsed, "body") ?? (args.join(" ").trim() || undefined));
      if (!content || (tierRaw === "warm" && !topic && !relPath)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion memory write (--topic <slug> | --tier hot) --text <...>",
        });
      }
      const modeRaw = flagStr(parsed, "mode") ?? "replace";
      if (modeRaw !== "replace" && modeRaw !== "append") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--mode must be replace or append (got "${modeRaw}")`,
        });
      }
      const expires = flagStr(parsed, "expires") ?? undefined;
      if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--expires must be YYYY-MM-DD (got "${expires}")`,
        });
      }
      const title = flagStr(parsed, "title")?.trim();
      const indexSummary = flagStr(parsed, "summary")?.trim();
      const indexKeywords = splitCsvOrList(parsed, "keywords");
      const pinned = flagBool(parsed, "pin");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.memory.write",
            {
              companionId,
              tier: tierRaw,
              ...(topic ? { topic } : {}),
              ...(relPath ? { relPath } : {}),
              ...(title ? { title } : {}),
              content,
              mode: modeRaw,
              ...(pinned ? { pinned: true } : {}),
              ...(expires ? { expires } : {}),
              ...(indexSummary ? { indexSummary } : {}),
              ...(indexKeywords.length ? { indexKeywords } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "companion memory write",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory pin",
    summary: "Pin (or --unpin) a warm Companion memory topic file",
    usage: "ramulus companion memory pin <topic|memory/topic.md> [--unpin] [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "unpin", type: "boolean", description: "Unpin the memory topic file" }],
    mutating: true,
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, args, env }) => {
      const rawTarget = args[0] ?? flagStr(parsed, "topic", "path");
      if (!rawTarget) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion memory pin <topic|memory/topic.md> [--unpin]",
        });
      }
      const relPath = normalizeMemoryReadPath(rawTarget);
      const pinned = !flagBool(parsed, "unpin");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.memory.pin",
            { companionId, relPath, pinned },
            flagStr(parsed, "command-id"),
          ),
          "companion memory pin",
        );
        return { data: receipt.result ?? { relPath, pinned }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory archive",
    summary: "Archive a warm Companion memory topic file into memory/.archive/YYYY-MM.md",
    usage:
      "ramulus companion memory archive <topic|memory/topic.md> [--reason <...>] [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "reason", type: "string", description: "Optional archival reason" }],
    mutating: true,
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, args, env }) => {
      const rawTarget = args[0] ?? flagStr(parsed, "topic", "path");
      if (!rawTarget) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion memory archive <topic|memory/topic.md>",
        });
      }
      const relPath = normalizeMemoryReadPath(rawTarget);
      const reason = flagStr(parsed, "reason")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.memory.archive",
            { companionId, relPath, ...(reason ? { reason } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "companion memory archive",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory delete",
    summary: "Delete a warm or archive Companion memory file (with rollback snapshot)",
    usage: "ramulus companion memory delete <topic|relPath> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    mutating: true,
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, args, env }) => {
      const rawTarget = args[0] ?? flagStr(parsed, "topic", "path");
      if (!rawTarget) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion memory delete <topic|relPath>",
        });
      }
      const relPath = normalizeMemoryReadPath(rawTarget);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.memory.delete",
            { companionId, relPath },
            flagStr(parsed, "command-id"),
          ),
          "companion memory delete",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory organize",
    summary: "Run deterministic hard-expiry sweep or silent P4 memory consolidation",
    usage:
      "ramulus companion memory organize [--mode sweep|extract] [--force] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      {
        name: "mode",
        type: "string",
        description: "sweep (0-LLM expiry + index) | extract (default, + P4 consolidation)",
      },
      { name: "force", type: "boolean", description: "Bypass cooldown for silent extraction" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, env }) => {
      const modeRaw = flagStr(parsed, "mode") ?? "extract";
      if (modeRaw !== "sweep" && modeRaw !== "extract") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--mode must be sweep or extract (got "${modeRaw}")`,
        });
      }
      const force = flagBool(parsed, "force");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.memory.organize",
            { companionId, mode: modeRaw, force },
            flagStr(parsed, "command-id"),
          ),
          "companion memory organize",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory rollback",
    summary: "Roll back a prior Companion memory write, archive, or consolidation run from snapshot",
    usage: "ramulus companion memory rollback <runId> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    mutating: true,
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, args, env }) => {
      const runId = args[0] ?? flagStr(parsed, "run", "id");
      if (!runId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion memory rollback <runId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.memory.rollback",
            { companionId, runId },
            flagStr(parsed, "command-id"),
          ),
          "companion memory rollback",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "memory runs",
    summary: "List recent Companion memory updates, silent consolidation runs, and conflicts",
    usage: "ramulus companion memory runs [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    requiredCapabilities: ["companion.memory"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const runs = await requireCompanionClient(target.client).memoryRuns(companionId);
        return {
          data: runs,
          renderText: () =>
            runs.map((r) => `${r.runId}  [${r.kind}/${r.status}]  ${r.summary}`).join("\n") || "No memory runs.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Watches & Triggers
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "watch list",
    summary: "List event and filesystem Watch triggers for a Companion",
    usage: "ramulus companion watch list [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const triggers = await requireCompanionClient(target.client).triggers(companionId);
        const watches = triggers.filter((t) => t.source.type === "ramulus_event" || t.source.type === "filesystem");
        return {
          data: watches,
          renderText: () =>
            watches
              .map(
                (w) =>
                  `${w.triggerId}  ${w.enabled ? "ON " : "OFF"}  [${w.source.type}/${w.health}]  ${w.slug}  ${w.title}`,
              )
              .join("\n") || "No watches.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "watch add",
    summary: "Create or update a Ramulus Event or Filesystem Watch trigger",
    usage:
      "ramulus companion watch add --type <ramulus_event|filesystem> --title <t> [--event-types a,b | --base-path <dir> --globs '*.md'] [--brief <text>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "type", type: "string", required: true, description: "ramulus_event | filesystem" },
      { name: "title", type: "string", required: true, description: "Watch rule title" },
      { name: "slug", type: "string", description: "Optional trigger slug" },
      {
        name: "event-types",
        type: "string[]",
        description: "Comma-separated or repeatable event types (ramulus_event)",
      },
      { name: "project", type: "string[]", description: "Filter by Project ID (repeatable)" },
      { name: "workspace", type: "string[]", description: "Filter/scope by Workspace ID (repeatable)" },
      { name: "tag", type: "string[]", description: "Filter by event tag (repeatable)" },
      { name: "base-path", type: "string", description: "Directory to watch (filesystem)" },
      { name: "globs", type: "string[]", description: "Glob patterns to watch (filesystem, comma or repeatable)" },
      { name: "filter", type: "string", description: "JSON filter predicate object" },
      { name: "fields", type: "string[]", description: "Whitelisted payload fields (comma or repeatable)" },
      { name: "brief", type: "string", description: "Instruction brief passed to Companion turn" },
      { name: "grant-cap", type: "string", description: "readonly_triage (default) | standard" },
      { name: "debounce", type: "integer", description: "Debounce window in ms" },
      { name: "coalesce", type: "integer", description: "Coalesce window in seconds" },
      { name: "cooldown", type: "integer", description: "Cooldown window in seconds" },
      { name: "overlap", type: "string", description: "queue | merge (default) | skip" },
      { name: "quiet-hours", type: "string", description: "defer_digest (default) | silence | urgent_breakthrough" },
      { name: "disabled", type: "boolean", description: "Create disabled" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, env }) => {
      const type = flagStr(parsed, "type")?.trim();
      const title = flagStr(parsed, "title")?.trim();
      if (!type || !["ramulus_event", "filesystem"].includes(type) || !title) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion watch add --type <ramulus_event|filesystem> --title <t> ...",
        });
      }

      const workspaceIds = splitCsvOrList(parsed, "workspace");
      const projectIds = splitCsvOrList(parsed, "project");
      const tags = splitCsvOrList(parsed, "tag");

      let source: CompanionTriggerSource;
      if (type === "ramulus_event") {
        const eventTypes = splitCsvOrList(parsed, "event-types", "event-type");
        if (eventTypes.length === 0) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_argument",
            message: "--type ramulus_event requires --event-types <e1,e2>",
          });
        }
        source = {
          type: "ramulus_event",
          eventTypes,
          ...(projectIds.length > 0 ? { projectIds } : {}),
          ...(workspaceIds.length > 0 ? { workspaceIds } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        };
      } else {
        const basePath = flagStr(parsed, "base-path")?.trim() ?? ".";
        const globs = splitCsvOrList(parsed, "globs", "glob");
        if (globs.length === 0) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_argument",
            message: "--type filesystem requires --globs <pattern>",
          });
        }
        source = {
          type: "filesystem",
          workspaceId: workspaceIds[0] ?? null,
          basePath,
          globs,
        };
      }

      const filterRaw = flagStr(parsed, "filter");
      let filter: Record<string, unknown> | undefined;
      if (filterRaw) {
        try {
          const parsedFilter = JSON.parse(filterRaw);
          if (!parsedFilter || typeof parsedFilter !== "object" || Array.isArray(parsedFilter)) {
            throw new Error("must be a JSON object");
          }
          filter = parsedFilter as Record<string, unknown>;
        } catch (err) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_argument",
            message: `Invalid --filter JSON: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      const fields = splitCsvOrList(parsed, "fields", "field");
      const grantCapRaw = flagStr(parsed, "grant-cap") ?? "readonly_triage";
      if (grantCapRaw !== "readonly_triage" && grantCapRaw !== "standard") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--grant-cap must be readonly_triage or standard`,
        });
      }
      const overlapRaw = flagStr(parsed, "overlap") ?? "merge";
      if (!["queue", "merge", "skip"].includes(overlapRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--overlap must be queue, merge, or skip`,
        });
      }
      const qhRaw = flagStr(parsed, "quiet-hours") ?? "defer_digest";
      if (!["defer_digest", "silence", "urgent_breakthrough"].includes(qhRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--quiet-hours must be defer_digest, silence, or urgent_breakthrough`,
        });
      }

      const slug = flagStr(parsed, "slug");
      const debounceMs = flagInt(parsed, "debounce") ?? 1000;
      const coalesceWindowSec = flagInt(parsed, "coalesce") ?? 0;
      const cooldownSec = flagInt(parsed, "cooldown") ?? 0;
      const instructionBrief = flagStr(parsed, "instruction-brief", "brief") ?? "";

      const trigger: CompanionTriggerRuleInput = {
        ...(slug ? { slug } : {}),
        title,
        enabled: !flagBool(parsed, "disabled"),
        source,
        ...(filter ? { filter } : {}),
        fields,
        debounceMs,
        coalesceWindowSec,
        cooldownSec,
        overlap: overlapRaw as CompanionTriggerRuleInput["overlap"],
        quietHoursPolicy: qhRaw as CompanionTriggerRuleInput["quietHoursPolicy"],
        untrustedSource: type === "filesystem",
        grantCap: grantCapRaw,
        notificationMode: "inherit",
        instructionBrief,
      };

      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.trigger.upsert",
            { companionId, trigger },
            flagStr(parsed, "command-id"),
          ),
          "companion watch add",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "watch remove",
    summary: "Remove a Watch or Trigger rule",
    usage: "ramulus companion watch remove <triggerId|slug> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    mutating: true,
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion watch remove <triggerId|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.trigger.remove",
            { companionId, triggerId: trig.triggerId },
            flagStr(parsed, "command-id"),
          ),
          "companion watch remove",
        );
        return { data: receipt.result ?? { triggerId: trig.triggerId, removed: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger list",
    summary: "List all declarative triggers for a Companion",
    usage: "ramulus companion trigger list [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const triggers = await requireCompanionClient(target.client).triggers(companionId);
        return {
          data: triggers,
          renderText: () =>
            triggers
              .map(
                (t) =>
                  `${t.triggerId}  ${t.enabled ? "ON " : "OFF"}  [${t.source.type}/${t.health}]  ${t.slug}  ${t.title}`,
              )
              .join("\n") || "No triggers.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger show",
    summary: "Inspect a declarative trigger rule",
    usage: "ramulus companion trigger show <id|slug> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion trigger show <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, idOrSlug);
        return { data: trig };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger preview",
    summary: "Dry-run filter predicate and whitelist field extraction against a sample payload",
    usage:
      "ramulus companion trigger preview <id|slug> (--data-file <json> | --data <json> | --input <json>) [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "trigger", type: "string", description: "Trigger ID or slug" },
      { name: "data-file", type: "string", description: "JSON payload file (or - for stdin)" },
      { name: "data", type: "string", description: "Inline JSON object payload" },
      { name: "input", type: "string", description: "Alias for --data (inline JSON object or @file)" },
    ],
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion trigger preview <id|slug> --data-file <json>",
        });
      }
      const payload = readJsonPayloadFlag(parsed, true) ?? {};
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, idOrSlug);
        const res = await requireCompanionClient(target.client).triggerPreview(companionId, trig.triggerId, payload);
        return {
          data: res,
          renderText: () =>
            `trigger=${res.triggerId} matched=${res.matched} wouldOutcome=${res.wouldOutcome} grantCap=${res.grantCap}${res.reason ? ` reason=${res.reason}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger test",
    summary: "Execute a trigger through the 5-stage pipeline (recording TriggerRun & enqueuing turn if accepted)",
    usage:
      "ramulus companion trigger test <id|slug> [--data-file <json> | --data <json> | --input <json>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "trigger", type: "string", description: "Trigger ID or slug" },
      { name: "data-file", type: "string", description: "Optional JSON payload file (or - for stdin)" },
      { name: "data", type: "string", description: "Optional inline JSON object payload" },
      { name: "input", type: "string", description: "Alias for --data (inline JSON object or @file)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion trigger test <id|slug> [--data-file <json>]",
        });
      }
      const payload = readJsonPayloadFlag(parsed, false);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.trigger.test",
            { companionId, triggerId: trig.triggerId, ...(payload ? { payload } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "companion trigger test",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger enable",
    summary: "Enable a declarative trigger rule",
    usage: "ramulus companion trigger enable <id|slug> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    mutating: true,
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion trigger enable <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.trigger.enable",
            { companionId, triggerId: trig.triggerId, enabled: true },
            flagStr(parsed, "command-id"),
          ),
          "companion trigger enable",
        );
        return { data: receipt.result ?? { triggerId: trig.triggerId, enabled: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger disable",
    summary: "Disable a declarative trigger rule",
    usage: "ramulus companion trigger disable <id|slug> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    mutating: true,
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion trigger disable <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.trigger.enable",
            { companionId, triggerId: trig.triggerId, enabled: false },
            flagStr(parsed, "command-id"),
          ),
          "companion trigger disable",
        );
        return { data: receipt.result ?? { triggerId: trig.triggerId, enabled: false }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "trigger history",
    summary: "Inspect TriggerRun audit history for a Companion or specific trigger",
    usage: "ramulus companion trigger history [<id|slug>] [--limit <n>] [--companion <companionId|slug>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "trigger", type: "string", description: "Optional trigger ID or slug" },
      { name: "limit", type: "integer", description: "Max runs to return" },
    ],
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      const limit = flagInt(parsed, "limit");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const triggerId = idOrSlug ? (await resolveTrigger(target.client, companionId, idOrSlug)).triggerId : undefined;
        const runs = await requireCompanionClient(target.client).triggerRuns(companionId, {
          ...(triggerId ? { triggerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          data: runs,
          renderText: () =>
            runs
              .map(
                (r) => `${r.runId}  [${r.outcome}]  trigger=${r.triggerId}  turn=${r.turnId ?? "—"}  ${r.reason ?? ""}`,
              )
              .join("\n") || "No trigger runs.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Introspection & Ingress
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "companion",
    subcommand: "list",
    summary: "List all Companions on the target Host",
    usage: "ramulus companion list [--json]",
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companions = await requireCompanionClient(target.client).list();
        return {
          data: companions,
          renderText: () =>
            companions
              .map(
                (p) =>
                  `${p.companionId}  ${p.isPrimary ? "*" : " "}  [${p.status}/${p.nativeSessionState}]  ${p.slug}  ${p.name}  ${p.workspacePath}`,
              )
              .join("\n") || "No Companions.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "status",
    summary: "Show detailed status, configuration, and directory binding for a Companion",
    usage: "ramulus companion status [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const companion = await requireCompanionClient(target.client).get(companionId);
        return {
          data: companion,
          renderText: () =>
            `${companion.persona.name} (${companion.slug}, ${companion.companionId})${companion.isPrimary ? " [DEFAULT]" : ""}\nstatus=${companion.status} native=${companion.nativeSessionState} dir=${companion.workspacePath}${companion.isCustomDirectory ? " (custom)" : ""}\nruntimeRevision=${companion.runtimeRevision ?? "—"} memoryRevision=${companion.memoryRevision ?? "—"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "capabilities",
    summary: "Show instruction byte budget, 5-level discovered Skills, and effective workspace grants",
    usage: "ramulus companion capabilities [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const caps = await requireCompanionClient(target.client).capabilities(companionId);
        return {
          data: caps,
          renderText: () => {
            const b = caps.instructionBudget;
            const lines = [
              `Companion:      ${caps.companionId}  runtimeRevision=${caps.runtimeRevision ?? "—"}  memoryRevision=${caps.memoryRevision ?? "—"}`,
              `Budget:   ${b.usedBytes}/${b.limitBytes} bytes (${Math.round(b.ratio * 100)}%, ${b.status})`,
              `Mode:     ${caps.effectiveGrants.permissionMode} · default=${caps.effectiveGrants.defaultWorkspacePolicy} · workspaceGrants=${caps.effectiveGrants.workspaceGrants.length}`,
              `Skills (${caps.discoveredSkills.length}):`,
              ...caps.discoveredSkills.map(
                (s) =>
                  `  - ${s.name} [${s.source}/${s.level}]${s.nativePath ? ` (${s.nativePath})` : ""}${s.conflictReason ? ` — ${s.conflictReason}` : ""}`,
              ),
            ];
            return lines.join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "send",
    summary: "Send a user message to a Companion (queues or steers Main Session)",
    usage:
      "ramulus companion send [--companion <companionId|slug>] [--mode queue|steer] [--matter <id>] [--ref <kind:id>]... <text>",
    flags: [
      COMPANION_FLAG,
      { name: "mode", type: "string", description: "queue (default) | steer" },
      { name: "matter", type: "string", description: "Optional Matter ID" },
      { name: "ref", type: "string[]", description: "Optional deep-link reference (<kind:id>)" },
      { name: "text-file", type: "string", description: "Read message text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const text = readTextOption(parsed, flagStr(parsed, "body") ?? (args.join(" ").trim() || undefined));
      if (!text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion send [--companion <id>] <text>",
        });
      }
      const modeRaw = flagStr(parsed, "mode") ?? "queue";
      if (modeRaw !== "queue" && modeRaw !== "steer") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--mode must be queue or steer (got "${modeRaw}")`,
        });
      }
      const refs = parseMessageRefs(parsed, env);
      const matterId = flagStr(parsed, "matter") ?? null;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.send",
            {
              companionId,
              text,
              ...(refs.length > 0 ? { refs } : {}),
              matterId,
              mode: modeRaw,
            },
            flagStr(parsed, "command-id"),
          ),
          "companion send",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () =>
            `Sent to ${companionId} (message=${receipt.result?.messageId ?? "?"}, turn=${receipt.result?.turnId ?? "?"})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "poke",
    summary: "Poke a Companion by firing a trigger immediately with an optional JSON payload",
    usage:
      "ramulus companion poke --companion <companionId|slug> --trigger <id|slug> [--data-file <json> | --data <json> | --input <json>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "trigger", type: "string", required: true, description: "Trigger ID or slug" },
      { name: "data-file", type: "string", description: "Optional JSON payload file (or - for stdin)" },
      { name: "data", type: "string", description: "Optional inline JSON object payload" },
      { name: "input", type: "string", description: "Alias for --data (inline JSON object or @file)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.trigger"],
    handler: async ({ parsed, args, env }) => {
      const triggerRef = flagStr(parsed, "trigger", "id") ?? args[0];
      if (!triggerRef) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion poke --companion <id> --trigger <id> [--data-file <json>]",
        });
      }
      const payload = readJsonPayloadFlag(parsed, false);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, companionId, triggerRef);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.trigger.test",
            { companionId, triggerId: trig.triggerId, ...(payload ? { payload } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "companion poke",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "pin",
    summary: "Pin or unpin a Companion at the top of the Companion list",
    usage: "ramulus companion pin [--companion <companionId|slug>] [--unpin] [--json]",
    flags: [COMPANION_FLAG, { name: "unpin", type: "boolean", description: "Unpin instead of pinning" }],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, env }) => {
      const pinned = !flagBool(parsed, "unpin");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.configure",
            { companionId, patch: { pinned } },
            flagStr(parsed, "command-id"),
          ),
          "companion pin",
        );
        return {
          data: { companionId, pinned, result: receipt.result },
          receipt,
          renderText: () => `${pinned ? "Pinned" : "Unpinned"} ${companionId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "read",
    summary: "Mark a Companion's conversation stream read up to the latest (or given) sequence",
    usage: "ramulus companion read [--companion <companionId|slug>] [--seq <n>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "seq", type: "integer", description: "Explicit lastReadSeq (defaults to latest stream seq)" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, env }) => {
      const explicitSeq = flagInt(parsed, "seq");
      if (explicitSeq !== undefined && explicitSeq < 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "--seq must be a non-negative integer",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        let lastReadSeq = explicitSeq;
        if (lastReadSeq === undefined) {
          const page = await requireCompanionClient(target.client).messages(companionId, { limit: 1 });
          lastReadSeq = page.newestSeq ?? page.messages.at(-1)?.seq ?? 0;
        }
        const resolvedSeq = lastReadSeq ?? 0;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.markRead",
            { companionId, lastReadSeq: resolvedSeq },
            flagStr(parsed, "command-id"),
          ),
          "companion read",
        );
        return {
          data: { companionId, lastReadSeq: resolvedSeq, result: receipt.result },
          receipt,
          renderText: () => `Marked ${companionId} read up to seq ${resolvedSeq}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "session reset",
    summary: "Reset a Companion's persistent native executor session continuity (keeps chat history and memory)",
    usage: "ramulus companion session reset [--companion <companionId|slug>] [--reason <text>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "reason", type: "string", description: "Optional reason recorded for the session reset" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, env }) => {
      const reason = flagStr(parsed, "reason")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.session.reset",
            { companionId, ...(reason ? { reason } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "companion session reset",
        );
        return {
          data: { companionId, result: receipt.result },
          receipt,
          renderText: () => `Reset native session continuity for ${companionId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "turn retry",
    summary: "Retry a failed, cancelled, or timed-out Companion turn",
    usage: "ramulus companion turn retry [--companion <companionId|slug>] <turnId> [--json]",
    flags: [COMPANION_FLAG],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const turnId = flagStr(parsed, "turn", "id") ?? args[0];
      if (!turnId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion turn retry [--companion <id>] <turnId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("companion.turn.retry", { companionId, turnId }, flagStr(parsed, "command-id")),
          "companion turn retry",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Retried turn ${turnId} -> ${receipt.result?.turnId ?? "queued"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "turn check",
    summary: "Inspect and reconcile an unknown-outcome or stalled Companion turn",
    usage: "ramulus companion turn check [--companion <companionId|slug>] <turnId> [--json]",
    flags: [COMPANION_FLAG],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const turnId = flagStr(parsed, "turn", "id") ?? args[0];
      if (!turnId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion turn check [--companion <id>] <turnId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("companion.turn.check", { companionId, turnId }, flagStr(parsed, "command-id")),
          "companion turn check",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Checked turn ${turnId} (status=${receipt.result?.status ?? "unknown"})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "turn cancel",
    summary: "Cancel a running or queued Companion turn (optionally withdrawing the queued user message)",
    usage: "ramulus companion turn cancel [--companion <companionId|slug>] [--withdraw] <turnId> [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "withdraw", type: "boolean", description: "Withdraw the queued user message from the stream" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const turnId = flagStr(parsed, "turn", "id") ?? args[0];
      if (!turnId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion turn cancel [--companion <id>] [--withdraw] <turnId>",
        });
      }
      const withdrawMessage = flagBool(parsed, "withdraw");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.turn.cancel",
            { companionId, turnId, ...(withdrawMessage ? { withdrawMessage: true } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "companion turn cancel",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Cancelled turn ${turnId}${withdrawMessage ? " (message withdrawn)" : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "permissions",
    summary: "List pending native tool permission requests waiting for human approval",
    usage: "ramulus companion permissions [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const permissions = await requireCompanionClient(target.client).permissions(companionId);
        return {
          data: { companionId, permissions },
          renderText: () =>
            permissions.length === 0
              ? `No pending permissions for ${companionId}.`
              : permissions
                  .map(
                    (p) =>
                      `${p.requestId}  turn=${p.turnId}  risk=${p.risk?.riskTier ?? "normal"}  ${p.action}${p.detail ? ` — ${p.detail}` : ""}`,
                  )
                  .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "permission answer",
    summary: "Approve or deny a pending native tool permission request (human operator only)",
    usage:
      "ramulus companion permission answer [--companion <companionId|slug>] [--turn <turnId>] --decision allow|allow_always|deny <requestId> [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "turn", type: "string", description: "Turn ID (auto-resolved from pending permissions if omitted)" },
      { name: "decision", type: "string", required: true, description: "allow | allow_always | deny" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.manage"],
    handler: async ({ parsed, args, env }) => {
      const requestId = flagStr(parsed, "request", "id") ?? args[0];
      const rawDecision = (flagStr(parsed, "decision") ?? "").replaceAll("-", "_");
      if (!requestId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus companion permission answer [--companion <id>] --decision allow|allow_always|deny <requestId>",
        });
      }
      if (rawDecision !== "allow" && rawDecision !== "allow_always" && rawDecision !== "deny") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--decision must be allow, allow_always, or deny (got "${rawDecision}")`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        let turnId = flagStr(parsed, "turn");
        if (!turnId) {
          const pending = await requireCompanionClient(target.client).permissions(companionId);
          const match = pending.find((item) => item.requestId === requestId);
          if (!match) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "permission_not_found",
              message: `Pending permission not found: ${requestId}`,
            });
          }
          turnId = match.turnId;
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.permission.answer",
            { companionId, turnId, requestId, decision: rawDecision },
            flagStr(parsed, "command-id"),
          ),
          "companion permission answer",
        );
        return {
          data: { companionId, turnId, requestId, decision: rawDecision, result: receipt.result },
          receipt,
          renderText: () => `Answered permission ${requestId} (${rawDecision})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "artifacts",
    summary: "List published artifacts for a Companion (optionally filtered by turn or message)",
    usage:
      "ramulus companion artifacts [--companion <companionId|slug>] [--turn <turnId>] [--message <messageId>] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "turn", type: "string", description: "Filter by turnId" },
      { name: "message", type: "string", description: "Filter by messageId" },
    ],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const turnId = flagStr(parsed, "turn");
      const messageId = flagStr(parsed, "message");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const artifacts = await requireCompanionClient(target.client).artifacts(companionId, {
          ...(turnId ? { turnId } : {}),
          ...(messageId ? { messageId } : {}),
        });
        return {
          data: { companionId, artifacts },
          renderText: () =>
            artifacts.length === 0
              ? `No artifacts for ${companionId}.`
              : artifacts.map((a) => `${a.artifactId}  ${a.name}  (${a.mime}, ${a.sizeBytes} B)`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── Custom Companion Avatar Pack Commands ──

  registry.register({
    family: "companion",
    subcommand: "avatar inspect",
    summary: "Inspect a Companion's current appearance, accessories, motion temperament, and custom avatar metadata",
    usage: "ramulus companion avatar inspect [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const config = await requireCompanionClient(target.client).get(companionId);
        return {
          data: { companionId, name: config.persona.name, appearance: config.appearance },
          renderText: () => {
            const a = config.appearance;
            const custom = a.customAvatar
              ? `custom:${a.customAvatar.kind} (${a.customAvatar.assetId}, slots: ${a.customAvatar.slots.join(", ")})`
              : a.customImage
                ? `legacy:${a.customImageKind ?? "still"}`
                : `builtin:${a.speciesId}/${a.colorwayId}`;
            return `${config.persona.name} (${companionId})  ${custom}  motion=${a.motionStyle ?? "poised"}`;
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "avatar import",
    summary:
      "Import and apply a custom Companion avatar from a .rmcompanion pack, directory (with or without manifest.json), or image",
    usage:
      "ramulus companion avatar import <path> [--companion <companionId|slug>] [--kind still|stickers|spritesheet|layered_svg] [--frame cutout|medallion|squircle] [--motion poised|floaty|bouncy|still] [--glow #rrggbb] [--label <name>] [--no-apply] [--json]",
    flags: [
      COMPANION_FLAG,
      { name: "kind", type: "string", description: "Avatar kind override (still|stickers|spritesheet|layered_svg)" },
      { name: "frame", type: "string", description: "Frame mode (cutout|medallion|squircle)" },
      { name: "motion", type: "string", description: "Motion temperament (poised|floaty|bouncy|still)" },
      { name: "glow", type: "string", description: "Dominant stage glow hex (#rrggbb)" },
      { name: "label", type: "string", description: "Optional display label for the custom avatar" },
      { name: "no-apply", type: "boolean", description: "Upload asset pack without updating Companion configuration" },
      { name: "command-id", type: "string", description: "Idempotent command ID for companion.configure" },
    ],
    mutating: true,
    requiredCapabilities: ["companion.write"],
    handler: async ({ parsed, args, env }) => {
      const sourcePathRaw = args[0] ?? flagStr(parsed, "path", "dir", "pack", "file");
      if (!sourcePathRaw) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus companion avatar import <path-to-.rmcompanion-or-dir-or-image> [--companion <id>]",
        });
      }
      const sourcePath = resolve(sourcePathRaw);
      if (!existsSync(sourcePath)) {
        throw new CliError({
          exitCode: EXIT_NOT_FOUND,
          code: "not_found",
          message: `Avatar source not found: ${sourcePath}`,
        });
      }

      const kindFlag = flagStr(parsed, "kind");
      const frameFlag = flagStr(parsed, "frame");
      const motionFlag = flagStr(parsed, "motion");
      const glowFlag = flagStr(parsed, "glow");
      const labelFlag = flagStr(parsed, "label");
      const shouldApply = !flagBool(parsed, "no-apply");

      const parsedKind = kindFlag ? CompanionCustomAvatarKind.safeParse(kindFlag) : null;
      if (parsedKind && !parsedKind.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `Invalid --kind "${kindFlag}". Expected still, stickers, spritesheet, or layered_svg.`,
        });
      }
      const parsedFrame = frameFlag ? CompanionAvatarFrameMode.safeParse(frameFlag) : null;
      if (parsedFrame && !parsedFrame.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `Invalid --frame "${frameFlag}". Expected cutout, medallion, or squircle.`,
        });
      }
      const parsedMotion = motionFlag ? CompanionAvatarMotionStyle.safeParse(motionFlag) : null;
      if (parsedMotion && !parsedMotion.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `Invalid --motion "${motionFlag}". Expected poised, floaty, bouncy, or still.`,
        });
      }

      const st = statSync(sourcePath);
      let uploadPayload: CompanionAvatarUploadPayload | null = null;
      let directParametricPatch: Record<string, unknown> | null = null;

      if (st.isDirectory()) {
        const manifestFile = join(sourcePath, "manifest.json");
        if (existsSync(manifestFile)) {
          let rawJson: unknown;
          try {
            rawJson = JSON.parse(readFileSync(manifestFile, "utf8"));
          } catch {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_manifest",
              message: `Invalid JSON in ${manifestFile}`,
            });
          }
          const manifestParsed = CompanionAvatarPackManifest.safeParse(rawJson);
          if (!manifestParsed.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_manifest",
              message: `Invalid manifest.json: ${manifestParsed.error.issues.map((i) => i.message).join("; ")}`,
            });
          }
          const m = manifestParsed.data;
          if (m.kind === "parametric") {
            if (!m.parametric) {
              throw new CliError({
                exitCode: EXIT_USAGE,
                code: "invalid_manifest",
                message: 'Parametric manifest is missing the "parametric" object',
              });
            }
            directParametricPatch = {
              ...m.parametric,
              customAvatar: null,
              customImage: null,
              customImageKind: null,
            };
          } else {
            const files: Record<string, { data: Uint8Array; mime?: string; name?: string }> = {};
            for (const [slot, relPath] of Object.entries(m.files)) {
              const abs = resolve(sourcePath, relPath);
              if (!abs.startsWith(`${sourcePath}/`) && abs !== sourcePath) {
                throw new CliError({
                  exitCode: EXIT_USAGE,
                  code: "invalid_path",
                  message: `Manifest file "${relPath}" escapes source directory`,
                });
              }
              if (!existsSync(abs)) {
                throw new CliError({
                  exitCode: EXIT_NOT_FOUND,
                  code: "not_found",
                  message: `Asset file "${relPath}" referenced by slot "${slot}" not found`,
                });
              }
              files[slot] = {
                data: new Uint8Array(readFileSync(abs)),
                mime: inferMimeFromPath(abs),
                name: basename(abs),
              };
            }
            const effectiveLabel = labelFlag ?? m.label;
            uploadPayload = {
              kind: parsedKind?.success ? parsedKind.data : m.kind,
              ...(effectiveLabel ? { label: effectiveLabel } : {}),
              frameMode: parsedFrame?.success ? parsedFrame.data : m.frameMode,
              crop: m.crop,
              motionStyle: parsedMotion?.success ? parsedMotion.data : m.motionStyle,
              dominantGlow: glowFlag ?? m.dominantGlow,
              showEffects: m.showEffects,
              allowAccessories: m.allowAccessories,
              ...(m.spriteSheet ? { spriteSheet: m.spriteSheet } : {}),
              ...(m.pivots ? { pivots: m.pivots } : {}),
              ...(m.patLines ? { patLines: m.patLines } : {}),
              files,
            };
          }
        } else {
          // Auto-discover `<slot>.(png|webp|gif|jpg|jpeg|svg)` files in directory
          const imgExts = new Set([".png", ".webp", ".gif", ".jpg", ".jpeg", ".svg"]);
          const files: Record<string, { data: Uint8Array; mime?: string; name?: string }> = {};
          for (const entry of readdirSync(sourcePath)) {
            const ext = extname(entry).toLowerCase();
            if (!imgExts.has(ext)) continue;
            const slot = entry.slice(0, -ext.length).toLowerCase();
            const full = join(sourcePath, entry);
            if (!statSync(full).isFile()) continue;
            files[slot] = {
              data: new Uint8Array(readFileSync(full)),
              mime: inferMimeFromPath(full),
              name: entry,
            };
          }
          const keys = Object.keys(files).filter((k) => k !== "thumb");
          if (keys.length === 0) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "empty_directory",
              message: `No image files found in ${sourcePath}`,
            });
          }
          const inferredKind: CompanionCustomAvatarKind = parsedKind?.success
            ? parsedKind.data
            : keys.includes("body") || keys.includes("head")
              ? "layered_svg"
              : keys.includes("sheet")
                ? "spritesheet"
                : keys.length > 1
                  ? "stickers"
                  : "still";
          uploadPayload = {
            kind: inferredKind,
            ...(labelFlag ? { label: labelFlag } : { label: basename(sourcePath) }),
            ...(parsedFrame?.success ? { frameMode: parsedFrame.data } : {}),
            ...(parsedMotion?.success ? { motionStyle: parsedMotion.data } : {}),
            ...(glowFlag ? { dominantGlow: glowFlag } : {}),
            files,
          };
        }
      } else {
        const ext = extname(sourcePath).toLowerCase();
        const bytes = new Uint8Array(readFileSync(sourcePath));
        if (ext === ".rmcompanion" || ext === ".zip") {
          uploadPayload = { pack: bytes, name: basename(sourcePath) };
        } else {
          const kind: CompanionCustomAvatarKind = parsedKind?.success ? parsedKind.data : "still";
          const slot = kind === "spritesheet" ? "sheet" : "idle";
          uploadPayload = {
            kind,
            ...(labelFlag ? { label: labelFlag } : { label: basename(sourcePath, ext) }),
            ...(parsedFrame?.success ? { frameMode: parsedFrame.data } : {}),
            ...(parsedMotion?.success ? { motionStyle: parsedMotion.data } : {}),
            ...(glowFlag ? { dominantGlow: glowFlag } : {}),
            files: {
              [slot]: { data: bytes, mime: inferMimeFromPath(sourcePath), name: basename(sourcePath) },
            },
          };
        }
      }

      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const companionClient = requireCompanionClient(target.client);
        let appearancePatch: Record<string, unknown>;
        let importedSummary: unknown;

        if (directParametricPatch) {
          appearancePatch = directParametricPatch;
          importedSummary = { kind: "parametric", parametric: directParametricPatch };
        } else {
          if (!companionClient.uploadAvatar || !uploadPayload) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "companion_avatar_unavailable",
              message: "Connected Host client does not support Companion avatar uploads.",
            });
          }
          const imported = await companionClient.uploadAvatar(companionId, uploadPayload);
          importedSummary = imported;
          if (imported.kind === "parametric") {
            appearancePatch = {
              ...imported.parametric,
              customAvatar: null,
              customImage: null,
              customImageKind: null,
            };
          } else {
            appearancePatch = {
              customAvatar: imported.customAvatar,
              customImage: null,
              customImageKind: null,
              ...(imported.customAvatar.motionStyle ? { motionStyle: imported.customAvatar.motionStyle } : {}),
            };
          }
        }

        let receipt: ReturnType<typeof assertReceiptAccepted> | undefined;
        if (shouldApply) {
          receipt = assertReceiptAccepted(
            await target.client.command(
              "companion.configure",
              { companionId, patch: { configured: true, appearance: appearancePatch } },
              flagStr(parsed, "command-id"),
            ),
            "companion avatar import",
          );
        }

        return {
          data: { companionId, applied: shouldApply, imported: importedSummary },
          ...(receipt ? { receipt } : {}),
          renderText: () =>
            shouldApply
              ? `Imported and applied custom avatar to ${companionId}.`
              : `Uploaded custom avatar asset for ${companionId} (--no-apply).`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "avatar export",
    summary: "Export a Companion's current appearance or custom avatar as a self-contained .rmcompanion pack",
    usage: "ramulus companion avatar export <output.rmcompanion> [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const companionClient = requireCompanionClient(target.client);
        if (!companionClient.exportAvatar) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "companion_avatar_unavailable",
            message: "Connected Host client does not support Companion avatar export.",
          });
        }
        const { blob, filename } = await companionClient.exportAvatar(companionId);
        const outPath = resolve(args[0] ?? filename);
        mkdirSync(dirname(outPath), { recursive: true });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        writeFileSync(outPath, bytes);
        return {
          data: { companionId, path: outPath, sizeBytes: bytes.byteLength },
          renderText: () => `Exported ${outPath} (${bytes.byteLength} B)`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "companion",
    subcommand: "avatar clear",
    summary: "Clear a Companion's custom uploaded avatar and restore its built-in layered species appearance",
    usage: "ramulus companion avatar clear [--companion <companionId|slug>] [--json]",
    flags: [COMPANION_FLAG, { name: "command-id", type: "string", description: "Idempotent command ID" }],
    mutating: true,
    requiredCapabilities: ["companion.write"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const companionId = await resolveCompanionId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "companion.configure",
            {
              companionId,
              patch: {
                appearance: {
                  customAvatar: null,
                  customImage: null,
                  customImageKind: null,
                },
              },
            },
            flagStr(parsed, "command-id"),
          ),
          "companion avatar clear",
        );
        return {
          data: { companionId, cleared: true },
          receipt,
          renderText: () => `Restored built-in appearance for ${companionId}.`,
        };
      } finally {
        target.close();
      }
    },
  });
}
