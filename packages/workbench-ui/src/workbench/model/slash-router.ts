// Pure leading slash-command resolver & argument parsers shared by Composer and DesignChatPane.
import {
  canonicalizeEffort,
  type ExecutorInfo,
  matchModelOption,
  type PermissionMode,
  type ReviewTarget,
  resolveCatalogEffort,
  type SlashCommand,
} from "@ramulus/core";
import type { LeadingCommandState } from "../ComposerEditor.tsx";
import { fuzzyScore } from "./mentions.ts";

export interface ResolvedSlashInvocation {
  command: SlashCommand;
  args: string;
}

/**
 * Matches either an armed leading `/command` pill OR a hand-typed leading `/name [args]`
 * against the active slash command catalog (including aliases).
 * Only matches commands whose behavior is `"arm_command"` (or `host_action` / `ui_control`),
 * so composable inline `/skill` chips still submit cleanly as normal prompt text + mentions.
 */
export function resolveLeadingSlashInvocation(
  rawText: string,
  leadingCmd: LeadingCommandState | null,
  commands: readonly SlashCommand[],
): ResolvedSlashInvocation | null {
  if (leadingCmd) {
    const byId = leadingCmd.commandId ? commands.find((c) => c.id === leadingCmd.commandId) : undefined;
    const byName =
      byId ??
      commands.find(
        (c) =>
          c.name.toLowerCase() === leadingCmd.ref.toLowerCase() ||
          c.aliases?.some((a) => a.toLowerCase() === leadingCmd.ref.toLowerCase()),
      );
    if (byName && (byName.execution === "host_action" || byName.execution === "ui_control")) {
      return { command: byName, args: leadingCmd.args };
    }
    return null;
  }

  const trimmed = rawText.trim();
  const match = /^\/([a-zA-Z0-9._:-]{1,80})(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const typed = (match[1] ?? "").toLowerCase();
  const args = (match[2] ?? "").trim();
  const found = commands.find(
    (c) =>
      (c.execution === "host_action" || c.execution === "ui_control") &&
      (c.name.toLowerCase() === typed || c.aliases?.some((a) => a.toLowerCase() === typed)),
  );
  if (!found) return null;
  return { command: found, args };
}

/** Parses `/review` arguments into a structured native `ReviewTarget`. */
export function parseReviewTarget(args: string): ReviewTarget {
  const trimmed = args.trim();
  if (!trimmed) return { type: "uncommittedChanges" };
  const baseMatch = /^(?:--base|base)\s+(\S+)$/i.exec(trimmed);
  if (baseMatch?.[1]) return { type: "baseBranch", branch: baseMatch[1] };
  const commitMatch = /^(?:--commit|commit)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (commitMatch?.[1]) {
    return {
      type: "commit",
      sha: commitMatch[1],
      ...(commitMatch[2]?.trim() ? { title: commitMatch[2].trim() } : {}),
    };
  }
  return { type: "custom", instructions: trimmed };
}

/** Resolves an unambiguous model match for `/model <arg>`, or returns null to open ModelChip with query. */
export function matchModelArg(
  exec: ExecutorInfo | undefined,
  arg: string,
): { modelId: string; label: string; defaultEffort: string | null } | null {
  const q = arg.trim();
  if (!q || !exec) return null;
  const lower = q.toLowerCase();
  const models = exec.readiness.models;
  const byLabel = models.filter((m) => m.label.toLowerCase() === lower);
  const exact = matchModelOption(q, models) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
  if (exact) {
    return { modelId: exact.id, label: exact.label, defaultEffort: resolveCatalogEffort(exact, null) };
  }
  const scored = exec.readiness.models
    .map((m) => ({
      m,
      score: Math.max(fuzzyScore(q, m.id), fuzzyScore(q, m.label)),
    }))
    .filter((x) => x.score >= 120)
    .sort((a, b) => b.score - a.score);
  const first = scored[0];
  const second = scored[1];
  if (first && (!second || first.score - second.score >= 30)) {
    const win = first.m;
    return { modelId: win.id, label: win.label, defaultEffort: resolveCatalogEffort(win, null) };
  }
  return null;
}

// Localized slash-command input aliases (never rendered as UI prose).
const EFFORT_LOCALIZED_ALIASES: Record<string, string> = {
  "\u5173": "off", // 关
  "\u5173\u95ed": "off", // 关闭
  "\u65e0": "off", // 无
  "\u81ea\u52a8": "auto", // 自动
  "\u9ed8\u8ba4": "auto", // 默认
  "\u5f00": "on", // 开
  "\u5f00\u542f": "on", // 开启
  "\u6700\u5c11": "minimal", // 最少
  "\u4f4e": "low", // 低
  "\u4e2d": "medium", // 中
  "\u9ad8": "high", // 高
  "\u8d85\u9ad8": "xhigh", // 超高
  "\u6781\u9ad8": "max", // 极高
};

/** Matches an effort tier argument (including legacy & localized aliases) against supported efforts. */
export function matchEffortArg(efforts: readonly string[], arg: string): string | null {
  const q = arg.trim().toLowerCase();
  if (!q || efforts.length === 0) return null;
  const exact = efforts.find((e) => e.toLowerCase() === q);
  if (exact) return exact;
  const canonical = EFFORT_LOCALIZED_ALIASES[q] ?? canonicalizeEffort(q).toLowerCase();
  if (canonical) {
    const byCanonical = efforts.find((e) => e.toLowerCase() === canonical);
    if (byCanonical) return byCanonical;
  }
  const prefix = efforts.filter((e) => e.toLowerCase().startsWith(q));
  if (prefix.length === 1 && prefix[0] !== undefined) return prefix[0];
  return null;
}

/** Parses `/fast [on|off|toggle]` into target boolean value. */
export function parseFastArg(arg: string, currentFast: boolean): boolean | null {
  const q = arg.trim().toLowerCase();
  if (!q || q === "toggle") return !currentFast;
  if (["on", "true", "1", "yes", "enable", "\u5f00\u542f", "\u5f00"].includes(q)) return true;
  if (["off", "false", "0", "no", "disable", "\u5173\u95ed", "\u5173"].includes(q)) return false;
  return null;
}

/** Parses `/permissions <ask|auto|full>` into a PermissionMode, or null to open the menu. */
export function parsePermissionArg(arg: string): PermissionMode | null {
  const q = arg.trim().toLowerCase();
  if (!q) return null;
  if (["ask", "prompt", "\u8be2\u95ee", "confirm"].includes(q)) return "ask";
  if (["auto", "default", "\u81ea\u52a8", "edit"].includes(q)) return "auto";
  if (["full", "yolo", "bypass", "\u5b8c\u5168", "allow-all"].includes(q)) return "full";
  return null;
}
