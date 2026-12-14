// Tier-3 Frosted Glass Browser Co-Pilot Drawer: keeps live Agent conversation, 1-tap page context insertion,
// capture/annotation launch, and Browser-bound Agent creation right beside the active Browser session.
import { memo, useEffect, useMemo, useState } from "react";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { AgentMark, Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { BottomSheet } from "../../ui/BottomSheet.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { openAgentDraftWithContext } from "../actions.tsx";
import { Conversation } from "../Conversation.tsx";
import { useAgentLabel } from "../labels.ts";
import { sendVisualContextToAgent } from "../visual-context.ts";

export interface BrowserCoPilotDrawerProps {
  open: boolean;
  isPhone: boolean;
  sessionId: string | null;
  url: string;
  title: string;
  viewportLabel?: string | null;
  sessionAgentId: string | null;
  workspaceId: string | null;
  onCapture(): void;
  onSendDiagnostics?: (() => void) | undefined;
  onClose(): void;
}

export const BrowserCoPilotDrawer = memo(function BrowserCoPilotDrawer(props: BrowserCoPilotDrawerProps) {
  const t = useT();
  const { open, isPhone, onClose } = props;

  if (isPhone) {
    if (!open) return null;
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        ariaLabel={t("browser.copilot.title")}
        detents={["half", "full"]}
        initialDetent="half"
        cls="comp-copilot-sheet"
      >
        <BrowserCoPilotDrawerBody {...props} />
      </BottomSheet>
    );
  }

  return (
    <aside
      className="comp-copilot-drawer wbb-copilot-drawer"
      data-open={open ? "true" : "false"}
      aria-label={t("browser.copilot.title")}
      aria-hidden={!open}
      inert={!open ? true : undefined}
    >
      {open ? <BrowserCoPilotDrawerBody {...props} /> : null}
    </aside>
  );
});

function BrowserCoPilotDrawerBody({
  isPhone,
  sessionId,
  url,
  title,
  viewportLabel,
  sessionAgentId,
  workspaceId,
  onCapture,
  onSendDiagnostics,
  onClose,
}: BrowserCoPilotDrawerProps) {
  const api = useShell();
  const t = useT();
  const label = useAgentLabel();
  const agents = useHostTree((s) => s.agents);
  const workspaces = useHostTree((s) => s.workspaces);

  const defaultWsId =
    workspaceId ?? workspaces.find((w) => !w.archived && w.role !== "companion")?.id ?? workspaces[0]?.id ?? null;

  const candidateAgents = useMemo(() => {
    return agents
      .filter(
        (a) => !a.archived && !a.parentId && (!defaultWsId || a.workspaceId === defaultWsId || a.id === sessionAgentId),
      )
      .sort((a, b) => Number(b.id === sessionAgentId) - Number(a.id === sessionAgentId) || b.updatedAt - a.updatedAt);
  }, [agents, defaultWsId, sessionAgentId]);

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

  const startNewBrowserAgent = () => {
    if (!defaultWsId) return;
    onClose();
    openAgentDraftWithContext(api, defaultWsId, "", undefined, {
      guidanceScenario: "browser",
      browserSessionId: sessionId,
    });
  };

  const insertPageContext = async () => {
    if (!activeAgent) {
      startNewBrowserAgent();
      return;
    }
    await sendVisualContextToAgent(
      api,
      {
        kind: "browser",
        sessionId,
        title: title || url,
        url,
        viewport: viewportLabel ?? null,
      },
      {
        workspaceId: defaultWsId,
        targetAgentId: activeAgent.id,
        stayInDrawer: true,
      },
    );
    api.overlays.toast(t("browser.copilot.insertedContext"), { kind: "ok" });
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
          label: t("browser.copilot.newAgent"),
          icon: "edit" as const,
          run: startNewBrowserAgent,
        },
      ],
      { align: "start" },
    );
  };

  return (
    <div className="comp-copilot-inner wbb-copilot-inner">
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
            <strong className="ell">{activeAgent ? activeAgent.title : t("browser.copilot.title")}</strong>
          )}
        </div>
        <div className="comp-copilot-acts">
          {url ? (
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("browser.copilot.insertContext")}
              aria-label={t("browser.copilot.insertContext")}
              onClick={() => void insertPageContext()}
            >
              <Icon name="link" cls="xs" />
            </button>
          ) : null}
          {url ? (
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("browser.capture")}
              aria-label={t("browser.capture")}
              onClick={() => {
                onClose();
                onCapture();
              }}
            >
              <Icon name="pen" cls="xs" />
            </button>
          ) : null}
          {onSendDiagnostics ? (
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("browser.copilot.sendDiagnostics")}
              aria-label={t("browser.copilot.sendDiagnostics")}
              onClick={onSendDiagnostics}
            >
              <Icon name="term" cls="xs" />
            </button>
          ) : null}
          {!isPhone ? (
            <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </header>

      {url ? (
        <div className="wbb-copilot-ctx-bar">
          <Icon name="globe" cls="xs" />
          <span className="ell">{title || url}</span>
          {sessionId ? <span className="mono wbb-copilot-ctx-id">{sessionId}</span> : null}
        </div>
      ) : null}

      <div className="comp-copilot-body">
        {activeAgent ? (
          <Conversation agentId={activeAgent.id} paneId="browser-copilot" />
        ) : (
          <div className="comp-copilot-empty">
            <EmptyState
              surface="section"
              scene="agent-tree"
              title={t("browser.copilot.empty")}
              body={t("browser.copilot.emptyBody")}
              actions={
                <button type="button" className="btn sm primary" onClick={startNewBrowserAgent}>
                  <Icon name="edit" cls="xs" />
                  <span>{t("browser.copilot.newAgent")}</span>
                </button>
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}
