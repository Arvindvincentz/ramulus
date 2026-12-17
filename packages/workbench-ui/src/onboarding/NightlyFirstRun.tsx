import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardStep } from "../ui/Wizard.tsx";

type NightlyStartPath = "fresh" | "import" | "pair";

const FIRST_RUN_STORAGE_KEY = "ramulus.nightly.first-run.v1";

function readFirstRunChoice(): string | null {
  try {
    return localStorage.getItem(FIRST_RUN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveFirstRunChoice(choice: NightlyStartPath): void {
  try {
    localStorage.setItem(FIRST_RUN_STORAGE_KEY, choice);
  } catch {
    // Continue for this session when storage is unavailable.
  }
}

function NightlyStartChoice({
  showPair,
  onChoose,
}: {
  showPair: boolean;
  onChoose: (choice: NightlyStartPath) => void;
}) {
  const t = useT();
  const [choice, setChoice] = useState<NightlyStartPath>("fresh");
  return (
    <div className="wiz-form" data-nightly-first-run>
      <WizardStep stepKey="start">
        <WizardHead
          title={t("nightly.firstRun.title")}
          sub={t(showPair ? "nightly.firstRun.sub" : "nightly.firstRun.subNoPair")}
        />
        <WizardOptionGroup label={t("nightly.firstRun.choiceLabel")}>
          <WizardOptionCard
            compact
            icon="sparkles"
            selected={choice === "fresh"}
            onSelect={() => setChoice("fresh")}
            title={t("nightly.firstRun.freshTitle")}
            description={t("nightly.firstRun.freshSub")}
          />
          <WizardOptionCard
            compact
            icon="importData"
            selected={choice === "import"}
            onSelect={() => setChoice("import")}
            title={t("nightly.firstRun.importTitle")}
            description={t("nightly.firstRun.importSub")}
          />
          {showPair ? (
            <WizardOptionCard
              compact
              icon="server"
              selected={choice === "pair"}
              onSelect={() => setChoice("pair")}
              title={t("nightly.firstRun.pairTitle")}
              description={t("nightly.firstRun.pairSub")}
            />
          ) : null}
        </WizardOptionGroup>
        {choice === "pair" ? (
          <div className="notice att" role="alert">
            <Icon name="info" cls="sm" />
            <span>{t("nightly.firstRun.pairLiveWarning")}</span>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        primaryType="button"
        primaryArrow
        primaryLabel={t(`nightly.firstRun.continue.${choice}`)}
        onPrimary={() => onChoose(choice)}
      />
    </div>
  );
}

export function NightlyFirstRun() {
  const api = useShell();
  const t = useT();
  const apiRef = useRef(api);
  const tRef = useRef(t);
  const opened = useRef(false);
  apiRef.current = api;
  tRef.current = t;

  useEffect(() => {
    if (api.platform.distribution !== "nightly" || opened.current || readFirstRunChoice()) return;
    const canPair = Boolean(apiRef.current.platform.remoteHosts);
    let handled = false;
    let closeDialog: (() => void) | undefined;
    const openChoice = (next: NightlyStartPath, close: () => void) => {
      if (handled || (next === "pair" && !apiRef.current.platform.remoteHosts)) return;
      handled = true;
      saveFirstRunChoice(next);
      close();
      const currentApi = apiRef.current;
      if (next === "fresh") {
        if (!currentApi.ui.getState().onboarded) currentApi.openOnboarding();
      } else if (next === "import") {
        currentApi.openSettings("data", "set.backup.import");
      } else {
        void import("../settings/host/HostConnections.tsx").then(({ openPairRemoteHostDialog }) =>
          openPairRemoteHostDialog(currentApi, {
            confirmationNotice: tRef.current("nightly.firstRun.pairConfirmNotice"),
          }),
        );
      }
    };

    const dismiss = () => {
      if (handled) return;
      handled = true;
      saveFirstRunChoice("fresh");
      const currentApi = apiRef.current;
      if (!currentApi.ui.getState().onboarded) queueMicrotask(() => apiRef.current.openOnboarding());
    };

    const openTimer = setTimeout(() => {
      if (handled || opened.current) return;
      opened.current = true;
      closeDialog = api.overlays.dialog(
        (close) => <NightlyStartChoice showPair={canPair} onChoose={(next) => openChoice(next, close)} />,
        { title: tRef.current("nightly.firstRun.dialogTitle"), cls: "wiz", onClose: dismiss },
      );
    }, 0);
    return () => {
      clearTimeout(openTimer);
      handled = true;
      if (closeDialog) {
        opened.current = false;
        closeDialog();
      }
    };
  }, [api.overlays, api.platform.distribution]);

  return null;
}
