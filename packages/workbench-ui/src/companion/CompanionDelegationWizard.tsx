// Guided Companion Delegation Wizard (.dlg.wiz) using shared WizardOptionCard primitives
// for local & Peer Host Companions.
import type { CompanionSummary } from "@ramulus/core";
import { DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardSection } from "../ui/Wizard.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import {
  type CompanionDelegationTarget,
  rawCompanionId,
  useCompanionDelegations,
  useCompanionsDirectory,
} from "./use-companion.ts";

interface CompanionDelegationWizardProps {
  companionId: string;
  matterId?: string | null | undefined;
  initialTitle?: string | undefined;
  onCancel: () => void;
  onStarted?: ((delegationId: string) => void) | undefined;
}

type DelegationOption = CompanionDelegationTarget | CompanionSummary;

function targetSelectionKey(tgt: Pick<DelegationOption, "hostId" | "companionId">): string {
  return `${tgt.hostId}:${rawCompanionId(tgt.companionId)}`;
}

function isTargetEligible(tgt: DelegationOption): boolean {
  return "eligible" in tgt ? tgt.eligible !== false : true;
}

function CompanionDelegationWizard({
  companionId,
  matterId,
  initialTitle,
  onCancel,
  onStarted,
}: CompanionDelegationWizardProps) {
  const t = useT();
  const { allCompanions, hostGroups } = useCompanionsDirectory();
  const { targets, refreshTargets, startDelegation } = useCompanionDelegations(companionId);

  const [title, setTitle] = useState(initialTitle ?? "");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshTargets();
  }, [refreshTargets]);

  const rawSelfId = rawCompanionId(companionId);
  const currentSummary = useMemo(
    () =>
      allCompanions.find((c) => c.companionId === companionId || rawCompanionId(c.companionId) === rawSelfId) ?? null,
    [allCompanions, companionId, rawSelfId],
  );
  const currentHostId = currentSummary?.hostId ?? null;

  const options = useMemo<DelegationOption[]>(() => {
    const isSelf = (tgt: Pick<DelegationOption, "hostId" | "companionId">) =>
      rawCompanionId(tgt.companionId) === rawSelfId && (!currentHostId || tgt.hostId === currentHostId);
    const filteredTargets = targets.filter((tgt) => !isSelf(tgt));
    if (filteredTargets.length > 0) return filteredTargets;
    return allCompanions.filter((c) => !isSelf(c) && c.status !== "archived");
  }, [allCompanions, currentHostId, rawSelfId, targets]);

  const [selectedTargetKey, setSelectedTargetKey] = useState<string>("");
  const firstEligible = useMemo(() => options.find(isTargetEligible) ?? null, [options]);
  const activeTarget = useMemo(() => {
    if (selectedTargetKey) {
      const hit = options.find((o) => targetSelectionKey(o) === selectedTargetKey && isTargetEligible(o));
      if (hit) return hit;
    }
    return firstEligible;
  }, [firstEligible, options, selectedTargetKey]);
  const activeTargetKey = activeTarget ? targetSelectionKey(activeTarget) : "";

  const canSubmit = Boolean(activeTarget && isTargetEligible(activeTarget) && title.trim() && brief.trim() && !busy);

  const handleSubmit = async () => {
    if (!activeTarget || !isTargetEligible(activeTarget) || !title.trim() || !brief.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await startDelegation({
        toCompanion: {
          hostId: activeTarget.hostId,
          dataEpoch: activeTarget.dataEpoch,
          companionId: rawCompanionId(activeTarget.companionId),
        },
        title: title.trim(),
        brief: brief.trim(),
        ...(matterId ? { matterId } : {}),
      });
      if (res.error) {
        setError(res.error);
        return;
      }
      const delId = (res.receipt?.result as { delegationId?: string } | undefined)?.delegationId ?? "";
      onStarted?.(delId);
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardHead title={t("companion.delegate.wizardTitle")} sub={t("companion.delegate.wizardSub")} />

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </div>
        ) : null}

        <WizardSection title={t("companion.delegate.title")}>
          {options.length === 0 ? (
            <EmptyState surface="rail" scene="companion" title={t("companion.delegate.noTargets")} />
          ) : (
            <WizardOptionGroup mode="radio" label={t("companion.delegate.title")}>
              {options.map((tgt) => {
                const key = targetSelectionKey(tgt);
                const rawTgtId = rawCompanionId(tgt.companionId);
                const full = allCompanions.find(
                  (c) => c.hostId === tgt.hostId && rawCompanionId(c.companionId) === rawTgtId,
                );
                const hostName =
                  ("hostName" in tgt && tgt.hostName) ||
                  hostGroups.find((g) => g.hostId === tgt.hostId)?.hostName ||
                  tgt.hostId;
                const transport = "transportMode" in tgt ? tgt.transportMode : "local";
                const eligible = isTargetEligible(tgt);
                const ineligibleReason = "ineligibleReason" in tgt ? tgt.ineligibleReason : null;
                const badge =
                  transport === "local"
                    ? t("companion.delegate.localBadge")
                    : `${hostName} · ${t(`companion.delegate.mode.${transport}`)}`;
                const description = !eligible && ineligibleReason ? `${badge} · ${ineligibleReason}` : badge;
                return (
                  <WizardOptionCard
                    key={key}
                    selected={activeTargetKey === key}
                    disabled={!eligible}
                    onSelect={() => {
                      if (eligible) setSelectedTargetKey(key);
                    }}
                    leading={
                      <CompanionAvatar
                        companionId={full?.companionId}
                        appearance={full?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                        size={32}
                      />
                    }
                    title={tgt.name}
                    description={description}
                    compact
                  />
                );
              })}
            </WizardOptionGroup>
          )}
        </WizardSection>

        <WizardSection title={t("companion.delegate.titleLabel")}>
          <input
            className="input"
            value={title}
            placeholder={t("companion.delegate.titlePlaceholder")}
            onChange={(e) => setTitle(e.target.value)}
          />
        </WizardSection>

        <WizardSection title={t("companion.delegate.briefLabel")}>
          <textarea
            className="input"
            rows={4}
            value={brief}
            placeholder={t("companion.delegate.briefPlaceholder")}
            onChange={(e) => setBrief(e.target.value)}
          />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onCancel}
        primaryType="button"
        primaryLabel={t("companion.delegate.start")}
        primaryDisabled={!canSubmit}
        onPrimary={() => void handleSubmit()}
      />
    </div>
  );
}

export function openCompanionDelegationWizard(
  api: ShellApi,
  opts: {
    companionId: string;
    matterId?: string | null | undefined;
    initialTitle?: string | undefined;
    onStarted?: ((delegationId: string) => void) | undefined;
  },
): void {
  triggerHaptic(api.platform, api.ui, "selection");
  api.overlays.dialog(
    (close) => (
      <CompanionDelegationWizard
        companionId={opts.companionId}
        matterId={opts.matterId}
        initialTitle={opts.initialTitle}
        onCancel={close}
        onStarted={opts.onStarted}
      />
    ),
    {
      title: api.t("companion.delegate.wizardTitle"),
      cls: "wiz",
    },
  );
}
