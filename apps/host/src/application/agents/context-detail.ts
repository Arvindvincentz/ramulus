// On-demand L1 + L2 Agent context attribution & telemetry builder (`GET /api/agents/:id/context-detail`).
// Grounded strictly in real persisted Host records (LibraryAdoption, EffectiveLibraryPreview,
// cached McpHealthService reports, SQLite turn_usage, and observed conversation items).
import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { redact } from "@ramulus/agents";
import {
  type Agent,
  type AgentCapabilities,
  type AgentContextDetail,
  type AgentContextView,
  type ContextCarriedEvent,
  type ContextConsumerItem,
  type ContextHookSummary,
  type ContextInstructionSource,
  type ContextMcpSummary,
  type ContextTurnPoint,
  estimateTokens,
  type Item,
  type LibraryAdoption,
  libraryProfileExecutor,
  type McpHealthReport,
  resolveLibraryTarget,
  sameLibraryHook,
} from "@ramulus/core";
import { type LibraryCatalogService, resolveEntryResource } from "../library/catalog.ts";
import type { CommandStore } from "../ports.ts";
import type { Executors } from "./executors.ts";
import { libraryAccountSnapshot } from "./library-account.ts";

const MAX_MENTION_STAT_BYTES = 2 * 1024 * 1024;
const IMAGE_ATTACHMENT_TOKEN_ESTIMATE = 1000;
const MIN_PROSE_CONSUMER_TOKENS = 120;
const MAX_TOP_CONSUMERS = 6;
const MAX_PREVIEW_CHARS = 1000;
const MAX_MCP_TOOL_NAMES = 24;

function buildSafePreview(
  raw: string | null | undefined,
  maxChars = MAX_PREVIEW_CHARS,
): {
  preview: string | null;
  previewTruncated: boolean;
} {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { preview: null, previewTruncated: false };
  const safe = redact(trimmed);
  if (safe.length <= maxChars) return { preview: safe, previewTruncated: false };
  return { preview: `${safe.slice(0, maxChars).trimEnd()}…`, previewTruncated: true };
}

function extractSuiteMarkdown(adoption: LibraryAdoption | null): string {
  if (!adoption?.suite) return "";
  const inst = adoption.instructions ?? "";
  const marker = `## Active Suite: ${adoption.suite.name}`;
  const start = inst.indexOf(marker);
  if (start !== -1) {
    const rest = inst.slice(start);
    const nextIdx = rest.indexOf("\n\n## Active Role Profile:");
    const specIdx = rest.indexOf("\n\nActive Spec Source:");
    let end = rest.length;
    if (nextIdx !== -1 && nextIdx < end) end = nextIdx;
    if (specIdx !== -1 && specIdx < end) end = specIdx;
    return rest.slice(0, end).trim();
  }
  return `Mode: ${adoption.suite.orchestration.mode}`;
}

function isCompactionNote(item: Item): boolean {
  if (item.kind !== "note") return false;
  const trimmed = item.text.trimStart();
  return trimmed.toLowerCase().startsWith("context compacted") || trimmed.startsWith("上下文已压缩");
}

function mapMcpHealth(report: McpHealthReport | undefined): ContextMcpSummary["health"] {
  if (!report) return "unknown";
  if (report.status === "ok") return "ok";
  if (report.status === "needs_auth") return "auth";
  if (report.status === "error" || report.status === "timeout") return "error";
  return "unknown";
}

function estimateWorkspaceFileTokens(workspacePath: string | null, relPath: string): number {
  if (!workspacePath) return estimateTokens(relPath);
  const root = resolve(workspacePath);
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) return estimateTokens(relPath);
  try {
    const st = statSync(target);
    if (!st.isFile() || st.size <= 0) return estimateTokens(relPath);
    const bounded = Math.min(st.size, MAX_MENTION_STAT_BYTES);
    // Conservative byte-to-token approximation (~3.6 bytes/token across code & CJK).
    return Math.max(1, Math.round(bounded / 3.6));
  } catch {
    return estimateTokens(relPath);
  }
}

function compactTextLabel(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function stringifyToolInput(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}

function extractTrailingExtraInstructions(adoption: LibraryAdoption | null): string {
  if (!adoption?.instructions) return "";
  const inst = adoption.instructions.trim();
  const specIdx = inst.indexOf("Active Spec Source:");
  if (specIdx !== -1) {
    return inst.slice(specIdx).trim();
  }
  return "";
}

export function resolveInstructionDelivery(
  executor: string,
  capabilities?: Pick<AgentCapabilities, "skillInjectionMode"> | null,
): NonNullable<AgentContextDetail["instructionDelivery"]> {
  switch (capabilities?.skillInjectionMode) {
    case "builtin":
      return "builtin_system_prompt";
    case "native-root":
    case "native-flag":
      return "native_system_append";
    case "native-config":
    case "isolated-home":
      return "native_config";
    case "acp-meta":
      return "acp_meta";
    case "prompt-fallback":
    case "env-only":
      return "prompt_fallback";
  }
  if (executor === "claude" || executor === "codex" || executor === "pi") return "native_system_append";
  if (executor === "opencode" || executor === "gemini") return "native_config";
  if (executor === "agy" || executor === "grok") return "acp_meta";
  return "prompt_fallback";
}

function extractFrozenLibraryInstructions(adoption: LibraryAdoption | null): string {
  if (!adoption?.instructions) return "";
  let text = adoption.instructions.trim();
  const l0 = adoption.l0Bootstrap?.trim();
  if (l0 && text.startsWith(l0)) {
    text = text.slice(l0.length).trim();
  }
  const trailingMarkers = ["## Active Suite:", "## Active Role Profile:", "Active Spec Source:"];
  let cutAt = text.length;
  for (const marker of trailingMarkers) {
    const idx = text.indexOf(marker);
    if (idx !== -1 && idx < cutAt) cutAt = idx;
  }
  return text.slice(0, cutAt).trim();
}

export interface BuildAgentContextDetailDeps {
  repo: CommandStore;
  libraryCatalog: LibraryCatalogService;
  executors?: Pick<Executors, "info" | "adapter"> | undefined;
  capabilities?: Pick<AgentCapabilities, "skillInjectionMode"> | null | undefined;
  mcpHealth?: { getAllHealth(): McpHealthReport[] } | undefined;
  now?: (() => number) | undefined;
}

export function buildAgentContextDetail(
  deps: BuildAgentContextDetailDeps,
  agent: Agent,
  base: AgentContextView,
): AgentContextDetail {
  const { repo, libraryCatalog } = deps;
  const now = deps.now ?? Date.now;
  const ws = repo.workspace(agent.workspaceId);
  const wsPath = ws && !ws.unavailable ? ws.path : null;
  const { adoption: adoptionRaw, profileId } = libraryAccountSnapshot(repo, agent);
  const address = profileId ? libraryProfileExecutor(agent.executor, profileId) : agent.executor;
  const settings = repo.librarySettings();
  const effective = libraryCatalog.previewEffective(agent.workspaceId, address);

  const normalizedSnapshotInst = extractFrozenLibraryInstructions(adoptionRaw);
  const normalizedEffectiveInst = effective.instructions.trim();
  const snapshotDrifted = Boolean(
    adoptionRaw?.promptContextRefreshPending || (adoptionRaw && normalizedSnapshotInst !== normalizedEffectiveInst),
  );

  // 1. L2 Startup instructions & rules stack in precedence order
  const instructionSources: ContextInstructionSource[] = [];
  const isBuiltInExecutor = false;
  const dedupInstNames = new Set(
    effective.deduplicatedByNativeSync.filter((d) => d.kind === "instruction").map((d) => d.name),
  );

  if (adoptionRaw?.l0Bootstrap?.trim()) {
    const text = adoptionRaw.l0Bootstrap;
    const scenario = adoptionRaw.guidanceScenario ?? "default";
    const { preview, previewTruncated } = buildSafePreview(text);
    instructionSources.push({
      kind: "l0_guidance",
      label: "Ramulus L0",
      relPath: null,
      tokens: estimateTokens(text),
      bytes: Buffer.byteLength(text, "utf8"),
      meta: scenario,
      ...(preview ? { preview } : {}),
      ...(previewTruncated ? { previewTruncated: true } : {}),
    });
  }

  let effectiveLibTokensTotal = 0;
  for (const block of effective.instructionBlocks) {
    const { preview, previewTruncated } = buildSafePreview(block.text);
    if (block.source === "global_native_file") {
      instructionSources.push({
        kind: "global_native_file",
        label: block.label,
        relPath: null,
        tokens: block.tokens,
        bytes: block.bytes,
        ...(preview ? { preview } : {}),
        ...(previewTruncated ? { previewTruncated: true } : {}),
      });
    } else if (block.source === "native_file") {
      instructionSources.push({
        kind: "workspace_file",
        label: block.label,
        relPath: block.label,
        tokens: block.tokens,
        bytes: block.bytes,
        ...(preview ? { preview } : {}),
        ...(previewTruncated ? { previewTruncated: true } : {}),
      });
    } else {
      effectiveLibTokensTotal += block.tokens;
      const blockDrifted = Boolean(adoptionRaw && !normalizedSnapshotInst.includes(block.text.trim()));
      instructionSources.push({
        kind: block.source === "global" ? "library_global" : "library_workspace",
        label: block.label,
        relPath: null,
        tokens: block.tokens,
        bytes: block.bytes,
        ...(dedupInstNames.has(block.label) ? { deduplicated: true } : {}),
        ...(blockDrifted ? { drifted: true } : {}),
        ...(preview ? { preview } : {}),
        ...(previewTruncated ? { previewTruncated: true } : {}),
      });
    }
  }

  // If the frozen snapshot had Library instructions that were later deleted from the live workspace, surface a snapshot row.
  if (adoptionRaw && normalizedSnapshotInst && effectiveLibTokensTotal === 0) {
    const { preview, previewTruncated } = buildSafePreview(normalizedSnapshotInst);
    instructionSources.push({
      kind: "library_workspace",
      label: "Frozen snapshot rules",
      relPath: null,
      tokens: estimateTokens(normalizedSnapshotInst),
      bytes: Buffer.byteLength(normalizedSnapshotInst, "utf8"),
      drifted: true,
      ...(preview ? { preview } : {}),
      ...(previewTruncated ? { previewTruncated: true } : {}),
    });
  }

  if (adoptionRaw?.suite) {
    const suiteMd = extractSuiteMarkdown(adoptionRaw);
    const suiteText = suiteMd || JSON.stringify(adoptionRaw.suite.orchestration);
    const { preview, previewTruncated } = buildSafePreview(suiteText);
    instructionSources.push({
      kind: "suite",
      label: adoptionRaw.suite.name,
      relPath: null,
      tokens: estimateTokens(suiteText),
      bytes: Buffer.byteLength(suiteText, "utf8"),
      meta: adoptionRaw.suite.orchestration.mode,
      ...(preview ? { preview } : {}),
      ...(previewTruncated ? { previewTruncated: true } : {}),
    });
  }

  if (adoptionRaw?.profile) {
    const profText = adoptionRaw.profile.text ?? "";
    const { preview, previewTruncated } = buildSafePreview(profText);
    instructionSources.push({
      kind: "profile",
      label: `${adoptionRaw.profile.name}@${adoptionRaw.profile.version}`,
      relPath: null,
      tokens: estimateTokens(profText),
      bytes: Buffer.byteLength(profText, "utf8"),
      ...(preview ? { preview } : {}),
      ...(previewTruncated ? { previewTruncated: true } : {}),
    });
  }

  const trailingExtra = extractTrailingExtraInstructions(adoptionRaw);
  if (trailingExtra) {
    const { preview, previewTruncated } = buildSafePreview(trailingExtra);
    instructionSources.push({
      kind: "extra_instructions",
      label: "Session context",
      relPath: null,
      tokens: estimateTokens(trailingExtra),
      bytes: Buffer.byteLength(trailingExtra, "utf8"),
      ...(preview ? { preview } : {}),
      ...(previewTruncated ? { previewTruncated: true } : {}),
    });
  }

  // 2. L2 Capabilities & tools surface
  const adoptedSkills = adoptionRaw?.skills ?? [];
  const effectiveSkillByName = new Map(effective.skills.map((s) => [s.name, s]));
  const customSkills = adoptedSkills
    .filter((sk) => sk.source !== "builtin")
    .map((sk) => ({
      name: sk.name,
      source: (sk.source ?? "library") as "builtin" | "bundled" | "library" | "workspace",
      version: sk.version ?? "1.0.0",
      routed: effectiveSkillByName.get(sk.name)?.routed ?? settings.skillRouter.enabled,
      referenceCount: Object.keys(sk.references ?? {}).length,
      ...(sk.description ? { description: compactTextLabel(sk.description, 220) } : {}),
    }));
  const builtinSkillEntries = adoptedSkills.filter((sk) => sk.source === "builtin");
  const builtinSkillNames = builtinSkillEntries.map((sk) => sk.name);
  const builtinSkillDetails = builtinSkillEntries.map((sk) => ({
    name: sk.name,
    description: compactTextLabel(sk.description || "", 220),
    referenceCount: Object.keys(sk.references ?? {}).length,
  }));

  const healthByName = new Map((deps.mcpHealth?.getAllHealth() ?? []).map((h) => [h.name, h]));
  const effectiveServerByName = new Map(effective.servers.map((s) => [s.name, s]));
  const mcpServers: ContextMcpSummary[] = (adoptionRaw?.servers ?? []).map(({ name, server }) => {
    const displayName = name.startsWith("ramulus-") ? name.slice("ramulus-".length) : name;
    const healthReport = healthByName.get(displayName) ?? healthByName.get(name);
    const eff = effectiveServerByName.get(displayName) ?? effectiveServerByName.get(name);
    const routed = eff ? eff.routed : settings.mcpRouter.enabled && (server.routerPolicy ?? "shared") !== "direct";
    const disabledSet = new Set(server.disabledTools ?? []);
    const disabledCount = disabledSet.size;
    const activeTools =
      healthReport && healthReport.status === "ok"
        ? healthReport.tools.filter((tl) => !disabledSet.has(tl.name)).map((tl) => tl.name)
        : null;
    return {
      name: displayName,
      transport: server.transport,
      routed,
      health: mapMcpHealth(healthReport),
      toolCount: activeTools !== null ? activeTools.length : null,
      disabledToolCount: disabledCount,
      ...(activeTools && activeTools.length > 0 ? { toolNames: activeTools.slice(0, MAX_MCP_TOOL_NAMES) } : {}),
    };
  });

  const hooks: ContextHookSummary[] = (adoptionRaw?.hooks ?? []).map(({ id, hook }) => {
    const entry = repo.libraryEntry(id);
    let approved = false;
    if (entry) {
      let target = resolveLibraryTarget(entry, agent.workspaceId, agent.executor);
      if (!target.enabled && profileId) target = resolveLibraryTarget(entry, agent.workspaceId, address);
      if (target.enabled) {
        const { resource } = resolveEntryResource(repo, entry, target);
        approved = resource.kind === "hook" && sameLibraryHook(hook, resource);
      }
    }
    const { preview: commandPreview } = buildSafePreview(hook.command, 160);
    return {
      id,
      name: hook.name,
      event: hook.event,
      matcher: hook.matcher ?? null,
      approved,
      ...(hook.description ? { description: hook.description } : {}),
      ...(commandPreview ? { commandPreview } : {}),
      ...(hook.timeout ? { timeout: hook.timeout } : {}),
    };
  });

  // 3. Conversation turns, compaction boundaries, carried context & top consumers
  const turns = repo.turns(agent.id);
  const items = repo.items(agent.id);
  const turnById = new Map(turns.map((t) => [t.id, t]));
  const usageRows = repo.turnUsageForAgent?.(agent.id) ?? [];
  const usageByTurnId = new Map(usageRows.map((u) => [u.turnId, u]));

  let compactionCount = 0;
  let lastCompactionTurnIndex = -1;
  let lastCompactionOrder = -1;
  const compactedTurnIds = new Set<string>();
  const carriedEvents: ContextCarriedEvent[] = [];
  const switchedTurnExecutor = new Map<string, string>();

  for (const item of items) {
    const turn = turnById.get(item.turnId);
    const turnIdx = turn?.index ?? 0;
    if (isCompactionNote(item)) {
      compactionCount += 1;
      compactedTurnIds.add(item.turnId);
      if (
        turnIdx > lastCompactionTurnIndex ||
        (turnIdx === lastCompactionTurnIndex && item.order > lastCompactionOrder)
      ) {
        lastCompactionTurnIndex = turnIdx;
        lastCompactionOrder = item.order;
      }
    }
    if (item.kind === "carried_context") {
      const est = item.bundle.estimatedTokens ?? estimateTokens(item.bundle.markdown);
      carriedEvents.push({
        itemId: item.id,
        turnIndex: turnIdx,
        kind: item.switchMeta ? "executor_switch" : "fork_carry",
        status: item.deliveryStatus,
        fromExecutor: item.switchMeta?.fromExecutor ?? item.bundle.sourceExecutor ?? null,
        toExecutor: item.switchMeta?.toExecutor ?? agent.executor,
        sourceAgentId: item.bundle.sourceAgentId ?? null,
        sourceTitle: item.bundle.sourceTitle ?? null,
        preset: item.bundle.preset ?? null,
        estimatedTokens: est,
      });
      if (item.switchMeta?.toExecutor) {
        switchedTurnExecutor.set(item.injectedTurnId ?? item.turnId, item.switchMeta.toExecutor);
      }
    }
  }

  // Build per-turn sparkline timeline
  const timeline: ContextTurnPoint[] = [];
  let sumCostUsd = 0;
  let hasCost = false;
  let prevExec: string | null = null;

  for (const turn of turns) {
    const row = usageByTurnId.get(turn.id);
    const fallback = turn.usage ?? null;
    const inputTokens = row ? row.inputTokens : (fallback?.inputTokens ?? 0);
    const outputTokens = row ? row.outputTokens : (fallback?.outputTokens ?? 0);
    const cacheReadTokens = row ? row.cacheReadTokens : (fallback?.cacheReadTokens ?? 0);
    const contextWindow = row ? row.contextWindow : (fallback?.contextWindow ?? null);
    const costUsd = row ? row.costUsd : (fallback?.costUsd ?? null);
    if (costUsd !== null && costUsd > 0) {
      sumCostUsd += costUsd;
      hasCost = true;
    }
    const turnExec = turn.executor ?? null;
    const switchedTo =
      switchedTurnExecutor.get(turn.id) ?? (prevExec && turnExec && turnExec !== prevExec ? turnExec : null);
    if (turnExec) prevExec = turnExec;

    if (row || fallback || compactedTurnIds.has(turn.id) || switchedTo) {
      timeline.push({
        turnId: turn.id,
        turnIndex: turn.index,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        contextWindow,
        costUsd,
        ...(compactedTurnIds.has(turn.id) ? { compacted: true } : {}),
        ...(switchedTo ? { switchedExecutor: switchedTo } : {}),
        recordedAt: row?.recordedAt ?? turn.endedAt ?? turn.startedAt,
      });
    }
  }

  // Sum observable active-window buckets (post-last-compaction) and gather top consumers
  let carriedContextTokens = 0;
  let conversationTokens = 0;
  let toolOutputsTokens = 0;
  const consumers: ContextConsumerItem[] = [];

  for (const item of items) {
    const turn = turnById.get(item.turnId);
    const turnIdx = turn?.index ?? 0;
    const inActiveWindow =
      turnIdx > lastCompactionTurnIndex || (turnIdx === lastCompactionTurnIndex && item.order > lastCompactionOrder);

    if (item.kind === "carried_context") {
      if (item.deliveryStatus === "injected") {
        const est = item.bundle.estimatedTokens ?? estimateTokens(item.bundle.markdown);
        if (inActiveWindow) carriedContextTokens += est;
        if (est > 0) {
          consumers.push({
            kind: "carried_context",
            turnIndex: turnIdx,
            itemId: item.id,
            label: item.switchMeta
              ? `${item.switchMeta.fromExecutor} → ${item.switchMeta.toExecutor}`
              : item.bundle.sourceTitle || "Carried context",
            detail: item.bundle.preset ?? null,
            estimatedTokens: est,
          });
        }
      }
      continue;
    }

    if (item.kind === "user_message") {
      const textToks = estimateTokens(item.text);
      if (inActiveWindow) conversationTokens += textToks;
      if (textToks >= MIN_PROSE_CONSUMER_TOKENS) {
        consumers.push({
          kind: "user_message",
          turnIndex: turnIdx,
          itemId: item.id,
          label: compactTextLabel(item.text),
          estimatedTokens: textToks,
        });
      }
      for (const m of item.mentions) {
        if (m.kind === "file" && m.ref) {
          const fileToks = estimateWorkspaceFileTokens(wsPath, m.ref);
          if (inActiveWindow) conversationTokens += fileToks;
          consumers.push({
            kind: "file_mention",
            turnIndex: turnIdx,
            itemId: item.id,
            label: m.label || m.ref,
            relPath: m.ref,
            estimatedTokens: fileToks,
          });
        }
      }
      for (const att of item.attachments ?? []) {
        const attToks = att.mime.startsWith("image/")
          ? IMAGE_ATTACHMENT_TOKEN_ESTIMATE
          : Math.max(120, Math.round(Math.min(att.size, 256 * 1024) / 4));
        if (inActiveWindow) conversationTokens += attToks;
        consumers.push({
          kind: "attachment",
          turnIndex: turnIdx,
          itemId: item.id,
          label: att.name,
          detail: att.mime,
          estimatedTokens: attToks,
        });
      }
      continue;
    }

    if (item.kind === "agent_message" || item.kind === "reasoning") {
      const toks = estimateTokens(item.text);
      if (inActiveWindow) conversationTokens += toks;
      if (item.kind === "agent_message" && toks >= MIN_PROSE_CONSUMER_TOKENS * 2) {
        consumers.push({
          kind: "assistant_message",
          turnIndex: turnIdx,
          itemId: item.id,
          label: compactTextLabel(item.text),
          estimatedTokens: toks,
        });
      }
      continue;
    }

    if (item.kind === "tool_call") {
      const inputStr = stringifyToolInput(item.input);
      const outToks = estimateTokens(item.output);
      const inToks = estimateTokens(inputStr);
      const diffToks = item.diffs.reduce(
        (acc, d) =>
          acc + (d.patch ? estimateTokens(d.patch) : estimateTokens(d.oldText ?? "") + estimateTokens(d.newText)),
        0,
      );
      const totalToolToks = outToks + inToks + diffToks;
      if (inActiveWindow) toolOutputsTokens += totalToolToks;
      if (totalToolToks >= 80 || item.outputTruncated) {
        consumers.push({
          kind: "tool_output",
          turnIndex: turnIdx,
          itemId: item.id,
          label: compactTextLabel(item.title || item.toolKind),
          detail: item.toolKind,
          estimatedTokens: totalToolToks,
          ...(item.outputTruncated && item.outputTotalBytes ? { spilledBytes: item.outputTotalBytes } : {}),
        });
      }
    }
  }

  consumers.sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  const topConsumers = consumers.slice(0, MAX_TOP_CONSUMERS);

  // 4. Honest L1 window accounting
  const richCtx = agent.lastContextUsage ?? null;
  const legacyUsage = agent.usage ?? null;
  const latestPoint = timeline.at(-1) ?? null;

  const inputTokens = richCtx?.inputTokens ?? legacyUsage?.inputTokens ?? latestPoint?.inputTokens ?? 0;
  const outputTokens = richCtx?.outputTokens ?? legacyUsage?.outputTokens ?? latestPoint?.outputTokens ?? 0;
  const rawWindowUsed =
    (richCtx && typeof richCtx.contextTokens === "number" && richCtx.contextTokens > 0
      ? richCtx.contextTokens
      : null) ?? (inputTokens + outputTokens > 0 ? inputTokens + outputTokens : 0);
  const contextWindow = richCtx?.contextWindow ?? legacyUsage?.contextWindow ?? latestPoint?.contextWindow ?? null;

  const cacheReadTokens =
    richCtx?.cacheReadTokens && richCtx.cacheReadTokens > 0
      ? richCtx.cacheReadTokens
      : !richCtx?.compaction && latestPoint && latestPoint.cacheReadTokens > 0
        ? latestPoint.cacheReadTokens
        : null;
  const cacheHitRatio = cacheReadTokens !== null && inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : null;
  const totalCostUsd = hasCost ? sumCostUsd : richCtx?.costUsd && richCtx.costUsd > 0 ? richCtx.costUsd : null;

  // Count prompt-text instruction sources (tool JSON schemas live in the API tools parameter / runtime overhead segment).
  const instructionsTokens = instructionSources
    .filter((s) => !s.deduplicated && s.kind !== "tool_schemas")
    .reduce((acc, s) => acc + s.tokens, 0);
  const observableTotal = instructionsTokens + carriedContextTokens + conversationTokens + toolOutputsTokens;
  const externalRuntimeTokens = rawWindowUsed > observableTotal ? rawWindowUsed - observableTotal : 0;

  const capabilities =
    deps.capabilities ??
    deps.executors?.info(agent.executor)?.capabilities ??
    deps.executors?.adapter(agent.executor)?.capabilities() ??
    null;

  return {
    base,
    capturedAt: now(),
    isBuiltInExecutor,
    instructionDelivery: resolveInstructionDelivery(agent.executor, capabilities),
    snapshotAdoptedAt: adoptionRaw?.adoptedAt ?? agent.createdAt,
    snapshotDrifted,
    accounting: {
      windowUsed: rawWindowUsed,
      contextWindow,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheHitRatio,
      totalCostUsd,
      turnCount: turns.length,
      compactionCount,
      segments: {
        instructionsTokens,
        carriedContextTokens,
        conversationTokens,
        toolOutputsTokens,
        externalRuntimeTokens,
      },
    },
    instructionSources,
    capabilities: {
      customSkills,
      builtinSkillsCount: builtinSkillNames.length,
      builtinSkillNames,
      builtinSkillDetails,
      builtinRouterEnabled: builtinSkillNames.length > 0,
      mcpServers,
      mcpRouterEnabled: settings.mcpRouter.enabled,
      hooks,
    },
    timeline,
    topConsumers,
    carriedEvents,
  };
}
