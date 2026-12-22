import type { AuthSessionView } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import { copyClientText, openExternalUrl } from "../../platform-io.ts";
import { WizardHead } from "../../ui/Wizard.tsx";

function formatCountdown(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

/** The Host still owns the session. A locally elapsed code only disables reuse until retry or a new Host event. */
export function AuthDeviceCode({
  code: { verificationUrl, userCode, expiresAt },
  createdAt,
  platform,
  busy,
  onRetry,
}: {
  code: NonNullable<AuthSessionView["deviceCode"]>;
  createdAt: number;
  platform: WorkbenchPlatform;
  busy: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  const [copyResult, setCopyResult] = useState<boolean | null>(null);
  const remaining = expiresAt === null ? null : Math.max(0, expiresAt - now);
  const fraction = expiresAt && remaining ? Math.min(1, remaining / Math.max(1, expiresAt - createdAt)) : 0;

  useEffect(() => {
    if (!remaining) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(remaining, 1000));
    return () => clearTimeout(timer);
  }, [remaining]);

  useEffect(() => {
    if (!copyResult) return;
    const timer = setTimeout(() => setCopyResult(null), 1800);
    return () => clearTimeout(timer);
  }, [copyResult]);

  function copy(open: boolean) {
    if (expiresAt !== null && expiresAt <= Date.now()) {
      setNow(Date.now());
      return;
    }
    // Keep both operations in the user gesture so a browser can open the authorization tab.
    void copyClientText(userCode, platform).then(setCopyResult);
    if (open) openExternalUrl(verificationUrl, platform);
  }

  if (remaining === 0) {
    return (
      <div className="auth-wait-box" role="status">
        <Icon name="clock" cls="md" />
        <WizardHead title={t("auth.deviceCodeExpired")} />
        <button type="button" className="btn primary" disabled={busy} onClick={onRetry}>
          <Icon name="reload" cls="xs" />
          {t("auth.retry")}
        </button>
      </div>
    );
  }

  return (
    <>
      <WizardHead title={t("auth.deviceCodeTitle")} sub={verificationUrl} />
      <div className="auth-code-hero">
        <div className="auth-code-row">
          <code className="auth-code-value" dir="ltr">
            {userCode}
          </code>
          <button
            type="button"
            className="ibtn"
            aria-label={t("common.copy")}
            data-tip={t("common.copy")}
            disabled={busy}
            onClick={() => copy(false)}
          >
            <Icon name={copyResult ? "check" : "copy"} cls="sm" />
          </button>
        </div>
        {remaining !== null ? (
          <div className={`auth-code-countdown${fraction <= 0.2 ? " is-low" : ""}`}>
            <div className="auth-code-bar">
              <div className="auth-code-bar-fill" style={{ transform: `scaleX(${fraction})` }} />
            </div>
            <small>{t("auth.deviceCodeExpires", { time: formatCountdown(remaining) })}</small>
          </div>
        ) : null}
        <button type="button" className="btn primary" disabled={busy} onClick={() => copy(true)}>
          <Icon name="externalLink" cls="sm" />
          {t("auth.deviceCodeCopyOpen")}
        </button>
        <span role="status" className="auth-copy-status">
          {copyResult === null ? null : t(copyResult ? "auth.deviceCodeCopied" : "common.copyFailed")}
        </span>
      </div>
    </>
  );
}
