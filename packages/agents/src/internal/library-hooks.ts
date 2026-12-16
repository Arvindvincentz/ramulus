import { type LibraryAdoption, libraryNativeHookEvent, translateLibraryHookMatcher } from "@ramulus/core";
import { AgentError } from "./errors.ts";
import { arr, type JsonObject, obj } from "./json.ts";
import type { JsonRpcConnection } from "./jsonrpc.ts";

type Hook = LibraryAdoption["hooks"][number]["hook"];
type HookExecutor = "codex" | "claude" | "gemini" | "factory-droid";

function nativeHook(executor: HookExecutor, hook: Hook) {
  const event = libraryNativeHookEvent(executor, hook.event);
  if (!event) throw new AgentError("unsupported", "This Agent does not support the selected Library Hook event");
  return {
    event,
    matcher: translateLibraryHookMatcher(executor, hook.event, hook.matcher),
    command: hook.command,
    timeout: hook.timeout,
  };
}

export function libraryJsonHooks(executor: "claude" | "gemini" | "factory-droid", hooks: LibraryAdoption["hooks"]) {
  const timeoutUnit = executor === "gemini" ? 1000 : 1;
  const groups: Record<string, { matcher: string; hooks: { type: "command"; command: string; timeout: number }[] }[]> =
    {};
  for (const { hook } of hooks) {
    const { event, matcher, command, timeout } = nativeHook(executor, hook);
    groups[event] ??= [];
    groups[event].push({ matcher, hooks: [{ type: "command", command, timeout: timeout * timeoutUnit }] });
  }
  return groups;
}

export function codexHookArgs(hooks: LibraryAdoption["hooks"]): string[] {
  const groups: Record<string, string[]> = {};
  for (const { hook } of hooks) {
    const { event, matcher, command, timeout } = nativeHook("codex", hook);
    groups[event] ??= [];
    groups[event].push(
      `{matcher=${JSON.stringify(matcher)},hooks=[{type="command",command=${JSON.stringify(command).replaceAll("\u007f", "\\u007f")},timeout=${timeout}}]}`,
    );
  }
  return Object.entries(groups).flatMap(([event, definitions]) => ["-c", `hooks.${event}=[${definitions.join(",")}]`]);
}

export async function codexHookStates(
  rpc: JsonRpcConnection,
  cwd: string,
  hooks: LibraryAdoption["hooks"],
): Promise<JsonObject> {
  const inventory = await rpc.request("hooks/list", { cwds: [cwd] });
  const available = arr(inventory.data)
    .flatMap((entry) => arr(obj(entry).hooks))
    .map(obj)
    .filter(
      ({ source, sourcePath }) =>
        source === "sessionFlags" &&
        (sourcePath === "/<session-flags>/config.toml" || sourcePath === "C:\\<session-flags>\\config.toml"),
    );
  const states: JsonObject = {};
  for (const { hook } of hooks) {
    const { event, matcher, command, timeout } = nativeHook("codex", hook);
    const eventName = event.charAt(0).toLowerCase() + event.slice(1);
    const keyEvent = eventName.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`);
    const match = available.findIndex(
      (candidate) =>
        candidate.enabled === true &&
        candidate.handlerType === "command" &&
        candidate.eventName === eventName &&
        candidate.async === false &&
        (candidate.matcher ?? "") === matcher &&
        candidate.command === command &&
        candidate.timeoutSec === timeout,
    );
    const candidate = available[match];
    const prefix = `${candidate?.sourcePath}:${keyEvent}:`;
    if (
      !candidate ||
      typeof candidate.key !== "string" ||
      !candidate.key.startsWith(prefix) ||
      !/^\d+:0$/.test(candidate.key.slice(prefix.length)) ||
      typeof candidate.currentHash !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(candidate.currentHash)
    ) {
      throw new AgentError("library_configuration", `Codex did not load approved Hook "${hook.name}"`);
    }
    states[candidate.key] = { trusted_hash: candidate.currentHash };
    available.splice(match, 1);
  }
  return states;
}
