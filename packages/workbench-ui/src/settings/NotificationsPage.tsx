// Settings › Notifications: converged notification control center covering OS alerts,
// single-sound chime, honest Do Not Disturb & Quiet Hours, event filters, mobile and web badges,
// Host Mobile APNs/FCM push, and Cloud Web Push & Email alerts.
import { computeDndUntilPreset, type DndPreset, type RemoteAccessStatus, resolveActiveDndState } from "@ramulus/core";
import { useEffect, useId, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useLocale, useT } from "../i18n.tsx";
import {
  checkNotificationPermission,
  deliverAlertWithSingleSound,
  getNotificationPermissionState,
  type NotificationPermissionState,
  playGentleChime,
  requestNotificationPermission,
} from "../model/use-notifications.ts";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { type Prefs, useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { PageHead, Row, Seg, SetSection } from "./controls.tsx";
import { CloudPushAndEmailSection } from "./host/AccountSecurityPanel.tsx";
import { peekRemoteAccessStatus, primeRemoteAccessStatus, useLocalHostLive } from "./host/remote-access-resource.ts";

const DND_PRESETS: readonly DndPreset[] = ["off", "30m", "1h", "2h", "tomorrow", "indefinite"];

export function NotificationsPage() {
  const api = useShell();
  const t = useT();
  const resolvedLocale = useLocale();
  const prefs = useUi((s) => s.prefs);
  const [notifPerm, setNotifPerm] = useState<NotificationPermissionState>(() =>
    getNotificationPermissionState(api.platform),
  );
  const [pickedDndPreset, setPickedDndPreset] = useState<{ preset: DndPreset; until: number | null } | null>(null);

  // Local Host mobile background push (APNs/FCM) configuration (converged here from Remote Access).
  const remoteOnly = isRemoteOnlyPlatform(api.platform);
  const localHostLive = useLocalHostLive();
  const hasRemoteAccessApi = Boolean(
    !remoteOnly && api.host.client.getRemoteAccess && api.host.client.updateRemoteAccess,
  );
  const [remoteAccess, setRemoteAccess] = useState<RemoteAccessStatus | null>(() =>
    hasRemoteAccessApi ? peekRemoteAccessStatus(api.host) : null,
  );
  const [pushGatewayDraft, setPushGatewayDraft] = useState(() => remoteAccess?.config.pushGatewayUrl ?? "");
  const [pushBusy, setPushBusy] = useState(false);
  const pushGatewayInputId = useId();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    void checkNotificationPermission(api.platform).then((next) => {
      if (alive) setNotifPerm(next);
    });
    return () => {
      alive = false;
    };
  }, [api.platform]);

  useEffect(() => {
    if (!hasRemoteAccessApi || !localHostLive || !api.host.client.getRemoteAccess) return;
    let alive = true;
    void api.host.client
      .getRemoteAccess()
      .then((next) => {
        if (!alive) return;
        primeRemoteAccessStatus(api.host, next);
        setRemoteAccess(next);
        setPushGatewayDraft(next.config.pushGatewayUrl ?? "");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [api.host, hasRemoteAccessApi, localHostLive]);

  const patchNotify = (patch: Partial<Prefs["notifications"]>) => {
    api.ui.getState().set((s) => ({
      prefs: { ...s.prefs, notifications: { ...s.prefs.notifications, ...patch } },
    }));
    triggerHaptic(api.platform, api.ui, "selection");
  };

  const patchMobilePush = async (patch: { pushEnabled?: boolean; pushGatewayUrl?: string | null }) => {
    if (!api.host.client.updateRemoteAccess || pushBusy) return;
    setPushBusy(true);
    try {
      const updated = await api.host.client.updateRemoteAccess(patch);
      if (!mountedRef.current) return;
      primeRemoteAccessStatus(api.host, updated);
      setRemoteAccess(updated);
      setPushGatewayDraft(updated.config.pushGatewayUrl ?? "");
      triggerHaptic(api.platform, api.ui, "selection");
    } catch (err) {
      if (mountedRef.current) api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (mountedRef.current) setPushBusy(false);
    }
  };

  const dndState = resolveActiveDndState(prefs.notifications.dndUntil);
  const activeDndSegValue: DndPreset | "" =
    dndState === "off"
      ? "off"
      : dndState === "indefinite"
        ? "indefinite"
        : pickedDndPreset && pickedDndPreset.until === prefs.notifications.dndUntil
          ? pickedDndPreset.preset
          : "";
  const dndUntilLabel =
    dndState === "timed" && typeof prefs.notifications.dndUntil === "number"
      ? new Date(prefs.notifications.dndUntil).toLocaleTimeString(resolvedLocale, {
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : null;

  const eventFlags = [
    prefs.notifications.onAttention,
    prefs.notifications.onCompleted,
    prefs.notifications.onFailed,
    prefs.notifications.onCompanion,
    prefs.notifications.onPlanFailed,
    prefs.notifications.onHostAlert,
  ];
  const activeNotifyEvents = eventFlags.filter(Boolean).length;
  const totalNotifyEvents = eventFlags.length;

  return (
    <>
      <PageHead title={t("set.notifications")} />

      <SetSection setting="set.notify.section" title={t("set.notify.section")}>
        <Row setting="set.notify.enable" title={t("set.notify.enable")} sub={t("set.notify.enableSub")}>
          <div className="set-row-acts">
            {prefs.notifications.enabled && notifPerm === "prompt" ? (
              <button
                type="button"
                className="btn xs"
                onClick={async () => setNotifPerm(await requestNotificationPermission(api.platform))}
              >
                {t("set.notify.request")}
              </button>
            ) : null}
            {prefs.notifications.enabled && notifPerm === "denied" ? (
              <span className="set-status err">{t("set.notify.permissionDenied")}</span>
            ) : null}
            {prefs.notifications.enabled && api.platform.openSystemPrivacySettings ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => void api.platform.openSystemPrivacySettings?.("notifications").catch(() => {})}
              >
                {t("sysPerm.act.openSystemSettings")}
              </button>
            ) : null}
            {prefs.notifications.enabled ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={async () => {
                  const delivered = await deliverAlertWithSingleSound(api.platform, prefs.notifications.sound, {
                    title: "Ramulus",
                    body: t("set.notify.testSent"),
                    tag: "ramulus:test",
                  });
                  api.overlays.toast(delivered ? t("set.notify.testSent") : t("set.notify.testBlocked"), {
                    kind: delivered ? "ok" : "err",
                  });
                }}
              >
                {t("set.notify.test")}
              </button>
            ) : null}
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.enabled}
              aria-label={t("set.notify.enable")}
              onClick={async () => {
                const next = !prefs.notifications.enabled;
                patchNotify({ enabled: next });
                if (next && notifPerm === "prompt") {
                  setNotifPerm(await requestNotificationPermission(api.platform));
                }
              }}
            />
          </div>
        </Row>

        {prefs.notifications.enabled ? (
          <>
            <Row setting="set.notify.sound" title={t("set.notify.sound")} sub={t("set.notify.soundSub")}>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={prefs.notifications.sound}
                aria-label={t("set.notify.sound")}
                onClick={() => {
                  const sound = !prefs.notifications.sound;
                  patchNotify({ sound });
                  if (sound && api.platform.kind !== "mobile") playGentleChime();
                }}
              />
            </Row>
            <Row
              setting="set.notify.dnd"
              title={t("set.notify.dnd")}
              sub={
                dndState === "indefinite"
                  ? t("set.notify.dndActiveAlways")
                  : dndUntilLabel
                    ? t("set.notify.dndActiveUntil", { time: dndUntilLabel })
                    : t("set.notify.dndSub")
              }
            >
              <Seg<DndPreset | "">
                label={t("set.notify.dnd")}
                value={activeDndSegValue}
                options={DND_PRESETS.map((preset) => {
                  const labelKey =
                    preset === "off"
                      ? "set.notify.dndOff"
                      : preset === "30m"
                        ? "set.notify.dnd30m"
                        : preset === "1h"
                          ? "set.notify.dnd1h"
                          : preset === "2h"
                            ? "set.notify.dnd2h"
                            : preset === "tomorrow"
                              ? "set.notify.dndTomorrow"
                              : "set.notify.dndAlways";
                  return [preset, t(labelKey)] as const;
                })}
                onChange={(preset) => {
                  if (!preset) return;
                  const nextUntil = computeDndUntilPreset(preset, Date.now());
                  setPickedDndPreset(preset === "off" ? null : { preset, until: nextUntil });
                  patchNotify({ dndUntil: nextUntil });
                }}
              />
            </Row>
            <Row setting="set.notify.quietHours" title={t("set.notify.quietHours")} sub={t("set.notify.quietHoursSub")}>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={prefs.notifications.quietHours.enabled}
                aria-label={t("set.notify.quietHours")}
                onClick={() =>
                  patchNotify({
                    quietHours: {
                      ...prefs.notifications.quietHours,
                      enabled: !prefs.notifications.quietHours.enabled,
                    },
                  })
                }
              />
            </Row>
            {prefs.notifications.quietHours.enabled ? (
              <>
                <Row title={`${t("set.notify.quietStart")} – ${t("set.notify.quietEnd")}`}>
                  <div className="set-quiet-range">
                    <label className="set-quiet-field">
                      <span>{t("set.notify.quietStart")}</span>
                      <input
                        type="time"
                        className="set-quiet-time num"
                        value={prefs.notifications.quietHours.start}
                        onChange={(e) =>
                          patchNotify({
                            quietHours: {
                              ...prefs.notifications.quietHours,
                              start: e.currentTarget.value || "23:00",
                            },
                          })
                        }
                      />
                    </label>
                    <label className="set-quiet-field">
                      <span>{t("set.notify.quietEnd")}</span>
                      <input
                        type="time"
                        className="set-quiet-time num"
                        value={prefs.notifications.quietHours.end}
                        onChange={(e) =>
                          patchNotify({
                            quietHours: {
                              ...prefs.notifications.quietHours,
                              end: e.currentTarget.value || "08:00",
                            },
                          })
                        }
                      />
                    </label>
                  </div>
                </Row>
                <Row title={t("set.notify.quietAllowUrgent")} sub={t("set.notify.quietAllowUrgentSub")}>
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={prefs.notifications.quietHours.allowUrgent}
                    aria-label={t("set.notify.quietAllowUrgent")}
                    onClick={() =>
                      patchNotify({
                        quietHours: {
                          ...prefs.notifications.quietHours,
                          allowUrgent: !prefs.notifications.quietHours.allowUrgent,
                        },
                      })
                    }
                  />
                </Row>
              </>
            ) : null}
          </>
        ) : null}
      </SetSection>

      {prefs.notifications.enabled ? (
        <SetSection
          setting="set.notify.eventsSection"
          title={t("set.notify.eventsSection")}
          actions={<span className="tag num">{`${activeNotifyEvents}/${totalNotifyEvents}`}</span>}
        >
          <Row title={t("set.notify.onApproval")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.onAttention}
              aria-label={t("set.notify.onApproval")}
              onClick={() => patchNotify({ onAttention: !prefs.notifications.onAttention })}
            />
          </Row>
          <Row title={t("set.notify.onComplete")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.onCompleted}
              aria-label={t("set.notify.onComplete")}
              onClick={() => patchNotify({ onCompleted: !prefs.notifications.onCompleted })}
            />
          </Row>
          <Row title={t("set.notify.onError")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.onFailed}
              aria-label={t("set.notify.onError")}
              onClick={() => patchNotify({ onFailed: !prefs.notifications.onFailed })}
            />
          </Row>
          <Row title={t("set.notify.onCompanion")} sub={t("set.notify.onCompanionSub")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.onCompanion}
              aria-label={t("set.notify.onCompanion")}
              onClick={() => patchNotify({ onCompanion: !prefs.notifications.onCompanion })}
            />
          </Row>
          <Row title={t("set.notify.onPlanFailed")} sub={t("set.notify.onPlanFailedSub")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.onPlanFailed}
              aria-label={t("set.notify.onPlanFailed")}
              onClick={() => patchNotify({ onPlanFailed: !prefs.notifications.onPlanFailed })}
            />
          </Row>
          <Row title={t("set.notify.onHostAlert")} sub={t("set.notify.onHostAlertSub")}>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.notifications.onHostAlert}
              aria-label={t("set.notify.onHostAlert")}
              onClick={() => patchNotify({ onHostAlert: !prefs.notifications.onHostAlert })}
            />
          </Row>
        </SetSection>
      ) : null}

      {api.platform.kind !== "desktop" ? (
        <SetSection setting="set.notify.deliverySection" title={t("set.notify.badgesSection")}>
          <Row setting="set.notify.badgeMode" title={t("set.notify.badgeMode")}>
            <Seg
              label={t("set.notify.badgeMode")}
              value={prefs.notifications.badgeMode}
              options={[
                ["attention", t("set.notify.badgeAttention")],
                ["all", t("set.notify.badgeAll")],
                ["off", t("set.notify.badgeOff")],
              ]}
              onChange={(badgeMode) => patchNotify({ badgeMode })}
            />
          </Row>
        </SetSection>
      ) : null}

      <SetSection setting="cloudAccount.pushSectionTitle" title={t("set.notify.awaySection")}>
        {hasRemoteAccessApi && remoteAccess ? (
          <Row
            setting="remoteAccess.pushEnabled"
            title={t("remoteAccess.pushEnabled")}
            sub={t("remoteAccess.pushEnabledSub")}
            extra={
              remoteAccess.config.pushEnabled ? (
                <Disclosure summary={t("remoteAccess.pushGatewayUrl")} variant="pill">
                  <div className="set-push-gw-form">
                    <input
                      id={pushGatewayInputId}
                      className="input mono"
                      type="url"
                      value={pushGatewayDraft}
                      placeholder={t("remoteAccess.pushGatewayPlaceholder")}
                      aria-label={t("remoteAccess.pushGatewayUrl")}
                      disabled={pushBusy || !localHostLive}
                      onChange={(e) => setPushGatewayDraft(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      className="btn sm"
                      disabled={pushBusy || !localHostLive}
                      onClick={() =>
                        void patchMobilePush({
                          pushEnabled: true,
                          pushGatewayUrl: pushGatewayDraft.trim() || null,
                        })
                      }
                    >
                      {t("remoteAccess.save")}
                    </button>
                  </div>
                </Disclosure>
              ) : null
            }
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={remoteAccess.config.pushEnabled}
              aria-label={t("remoteAccess.pushEnabled")}
              disabled={pushBusy || !localHostLive}
              onClick={() => void patchMobilePush({ pushEnabled: !remoteAccess.config.pushEnabled })}
            />
          </Row>
        ) : null}

        <CloudPushAndEmailSection asSetSection={false} />
      </SetSection>
    </>
  );
}
