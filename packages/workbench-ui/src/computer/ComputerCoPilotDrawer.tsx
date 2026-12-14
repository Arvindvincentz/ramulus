// Tier-3 Frosted Glass Co-Pilot Drawer: keeps live Agent conversation + quick screen-annotation
// right beside the active remote desktop (side sheet on Desktop/Tablet, multi-detent BottomSheet on Phone).
import type { HostSourceSummary } from "@ramulus/client";
import { useEffect, useMemo, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { BottomSheet } from "../ui/BottomSheet.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { openAgentDraftWithContext } from "../workbench/actions.tsx";
import { Conversation } from "../workbench/Conversation.tsx";
import { useAgentLabel } from "../workbench/labels.ts";
import { sendVisualContextToAgent } from "../workbench/visual-context.ts";

export interface ComputerCoPilotDrawerProps {
  open: boolean;
  isPhone: boolean;
  sessionId?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  geometryEpoch?: number | null;
  sessionAgentId: string | null;
  sessionWorkspaceId: string | null;
  hostSource: HostSourceSummary | undefined;
  onAnnotate(): void;
  onClose(): void;
}

export function ComputerCoPilotDrawer({
  open,
  isPhone,
  sessionId = null,
  targetId = null,
  targetLabel = null,
  geometryEpoch = null,
  sessionAgentId,
  sessionWorkspaceId,
  hostSource,
  onAnnotate,
  onClose,
}: ComputerCoPilotDrawerProps) {
  const api = useShell();
  const t = useT();
  const label = useAgentLabel();
  const agents = useHostTree((s) => s.agents);
  const workspaces = useHostTree((s) => s.workspaces);

  // Filter non-archived Agents owned by the same Host (or all when single-Host)
  const hostWorkspaces = useMemo(() => {
    const active = workspaces.filter((w) => !w.archived && w.role !== "companion");
    if (!hostSource || !api.host.directory) return active;
    return active.filter((w) => api.host.directory?.sourceForWorkspace(w.id)?.key === hostSource.key);
  }, [api.host.directory, hostSource, workspaces]);

  const candidateAgents = useMemo(() => {
    const wsIds = new Set(hostWorkspaces.map((w) => w.id));
    const list = agents
      .filter(
        (a) => !a.archived && !a.parentId && (wsIds.size === 0 || wsIds.has(a.workspaceId) || a.id === sessionAgentId),
      )
      .sort((a, b) => Number(b.id === sessionAgentId) - Number(a.id === sessionAgentId) || b.updatedAt - a.updatedAt);
    return list;
  }, [agents, hostWorkspaces, sessionAgentId]);

  const [pickedAgentId, setPickedAgentId] = useState<string | null>(sessionAgentId);

  useEffect(() => {
    if (sessionAgentId) {
      setPickedAgentId(sessionAgentId);
      return;
    }
    if (!pickedAgentId || !candidateAgents.some((a) => a.id === pickedAgentId)) {
      setPickedAgentId(candidateAgents[0]?.id ?? null);
    }
  }, [candidateAgents, pickedAgentId, sessionAgentId]);

  const activeAgent = candidateAgents.find((a) => a.id === pickedAgentId) ?? candidateAgents[0] ?? null;
  const defaultWsId = sessionWorkspaceId ?? hostWorkspaces[0]?.id ?? null;

  const startNewComputerAgent = () => {
    onClose();
    if (defaultWsId && sessionId) {
      openAgentDraftWithContext(api, defaultWsId, "", undefined, {
        guidanceScenario: "computer",
        computerSessionId: sessionId,
      });
    } else {
      api.actions.newAgent(defaultWsId);
    }
  };

  const insertScreenContext = async () => {
    if (!activeAgent) {
      startNewComputerAgent();
      return;
    }
    await sendVisualContextToAgent(
      api,
      {
        kind: "computer",
        sessionId,
        title: targetLabel ?? sessionId ?? "Computer",
        targetId,
        geometryEpoch,
      },
      {
        workspaceId: defaultWsId,
        targetAgentId: activeAgent.id,
        stayInDrawer: true,
      },
    );
    api.overlays.toast(t("computer.copilot.insertedContext"), { kind: "ok" });
  };

  const openAgentMenu = (anchor: HTMLElement) => {
    api.overlays.menu(
      anchor,
      [
        ...candidateAgents.slice(0, 14).map((a) => ({
          label: a.title,
          checked: a.id === activeAgent?.id,
          run: () => setPickedAgentId(a.id),
        })),
        ...(candidateAgents.length > 0 ? [{ sep: true as const }] : []),
        {
          label: t("computer.copilot.newAgent"),
          icon: "edit" as const,
          run: startNewComputerAgent,
        },
      ],
      { align: "start" },
    );
  };

  const body = (
    <div className="comp-copilot-inner" data-computer-swipe-lock="true">
      <header className="comp-copilot-head">
        <div className="comp-copilot-title-wrap">
          <Icon name="sparkles" cls="xs comp-copilot-spark" />
          {candidateAgents.length > 1 && activeAgent ? (
            <button
              type="button"
              className="pill comp-copilot-picker"
              aria-haspopup="menu"
              onClick={(e) => openAgentMenu(e.currentTarget)}
            >
              <AgentMark agent={activeAgent} label={label.mark(activeAgent)} stateLabel={label.state(activeAgent)} />
              <span className="ell">{activeAgent.title}</span>
              <Icon name="down" cls="xs" />
            </button>
          ) : (
            <strong className="ell">{activeAgent ? activeAgent.title : t("computer.copilot.title")}</strong>
          )}
        </div>
        <div className="comp-copilot-acts">
          {sessionId ? (
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("computer.copilot.insertContext")}
              aria-label={t("computer.copilot.insertContext")}
              onClick={() => void insertScreenContext()}
            >
              <Icon name="link" cls="xs" />
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("computer.copilot.annotate")}
            aria-label={t("computer.copilot.annotate")}
            onClick={() => {
              onClose();
              onAnnotate();
            }}
          >
            <Icon name="pen" cls="xs" />
          </button>
          {!isPhone ? (
            <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </header>

      {sessionId && targetLabel ? (
        <div className="comp-copilot-ctx-bar">
          <Icon name="monitor" cls="xs" />
          <span className="ell">{targetLabel}</span>
          <span className="mono comp-copilot-ctx-id">{sessionId}</span>
        </div>
      ) : null}

      <div className="comp-copilot-body">
        {activeAgent ? (
          <Conversation agentId={activeAgent.id} paneId="computer-copilot" />
        ) : (
          <div className="comp-copilot-empty">
            <EmptyState
              surface="section"
              scene="agent-tree"
              title={t("computer.copilot.empty")}
              body={t("computer.copilot.emptyBody")}
              actions={
                <button type="button" className="btn sm primary" onClick={startNewComputerAgent}>
                  <Icon name="edit" cls="xs" />
                  <span>{t("computer.copilot.newAgent")}</span>
                </button>
              }
            />
          </div>
        )}
      </div>
    </div>
  );

  if (isPhone) {
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        ariaLabel={t("computer.copilot.title")}
        detents={["half", "full"]}
        initialDetent="half"
        cls="comp-copilot-sheet"
      >
        {body}
      </BottomSheet>
    );
  }

  return (
    <aside
      className="comp-copilot-drawer"
      data-open={open ? "true" : "false"}
      aria-label={t("computer.copilot.title")}
      aria-hidden={!open}
      inert={!open ? true : undefined}
    >
      {open ? body : null}
    </aside>
  );
}
