import type { ExecutorInfo, ModelOption } from "@ramulus/core";
import type { T } from "../../i18n.tsx";
import { type Gate, reasoningEffort } from "./composer.ts";

export type GroupKey = "ready" | "setup" | "more";

export function formatExecutorVersion(version: string | null | undefined): string {
  const v = version?.trim();
  if (!v || v.toLowerCase() === "builtin") return "";
  return /^\d/.test(v) ? `v${v}` : v;
}

export function groupForExecutor(exec: ExecutorInfo, gate: Gate): GroupKey {
  if (gate.enabled) return "ready";
  const st = exec.readiness.status;
  if (st === "needs-login" || st === "probing" || st === "error") return "setup";
  return "more";
}

export function describeExecutor(t: T, exec: ExecutorInfo, gate: Gate, includeDetails = true): string {
  const ver = formatExecutorVersion(exec.readiness.version);
  const st = exec.readiness.status;
  if (st === "ready") {
    return [ver, exec.protocol].filter(Boolean).join(" · ");
  }
  if (st === "partial") {
    return [t("agents.store.partial"), ver, exec.protocol].filter(Boolean).join(" · ");
  }
  if (st === "needs-login") {
    return (includeDetails && exec.readiness.message?.trim()) || t("set.agents.needsLogin");
  }
  if (st === "not-installed") {
    return [exec.protocol, t("set.agents.notInstalled")].filter(Boolean).join(" · ");
  }
  if (st === "probing") {
    return t("agents.store.probing");
  }
  return (includeDetails && gate.detail?.trim()) || t(gate.reason ?? "composer.exec.error");
}

export function groupLabel(t: T, key: GroupKey): string {
  if (key === "ready") return t("composer.exec.groupReady");
  if (key === "setup") return t("composer.exec.groupSetup");
  return t("composer.exec.groupMore");
}

export function effortLabel(t: T, e: string): string {
  const label = reasoningEffort(e);
  const key = `effort.${label.trim().toLowerCase()}` as "effort.medium";
  const value = t(key);
  return value === key ? label : value;
}

const GENERIC_DEFAULT_RE = /^default(?:\s*\(.*\))?$/i;

export function modelDisplayName(m: ModelOption | undefined, fallbackId: string | null, noneLabel: string): string {
  if (!m) return fallbackId ?? noneLabel;
  if (m.resolvedModel && GENERIC_DEFAULT_RE.test(m.label.trim())) return m.resolvedModel;
  return m.label || m.resolvedModel || m.id;
}

export function modelSubId(m: ModelOption, displayName: string): string {
  if (m.resolvedModel && m.resolvedModel !== m.id) return `${m.id} · ${m.resolvedModel}`;
  return m.id !== displayName ? m.id : "";
}
