// Lightweight MobileShell metadata and pure layout predicates kept separate from the 147 KB
// MobileShell UI tree so desktop and tablet boots never parse or evaluate mobile chrome code.
import type { MessageKey } from "@ramulus/i18n";
import type { DestId, MobileTabId, UiState } from "../state/ui-store.ts";

export const PLAN_DESTS: { id: DestId; label: MessageKey; desc: MessageKey }[] = [
  { id: "plans", label: "rail.plans", desc: "mobile.destDesc.plans" },
  { id: "history", label: "rail.history", desc: "mobile.destDesc.history" },
];

export const MOBILE_CREATE_TARGET = "mobile-create";

/** A restored desktop layout may still say "detail". The selected pane,
 * not the previous viewport's navigation mode, determines the Talk header. */
export function isMobileCompanionTalk(
  state: Pick<UiState, "dest" | "mobileTab">,
  activeKey: string | null,
  split: boolean,
): boolean {
  return (
    state.dest === "companion" &&
    state.mobileTab === "companion" &&
    !split &&
    !!activeKey?.startsWith("companion-talk:")
  );
}

/** Whether the active mobile Hub owns the viewport (full overlay) vs embeds live <Stage> below a strip. */
export function mobileHubCoversStage(mobileView: "hub" | "detail", mobileTab: MobileTabId): boolean {
  return mobileView === "hub" && (mobileTab === "workbench" || mobileTab === "create" || mobileTab === "more");
}

/** Whether the mobile top bar floats as translucent Liquid Glass over scrollable content. */
export function mobileTopBarFloats(
  mobileView: "hub" | "detail",
  mobileTab: MobileTabId,
  activeKey: string | null,
  isMobileSplit: boolean,
): boolean {
  if (mobileView === "hub") {
    return mobileHubCoversStage(mobileView, mobileTab) || mobileTab === "companion" || mobileTab === "computer";
  }
  if (isMobileSplit || !activeKey) return false;
  return (
    activeKey.startsWith("agent:") ||
    activeKey.startsWith("new:") ||
    activeKey.startsWith("companion-talk:") ||
    activeKey.startsWith("companion-empty:")
  );
}
