// Pure presentation and localization helpers for inline permission approval cards.
// Keeps native adapter options localized, eliminates duplicate command/detail chrome,
// and maps risk tiers to calm, plain-language user guidance.
import {
  type ApprovalRiskTier,
  type ApprovalRiskView,
  approvalCommandSummary,
  clampText,
  classifyApprovalRisk,
  type PermissionOption,
  redactApprovalText,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import type { T } from "../../i18n.tsx";
import type { IconName } from "../../icons.tsx";

export interface PresentedPermissionOption {
  label: string;
  hint: string;
  icon: IconName;
  isStopReject: boolean;
}

const KNOWN_OPTION_KEYS: Readonly<
  Record<
    string,
    {
      labelKey: MessageKey;
      hintKey: MessageKey;
      icon: IconName;
      isStopReject?: boolean;
    }
  >
> = {
  "allow once": {
    labelKey: "approval.opt.allowOnce",
    hintKey: "approval.optHint.allowOnce",
    icon: "check",
  },
  allow: {
    labelKey: "approval.opt.allowOnce",
    hintKey: "approval.optHint.allowOnce",
    icon: "check",
  },
  approve: {
    labelKey: "approval.opt.allowOnce",
    hintKey: "approval.optHint.allowOnce",
    icon: "check",
  },
  "allow for turn": {
    labelKey: "approval.opt.allowTurn",
    hintKey: "approval.optHint.allowTurn",
    icon: "check",
  },
  "allow for session": {
    labelKey: "approval.opt.allowSession",
    hintKey: "approval.optHint.allowSession",
    icon: "checks",
  },
  "allow for this session": {
    labelKey: "approval.opt.allowSession",
    hintKey: "approval.optHint.allowSession",
    icon: "checks",
  },
  "allow always": {
    labelKey: "approval.opt.allowAlways",
    hintKey: "approval.optHint.allowAlways",
    icon: "checks",
  },
  completed: {
    labelKey: "approval.opt.completed",
    hintKey: "approval.optHint.completed",
    icon: "check",
  },
  deny: {
    labelKey: "approval.opt.deny",
    hintKey: "approval.optHint.deny",
    icon: "x",
  },
  reject: {
    labelKey: "approval.opt.deny",
    hintKey: "approval.optHint.deny",
    icon: "x",
  },
  "deny always": {
    labelKey: "approval.opt.denyAlways",
    hintKey: "approval.optHint.denyAlways",
    icon: "x",
  },
  "reject always": {
    labelKey: "approval.opt.denyAlways",
    hintKey: "approval.optHint.denyAlways",
    icon: "x",
  },
  "deny and stop turn": {
    labelKey: "approval.opt.denyStop",
    hintKey: "approval.optHint.denyStop",
    icon: "stop",
    isStopReject: true,
  },
  cancel: {
    labelKey: "approval.opt.cancel",
    hintKey: "approval.optHint.cancel",
    icon: "stop",
    isStopReject: true,
  },
  "\u5141\u8bb8\u4e00\u6b21": {
    labelKey: "approval.opt.allowOnce",
    hintKey: "approval.optHint.allowOnce",
    icon: "check",
  },
  "\u5141\u8bb8": {
    labelKey: "approval.opt.allowOnce",
    hintKey: "approval.optHint.allowOnce",
    icon: "check",
  },
  "\u672c\u6b21\u4f1a\u8bdd\u5185\u5141\u8bb8": {
    labelKey: "approval.opt.allowSession",
    hintKey: "approval.optHint.allowSession",
    icon: "checks",
  },
  "\u672c\u6b21\u4f1a\u8bdd\u5141\u8bb8": {
    labelKey: "approval.opt.allowSession",
    hintKey: "approval.optHint.allowSession",
    icon: "checks",
  },
  "\u603b\u662f\u5141\u8bb8\u6b64\u5de5\u5177": {
    labelKey: "approval.opt.allowAlways",
    hintKey: "approval.optHint.allowAlways",
    icon: "checks",
  },
  "\u59cb\u7ec8\u5141\u8bb8": {
    labelKey: "approval.opt.allowAlways",
    hintKey: "approval.optHint.allowAlways",
    icon: "checks",
  },
  "\u62d2\u7edd": {
    labelKey: "approval.opt.deny",
    hintKey: "approval.optHint.deny",
    icon: "x",
  },
};

/**
 * Localizes standard English option labels emitted by native adapters (Codex, Claude, ACP, Pi)
 * while preserving custom or already-localized labels untouched, and attaches semantic icons and hints.
 */
export function localizePermissionOption(option: PermissionOption, t: T): PresentedPermissionOption {
  const rawLabel = option.label.trim();
  const normalized = rawLabel.toLowerCase().replace(/\s+/g, " ");
  const known = KNOWN_OPTION_KEYS[normalized];
  if (known) {
    return {
      label: t(known.labelKey),
      hint: t(known.hintKey),
      icon: known.icon,
      isStopReject: Boolean(known.isStopReject),
    };
  }

  const isStopReject = option.id === "cancel" || option.id === "deny_interrupt" || option.id === "abort_turn";
  if (option.kind === "allow_once") {
    return {
      label: rawLabel || t("approval.opt.allowOnce"),
      hint: t("approval.optHint.allowOnce"),
      icon: "check",
      isStopReject: false,
    };
  }
  if (option.kind === "allow_always") {
    return {
      label: rawLabel || t("approval.opt.allowSession"),
      hint: t("approval.optHint.allowSession"),
      icon: "checks",
      isStopReject: false,
    };
  }
  if (option.kind === "reject_always") {
    return {
      label: rawLabel || t("approval.opt.denyAlways"),
      hint: t("approval.optHint.denyAlways"),
      icon: "x",
      isStopReject: false,
    };
  }
  return {
    label: rawLabel || t(isStopReject ? "approval.opt.denyStop" : "approval.opt.deny"),
    hint: t(isStopReject ? "approval.optHint.denyStop" : "approval.optHint.deny"),
    icon: isStopReject ? "stop" : "x",
    isStopReject,
  };
}

/** Returns the plain-language risk & impact guidance key for an approval card. */
export function approvalGuidanceKey(riskTier: ApprovalRiskTier): MessageKey {
  switch (riskTier) {
    case "read":
      return "approval.guide.read";
    case "write":
      return "approval.guide.write";
    case "execute":
      return "approval.guide.execute";
    case "high_risk":
      return "approval.guide.high_risk";
  }
}

function normalizeInlineText(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ");
}

/**
 * Returns true when `technicalDetail` repeats only the command or summary already shown
 * in the approval card body, preventing noisy duplicate `<Disclosure>` rows.
 */
export function isRedundantTechnicalDetail(
  technicalDetail: string | null | undefined,
  context: {
    command?: string | null | undefined;
    summary?: string | null | undefined;
  },
): boolean {
  const normDetail = normalizeInlineText(technicalDetail);
  if (!normDetail) return true;
  const strippedDetail = normDetail.replace(/^\$\s+/, "").replace(/^(?:command|cmd)\s*:\s*/i, "");
  const normCmd = normalizeInlineText(context.command).replace(/^\$\s+/, "");
  if (normCmd && (normDetail === normCmd || strippedDetail === normCmd)) {
    return true;
  }
  const normSummary = normalizeInlineText(context.summary);
  if (normSummary && (normDetail === normSummary || strippedDetail === normSummary)) {
    return true;
  }
  return false;
}

/** Older Hosts may have saved an 80-character preview. Keep their original risk decision. */
export function approvalSummary(view: ApprovalRiskView, title: string, t: T): string {
  if (view.command && view.actionKind === "run_command") {
    const key = view.riskTier === "high_risk" ? "approval.summary.highRiskCommand" : "approval.summary.runCommand";
    return t(key, { command: approvalCommandSummary(view.command) });
  }
  if (view.summaryKey) {
    const translated = t(view.summaryKey as MessageKey, view.summaryParams);
    if (translated && translated !== view.summaryKey) return redactApprovalText(translated);
  }
  return redactApprovalText(view.summaryFallback || t("approval.request", { title }));
}

export function approvalReason(detail: string | null | undefined, command: string | null): string | null {
  if (!command || !detail || isRedundantTechnicalDetail(detail, { command })) return null;
  const line = detail.trim().split("\n", 1)[0]?.trim();
  if (!line || /^(?:[[{$]|(?:command|cmd|cwd)\s*:)/i.test(line) || command.includes(line)) return null;
  return clampText(redactApprovalText(line), 240);
}

/** Compact cards may also be rendered from an older Host's pending preview. */
export function pendingApprovalText(
  item: { title: string; detail: string | null; riskView?: ApprovalRiskView | null | undefined },
  t: T,
  view = item.riskView ?? classifyApprovalRisk(item),
): string {
  const summary = approvalSummary(view, item.title, t);
  const detail = view.command
    ? approvalReason(item.detail, view.command)
    : item.detail && redactApprovalText(item.detail);
  return detail && !summary.includes(detail) ? `${summary} · ${detail}` : summary;
}
