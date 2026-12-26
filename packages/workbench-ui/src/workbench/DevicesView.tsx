import { type HostClient, HostRequestError } from "@ramulus/client";
import type { NativeDevice, NativeDeviceAction, NativeInventory } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type HostResourceState, useHostResource } from "../model/use-host-resource.ts";
import { runNative } from "../native-operation.ts";
import { HostPicker } from "../settings/controls.tsx";
import { useShell, useStageSplitCapability } from "../shell/context.ts";
import { allKeys } from "../state/layout.ts";
import { newId, useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { openAgentDraftWithContext } from "./actions.tsx";
import { DeviceMenu, DeviceScreen } from "./DeviceScreen.tsx";
import { devicePlatform, selectedDevice, tabletDevice } from "./device-selection.ts";
import { devicesKey } from "./keys.ts";
import "./devices.css";

type Props = { tabKey: string; hostKey: string; hidden: boolean; paneId: string };
type Devices = NonNullable<HostClient["nativeDevices"]>;
type Inventory = NativeInventory | "legacy" | "forbidden";
function useVisible(hidden: boolean) {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return !hidden && visible;
}

export function DevicesView({ tabKey, hostKey, hidden, paneId }: Props) {
  const api = useShell();
  const t = useT();
  const sources = useHostTree((s) => s.hostSources);
  const live = useHostTree((s) => s.connection === "live");
  const source = sources?.find((s) => s.key === hostKey);
  const online = source
    ? source.enabled && source.connection === "live"
    : !sources?.length && hostKey === "local" && live;
  const client =
    api.host.directory?.clientForHost?.(hostKey) ??
    (source?.local || (!sources?.length && hostKey === "local") ? api.host.client : null);
  const settings = useUi((s) => s.settings);
  const visible = useVisible(hidden || !!settings);
  const scope = JSON.stringify([
    "mobileDevices",
    hostKey,
    source?.reference,
    source?.authorization?.device,
    source?.authorization?.expiresAt,
  ]);
  const picker = (
    <HostPicker
      sources={sources}
      value={hostKey}
      onChange={(key) => api.openTab(devicesKey(key), { dest: "workbench", paneId })}
    />
  );
  return (
    <div className="device-workbench">
      {!online || !client || !client.nativeDevices ? (
        <div role="status" className="device-message">
          {picker}
          {t(!online || !client ? "nativeCli.offline" : "nativeCli.legacy")}
          <button type="button" className="btn" onClick={() => api.openSettings("nativeCli")}>
            {t("nativeCli.title")}
          </button>
        </div>
      ) : (
        <DeviceList
          key={scope}
          {...{ tabKey, hostKey, paneId, visible, scope, picker }}
          devices={client.nativeDevices}
        />
      )}
    </div>
  );
}

type ListProps = {
  tabKey: string;
  hostKey: string;
  scope: string;
  paneId: string;
  visible: boolean;
  devices: Devices;
  picker: ReactNode;
};
// Input updates should never make an idle inventory stale on the same render.
function DeviceList(props: ListProps) {
  const api = useShell();
  const { scope, visible, devices } = props;
  const resource = useHostResource<Inventory>(
    api.host,
    scope,
    async (signal) => {
      try {
        return await devices.list(signal);
      } catch (e) {
        if (e instanceof HostRequestError) {
          if (e.status === 403 || e.status === 401) return "forbidden";
          if (e.status === 404) return "legacy";
        }
        throw e;
      }
    },
    { staleTimeMs: 4000, gcTimeMs: 30000, enabled: visible },
  );
  return <DeviceWorkspace {...props} resource={resource} />;
}

function DeviceWorkspace({
  tabKey,
  hostKey,
  scope,
  paneId,
  visible,
  devices,
  picker,
  resource,
}: ListProps & { resource: HostResourceState<Inventory> }) {
  const api = useShell();
  const split = useStageSplitCapability();
  const t = useT();
  const ws = useUi((s) => s.ws);
  const workspace =
    ws && (!api.host.directory || api.host.directory.sourceForWorkspace(ws)?.key === hostKey) ? ws : null;
  const binding = useUi((s) => s.deviceTabs[tabKey]);
  const [chosen, chooseLocal] = useState<NativeDevice | null>(null);
  const dedicated = tabKey !== devicesKey(hostKey);
  const selected = dedicated ? (binding?.scope === scope ? binding.device : null) : chosen;
  const select = useCallback(
    (device: NativeDevice | null) => {
      if (!dedicated) return chooseLocal(device);
      api.ui.getState().set((s) => {
        const deviceTabs = { ...s.deviceTabs };
        if (device) deviceTabs[tabKey] = { device, scope };
        else delete deviceTabs[tabKey];
        return { deviceTabs };
      });
    },
    [dedicated, api, scope, tabKey],
  );
  useEffect(() => {
    if (binding && binding.scope !== scope) select(null);
  }, [binding, scope, select]);
  const [intent, setIntent] = useState<NativeDeviceAction | null>(null);
  const [error, setError] = useState<"unknown" | "failed" | "inputChanged" | null>(null);
  const [capture, setCapture] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const confirmedStop = useRef<string | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const { data, refresh, loading, refreshing } = resource;
  const report = data && typeof data !== "string" && !resource.error ? data : null;
  const list = report?.devices ?? [];
  const available = list
    .filter((d) => d.state !== "broken")
    .sort((a, b) => Number(b.state === "ready") - Number(a.state === "ready"));
  const broken = list.filter((d) => d.state === "broken");
  const current = selectedDevice(selected, list);
  const starting = list.some((d) => d.state === "starting");
  useEffect(() => {
    if (!visible || !starting || intent || refreshing) return;
    const timer = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(timer);
  }, [visible, refresh, starting, intent, refreshing]);
  useEffect(() => {
    if (intent || !report || !selected) return;
    const stopped = confirmedStop.current === selected.id;
    confirmedStop.current = null;
    if (!current) {
      select(null);
      // An emulator outside this Host's AVD home has no saved row to return to.
      if (!stopped) setError((prev) => prev ?? "failed");
    } else if (selected.id !== current.id || (!selected.avd && current.avd)) {
      // A transient offline row may lack a console name. Keep the last verified
      // identity until discovery can match the saved AVD again.
      select(current);
    }
  }, [report, current, intent, selected, select]);
  // A selection replaces the menu's anchor. Hand focus to the matching
  // control only for an explicit switch, never on background discovery.
  const focusId = useRef<string | null>(null);
  function focusChoice(id: string, node: HTMLButtonElement | null) {
    if (!node || id !== focusId.current) return;
    focusId.current = null;
    if (visible) node.focus();
  }
  const choose = (device: NativeDevice | null) => {
    focusId.current = device?.id === current?.id ? null : (device?.id ?? current?.id ?? null);
    select(device);
    setError(null);
  };
  async function perform(action: NativeDeviceAction) {
    if (!report || pending.current) return;
    if (
      action.kind === "stop" &&
      !(await api.overlays.confirm({
        title: t("mobileTools.stop"),
        body: current?.name ?? "",
        ok: t("mobileTools.stop"),
      }))
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    setIntent(action);
    setError(null);
    const result = await runNative(devices, report.instance, action, controller.signal);
    if (controller.signal.aborted) return;
    if (result !== "ok") {
      const changed =
        result === "unavailable" &&
        current?.simulatorInput === "axe" &&
        action.kind !== "start" &&
        action.kind !== "stop";
      setError(result === "unknown" ? "unknown" : changed ? "inputChanged" : "failed");
    }
    if (action.kind === "stop" && result === "ok") confirmedStop.current = action.id;
    if (action.kind === "start" || action.kind === "stop" || result !== "ok") await refresh();
    else setCapture((n) => n + 1);
    setIntent(null);
    pending.current = null;
  }
  const issue = resource.error
    ? t("nativeCli.error")
    : data === "forbidden"
      ? t("sys.readOnlyNotice")
      : data === "legacy"
        ? t("nativeCli.legacy")
        : null;
  function openDevice(device: NativeDevice) {
    const state = api.ui.getState();
    const existing = allKeys(api.group(state, "workbench")).find((key) => {
      const tab = state.deviceTabs[key];
      return tab?.scope === scope && selectedDevice(tab.device, [device]);
    });
    const key = existing ?? `devices:tab/${newId("d")}/${hostKey}`;
    if (!existing) state.set((s) => ({ deviceTabs: { ...s.deviceTabs, [key]: { device, scope } } }));
    select(null);
    setError(null);
    api.openTab(key, { dest: "workbench", paneId });
  }
  function pair() {
    if (!workspace) return;
    const key = openAgentDraftWithContext(api, workspace, "", undefined, {
      paneId,
      stayInPlace: true,
      guidanceScenario: null,
    });
    api.openTab(key, { dest: "workbench", beside: { paneId, force: true } });
  }
  const canStop = current?.kind === "simulator" || !!current?.avd;
  const menu: MenuItem[] = [];
  if (workspace && split.mode !== "single")
    menu.push({ label: t("mobileTools.pair"), icon: split.defaultDir === "col" ? "splitD" : "splitR", run: pair });
  if (current && !dedicated)
    menu.push({ label: t("mobileTools.openTab"), icon: "externalLink", run: () => openDevice(current) });

  if (menu.length) menu.push({ sep: true });
  menu.push(
    { label: t("sys.refresh"), icon: "reload", disabled: refreshing, run: () => void refresh() },
    { label: t("nativeCli.title"), icon: "sliders", run: () => api.openSettings("nativeCli") },
  );
  if (current?.state === "ready" && canStop)
    menu.push(
      { sep: true },
      {
        label: t("mobileTools.stop"),
        icon: "stop",
        danger: true,
        run: () => void perform({ kind: "stop", id: current.id }),
      },
    );
  const describe = (device: NativeDevice) => `${t(`mobileTools.${device.state}`)} · ${devicePlatform(device)}`;
  const mark = (device: NativeDevice) => (
    <span
      aria-hidden="true"
      className="device-icon"
      data-tablet={tabletDevice(device)}
      data-ios={device.kind === "simulator"}
    />
  );
  const heading = current && (
    <button
      type="button"
      ref={(node) => focusChoice(current.id, node)}
      className="device-switch"
      aria-label={`${t("mobileTools.devices")} · ${current.name} · ${describe(current)}`}
      aria-haspopup="menu"
      data-tip={`${current.name} · ${describe(current)}`}
      data-state={current.state}
      disabled={!!intent}
      onClick={(e) => {
        const choices: MenuItem[] = available.map((device) => ({
          label: device.name,
          sub: describe(device),
          mark: mark(device),
          checked: device.id === current.id,
          run: () => choose(device),
        }));
        if (choices.length) choices.push({ sep: true });
        choices.push({
          label: t("mobileTools.devices"),
          icon: "list",
          run: () => {
            if (dedicated) api.openTab(devicesKey(hostKey), { dest: "workbench", paneId });
            else choose(null);
          },
        });
        api.overlays.menu(e.currentTarget, choices, {
          cls: "device-picker",
          align: "start",
          toggle: true,
          focus: e.detail === 0,
        });
      }}
    >
      <Icon name={tabletDevice(current) ? "tablet" : "phone"} cls="device-compact-icon" />
      <span className="device-dot" aria-hidden="true" />
      <span className="ell">{dedicated ? devicePlatform(current) : current.name}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
  const warning = error && (
    <div role="alert" className="device-issue">
      {t(`mobileTools.${error}`)}
    </div>
  );
  const row = (d: NativeDevice) => (
    <button
      type="button"
      ref={(node) => focusChoice(d.id, node)}
      className="device-row"
      title={`${d.name} · ${describe(d)}`}
      key={d.id}
      disabled={!!intent}
      onClick={() => choose(d)}
    >
      {mark(d)}
      <span>
        <b>{d.name}</b>
        <small data-state={d.state}>
          <span>{t(`mobileTools.${d.state}`)}</span> · {devicePlatform(d)}
        </small>
      </span>
      <Icon name="chev" cls="sm" />
    </button>
  );
  if (!current)
    return (
      <div className="devices-body">
        <div className="devices-nav">
          <div className="device-toolbar">
            <strong>{t("mobileTools.choose")}</strong>
            <button
              type="button"
              className="ibtn"
              aria-label={t("sys.refresh")}
              data-tip={t("sys.refresh")}
              disabled={loading || refreshing || !!intent}
              onClick={() => {
                setError(null);
                void refresh();
              }}
            >
              {loading || refreshing ? <span className="spin" /> : <Icon name="reload" />}
            </button>
            <button
              type="button"
              className="ibtn"
              data-tip={t("nativeCli.title")}
              aria-label={t("nativeCli.title")}
              onClick={() => api.openSettings("nativeCli")}
            >
              <Icon name="sliders" />
            </button>
          </div>
          {picker}
          {issue ? <p role="status">{issue}</p> : loading ? <span role="status">{t("sys.refreshing")}</span> : null}
          {report && !available.length ? <p>{t("mobileTools.empty")}</p> : null}
          {report?.issues.map((id) => (
            <button
              type="button"
              className="device-issue"
              key={id}
              onClick={() => api.openSettings("nativeCli", `nativeCli.${id}`)}
            >
              <Icon name="info" cls="sm" />
              {t(`nativeCli.${id}`)}
              <Icon name="chev" cls="xs" />
            </button>
          ))}
          {warning}
          {available.length > 0 && <div className="device-choices">{available.map(row)}</div>}
          {!!broken.length && (
            <Disclosure variant="section" summary={t("mobileTools.broken")} trailing={broken.length}>
              {broken.map(row)}
            </Disclosure>
          )}
          {available.length > 0 && <p className="device-hint">{t("mobileTools.privacy")}</p>}
        </div>
      </div>
    );
  return (
    <section className="device-stage">
      {current.state === "ready" && intent?.kind !== "stop" ? (
        <DeviceScreen
          key={current.id}
          device={current}
          {...{ devices, paneId, workspace, visible, capture, heading, menu, warning }}
          busy={!!intent}
          perform={perform}
        />
      ) : (
        <>
          <div className="device-toolbar">
            {heading}
            <DeviceMenu items={menu} busy={!!intent} />
          </div>
          {warning}
          <div className="device-message" role="status">
            {intent ? <span className="spin" /> : <Icon name={tabletDevice(current) ? "tablet" : "phone"} />}
            <strong>
              {intent?.kind === "start"
                ? t("mobileTools.starting")
                : intent?.kind === "stop"
                  ? t("mobileTools.stopping")
                  : t(`mobileTools.${current.state}`)}
            </strong>
            <span>{devicePlatform(current)}</span>
            {current.state === "stopped" && !intent ? (
              <button
                type="button"
                className="btn primary"
                disabled={current.kind === "avd" && report?.issues.includes("adb")}
                onClick={() => void perform({ kind: "start", id: current.id })}
              >
                <Icon name="play" cls="sm" />
                {t("mobileTools.start")}
              </button>
            ) : !intent ? (
              <button type="button" className="btn" disabled={refreshing} onClick={() => void refresh()}>
                {t("sys.refresh")}
              </button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
