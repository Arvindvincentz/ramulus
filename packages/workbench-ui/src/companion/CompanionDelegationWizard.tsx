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
import { type CompanionDelegationTarget, useCompanionDelegations, useCompanionsDirectory } from "./use-companion.ts";

interface CompanionDelegationWizardProps {
  companionId: string;
  matterId?: string | null | undefined;
  initialTitle?: string | undefined;
  onCancel: () => void;
  onStarted?: ((delegationId: string) => void) | undefined;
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

  const options = useMemo<Array<CompanionDelegationTarget | CompanionSummary>>(() => {
    const filteredTargets = targets.filter((tgt) => tgt.companionId !== companionId);
    if (filteredTargets.length > 0) return filteredTargets;
    return allCompanions.filter((c) => c.companionId !== companionId && c.status !== "archived");
  }, [allCompanions, companionId, targets]);

  const [selectedTargetId, setSelectedTargetId] = useState<string>("");
  const activeTargetId =
    selectedTargetId && options.some((o) => o.companionId === selectedTargetId)
      ? selectedTargetId
      : (options[0]?.companionId ?? "");
  const selectedTarget = options.find((o) => o.companionId === activeTargetId) ?? null;

  const canSubmit = Boolean(selectedTarget && title.trim() && brief.trim() && !busy);

  const handleSubmit = async () => {
    if (!selectedTarget || !title.trim() || !brief.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await startDelegation({
        toCompanion: {
          hostId: selectedTarget.hostId,
          dataEpoch: selectedTarget.dataEpoch,
          companionId: selectedTarget.companionId,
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
                const full = allCompanions.find((c) => c.companionId === tgt.companionId);
                const hostName = hostGroups.find((g) => g.hostId === tgt.hostId)?.hostName ?? tgt.hostId;
                const transport = "transportMode" in tgt ? tgt.transportMode : "local";
                const badge =
                  transport === "local"
                    ? t("companion.delegate.localBadge")
                    : `${hostName} · ${t(`companion.delegate.mode.${transport}`)}`;
                return (
                  <WizardOptionCard
                    key={`${tgt.hostId}:${tgt.companionId}`}
                    selected={activeTargetId === tgt.companionId}
                    onSelect={() => setSelectedTargetId(tgt.companionId)}
                    leading={
                      <CompanionAvatar
                        companionId={full?.companionId}
                        appearance={full?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                        size={32}
                      />
                    }
                    title={tgt.name}
                    description={badge}
                    compact
                  />
                );
              })}
            </WizardOptionGroup>
          )}
        </WizardSection>

        <WizardSection title={t("common.name")}>
          <input
            className="input"
            value={title}
            placeholder={t("companion.matters.newPlaceholder")}
            onChange={(e) => setTitle(e.target.value)}
          />
        </WizardSection>

        <WizardSection title={t("companion.matters.newPrompt")}>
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
