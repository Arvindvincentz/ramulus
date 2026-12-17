// Lightweight MobileShell metadata and pure layout predicates kept separate from the 147 KB
// MobileShell UI tree so desktop and tablet boots never parse or evaluate mobile chrome code.
import type { MessageKey } from "@ramulus/i18n";
import type { DestId, MobileTabId, UiState } from "../state/ui-store.ts";

export const PLAN_DESTS: { id: DestId; label: MessageKey; desc: MessageKey }[] = [
  { id: "plans", label: "rail.plans", desc: "mobile.destDesc.plans" },
  { id: "history", label: "rail.history", desc: "mobile.destDesc.history" },
];

export const MOBILE_CREATE_TARGET = "mobile-create";

/** Only an open conversation owns the floating phone header. A cached Talk tab may sit behind the list. */
export function isMobileCompanionTalk(
  state: Pick<UiState, "dest" | "mobileTab" | "mobileView">,
  activeKey: string | null,
  split: boolean,
): boolean {
  return (
    state.dest === "companion" &&
    state.mobileTab === "companion" &&
    state.mobileView === "detail" &&
    !split &&
    !!activeKey?.startsWith("companion-talk:")
  );
}

/** Whether the active mobile Hub owns the viewport (full overlay) vs embeds live <Stage> below a strip. */
export function mobileHubCoversStage(mobileView: "hub" | "detail", mobileTab: MobileTabId): boolean {
  return mobileView === "hub" && mobileTab !== "computer";
}

/** Whether the mobile top bar floats as translucent Liquid Glass over scrollable content. */
export function mobileTopBarFloats(
  mobileView: "hub" | "detail",
  mobileTab: MobileTabId,
  activeKey: string | null,
  isMobileSplit: boolean,
): boolean {
  if (isMobileSplit && mobileTab === "companion") return false;
  if (mobileView === "hub") return true;
  if (isMobileSplit || !activeKey) return false;
  return (
    activeKey.startsWith("agent:") ||
    activeKey.startsWith("new:") ||
    activeKey.startsWith("companion-talk:") ||
    activeKey.startsWith("companion-empty:")
  );
}
