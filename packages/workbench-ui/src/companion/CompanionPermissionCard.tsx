// Thin Companion adapter over the shared `<ApprovalRequestCard>` primitive (zero duplicate approval chrome).
import { type ApprovalRiskTier, type CompanionPendingPermission, classifyApprovalRisk } from "@ramulus/core";
import { useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { type ApprovalActionOption, ApprovalRequestCard } from "../ui/ApprovalRequestCard.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { approvalGuidanceKey, approvalReason, approvalSummary } from "../workbench/model/approval-guidance.ts";

export interface CompanionPermissionCardProps {
  permission: CompanionPendingPermission;
  compact?: boolean;
  onAnswer: (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") => Promise<unknown>;
  onUpgradeAndApprove?: ((turnId: string, requestId: string) => Promise<unknown>) | undefined;
}

const VALID_TIERS = new Set<ApprovalRiskTier>(["read", "write", "execute", "high_risk"]);

export function CompanionPermissionCard({
  permission,
  compact = false,
  onAnswer,
  onUpgradeAndApprove,
}: CompanionPermissionCardProps) {
  const t = useT();
  const api = useShell();
  const [busy, setBusy] = useState<"allow" | "allow_always" | "deny" | "upgrade_full" | null>(null);

  const risk = useMemo(
    () =>
      permission.risk ??
      classifyApprovalRisk({
        title: permission.action,
        command: permission.command,
        detail: permission.detail,
      }),
    [permission.action, permission.command, permission.detail, permission.risk],
  );

  const riskTier: ApprovalRiskTier = VALID_TIERS.has(risk.riskTier as ApprovalRiskTier)
    ? (risk.riskTier as ApprovalRiskTier)
    : "execute";
  const summaryText = approvalSummary(risk, permission.action, t);
  const command = risk.command || permission.command || null;
  const techDetail = permission.detail || risk.technicalDetail || null;

  const submit = async (decision: "allow" | "allow_always" | "deny") => {
    if (busy) return;
    setBusy(decision);
    triggerHaptic(api.platform, api.ui, decision === "deny" ? "warning" : "selection");
    try {
      await onAnswer(permission.turnId, permission.requestId, decision);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusy(null);
    }
  };

  const submitUpgrade = async () => {
    if (busy || !onUpgradeAndApprove) return;
    setBusy("upgrade_full");
    triggerHaptic(api.platform, api.ui, "success");
    try {
      await onUpgradeAndApprove(permission.turnId, permission.requestId);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusy(null);
    }
  };

  const isHighRisk = riskTier === "high_risk";
  const actions: ApprovalActionOption[] = [
    {
      id: "allow",
      label: t("companion.permission.allowOnce"),
      hint: t("approval.optHint.allowOnce"),
      icon: "check",
      variant: "primary",
      busy: busy === "allow",
      disabled: busy !== null,
      onClick: () => void submit("allow"),
    },
    {
      id: "deny",
      label: t("companion.permission.deny"),
      hint: t("approval.optHint.deny"),
      icon: "x",
      variant: "reject",
      busy: busy === "deny",
      disabled: busy !== null,
      onClick: () => void submit("deny"),
    },
    ...(permission.allowAlways
      ? [
          {
            id: "allow_always",
            label: t("companion.permission.allowAlways"),
            hint: t("approval.optHint.allowAlways"),
            icon: "checks" as const,
            variant: "default" as const,
            busy: busy === "allow_always",
            disabled: busy !== null,
            onClick: () => void submit("allow_always"),
          },
        ]
      : []),
    ...(onUpgradeAndApprove && !isHighRisk
      ? [
          {
            id: "upgrade_full",
            label: t("approval.upgradeFull"),
            hint: t("approval.optHint.upgradeFull"),
            icon: "unlock" as const,
            variant: "default" as const,
            busy: busy === "upgrade_full",
            disabled: busy !== null,
            onClick: () => void submitUpgrade(),
          },
        ]
      : []),
  ];

  const overflowActions: MenuItem[] =
    onUpgradeAndApprove && isHighRisk
      ? [
          {
            label: t("approval.upgradeFull"),
            sub: t("approval.optHint.upgradeFull"),
            icon: "unlock",
            run: () => void submitUpgrade(),
          },
        ]
      : [];

  return (
    <ApprovalRequestCard
      riskTier={riskTier}
      summary={summaryText}
      reason={approvalReason(permission.detail, command)}
      guide={t(approvalGuidanceKey(riskTier))}
      command={command}
      targetPaths={risk.targetPaths}
      cwd={risk.cwd}
      technicalDetail={techDetail !== command ? techDetail : null}
      compact={compact}
      actions={actions}
      overflowActions={overflowActions.length > 0 ? overflowActions : undefined}
      onCopy={(text) => {
        void writeClipboardText(text).then((ok) => {
          if (ok) api.overlays.toast(t("msg.copied"));
        });
      }}
      ariaLabel={t("companion.permission.title")}
    />
  );
}
