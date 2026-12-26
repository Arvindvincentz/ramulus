import type { Agent } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { AgentMark, ExecMark, Icon } from "../icons.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { useAgentLabel } from "./labels.ts";

const RESUME_SETTLE_MS = 350;

// NewAgent keys this component by workspace. Keep only IDs so renames and
// attention changes come from the live rows, even while a suggestion settles.
export function DraftStarters({
  workspaceId,
  agents,
  onOpen,
}: {
  workspaceId: string;
  agents: readonly Agent[];
  onOpen: (agentId: string) => void;
}) {
  const t = useT();
  const label = useAgentLabel();
  const here = useMemo(() => agents.filter((a) => a.workspaceId === workspaceId && !a.archived), [agents, workspaceId]);
  const firstIdle = here.find((a) => !a.parentId && !a.attention && a.state === "idle");
  const [resumeId, setResumeId] = useState(firstIdle?.id);
  const [attentionId, setAttentionId] = useState(() => here.find((a) => a.attention)?.id);
  const need = here.find((a) => a.id === attentionId && a.attention) ?? here.find((a) => a.attention);
  if (attentionId !== need?.id) setAttentionId(need?.id);

  const resume = here.find((a) => a.id === resumeId && !a.parentId && !a.attention);
  const nextId = resume?.state === "idle" ? resume.id : firstIdle?.id;
  // Ignore short busy spells and flashes of idle between turns. Time the gap
  // itself so updates to other candidates cannot keep a busy link here forever.
  const busy = resume?.state === "running" || resume?.state === "pending";
  const settling = busy || (!resumeId && !!firstIdle);
  const settled = useDelayedPending(settling, RESUME_SETTLE_MS);
  if (resumeId !== nextId && (!settling || settled)) setResumeId(nextId);

  return (
    <fieldset className="starters" aria-label={t("draft.starters")} aria-hidden={!resume && !need}>
      {[resume, need].map((agent) =>
        agent ? (
          <button key={agent.id} type="button" className="starter" onClick={() => onOpen(agent.id)}>
            {agent.attention ? (
              <AgentMark agent={agent} label={label.mark(agent)} stateLabel={label.state(agent)} />
            ) : (
              <ExecMark executor={agent.executor} />
            )}
            <span className="ell">
              {agent.attention
                ? t(`draft.lead.${agent.attention}`, { title: agent.title })
                : t("draft.lead.idle", { title: agent.title, exec: label.execName(agent.executor) })}
            </span>
            <Icon name="arrowDiag" cls="sm go" />
          </button>
        ) : null,
      )}
    </fieldset>
  );
}
