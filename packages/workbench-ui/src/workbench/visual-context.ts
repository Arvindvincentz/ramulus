// Unified Visual Context Packet shared by BrowserCaptureDock, BrowserView, ComputerAnnotationDock,
// BrowserCoPilotDrawer, and ComputerCoPilotDrawer.
// Guarantees awaited attachment uploads (no dropped screenshots), canonical `ramulus://` entity links,
// and consistent delivery to either an active Agent draft or a newly bound Agent draft.
import { formatRamulusUri, type GuidanceScenario, unscopeIdentifier } from "@ramulus/core";
import type { ShellApi } from "../shell/api.ts";
import type { DraftMaterial } from "../state/draft-store.ts";
import { newId } from "../state/ui-store.ts";
import { openAgentDraftWithContext } from "./actions.tsx";
import { agentKey } from "./keys.ts";

export interface VisualContextPacket {
  kind: "browser" | "computer" | "device";
  sessionId?: string | null;
  title: string;
  url?: string | null;
  targetId?: string | null;
  geometryEpoch?: number | null;
  viewport?: string | null;
  selector?: string | null;
  notes?: string | null;
  diagnosticsSummary?: string | null;
  imageDataUrl?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  fileName?: string | null;
}

export function buildVisualContextMarkdown(packet: VisualContextPacket): string {
  if (packet.kind === "device") return packet.title;
  const lines: string[] = [];
  const cleanSessionId = packet.sessionId ? unscopeIdentifier(packet.sessionId) : null;
  const label = packet.title || packet.url || packet.targetId || cleanSessionId || packet.kind;
  const link = cleanSessionId
    ? `[${label}](${formatRamulusUri({ kind: packet.kind, sessionId: cleanSessionId })})`
    : label;

  if (packet.kind === "browser") {
    lines.push(`### Browser Context · ${link}`);
    if (cleanSessionId) lines.push(`- Session: \`${cleanSessionId}\``);
    if (packet.url) lines.push(`- URL: ${packet.url}`);
    if (packet.viewport) lines.push(`- Viewport: ${packet.viewport}`);
    if (packet.selector) lines.push(`- Element: \`${packet.selector}\``);
  } else {
    lines.push(`### Computer Context · ${link}`);
    if (cleanSessionId) lines.push(`- Session: \`${cleanSessionId}\``);
    if (packet.targetId) {
      lines.push(
        `- Target: \`${packet.targetId}\`${packet.geometryEpoch != null ? ` (epoch ${packet.geometryEpoch})` : ""}`,
      );
    }
  }

  if (packet.diagnosticsSummary?.trim()) {
    lines.push("", packet.diagnosticsSummary.trim());
  }
  if (packet.notes?.trim()) {
    lines.push("", packet.notes.trim());
  }
  return lines.join("\n");
}

export interface SendVisualContextOptions {
  workspaceId: string | null;
  targetAgentId?: string | null;
  paneId?: string | null;
  /** Keep the user on the current surface (e.g. inside Co-Pilot drawer) instead of switching tabs/destinations. */
  stayInDrawer?: boolean;
  onDeliveredToActiveAgent?: (agentId: string) => void;
}

export async function sendVisualContextToAgent(
  api: ShellApi,
  packet: VisualContextPacket,
  opts: SendVisualContextOptions,
): Promise<{ deliveredTo: "active" | "draft"; agentId?: string | null; uploadedAttachment: boolean }> {
  const targetWs =
    opts.workspaceId ??
    api.ui.getState().ws ??
    api.host.getState().workspaces.find((w) => !w.archived && w.role !== "companion")?.id ??
    api.host.getState().workspaces[0]?.id ??
    null;

  let material: DraftMaterial | undefined;
  let uploadedAttachment = false;

  if (packet.imageDataUrl && targetWs && api.host.client.uploadAttachment) {
    try {
      const res = await fetch(packet.imageDataUrl);
      const blob = await res.blob();
      const mime = blob.type || (packet.imageDataUrl.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png");
      const ext = mime.includes("jpeg") ? "jpg" : "png";
      const fileName = packet.fileName || `${packet.kind}-context-${packet.sessionId ?? Date.now()}.${ext}`;
      const ref = await api.host.client.uploadAttachment(targetWs, {
        kind: "image",
        name: fileName,
        mime,
        data: blob,
        width: packet.imageWidth ?? null,
        height: packet.imageHeight ?? null,
      });
      uploadedAttachment = true;
      material = {
        id: newId("mat"),
        kind: "image",
        name: ref.name,
        mime: ref.mime,
        size: ref.size,
        ...(ref.width != null ? { width: ref.width } : {}),
        ...(ref.height != null ? { height: ref.height } : {}),
        ...(ref.sha256 ? { sha256: ref.sha256 } : {}),
        ...(ref.lqip ? { lqip: ref.lqip } : {}),
        localUrl: packet.imageDataUrl,
        status: "ready",
        ref,
      };
    } catch {
      // Fallback to a capture material card if attachment upload fails (e.g. disconnected Host)
      material = {
        id: newId("cap"),
        kind: "capture",
        name: packet.title || packet.url || packet.kind,
        ...(packet.url ? { url: packet.url } : {}),
        ...(packet.selector ? { selector: packet.selector } : {}),
        note: buildVisualContextMarkdown(packet),
        localUrl: packet.imageDataUrl,
      };
    }
  } else if (packet.imageDataUrl) {
    material = {
      id: newId("cap"),
      kind: "capture",
      name: packet.title || packet.url || packet.kind,
      ...(packet.url ? { url: packet.url } : {}),
      ...(packet.selector ? { selector: packet.selector } : {}),
      note: buildVisualContextMarkdown(packet),
      localUrl: packet.imageDataUrl,
    };
  }

  const text = buildVisualContextMarkdown(packet);

  if (opts.targetAgentId) {
    const agentId = opts.targetAgentId;
    api.ui.getState().set((s) => {
      const prevText = s.drafts[agentId] ?? "";
      const nextText = prevText.trim() ? `${prevText.trimEnd()}\n\n${text}` : text;
      const prevMats = s.draftMaterials[agentId] ?? [];
      return {
        drafts: { ...s.drafts, [agentId]: nextText },
        ...(material ? { draftMaterials: { ...s.draftMaterials, [agentId]: [...prevMats, material] } } : {}),
      };
    });
    if (opts.stayInDrawer) {
      opts.onDeliveredToActiveAgent?.(agentId);
    } else {
      api.openTab(agentKey(agentId), {
        dest: "workbench",
        beside: opts.paneId ? { paneId: opts.paneId } : true,
      });
    }
    return { deliveredTo: "active", agentId, uploadedAttachment };
  }

  if (targetWs) {
    const scenario: GuidanceScenario | null =
      packet.kind === "device" ? null : packet.kind === "browser" ? "browser" : "computer";
    openAgentDraftWithContext(api, targetWs, text, material, {
      ...(opts.paneId ? { paneId: opts.paneId } : {}),
      guidanceScenario: scenario,
      ...(packet.kind === "browser" && packet.sessionId ? { browserSessionId: packet.sessionId } : {}),
      ...(packet.kind === "computer" && packet.sessionId ? { computerSessionId: packet.sessionId } : {}),
    });
  }
  return { deliveredTo: "draft", uploadedAttachment };
}
