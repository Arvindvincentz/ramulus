import { useEffect, useRef, useState } from "react";
import { toCompanionRef } from "../companion/companion-ref.ts";
import { Icon } from "../icons.tsx";
import {
  allKeys,
  closeTab,
  createGroup,
  findPane,
  focusedPane,
  type Group,
  panes,
  selectTab,
} from "../state/layout.ts";
import { outboxStore } from "../state/outbox-store.ts";
import { primaryChord } from "../state/shortcuts.ts";
import type { UiState, UiStore } from "../state/ui-store.ts";
import {
  authorized,
  bindWindowOwners,
  blankSeed,
  canTransfer,
  commitTransfer,
  flushWindow,
  landing,
  readTransfer,
  resolveTransfer,
  snapshotTransfer,
  stageSource,
  stageTarget,
  type Transfer,
  verifyAttachments,
} from "../state/window-transfer.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import type {
  WindowDropEvent,
  WindowEvent,
  WindowIdentity,
  WindowList,
  WindowPlacement,
  WindowPoint,
  WindowSummary,
  WindowTab,
} from "../windows.ts";
import { hasAnyDirtyFileSession, releaseClosedSnapshots, subscribeDirty } from "../workbench/model/file-sessions.ts";
import type { ShellApi } from "./api.ts";
import { dropTabMention } from "./touch-drag.ts";

interface Request {
  companion?: NonNullable<UiState["selectedCompanionRef"]>;
  pane?: string;
  key?: string;
  ws?: string;
  whole?: boolean;
  copy?: boolean;
  back?: boolean;
  targetId?: string;
  point?: WindowPoint;
  placement?: WindowPlacement;
}
const handlers = new WeakMap<UiStore, (request: Request) => void>();
export function moveView(api: ShellApi, request: Request) {
  handlers.get(api.ui)?.(request);
}

export function groupTransferItems(api: ShellApi, pane: string, tabs: string[]): MenuItem[] {
  if (!api.platform.desktop?.windows || !tabs.length) return [];
  return [false, true].map((copy) => {
    const unsupported = tabs.find((tab) => !canTransfer([tab], copy));
    const title = unsupported && windowSummary(api).tabs.find((tab) => tab.key === unsupported)?.title;
    return {
      label: api.t(copy ? "window.copyGroup" : "window.moveGroup"),
      disabled: title || !!unsupported,
      run: () => moveView(api, { pane, copy }),
    };
  });
}

export function transferItems(api: ShellApi, key: string, pane: string, tabs: string[]): MenuItem[] {
  const windows = api.platform.desktop?.windows;
  if (!windows) return [];
  const items: MenuItem[] = [];
  if (canTransfer([key], false)) items.push({ label: api.t("window.move"), run: () => moveView(api, { key, pane }) });
  if (canTransfer([key], true))
    items.push({ label: api.t("window.copy"), run: () => moveView(api, { key, pane, copy: true }) });
  if (tabs.length > 1) items.push(...groupTransferItems(api, pane, tabs));
  if (windows.identity.kind === "float" && canTransfer([key], false))
    items.push({ label: api.t("window.return"), run: () => moveView(api, { key, pane, back: true }) });
  if (items.length) items.push({ sep: true });
  return items;
}

function protectedState(state: UiState) {
  const queue = outboxStore.getState();
  return (
    hasAnyDirtyFileSession() ||
    !!state.workspaceRegistration ||
    Object.values(state.drafts).some(Boolean) ||
    [
      state.draftMaterials,
      state.newDraftStash,
      state.submissions,
      state.planSubmissions,
      queue.byAgent,
      queue.answersByAgent,
    ].some((map) => Object.keys(map).length > 0)
  );
}
function safeTitle(title: string) {
  return (
    title
      .replace(/[\r\n\0]/g, " ")
      .split(/[\\/]/)
      .at(-1)
      ?.slice(0, 120) || "Ramulus"
  );
}
function windowSummary(api: ShellApi): WindowSummary {
  const state = api.ui.getState();
  const host = api.host.getState();
  const scope = api.scope(state);
  const tabs: WindowTab[] = [];
  for (const [id, group] of Object.entries(state.groups)) {
    for (const pane of panes(group.root))
      for (const key of pane.tabs) {
        const arg = key.slice(key.indexOf(":") + 1);
        const agent = key.startsWith("agent:") && host.agents.find((item) => item.id === arg);
        const workspace =
          (agent && agent.workspaceId) ||
          api.dests.workbench.tabs?.wsOf?.(key, host, state) ||
          (id.startsWith("workbench@") ? id.slice(10) : null);
        const source = api.host.scopeForResource?.(workspace || arg);
        const terminal = key.startsWith("term:") && state.terms[arg]?.terminalId;
        const space = host.workspaces.find((row) => row.id === workspace);
        const project = host.projects.find((row) => row.id === space?.projectId);
        const context = [project?.name, space?.name, source?.hostId]
          .filter((label): label is string => !!label)
          .map(safeTitle)
          .join(" · ")
          .slice(0, 240);
        const title =
          (agent && agent.title) ||
          (key.startsWith("project:") && host.projects.find((item) => item.id === arg)?.name) ||
          (key.startsWith("term:") && state.terms[arg]?.title) ||
          (key.startsWith("browser:") && state.browsers[key]?.title) ||
          (key.startsWith("new:") && api.t("wb.newAgent")) ||
          (key.startsWith("companion-talk:") &&
            (host.allCompanions ?? host.companions)?.find((item) => item.companionId === arg)?.name) ||
          (/^(file|diff|wtdiff):/.test(key) ? arg.split(":").at(-1) : null) ||
          "Ramulus";
        tabs.push({
          key,
          ...(terminal ? { resource: `term:${terminal}` } : {}),
          title: safeTitle(title),
          context,
          scope: id,
          pane: pane.id,
          visible: id === scope && pane.tabs[pane.act] === key,
          ...(workspace ? { workspace } : {}),
          ...(source ? { host: source.hostId } : {}),
        });
      }
  }
  const active = tabs.find((tab) => tab.visible && tab.key === api.activeKey());
  const workspace = host.workspaces.find((row) => row.id === (active?.workspace ?? state.ws));
  const project = host.projects.find((row) => row.id === workspace?.projectId);
  const title =
    [
      ...new Set(
        [active?.title, workspace?.name, project?.name].filter((label): label is string => !!label).map(safeTitle),
      ),
    ]
      .join(" · ")
      .slice(0, 240) || "Ramulus";
  const workspaceHost = state.ws && api.host.scopeForResource?.(state.ws)?.hostId;
  return {
    title,
    tabs,
    newWindowChord: primaryChord("new-window", state.prefs.shortcuts) ?? null,
    protected: protectedState(state),
    ...(state.ws ? { workspace: state.ws } : {}),
    ...(workspaceHost ? { workspaceHost } : {}),
  };
}
function focusTab(api: ShellApi, tab: WindowTab) {
  const state = api.ui.getState();
  const group = state.groups[tab.scope];
  if (!group || !findPane(group, tab.pane)?.tabs.includes(tab.key)) return;
  if (tab.scope.startsWith("workbench@")) {
    api.ui.setState({
      dest: "workbench",
      ws: tab.scope === "workbench@-" ? null : tab.scope.slice(10),
      groups: { ...state.groups, [tab.scope]: selectTab(group, tab.pane, tab.key) },
      mobileView: "detail",
      settings: null,
    });
  } else {
    if (tab.scope.startsWith("companion@")) {
      const host = api.host.getState();
      const match = (host.allCompanions ?? host.companions)?.find((item) => item.companionId === tab.scope.slice(10));
      if (!match) return;
      api.ui.setState({ selectedCompanionRef: toCompanionRef(match) });
    }
    api.openTab(tab.key, { dest: tab.scope.split("@")[0] as UiState["dest"], paneId: tab.pane });
  }
}
function resolvePoint(point?: WindowPoint) {
  const detail: WindowDropEvent = point ? { point } : {};
  document.dispatchEvent(new CustomEvent("ramulus-window-drop", { detail }));
  return detail.target;
}
function prepareBrowsers(ui: UiStore, transfer: Transfer, group: Group, signal: AbortSignal) {
  const tabs = transfer.data.browsers;
  const waiting = new Set(Object.keys(tabs));
  if (!waiting.size) return;
  if (ui.getState().dest !== "workbench") throw Error("Browser requires a workbench");
  const incoming = new Set(allKeys(transfer.group));
  let preview = group;
  for (const pane of panes(group.root)) {
    for (const key of pane.tabs) {
      if (incoming.has(key) && !waiting.has(key)) preview = closeTab(preview, key, pane.id);
    }
  }
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(Error("Browser handoff cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    ui.setState({
      browserLanding: {
        group: preview,
        tabs,
        bound(key, success) {
          if (!waiting.delete(key)) return;
          if (!success) return abort();
          if (!waiting.size) {
            signal.removeEventListener("abort", abort);
            resolve();
          }
        },
      },
    });
  });
}
export function useDesktopWindows(api: ShellApi) {
  const windows = api.platform.desktop?.windows;
  const [identity, setIdentity] = useState(windows?.identity);
  const [busy, setBusy] = useState(false);
  const [destination, setDestination] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [title, setTitle] = useState("Ramulus");
  const current = useRef(api);
  current.current = api;
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    if (!windows) return;
    const { ui, host } = current.current;
    const identity = windows.identity;
    let alive = true;
    let active: string | undefined;
    let createdForTransfer = false;
    let outgoing: Transfer | undefined;
    let sourceLayout: Group | undefined;
    let preview: AbortController | undefined;
    let composing = false;
    let lastSummary = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requested: Extract<WindowEvent, { type: "open" }> | undefined;
    const beginComposition = () => {
      composing = true;
    };
    const endComposition = () => {
      composing = false;
    };
    const send = windows.send;
    const failed = () => current.current.overlays.toast(current.current.t("window.failed"));
    function report() {
      if (!alive) return;
      try {
        bindWindowOwners(ui.getState(), identity.id, host);
      } catch {
        failed();
      }
      const summary = windowSummary(current.current);
      const json = JSON.stringify(summary);
      if (lastSummary === json) return;
      lastSummary = json;
      document.title = summary.title;
      setTitle(summary.title);
      const roots = host
        .getState()
        .workspaces.filter(
          (row) =>
            host.directory?.sourceForWorkspace(row.id)?.local &&
            (row.id === summary.workspace || summary.tabs.some((tab) => tab.workspace === row.id)),
        )
        .map((row) => ({ workspace: row.id, path: row.path }));
      void send({ type: "report", summary, roots }).catch(failed);
    }
    function schedule() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        report();
      }, 120);
    }
    function openRequested() {
      const event = requested;
      if (!event) return;
      if (event.workspace && host.getState().workspaces.some((row) => row.id === event.workspace)) {
        requested = undefined;
        const ws = event.workspace;
        void import("../workbench/actions.tsx").then(({ switchWorkspace }) => {
          if (alive) switchWorkspace(current.current, ws);
        });
      } else if (event.project && host.getState().projects.some((row) => row.id === event.project)) {
        requested = undefined;
        current.current.openTab(`project:${event.project}`, { dest: "workbench" });
      }
    }
    function finish(token: string, cancel: boolean) {
      if (token !== active) return;
      try {
        if (preview) {
          preview.abort();
          preview = undefined;
        }
        const committed = resolveTransfer(ui, identity.id, token, host);
        if (ui.getState().browserLanding) ui.setState({ browserLanding: null });
        const moved = outgoing && !outgoing.copy;
        const discardEmpty = createdForTransfer && cancel && !committed;
        createdForTransfer = false;
        outgoing = undefined;
        sourceLayout = undefined;
        active = undefined;
        ui.setState({ transferring: false });
        setUncertain(false);
        setBusy(false);
        setDestination("");
        report();
        if (cancel && !committed) failed();
        if (
          ((moved && committed) || discardEmpty) &&
          identity.kind === "float" &&
          !Object.entries(ui.getState().groups).some(
            ([scope, group]) => allKeys(group).length && !blankSeed(ui.getState(), scope),
          ) &&
          !protectedState(ui.getState())
        )
          void send({ type: "permit-close" });
      } catch {
        setUncertain(true);
        retry.current = () => finish(token, cancel);
      }
    }
    async function start(request: Request) {
      const api = current.current;
      if (active || composing) return failed();
      const state = ui.getState();
      const scope = request.companion
        ? `companion@${request.companion.companionId}`
        : request.ws
          ? `workbench@${request.ws}`
          : api.scope(state);
      const original = state.groups[scope] ?? api.group(state);
      const pane = request.pane ? findPane(original, request.pane) : focusedPane(original);
      if (!pane) return failed();
      const group: Group = request.key
        ? createGroup([request.key], pane.id)
        : request.whole
          ? original
          : { root: pane, focus: pane.id };
      let dropTarget: string | undefined;
      if (request.point) {
        try {
          dropTarget = (await send({ type: "list", point: request.point }))?.dropTarget;
        } catch {
          return failed();
        }
        if (
          !dropTarget &&
          !(await api.overlays.confirm({
            title: api.t(request.key ? "window.move" : "window.moveGroup"),
            ok: api.t("ws.moveOk"),
          }))
        )
          return;
      }
      if (
        allKeys(group).some((key) => key.startsWith("browser:")) &&
        !(await api.overlays.confirm({ title: api.t("window.move"), body: api.t("window.reload") }))
      )
        return;
      if (active || !alive || composing) return;
      if (!request.copy && state.groups[scope] !== ui.getState().groups[scope]) return failed();
      const token = crypto.randomUUID();
      active = token;
      ui.setState({ transferring: true });
      try {
        flushWindow(ui, identity.id, host);
        sourceLayout = ui.getState().groups[scope];
        if (!request.copy && !pane.tabs.includes(request.key ?? pane.tabs[pane.act] ?? "")) throw Error("Missing view");
        outgoing = snapshotTransfer(ui, host, identity, scope, group, !!request.copy, request.ws ?? state.ws);
        if (request.companion) outgoing.companion = request.companion;
        setBusy(true);
        stageSource(token, outgoing);
        const browsers = allKeys(group)
          .filter((key) => key.startsWith("browser:"))
          .map((key) => key.slice(8));
        await send({
          type: "offer",
          token,
          browsers,
          target: request.targetId ? "window" : request.back ? "return" : dropTarget ? "drop" : "float",
          ...(dropTarget ? { id: dropTarget } : {}),
          ...(request.targetId
            ? { id: request.targetId }
            : request.back && outgoing.origin.windowId
              ? { id: outgoing.origin.windowId }
              : {}),
          ...(request.point ? { point: request.point } : {}),
          ...(request.placement ? { placement: request.placement } : {}),
        });
      } catch {
        finish(token, true);
      }
    }
    async function handle(event: WindowEvent) {
      if (!alive) return;
      switch (event.type) {
        case "flush-preferences":
          ui.flush?.();
          return;
        case "destination":
          if (active === event.token) setDestination(event.title);
          return;
        case "open":
          requested = event;
          openRequested();
          return;
        case "focus":
          focusTab(current.current, event.tab);
          return;
        case "changed": {
          const list = await send({ type: "list" });
          const item = list?.windows.find((row) => row.id === identity.id);
          if (item && alive) setIdentity(item);
          return;
        }
        case "hover":
          resolvePoint(event.point);
          return;
        case "return":
          return start({ whole: true, back: true });
        case "capture": {
          const { overlays, t } = current.current;
          if (await overlays.confirm({ title: t("window.close"), body: t("window.capture"), ok: t("agent.stop") }))
            await send({ type: "stop-capture" });
          return;
        }
        case "unsaved":
          current.current.overlays.toast(current.current.t("window.unsaved"));
          return;
        case "close":
        case "quit": {
          let allow = !active && !composing;
          try {
            if (allow) flushWindow(ui, identity.id, host);
          } catch {
            allow = false;
          }
          if (!allow) current.current.overlays.toast(current.current.t("window.unsaved"));
          if (event.type === "quit") await send({ type: "can-quit", allow });
          else if (allow && identity.kind === "float" && protectedState(ui.getState()))
            await start({ whole: true, back: true });
          else if (allow) await send({ type: "permit-close" });
          return;
        }
        case "offer": {
          if (active || composing) return void (await send({ type: "abort", token: event.token }));
          active = event.token;
          createdForTransfer = !!event.created;
          const drop = event.placement?.drop ?? resolvePoint(event.point);
          resolvePoint();
          const transfer = readTransfer(event.token);
          if (event.point && !drop) {
            const keys = allKeys(transfer.group);
            const element = document.elementFromPoint(event.point.x, event.point.y);
            if (
              !authorized(host, transfer) ||
              keys.length !== 1 ||
              !keys[0] ||
              !dropTabMention(element, keys[0], host.getState())
            )
              throw Error("Invalid target");
            await send({ type: "referenced", token: event.token });
            return;
          }
          ui.setState({ transferring: true });
          setBusy(true);
          const until = Date.now() + 15000;
          while (alive && active === event.token && !authorized(host, transfer) && Date.now() < until)
            await new Promise((resolve) => setTimeout(resolve, 100));
          await verifyAttachments(transfer);
          if (!alive || active !== event.token || !authorized(host, transfer)) throw Error("Incompatible authority");
          if (event.placement) {
            const scope = current.current.scope(ui.getState());
            const pane = findPane(current.current.group(), event.placement.drop.pane);
            if (
              scope !== event.placement.scope ||
              !pane ||
              (drop?.dir === "center" && drop.before && !pane.tabs.includes(drop.before))
            )
              throw Error("Destination changed");
          }
          flushWindow(ui, identity.id, host);
          const target = landing(identity, ui.getState(), transfer, drop);
          stageTarget(event.token, target);
          if (Object.keys(transfer.data.browsers).length) {
            preview = new AbortController();
            await prepareBrowsers(ui, transfer, target.group, preview.signal);
            if (!alive || active !== event.token || !authorized(host, transfer)) throw Error("Browser unavailable");
          }
          await send({ type: "prepared", token: event.token });
          return;
        }
        case "prepared": {
          if (!outgoing || event.token !== active || !authorized(host, outgoing)) throw Error("Stale source");
          if (!outgoing.copy) {
            if (JSON.stringify(sourceLayout) !== JSON.stringify(ui.getState().groups[outgoing.scope]))
              throw Error("Source layout changed");
            const latest = snapshotTransfer(ui, host, identity, outgoing.scope, outgoing.group, false, outgoing.ws);
            if (
              JSON.stringify(latest.data) !== JSON.stringify(outgoing.data) ||
              JSON.stringify(latest.queue) !== JSON.stringify(outgoing.queue) ||
              JSON.stringify(latest.extras.files) !== JSON.stringify(outgoing.extras.files)
            )
              throw Error("Source changed");
          }
          await send({ type: "commit", token: event.token });
          return;
        }
        case "commit": {
          if (event.token !== active || !authorized(host, readTransfer(event.token))) throw Error("Stale target");
          commitTransfer(event.token, ui.getState());
          const ack = send({ type: "done", token: event.token });
          finish(event.token, false);
          await ack;
          return;
        }
        case "abort":
        case "done":
          finish(event.token, event.type === "abort");
          return;
      }
    }
    const unsubscribe = windows.listen((event) => {
      void handle(event).catch(() => {
        if ("token" in event) {
          void send({ type: "abort", token: event.token }).catch(() => {});
          finish(event.token, true);
        } else failed();
      });
    });
    handlers.set(ui, start);
    const detach = ui.subscribe((state, previous) => {
      if (state.groups !== previous.groups)
        releaseClosedSnapshots(new Set(Object.values(state.groups).flatMap(allKeys)));
      schedule();
    });
    const detachQueue = outboxStore.subscribe(schedule);
    const detachFiles = subscribeDirty(report);
    const detachHost = (host.subscribeTree ?? host.subscribe)(() => {
      openRequested();
      schedule();
    });
    const save = () => {
      try {
        flushWindow(ui, identity.id, host);
      } catch {}
    };
    const guard = (event: KeyboardEvent) => {
      if (!active || (event.target instanceof Element && event.target.closest(".window-progress"))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", guard, true);
    document.addEventListener("compositionstart", beginComposition, true);
    document.addEventListener("compositionend", endComposition, true);
    window.addEventListener("pagehide", save);
    report();
    void send({ type: "ready" }).catch(failed);
    return () => {
      alive = false;
      preview?.abort();
      window.removeEventListener("keydown", guard, true);
      document.removeEventListener("compositionstart", beginComposition, true);
      document.removeEventListener("compositionend", endComposition, true);
      window.removeEventListener("pagehide", save);
      clearTimeout(timer);
      handlers.delete(ui);
      detach();
      detachQueue();
      detachFiles();
      detachHost();
      unsubscribe();
    };
  }, [windows]);
  return { identity, busy, uncertain, title, destination, retry: () => retry.current() };
}

export function FloatHeader({ api, identity, title }: { api: ShellApi; identity: WindowIdentity; title: string }) {
  const windows = api.platform.desktop?.windows;
  const { t } = api;
  return (
    <header className="float-header">
      <button
        type="button"
        className="ibtn"
        aria-label={t("window.return")}
        title={t("window.return")}
        onClick={() => moveView(api, { whole: true, back: true })}
      >
        <Icon name="left" />
      </button>
      <strong>{title}</strong>
      <button
        type="button"
        className="ibtn"
        aria-pressed={identity.compact}
        aria-label={t("window.compact")}
        title={t("window.compact")}
        onClick={() => void windows?.send({ type: "configure", compact: !identity.compact })}
      >
        <Icon name="panels" />
      </button>
      <button
        type="button"
        className="ibtn"
        aria-pressed={identity.pinned}
        aria-label={t("window.pin")}
        title={t("window.pin")}
        onClick={() => void windows?.send({ type: "configure", pinned: !identity.pinned })}
      >
        <Icon name="pin" />
      </button>
      <button
        type="button"
        className="ibtn"
        aria-label={t("keys.palette")}
        title={t("keys.palette")}
        onClick={() => api.openPalette("command")}
      >
        <Icon name="more" />
      </button>
    </header>
  );
}

function destinationMenu(
  api: ShellApi,
  target: WindowList["windows"][number],
  key: string,
  pane: ReturnType<typeof focusedPane>,
) {
  const { t } = api;
  const visible = target.tabs.filter((tab) => tab.visible);
  const items: MenuItem[] = [];
  const summary = windowSummary(api);
  const labelFor = (tab: string) => summary.tabs.find((item) => item.key === tab)?.title ?? "Ramulus";
  for (const group of [false, true]) {
    if (group && pane.tabs.length < 2) continue;
    for (const copy of [false, true]) {
      const keys = group ? pane.tabs : [key];
      const unsupported = keys.find((tab) => !canTransfer([tab], copy));
      if (unsupported && !group) continue;
      const request = { pane: pane.id, copy, targetId: target.id, ...(group ? {} : { key }) };
      const placements = visible.map(({ scope, pane, title }) => {
        const place = (drop: WindowPlacement["drop"]) => () =>
          moveView(api, { ...request, placement: { scope, drop } });
        const submenu: MenuItem[] = [
          { label: t("shell.dropOpen"), run: place({ pane, dir: "center" }) },
          ...target.tabs
            .filter((tab) => tab.scope === scope && tab.pane === pane)
            .map((tab) => ({
              label: `${t("genui.kit.before")} · ${tab.title}`,
              run: place({ pane, dir: "center", before: tab.key }),
            })),
          { sep: true },
          { label: t("shell.dropLeft"), run: place({ pane, dir: "left" }) },
          { label: t("shell.dropRight"), run: place({ pane, dir: "right" }) },
          { label: t("shell.dropUp"), run: place({ pane, dir: "up" }) },
          { label: t("shell.dropDown"), run: place({ pane, dir: "down" }) },
        ];
        return { label: title, submenu };
      });
      items.push({
        label: `${t(copy ? "common.copy" : "ws.moveOk")} · ${group ? t("shell.groupTabs") : labelFor(key)}`,
        disabled: unsupported ? labelFor(unsupported) : false,
        ...(placements.length
          ? { submenu: placements.length === 1 && placements[0] ? placements[0].submenu : placements }
          : { run: () => moveView(api, request) }),
      });
    }
  }
  api.overlays.menu(document.body, items, {
    point: { x: window.innerWidth / 2, y: window.innerHeight / 3 },
    align: "center",
    focus: true,
  });
}

export function windowCommands(
  api: ShellApi,
  list?: WindowList,
): {
  group: "palette.groupCommands";
  label: string;
  sub?: string;
  searchText?: string;
  kbd?: string | undefined;
  run: () => void;
}[] {
  const windows = api.platform.desktop?.windows;
  if (!windows) return [];
  const { t } = api;
  const group = "palette.groupCommands" as const;
  const self = list?.windows.find((row) => row.id === windows.identity.id);
  const floating = self?.kind === "float";
  const key = api.activeKey();
  const pane = focusedPane(api.group());
  return [
    {
      group,
      label: t("window.new"),
      kbd: primaryChord("new-window", api.ui.getState().prefs.shortcuts),
      run: () => void windows.send({ type: "new" }),
    },
    { group, label: t("window.close"), run: () => void windows.send({ type: "close" }) },
    ...(key && canTransfer([key], false)
      ? [
          { group, label: t("window.move"), run: () => moveView(api, { key, pane: pane.id }) },
          ...(canTransfer([key], true)
            ? [{ group, label: t("window.copy"), run: () => moveView(api, { key, pane: pane.id, copy: true }) }]
            : []),
          ...(pane.tabs.length > 1
            ? groupTransferItems(api, pane.id, pane.tabs).flatMap((item) =>
                item.run && item.label && !item.disabled ? [{ group, label: item.label, run: item.run }] : [],
              )
            : []),
          ...(list?.windows ?? []).flatMap((row, index) =>
            row.id === windows.identity.id
              ? []
              : [
                  {
                    group,
                    label: `${canTransfer([key], true) ? `${t("ws.moveOk")} / ${t("common.copy")}` : t("ws.moveOk")} → ${index + 1} · ${row.title}`,
                    searchText: `${t("common.copy")} ${t("shell.groupTabs")} ${row.tabs.map((tab) => tab.title).join(" ")}`,
                    run: () => destinationMenu(api, row, key, pane),
                  },
                ],
          ),
        ]
      : []),
    ...(list?.recent ? [{ group, label: t("window.reopen"), run: () => void windows.send({ type: "reopen" }) }] : []),
    ...(floating
      ? [
          { group, label: t("window.return"), run: () => moveView(api, { whole: true, back: true }) },
          {
            group,
            label: t("window.compact"),
            run: () => void windows.send({ type: "configure", compact: !self.compact }),
          },
          { group, label: t("window.pin"), run: () => void windows.send({ type: "configure", pinned: !self.pinned }) },
        ]
      : []),
    ...(["all", "last", "empty"] as const).map((restore) => ({
      group,
      label: t(`window.${restore}`),
      sub: list?.restore === restore ? "✓" : "",
      run: () => void windows.send({ type: "configure", restore }),
    })),
    ...(list?.windows ?? []).flatMap((row, index) => [
      {
        group,
        label: `${index + 1} · ${row.title}`,
        run: (): void => void windows.send({ type: "focus", id: row.id }),
      },
      ...row.tabs.map((tab) => ({
        group,
        label: tab.title,
        sub: `${index + 1} · ${row.title}`,
        searchText: `${row.title} ${tab.context ?? ""}`,
        run: () => void windows.send({ type: "focus", id: row.id, tab }),
      })),
    ]),
  ];
}
