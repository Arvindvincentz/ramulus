import type { NativeCliId, NativeInstallPlan, NativeResult } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { nativeCliLinks } from "../native-cli-links.ts";
import { runNative, waitNative } from "../native-operation.ts";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { devicesKey } from "../workbench/keys.ts";
import { CommandLine, HostPicker, PageHead, Row, SetSection } from "./controls.tsx";
import type { NativeCliState } from "./use-native-cli-tools.ts";

const commands: Record<NativeCliId, string> = {
  gh: "gh auth status",
  android: "android --version",
  adb: "adb version",
  emulator: "emulator -list-avds",
  simctl: "xcrun --find simctl",
  devicectl: "xcrun --find devicectl",
  axe: "axe --version",
};
const groups = [
  ["github", ["gh"]],
  ["google", ["android", "adb", "emulator"]],
  ["apple", ["simctl", "devicectl", "axe"]],
] as const;

export function NativeCliPage({
  state,
  setHostKey,
  target,
}: {
  state: NativeCliState;
  setHostKey: (key: string) => void;
  target?: string | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const { platform } = api;
  const [installing, setInstalling] = useState<NativeInstallPlan | null>(null);
  const [component, setComponent] = useState<NativeResult["component"]>();
  const [outcome, setOutcome] = useState<NativeResult["state"] | null>(null);
  const pending = useRef<AbortController | null>(null);
  const { cacheKey } = state;
  useEffect(
    () => () => {
      if (!pending.current) return;
      pending.current.abort();
      api.host.resources?.invalidate(cacheKey, { exact: true });
    },
    [api.host, cacheKey],
  );
  const { report, operations } = state;
  const active = installing?.id ?? report?.installation?.installing;
  const step = component ?? report?.installation?.component;
  const plans = report?.plans ?? [];
  const kit = installing?.id === "androidKit" ? installing : plans.find((p) => p.id === "androidKit");
  // Recheck the badge and individual rows when a component has been verified.
  useEffect(() => {
    if (installing && step && installing.packages.indexOf(step) > 0) void state.refresh();
  }, [installing, step, state.refresh]);
  const resumed = report?.installation;
  useEffect(() => {
    if (installing || !resumed || !operations) return;
    const controller = new AbortController();
    const { instance, commandId } = resumed;
    void waitNative(operations, { instance, commandId }, "install", controller.signal, resumed, setComponent).then(
      (result) => {
        if (controller.signal.aborted) return;
        setOutcome(result);
        void state.refresh();
      },
    );
    return () => controller.abort();
  }, [installing, resumed, operations, state.refresh]);
  async function install(plan: NativeInstallPlan) {
    if (!operations || !report?.instance || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setOutcome(null);
    setComponent(plan.packages[0]);
    setInstalling(plan);
    const result = await runNative(
      operations,
      report.instance,
      { kind: "install", id: plan.id },
      controller.signal,
      setComponent,
    );
    if (!controller.signal.aborted) {
      await state.refresh();
      setOutcome(result);
      setInstalling(null);
      pending.current = null;
    }
  }
  const { sources, key, tools, reason, attention, setupIds, busy, refresh } = state;
  const [onlyPending, setOnlyPending] = useState(false);
  // A settings search result must be present on the render that scrolls to it.
  const filtering = onlyPending && attention > 0 && !target;
  useEffect(() => {
    if (!attention || target) setOnlyPending(false);
  }, [attention, target]);
  const sections = filtering
    ? groups
        .map(([group, ids]) => [group, ids.filter((id) => setupIds.has(id))] as const)
        .filter(([, ids]) => ids.length)
    : groups;
  const refreshLabel = busy ? t("sys.refreshing") : reason === "error" ? t("common.retry") : t("sys.refresh");
  const found = tools.filter((tool) => tool.status === "found").length;
  const skills = new Set(tools.flatMap((tool) => tool.skills));
  const list = new Intl.ListFormat(locale, { style: "short", type: "conjunction" });
  function installButton(plan: NativeInstallPlan) {
    const id = plan.id;
    const title = id === "androidKit" ? t("mobileTools.kit") : t("mobileTools.install");
    return (
      <button
        type="button"
        className="btn sm primary native-cli-install"
        aria-busy={active === id}
        disabled={!!active || busy}
        onClick={() => void install(plan)}
        aria-label={id === "androidKit" ? title : `${title} · ${t(`nativeCli.${id}`)}`}
      >
        <span aria-hidden="true">
          <Icon name="download" cls="xs" />
          {title}
        </span>
        <span aria-hidden="true">
          <span className={active === id ? "spin" : "ico xs"} />
          {t("mobileTools.installing")}
        </span>
      </button>
    );
  }
  return (
    <div className="native-cli-page">
      <PageHead
        title={t("nativeCli.title")}
        lead={t("nativeCli.lead")}
        actions={<HostPicker sources={sources} value={key} onChange={setHostKey} />}
      />
      <div className="sys-toolbar">
        <div className="sys-summary-pills" role="status">
          {tools.length ? (
            <span className={found ? "set-status ok" : "set-status"}>{t("nativeCli.detected", { count: found })}</span>
          ) : null}
          {attention ? (
            <button
              type="button"
              className="native-cli-filter"
              aria-pressed={filtering}
              data-tip={t(filtering ? "wb.clearFilter" : "dest.filter")}
              onClick={() => setOnlyPending(!filtering)}
            >
              <span className="chip attn">
                <Icon name={filtering ? "check" : "sliders"} cls="xs" />
                {t("nativeCli.attention", { count: attention })}
              </span>
            </button>
          ) : null}
        </div>
        <div className="sys-toolbar-acts">
          {operations && report?.instance ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                api.ui.getState().set(() => ({ settings: null, settingsTarget: null }));
                api.openTab(devicesKey(key), { dest: "workbench" });
              }}
            >
              <Icon name="phone" cls="xs" />
              {t("mobileTools.title")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn sm ghost native-cli-refresh"
            aria-label={refreshLabel}
            data-tip={refreshLabel}
            disabled={busy || !state.canRefresh}
            onClick={() => {
              setOutcome(null);
              void refresh();
            }}
          >
            {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="sm" />}
            <span>{refreshLabel}</span>
          </button>
        </div>
      </div>
      {reason ? (
        <div className="set-note warn" role="status">
          <Icon name="info" cls="sm" />
          <span>
            {reason === "offline"
              ? t("nativeCli.offline")
              : reason === "forbidden"
                ? t("sys.readOnlyNotice")
                : reason === "legacy"
                  ? t("nativeCli.legacy")
                  : t("nativeCli.error")}
          </span>
        </div>
      ) : null}
      {active || outcome ? (
        <div role="status" className={active || outcome === "ok" ? "set-note" : "set-note warn"}>
          {active
            ? [t("mobileTools.installing"), step && t(`nativeCli.${step}`)].filter(Boolean).join(" ")
            : outcome === "ok"
              ? t("mobileTools.installed")
              : outcome === "unknown"
                ? t("mobileTools.unknown")
                : outcome === "manual"
                  ? t("mobileTools.manual")
                  : t("mobileTools.installError")}
        </div>
      ) : null}
      {sections.map(([group, ids]) => (
        <SetSection key={group} title={t(`nativeCli.group.${group}`)}>
          {group === "google" && kit && operations ? (
            <Row
              cls="native-cli-row"
              title={kit.packages.map((id) => (id === "adb" ? "ADB" : t(`nativeCli.${id}`))).join(" · ")}
            >
              {installButton(kit)}
            </Row>
          ) : null}
          {ids.map((id) => {
            const plan = operations && plans.find((p) => p.id === id);
            const status = tools.find((tool) => tool.id === id)?.status;
            const setup = setupIds.has(id);
            const hint =
              status === "sdk"
                ? id === "emulator"
                  ? t("mobileTools.sdkEmulator")
                  : t("nativeCli.path")
                : status === "missing" && group === "apple" && id !== "axe"
                  ? t("nativeCli.xcode")
                  : t(`nativeCli.hint.${id}`);
            return (
              <Row
                key={id}
                cls="native-cli-row"
                setting={`nativeCli.${id}`}
                title={
                  <span className="rt-title">
                    {t(`nativeCli.${id}`)}
                    {status ? (
                      <span className={`set-status ${status === "found" ? "ok" : setup ? "att" : ""}`}>
                        {t(`nativeCli.status.${status}`)}
                      </span>
                    ) : null}
                  </span>
                }
                sub={
                  plan ? (
                    <>
                      {hint}{" "}
                      <span className="set-status">
                        {
                          {
                            google: "Google",
                            axe: "AXe · GitHub",
                            brew: "Homebrew",
                            winget: "WinGet",
                            sdk: "Android CLI",
                            sdkmanager: "sdkmanager",
                          }[plan.method]
                        }
                        {plan.packages.length > 1 ? " + Android CLI" : ""}
                      </span>
                    </>
                  ) : (
                    hint
                  )
                }
                extra={
                  status !== "unsupported" ? (
                    <CommandLine command={commands[id]} ariaLabel={`${t("set.copyCommand")} · ${commands[id]}`} />
                  ) : null
                }
              >
                {status !== "unsupported" ? (
                  <fieldset className="native-cli-actions" aria-label={t(`nativeCli.${id}`)}>
                    {plan ? installButton(plan) : null}
                    <button
                      type="button"
                      className={`btn sm ${status === "missing" && !plan ? "primary" : "ghost"}`}
                      onClick={() => openExternalUrl(nativeCliLinks[id], platform)}
                    >
                      <span>{status === "missing" && !plan ? t("nativeCli.download") : t("nativeCli.guide")}</span>
                      <Icon name="externalLink" cls="xs" />
                    </button>
                  </fieldset>
                ) : null}
              </Row>
            );
          })}
        </SetSection>
      ))}
      {skills.size ? (
        <Disclosure summary={t("nativeCli.skills")} className="native-cli-skills">
          {[...skills].sort().map((name) => (
            <div key={name} className="set-sub">
              <code>{name}</code> ·{" "}
              {list.format(tools.filter((tool) => tool.skills.includes(name)).map((tool) => tool.id))}
            </div>
          ))}
        </Disclosure>
      ) : null}
    </div>
  );
}
