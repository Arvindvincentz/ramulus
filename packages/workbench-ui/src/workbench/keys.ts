// Workbench tab keys: agent:<id> · new:<ws>:<draft> · file:<ws>:<path> · diff:<ws>:<area>:<path>
// · wtdiff:<baseWs>|<targetWs>[:<path>] · term:<localId> · browser:<id> · device:<serial> · computer:<sessionId>
// · context:<agentId> · goal:<agentId> · graph:<coordinationId> · project:<projectId>
import type { ChangeArea } from "@ramulus/core";
import { keyArg, keyType } from "../shell/api.ts";

export const agentKey = (id: string) => `agent:${id}`;
export const contextKey = (id: string) => `context:${id}`;
export const goalKey = (id: string) => `goal:${id}`;
export const termKey = (terminalId: string) => `term:${terminalId}`;
export const browserKey = (sessionId: string) => `browser:${sessionId}`;
export const deviceKey = (serial = "auto") => `device:${serial}`;
export const computerKey = (sessionId: string) => `computer:${sessionId}`;
export const graphKey = (coordinationId: string) => `graph:${coordinationId}`;
export const fileKey = (ws: string, path: string) => `file:${ws}:${path}`;
export const diffKey = (ws: string, area: ChangeArea, path: string) => `diff:${ws}:${area}:${path}`;
export const commitDiffKey = (ws: string, commit: string, path: string) => `diff:${ws}:commit:${commit}:${path}`;
export const wtDiffKey = (baseWs: string, targetWs: string, path?: string) =>
  path ? `wtdiff:${baseWs}|${targetWs}:${path}` : `wtdiff:${baseWs}|${targetWs}`;

export function wtDiffTarget(key: string): { baseWs: string; targetWs: string; path: string | null } {
  const arg = keyArg(key);
  const colon = arg.indexOf(":");
  const pair = colon < 0 ? arg : arg.slice(0, colon);
  const path = colon < 0 ? null : arg.slice(colon + 1) || null;
  const bar = pair.indexOf("|");
  if (bar < 0) return { baseWs: pair, targetWs: "", path };
  return { baseWs: pair.slice(0, bar), targetWs: pair.slice(bar + 1), path };
}

export function diffTarget(key: string): { ws: string; area: ChangeArea; path: string; commit?: string } {
  const { ws, rest } = wsAndRest(key);
  if (rest.startsWith("commit:")) {
    const after = rest.slice(7);
    const sep = after.indexOf(":");
    if (sep > 0) {
      return { ws, area: "staged", commit: after.slice(0, sep), path: after.slice(sep + 1) };
    }
  }
  if (rest.startsWith("staged:")) return { ws, area: "staged", path: rest.slice(7) };
  return { ws, area: "unstaged", path: rest.startsWith("unstaged:") ? rest.slice(9) : rest };
}

/** Splits `<ws>:<rest>` (the rest may contain colons). */
export function wsAndRest(key: string): { ws: string; rest: string } {
  const arg = keyArg(key);
  const i = arg.indexOf(":");
  return i < 0 ? { ws: arg, rest: "" } : { ws: arg.slice(0, i), rest: arg.slice(i + 1) };
}

export { keyArg, keyType };

export const FLEX_TYPES = new Set([
  "agent",
  "new",
  "file",
  "diff",
  "wtdiff",
  "term",
  "context",
  "goal",
  "browser",
  "device",
  "computer",
  "graph",
]);
