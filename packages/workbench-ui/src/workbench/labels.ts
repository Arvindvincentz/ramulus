// User-language labels for Agent state, attention and executors.
import type { Agent, AgentState, AttentionKind, ToolKind } from "@ramulus/core";
import { joinLocalizedClauses, type MessageKey } from "@ramulus/i18n/runtime";
import { useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import type { WorkStats } from "./model/entries.ts";

export const stateKey = (s: AgentState) => `state.${s}` as MessageKey;
export const attentionKey = (a: AttentionKind) => `attn.${a}` as MessageKey;
export const verbKey = (k: ToolKind) => `tool.verb.${k}` as MessageKey;
export const countKey = (k: ToolKind) => `tool.n.${k}` as MessageKey;

/** Formats concise single-line execution summary text (e.g. `Read 1 file · Edited 1 file · Ran 1 command`). */
export function formatWorkCounts(t: ReturnType<typeof useT>, stats: Pick<WorkStats, "counts">): string {
  return stats.counts.map((c) => t(countKey(c.kind), { n: c.n })).join(" · ");
}

/** Compact tabular clock for live running timers: `0s`, `42s`, `1m 05s`, `15m 29s`, `1h 04m`. */
export function formatCompactDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${String(remS).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${String(remM).padStart(2, "0")}m`;
}

/** Localized human duration for completed summaries (`12s`, `15m 29s`, `12 秒`, `15 分 29 秒`). */
export function formatHumanDuration(t: ReturnType<typeof useT>, seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return t("duration.s", { s });
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS === 0 ? t("duration.m", { m }) : t("duration.ms", { m, s: remS });
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return t("duration.hm", { h, m: remM });
}

export function useAgentLabel() {
  const t = useT();
  const locale = useLocale();
  const executors = useHostTree((s) => s.executors);
  return useMemo(() => {
    const execName = (id: string) => executors.find((e) => e.id === id)?.name ?? id;
    const state = (a: Pick<Agent, "state" | "attention">) =>
      a.attention ? t(attentionKey(a.attention)) : t(stateKey(a.state));
    return {
      execName,
      state,
      mark: (a: Agent) => `${execName(a.executor)} · ${t(stateKey(a.state))}`,
      row: (a: Agent, n: number) =>
        joinLocalizedClauses(
          [a.title, execName(a.executor), state(a), n ? t("tree.childAttention", { n }) : null],
          locale,
        ),
    };
  }, [t, locale, executors]);
}
