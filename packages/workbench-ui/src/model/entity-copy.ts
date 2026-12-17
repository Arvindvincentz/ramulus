// Object and path actions share the same clipboard result and retry handling.
import type { HostStore } from "@ramulus/client";
import {
  type Agent,
  type CompanionSummary,
  extractHostIdFromScopeKey,
  formatNativeSessionUri,
  formatRamulusUri,
  type HistorySessionSummary,
  isHostFsWorkspaceId,
  type NativeRef,
  type RamulusUriTarget,
  splitHostScope,
  unscopeIdentifier,
} from "@ramulus/core";
import { copyClientText } from "../platform-io.ts";
import type { ShellApi } from "../shell/api.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { absoluteFilePath, type FileTarget, fileLocationSuffix, fileReferenceUri } from "./file-reference.ts";
import { agentNativeSessions } from "./native-sessions.ts";

type CopyApi = Pick<ShellApi, "host" | "overlays" | "platform" | "t">;

// A plain relative path alone cannot identify its source when pasted in another pane.
// Remember only the last successful copy in this store, without touching clipboard formats or disk.
const copied = new WeakMap<HostStore, { text: string; uri: string; at: number }>();
export function rememberReference(host: HostStore, text: string, uri: string) {
  copied.set(host, { text, uri, at: Date.now() });
}

export function recentReference(host: HostStore, text: string) {
  const last = copied.get(host);
  return last?.text === text && Date.now() - last.at < 120_000 ? last.uri : undefined;
}

function copyAction(api: CopyApi, text: string, confirmation: string, uri?: string, onCopied?: () => void) {
  const run = () => {
    void copyClientText(text, api.platform)
      .catch(() => false)
      .then((ok) => {
        if (ok) {
          if (uri && api.host) rememberReference(api.host, text, uri);
          else copied.delete(api.host);
          onCopied?.();
          api.overlays.toast(confirmation, { kind: "ok" });
        } else
          api.overlays.toast(api.t("common.copyFailed"), {
            kind: "err",
            action: { label: api.t("common.retry"), run },
          });
      });
  };
  return run;
}

export function copyUriItem(api: CopyApi, uri: string): MenuItem {
  return {
    label: api.t("sessions.copyUri"),
    icon: "link",
    ...(/^ramulus:\/\/(?:invite|pair|share)\b/i.test(uri) ? {} : { preview: uri }),
    run: copyAction(api, uri, api.t("sessions.uriCopied")),
  };
}

const idLabels = {
  agent: "agent.copyAgentId",
  native: "agent.copyNativeSessionId",
  entity: "entityChip.copyId",
  project: "project.copyId",
  workspace: "ws.copyId",
  terminal: "sessions.copyId",
  browser: "sessions.copyId",
  computer: "sessions.copyId",
} as const;

export function copyIdItem(api: CopyApi, value: string, kind?: string, uri?: string): MenuItem {
  const label = kind && Object.hasOwn(idLabels, kind) ? idLabels[kind as keyof typeof idLabels] : idLabels.entity;
  const confirmation =
    kind === "agent" ? "agent.copiedAgentId" : kind === "native" ? "agent.copiedSessionId" : "entityChip.idCopied";
  return {
    label: api.t(label),
    icon: "copyId",
    preview: value,
    run: copyAction(api, value, api.t(confirmation), uri),
  };
}

type EntityTarget = Extract<
  RamulusUriTarget,
  {
    kind:
      | "agent"
      | "project"
      | "workspace"
      | "coordination"
      | "spec"
      | "plan"
      | "run"
      | "companion"
      | "terminal"
      | "browser"
      | "computer";
  }
>;

function entityId(target: EntityTarget) {
  switch (target.kind) {
    case "agent":
      return target.agentId;
    case "project":
      return target.projectId;
    case "workspace":
      return target.workspaceId;
    case "coordination":
      return target.coordinationId;
    case "spec":
      return target.specId;
    case "plan":
      return target.scheduleId;
    case "run":
      return target.runId;
    case "companion":
      return target.companionId;
    case "terminal":
      return target.terminalId;
    case "browser":
    case "computer":
      return target.sessionId;
    default:
      target satisfies never;
      return undefined;
  }
}

function entityHost(target: EntityTarget) {
  return target.hostId ?? extractHostIdFromScopeKey(splitHostScope(entityId(target) ?? "").sourceKey);
}

export function entityUri(target: EntityTarget): string {
  return formatRamulusUri({ ...target, hostId: entityHost(target) });
}

export function nativeReferenceUri(ref: NativeRef, hostId?: string) {
  return formatNativeSessionUri(
    unscopeIdentifier(ref.executor),
    ref.nativeId,
    hostId ?? extractHostIdFromScopeKey(splitHostScope(ref.executor).sourceKey),
  );
}

export function entityCopyItems(api: CopyApi, target: EntityTarget): MenuItem[] {
  const id = entityId(target);
  if (!id) return [];
  const rawId = unscopeIdentifier(id);
  const uri = entityUri(target);
  return [copyIdItem(api, rawId, target.kind, uri), copyUriItem(api, uri)];
}

export function pathCopyItem(api: CopyApi, path: string, full: boolean, uri?: string): MenuItem {
  return {
    label: api.t(full ? "file.copyFullPath" : "file.copyPath"),
    icon: full ? "copyFullPath" : "copyPath",
    preview: path,
    run: copyAction(api, path, api.t("ws.pathCopied"), uri),
  };
}

export function referenceCopyItem(api: CopyApi, ref: string, uri?: string, onCopied?: () => void): MenuItem {
  return {
    label: api.t("sel.copyRef"),
    icon: "copyPath",
    preview: ref,
    run: copyAction(api, ref, api.t("sel.refCopied", { ref }), uri, onCopied),
  };
}

/** Keep paths distinct from position-specific links and never offer a fake absolute path. */
export function fileCopyItems(api: CopyApi, target: FileTarget, root?: string | null, directory = false): MenuItem[] {
  const { workspaceId, path } = target;
  if (!path) return [copyUriItem(api, fileReferenceUri(target))];
  const fullPath = absoluteFilePath(workspaceId ?? "", root, path);
  const hostFile = isHostFsWorkspaceId(workspaceId);
  const fileUri =
    workspaceId && !directory
      ? fileReferenceUri({ kind: "file", workspaceId, path, hostId: target.hostId })
      : undefined;
  const uri = directory ? undefined : fileReferenceUri(target);
  const suffix = target.kind === "file" ? fileLocationSuffix(target) : "";
  return [
    ...(!hostFile ? [pathCopyItem(api, path, false, fileUri)] : []),
    ...(fullPath ? [pathCopyItem(api, fullPath, true, fileUri)] : []),
    ...(suffix ? [referenceCopyItem(api, `${hostFile ? fullPath : path}${suffix}`, uri)] : []),
    ...(uri ? [copyUriItem(api, uri)] : []),
  ];
}

export function agentNativeCopyItem(api: CopyApi, agent: Agent) {
  const ref = agentNativeSessions(agent).current;
  if (!ref?.nativeId) return undefined;
  const hostId = entityHost({ kind: "agent", agentId: agent.id });
  return copyIdItem(api, ref.nativeId, "native", nativeReferenceUri(ref, hostId));
}

export function agentCopyItems(api: CopyApi, agent: Agent, includeNative = true): MenuItem[] {
  const items = entityCopyItems(api, { kind: "agent", agentId: agent.id });
  const native = includeNative && agentNativeCopyItem(api, agent);
  if (native) items.push(native);
  return items;
}

export function companionCopyItems(api: ShellApi, companion: CompanionSummary): MenuItem[] {
  const { companionId, hostId } = companion;
  const configs = api.host.getState().companionConfigs;
  const native = (configs?.[companionId] ?? configs?.[unscopeIdentifier(companionId)])?.nativeRef;
  const items = entityCopyItems(api, { kind: "companion", companionId, hostId });
  if (native?.nativeId) items.push(copyIdItem(api, native.nativeId, "native", nativeReferenceUri(native, hostId)));
  return items;
}

export function historyCopyItems(api: CopyApi, session: HistorySessionSummary): MenuItem[] {
  const { agentId, hostId, nativeRef } = session;
  const items = agentId ? entityCopyItems(api, { kind: "agent", agentId, hostId }) : [];
  if (nativeRef?.nativeId) {
    const uri = nativeReferenceUri(nativeRef, hostId);
    items.push(copyIdItem(api, nativeRef.nativeId, "native", uri));
    if (!agentId) items.push(copyUriItem(api, uri));
  }
  return items;
}
