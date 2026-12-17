import type { CompanionPublicMessage, CompanionStreamPhase, CompanionSummary, CompanionTurn } from "@ramulus/core";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { companionCopyItems } from "../model/entity-copy.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { useWebUpdateAttention } from "../shell/UpdateNotice.tsx";
import { panes } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { stripMarkdownForSpeech } from "../workbench/rich-copy.ts";
import { CompanionActivityLabel, turnActivityItems } from "./CompanionActivityLabel.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { resolveCompanionDisplayStatus } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import { type useCompanionVoice, usePatReaction } from "./use-companion.ts";

interface MobileCompanionHeaderProps {
  companion: CompanionSummary;
  turns: readonly CompanionTurn[];
  phase: CompanionStreamPhase | null;
  online: boolean;
  pendingPermissions: number;
  quiet: boolean;
  voice: ReturnType<typeof useCompanionVoice>;
  messages: readonly CompanionPublicMessage[];
  onOpenNavigation: () => void;
  onSearch: () => void;
}

/** Keep the active speaker and the current public activity in one stable touch target. */
export function MobileCompanionHeader({
  companion,
  turns,
  phase,
  online,
  pendingPermissions,
  quiet,
  voice,
  messages,
  onOpenNavigation,
  onSearch,
}: MobileCompanionHeaderProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { companionId, appearance, name } = companion;
  const updateAttention = useWebUpdateAttention();
  const drawerOpen = useUi((s) => s.sheet);
  const status = resolveCompanionDisplayStatus(companion, { phase, online, quiet, pendingPermissions });
  const inspectorOpen = useUi((s) => s.rightSheet);
  const pose = useLiveCompanionPose(companionId, status.pose, turns);
  const { pat, patTier, patted, squished, pressHandlers } = usePatReaction(
    appearance.speciesId,
    locale,
    appearance.customAvatar?.patLines,
  );

  function openActions(anchor: HTMLElement) {
    const items: MenuItem[] = phase ? [...turnActivityItems(api, phase), { sep: true }] : [];
    const tabs = api.dests.companion.tabs;
    const tabKey = api.activeKey();
    const count = panes(api.group(api.ui.getState()).root).reduce((total, pane) => total + pane.tabs.length, 0);
    if (tabs && tabKey && count > 1) {
      items.push({
        label: t("mobile.openTabs", { n: count }),
        icon: "panels",
        run: () =>
          void import("../shell/MobileShell.tsx").then(({ openMobileTabs }) => {
            if (anchor.isConnected && api.activeKey() === tabKey) openMobileTabs(api, tabs, tabKey, anchor);
          }),
      });
    }
    items.push(
      { label: t("companion.search.label"), icon: "search", run: onSearch },
      {
        label: t("companion.studio.title"),
        icon: "palette",
        run: () => openCompanionViewTab(api, "studio", { companionId }),
      },
      {
        label: t("companion.view.settings"),
        icon: "sliders",
        run: () => openCompanionViewTab(api, "settings", { companionId }),
      },
    );
    items.push({ sep: true }, ...companionCopyItems(api, companion), { sep: true });
    const last = messages.findLast((msg) => msg.role === "companion" && msg.text.trim());
    if (voice.speakingMessageId) {
      items.push({ label: t("companion.voice.stop"), icon: "stop", run: voice.stopSpeaking });
    } else if (last && voice.ttsEnabled) {
      const text = stripMarkdownForSpeech(last.text);
      if (text.trim())
        items.push({
          label: t("companion.voice.play"),
          icon: "volume",
          sub: text.slice(0, 72),
          run: () => voice.speak(last.messageId, text),
        });
    }
    items.push({ label: t("set.voice"), icon: "mic", run: () => api.openSettings("voice") });
    api.overlays.menu(anchor, items, { align: "center", side: "bottom" });
  }

  return (
    <header className="mob-top companion-mobile-header" data-floating="true">
      <button
        type="button"
        className="companion-mobile-control"
        data-act="toggle-left"
        aria-expanded={drawerOpen}
        aria-haspopup="dialog"
        aria-controls={drawerOpen ? "companion-navigation" : undefined}
        aria-label={t("companion.switcher.label")}
        aria-description={updateAttention ? t("updater.ready") : undefined}
        onClick={() => {
          triggerHaptic(api.platform, api.ui, "selection");
          onOpenNavigation();
        }}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="2.1"
        >
          <path d="M4 8h16M4 16h11" />
        </svg>
        {updateAttention ? <span className="mob-att-dot" data-tone="update" aria-hidden="true" /> : null}
      </button>

      <div className="companion-mobile-person">
        <button
          type="button"
          className="companion-mobile-portrait"
          aria-label={`${name} · ${t("companion.pat")}`}
          {...pressHandlers}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            pat();
          }}
        >
          <CompanionAvatar
            companionId={companionId}
            appearance={appearance}
            followWork
            state={pose}
            motion="hero"
            size={86}
            patted={patted}
            patTier={patTier}
            squished={squished}
          />
        </button>
        <button
          type="button"
          className="companion-mobile-identity"
          data-tone={status.tone}
          aria-haspopup="menu"
          onClick={(e) => openActions(e.currentTarget)}
        >
          <CompanionActivityLabel name={name} status={status} phase={phase} />
        </button>
      </div>

      <button
        type="button"
        className="companion-mobile-control"
        data-act="toggle-right"
        aria-label={t("mobile.inspector")}
        aria-pressed={inspectorOpen}
        aria-haspopup="dialog"
        onClick={() => {
          triggerHaptic(api.platform, api.ui, "selection");
          api.setRight(!inspectorOpen);
        }}
      >
        <Icon name="panelR" />
      </button>
    </header>
  );
}
