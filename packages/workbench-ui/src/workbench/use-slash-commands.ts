// Local-first SWR hook for per-(workspace, executor, agent) slash commands.
// Renders capability-gated Host actions, linked UI controls, and adopted Library skills in 0ms,
// while seamlessly hydrating and live-updating native Agent commands over HTTP + SSE.
import {
  adoptLibrary,
  type ExecutorInfo,
  type LibraryEntry,
  nativeGoalCommand,
  type SlashCommand,
  type SlashCommandCatalog,
  unscopeIdentifier,
} from "@ramulus/core";
import { useCallback, useMemo } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { useHostResource } from "../model/use-host-resource.ts";

export function buildLocalFallbackCommands(
  workspaceId: string,
  executorId: string | undefined,
  exec: ExecutorInfo | undefined,
  library: readonly LibraryEntry[],
  t: T,
): SlashCommand[] {
  const out: SlashCommand[] = [];
  if (exec) {
    const caps = exec.capabilities;
    if (caps.compact) {
      out.push({
        id: "host:compact",
        name: "compact",
        description: t("slash.compact.desc"),
        argumentHint: t("slash.compact.hint"),
        source: "ramulus_action",
        execution: "host_action",
        scope: "session",
        hostAction: "compact",
        behavior: "arm_command",
        requiresConversation: true,
        availableWhileRunning: true,
      });
    }
    if (caps.goals) out.push(nativeGoalCommand(t("goal.command"), t("goal.hint")));
    if (caps.review) {
      out.push({
        id: "host:review",
        name: "review",
        description: t("slash.review.desc"),
        argumentHint: t("slash.review.hint"),
        source: "ramulus_action",
        execution: "host_action",
        scope: "session",
        hostAction: "review",
        behavior: "arm_command",
        requiresConversation: true,
        availableWhileRunning: false,
      });
    }
    out.push({
      id: "host:fork",
      name: "fork",
      description: t("slash.fork.desc"),
      argumentHint: t("slash.fork.hint"),
      source: "ramulus_action",
      execution: "host_action",
      scope: "session",
      hostAction: "fork",
      behavior: "arm_command",
      requiresConversation: true,
      availableWhileRunning: true,
    });
    if (caps.resume) {
      out.push({
        id: "host:clear",
        name: "clear",
        aliases: ["reset", "new"],
        description: t("slash.clear.desc"),
        source: "ramulus_action",
        execution: "host_action",
        scope: "session",
        hostAction: "reset_session",
        behavior: "arm_command",
        requiresConversation: true,
        availableWhileRunning: false,
        confirmRequired: true,
      });
    }
    out.push({
      id: "host:rename",
      name: "rename",
      aliases: ["name"],
      description: t("slash.rename.desc"),
      argumentHint: t("slash.rename.hint"),
      source: "ramulus_action",
      execution: "host_action",
      scope: "session",
      hostAction: "rename",
      behavior: "arm_command",
      requiresConversation: true,
      availableWhileRunning: true,
    });
    out.push({
      id: "host:genui",
      name: "genui",
      aliases: ["visual", "chart"],
      description: t("slash.genui.desc"),
      argumentHint: t("slash.genui.hint"),
      source: "ramulus_action",
      execution: "prompt",
      scope: "session",
      behavior: "arm_command",
      requiresConversation: false,
      availableWhileRunning: true,
    });
    out.push({
      id: "ui:agent",
      name: "agent",
      aliases: ["switch", "executor"],
      description: t("slash.agent.desc"),
      argumentHint: t("slash.agent.hint"),
      source: "ui_control",
      execution: "ui_control",
      scope: "control",
      behavior: "arm_command",
      availableWhileRunning: true,
    });
    if (caps.modelCatalog && exec.readiness.models.length > 0) {
      out.push({
        id: "ui:model",
        name: "model",
        description: t("slash.model.desc"),
        argumentHint: t("slash.model.hint"),
        source: "ui_control",
        execution: "ui_control",
        scope: "control",
        uiControl: "model",
        behavior: "arm_command",
        availableWhileRunning: true,
      });
    }
    if (caps.modelEffortOptions || exec.readiness.models.some((m) => m.efforts.length > 1)) {
      out.push({
        id: "ui:effort",
        name: "effort",
        description: t("slash.effort.desc"),
        argumentHint: t("slash.effort.hint"),
        source: "ui_control",
        execution: "ui_control",
        scope: "control",
        uiControl: "effort",
        behavior: "arm_command",
        availableWhileRunning: true,
      });
    }
    if (caps.fastTier) {
      out.push({
        id: "ui:fast",
        name: "fast",
        description: t("slash.fast.desc"),
        argumentHint: "[on | off]",
        source: "ui_control",
        execution: "ui_control",
        scope: "control",
        uiControl: "fast",
        behavior: "arm_command",
        availableWhileRunning: true,
      });
    }
    if (caps.permissionModes.length > 0) {
      out.push({
        id: "ui:permissions",
        name: "permissions",
        aliases: ["perm"],
        description: t("slash.permissions.desc"),
        argumentHint: `[${caps.permissionModes.join(" | ")}]`,
        source: "ui_control",
        execution: "ui_control",
        scope: "control",
        uiControl: "permissions",
        behavior: "arm_command",
        availableWhileRunning: true,
      });
    }
    out.push({
      id: "ui:context",
      name: "context",
      aliases: ["ctx"],
      description: t("context.slashDesc"),
      source: "ui_control",
      execution: "ui_control",
      scope: "control",
      uiControl: "context",
      behavior: "arm_command",
      requiresConversation: true,
      availableWhileRunning: true,
    });
  }

  if (executorId) {
    const rawExecutor = unscopeIdentifier(executorId);
    const adoption = adoptLibrary(library, workspaceId, rawExecutor);
    const structured = rawExecutor === "codex" || rawExecutor === "ramulus" || rawExecutor === "pi";
    for (const sk of adoption.skills) {
      if (sk.userInvocable === false) continue;
      out.push({
        id: `library:skill:${sk.name}`,
        name: sk.name,
        ...(rawExecutor === "pi" ? { invokeText: `/skill:${sk.name}` } : {}),
        ...(sk.argumentHint ? { argumentHint: sk.argumentHint } : {}),
        description: sk.description,
        source: "library_skill",
        execution: structured ? "structured_skill" : "prompt",
        scope: "library",
        behavior: "insert_chip",
        availableWhileRunning: true,
      });
    }
  }
  return out;
}

export function useSlashCommands(
  workspaceId: string,
  executorId: string | undefined,
  agentId: string | undefined,
  exec: ExecutorInfo | undefined,
  enabled = true,
) {
  const host = useHostStore();
  const t = useT();
  const library = useHostTree((s) => s.library);
  const read = host.client.slashCommands;
  const key =
    read && workspaceId && executorId ? `slashCommands:${workspaceId}:${executorId}:${agentId ?? "draft"}` : null;
  const tags = useMemo(
    () => ["slashCommands", `slashCommands:${workspaceId}`, ...(agentId ? [`agentCommands:${agentId}`] : [])],
    [workspaceId, agentId],
  );

  const { data, loading, error, refresh } = useHostResource<SlashCommandCatalog>(
    host,
    key,
    (signal) => {
      if (!read || !executorId) return Promise.reject(new Error("slashCommands unavailable"));
      return read(workspaceId, { executor: executorId, agentId: agentId ?? null }, signal);
    },
    {
      staleTimeMs: 120_000,
      tags,
      enabled: Boolean(enabled && key),
    },
  );

  const fallback = useMemo(
    () => buildLocalFallbackCommands(workspaceId, executorId, exec, library, t),
    [workspaceId, executorId, exec, library, t],
  );

  // A draft can have a different account and different extensions from an existing session.
  const effectiveData =
    data?.workspaceId === workspaceId && data.executor === executorId && data.agentId === (agentId ?? null)
      ? data
      : undefined;

  const commands = useMemo<SlashCommand[]>(() => {
    if (!effectiveData?.commands?.length) return fallback;
    const liveLibrarySkills = fallback.filter((c) => c.source === "library_skill");
    const nonLibrary = effectiveData.commands
      .filter((c) => c.source !== "library_skill")
      .map((c) => {
        if (c.uiControl === "model" && c.aliases?.includes("switch")) {
          const nextAliases = c.aliases.filter((a) => a !== "switch");
          return nextAliases.length > 0 ? { ...c, aliases: nextAliases } : { ...c, aliases: undefined };
        }
        return c;
      });
    const goal = fallback.find((c) => c.hostAction === "goal");
    if (goal && !nonLibrary.some((c) => c.name === "goal")) nonLibrary.unshift(goal);
    const agentCmd = fallback.find((c) => c.id === "ui:agent");
    if (agentCmd && !nonLibrary.some((c) => c.id === "ui:agent" || c.name === "agent")) {
      const modelIdx = nonLibrary.findIndex((c) => c.uiControl === "model");
      if (modelIdx >= 0) nonLibrary.splice(modelIdx, 0, agentCmd);
      else nonLibrary.push(agentCmd);
    }
    const trigger = (c: SlashCommand) => c.invokeText ?? `/${c.name}`;
    const seen = new Set(nonLibrary.map(trigger));
    return [...nonLibrary, ...liveLibrarySkills.filter((c) => !seen.has(trigger(c)))];
  }, [effectiveData, fallback]);

  const forceRefresh = useCallback(() => {
    if (!read || !executorId || !key) return;
    void host.resources
      .read(
        key,
        (signal) => read(workspaceId, { executor: executorId, agentId: agentId ?? null, refresh: true }, signal),
        { force: true, staleTimeMs: 120_000, tags },
      )
      .catch(() => {});
  }, [agentId, executorId, host.resources, key, read, tags, workspaceId]);

  return {
    commands,
    loading: loading && !data,
    syncing: loading,
    origin: data?.origin ?? "static",
    probeError: data?.probeError ?? error ?? null,
    refresh: () => refresh(true),
    forceRefresh,
  };
}
