import { cacheScopeKey, type HostStore } from "@ramulus/client";
import { type WindowIdentity, windowStorageKey } from "../windows.ts";
import {
  clearFileSession,
  fileWindowState,
  restoreFileWindowState,
  windowFileWorkspaces,
} from "../workbench/model/file-sessions.ts";
import { readScrollMemory, saveScrollMemory } from "../workbench/use-thread-scroll.ts";
import { type ComposerSelection, composerSelection, rememberSelection } from "./composer-selection.ts";
import { draftBlobStore } from "./draft-store.ts";
import {
  activeKey,
  allKeys,
  closeTab,
  createGroup,
  type DropTarget,
  dropKey,
  findPane,
  focusedPane,
  type Group,
  insertSubtree,
  panes,
  replaceKey,
  selectTab,
} from "./layout.ts";
import { flushOutbox, outboxStore } from "./outbox-store.ts";
import { newId, type UiState, type UiStore } from "./ui-store.ts";

const fields = [
  "drafts",
  "draftTokens",
  "draftMaterials",
  "submissions",
  "comp",
  "terms",
  "browsers",
  "fileSrc",
  "companionTalkTargets",
] as const;
type Fields = Pick<UiState, (typeof fields)[number]>;
type Queue = Pick<ReturnType<typeof outboxStore.getState>, "byAgent" | "answersByAgent">;
type Extras = {
  selections?: Record<string, ComposerSelection>;
  files: Record<string, ReturnType<typeof fileWindowState>>;
  bookmarks: Record<string, ReturnType<typeof readScrollMemory>>;
};
type Origin = { scope: string; pane: string; before?: string; windowId?: string };
export type Transfer = {
  version: 1;
  source: string;
  scope: string;
  origin: Origin;
  origins: Record<string, Origin>;
  copy: boolean;
  group: Group;
  ws: string | null;
  companion: UiState["selectedCompanionRef"];
  authority: Record<string, string>;
  data: Fields;
  queue: Queue;
  extras: Extras;
  views: Record<string, string>;
};
type Landing = {
  id: string;
  scope: string;
  group: Group;
  ws: string | null;
  previous: Group | null;
  placedDrafts?: boolean;
};
const prefix = "ramulus.transfer.v1.";
const pending = (id: string) => `${windowStorageKey(id)}.pending`;
const viewKey = (id: string) => `${windowStorageKey(id)}.views`;
const extrasKey = (id: string) => `${windowStorageKey(id)}.editors`;
const ownersKey = (id: string) => `${windowStorageKey(id)}.owners`;
const originsKey = (id: string) => `${windowStorageKey(id)}.origins`;
const targetOf = (key: string) => key.replace(/^companion-talk:/, "companion-main:");
const arg = (key: string) => key.slice(key.indexOf(":") + 1);
const pick = <Value>(data: Record<string, Value>, keys: string[]) =>
  Object.fromEntries(Object.entries(data).filter(([key]) => keys.includes(key))) as Record<string, Value>;
function readMap<Value>(key: string): Record<string, Value> {
  const value = JSON.parse(localStorage.getItem(key) ?? "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid window state");
  return value;
}
function changeMap<Value>(previous: Record<string, Value>, changes: Record<string, Value>, add: boolean) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(changes)) {
    if (add) next[key] = value;
    else delete next[key];
  }
  return next;
}

export function canTransfer(keys: string[], copy: boolean) {
  return (
    keys.length > 0 &&
    keys.every(
      (key) => /^(agent|companion-talk|file|diff|wtdiff|term):.+/.test(key) || (!copy && /^(new|browser):.+/.test(key)),
    )
  );
}
function authority(host: HostStore, resource: string) {
  const scope = host.scopeForResource?.(resource);
  const origin = host.directory?.sourceForWorkspace(resource);
  if (
    (host.connectionForWorkspace?.(resource) ?? host.getState().connection) === "unauthorized" ||
    (host.directory && !origin) ||
    origin?.connection === "unauthorized" ||
    origin?.enabled === false
  )
    return null;
  return scope ? cacheScopeKey(scope) : origin?.reference || null;
}
export function authorized(host: HostStore, transfer: Transfer) {
  return Object.entries(transfer.authority).every(
    ([resource, scope]) => !!scope && authority(host, resource) === scope,
  );
}

export function checkWindowOwners(id: string, host: HostStore) {
  const owners = readMap<string>(ownersKey(id));
  return Object.entries(owners).every(([resource, scope]) => !!scope && authority(host, resource) === scope);
}

export function bindWindowOwners(state: UiState, id: string, host: HostStore, extras?: Extras) {
  const previous = readMap<string>(ownersKey(id));
  const queue = outboxStore.getState();
  const resources = new Set([
    ...Object.keys(state.newDraftStash),
    ...Object.keys(queue.byAgent),
    ...Object.keys(queue.answersByAgent),
    ...Object.values(state.planSubmissions).map((plan) => plan.workspaceId),
  ]);
  const drafts = new Set([
    ...Object.keys(state.drafts).filter((key) => state.drafts[key]),
    ...Object.keys(state.draftTokens),
    ...Object.keys(state.draftMaterials),
    ...Object.keys(state.submissions),
  ]);
  for (const key of drafts) {
    if (!/^(agent|new|companion-main):/.test(key)) continue;
    const resource = arg(key).split(":")[0];
    if (resource) resources.add(resource);
    const ws = state.comp[key]?.workspaceId;
    if (ws) resources.add(ws);
  }
  if (extras) {
    for (const file of Object.values(extras.files)) if (file.session) resources.add(file.session.ws);
  } else {
    for (const workspace of windowFileWorkspaces()) resources.add(workspace);
  }
  const owners: Record<string, string> = {};
  for (const resource of resources) {
    const scope = previous[resource] ?? authority(host, resource);
    if (scope) owners[resource] = scope;
  }
  if (JSON.stringify(previous) !== JSON.stringify(owners)) localStorage.setItem(ownersKey(id), JSON.stringify(owners));
}
function collectExtras(keys: string[], copy = false): Extras {
  const selections: Record<string, ComposerSelection> = {};
  const files: Extras["files"] = {};
  const bookmarks: Extras["bookmarks"] = {};
  for (const key of keys) {
    const target = targetOf(key);
    const selection = !copy && composerSelection(target);
    if (selection) selections[target] = selection;
    if (key.startsWith("file:")) files[key] = fileWindowState(key, copy);
    if (key.startsWith("agent:") && !copy) bookmarks[arg(key)] = readScrollMemory(arg(key));
  }
  return { files, bookmarks, selections };
}
function loadExtras(data: Extras) {
  for (const [target, selection] of Object.entries(data.selections ?? {})) rememberSelection(target, selection);
  for (const [key, file] of Object.entries(data.files)) restoreFileWindowState(key, file);
  for (const [agent, bookmark] of Object.entries(data.bookmarks)) if (bookmark) saveScrollMemory(agent, bookmark);
}
function tabKeys(state: UiState) {
  return Object.values(state.groups).flatMap(allKeys);
}
export function flushWindow(ui: UiStore, id: string, host?: HostStore) {
  const keys = tabKeys(ui.getState());
  const extras = collectExtras(keys);
  if (host) bindWindowOwners(ui.getState(), id, host, extras);
  if (!ui.flush?.()) throw Error("Window state unavailable");
  flushOutbox();
  localStorage.setItem(extrasKey(id), JSON.stringify(extras));
  const views = readMap<string>(viewKey(id));
  for (const key of keys) views[key] ??= crypto.randomUUID();
  localStorage.setItem(viewKey(id), JSON.stringify(views));
}

export function snapshotTransfer(
  ui: UiStore,
  host: HostStore,
  identity: WindowIdentity,
  scope: string,
  group: Group,
  copy: boolean,
  ws: string | null,
): Transfer {
  const state = ui.getState();
  const keys = allKeys(group);
  if (!canTransfer(keys, copy)) throw Error("Unsupported group");
  const targets = keys.map(targetOf);
  const agents = keys.filter((key) => key.startsWith("agent:")).map(arg);
  const pane = focusedPane(group);
  const original = state.groups[scope];
  const tabs = original && findPane(original, pane.id)?.tabs;
  const last = pane.tabs.at(-1);
  const before = last && tabs?.includes(last) && tabs[tabs.indexOf(last) + 1];
  const origins = identity.kind === "float" ? pick(readMap<Origin>(originsKey(identity.id)), keys) : {};
  const origin = origins[activeKey(group) ?? ""] ?? {
    scope,
    pane: pane.id,
    windowId: identity.kind === "float" ? (identity.parent ?? identity.id) : identity.id,
    ...(before ? { before } : {}),
  };
  for (const key of keys) origins[key] ??= origin;
  const views = readMap<string>(viewKey(identity.id));
  const grants: Record<string, string> = {};
  const requireGrant = (resource: string) => {
    const grant = authority(host, resource);
    if (!grant) throw Error("Resource unavailable");
    grants[resource] = grant;
  };
  for (const key of keys) {
    const resource = key.startsWith("term:")
      ? state.terms[arg(key)]?.workspaceId
      : /^(new|file|diff|wtdiff):/.test(key)
        ? arg(key).split(/[:|]/)[0]
        : arg(key);
    if (key.startsWith("term:") && !state.terms[arg(key)]?.terminalId) throw Error("Terminal not attached");
    if (key.startsWith("browser:") && !state.browsers[key]) throw Error("Browser unavailable");
    if (!resource) throw Error("Missing resource");
    requireGrant(resource);
    if (key.startsWith("wtdiff:")) requireGrant(arg(key).split("|")[1]?.split(":")[0] ?? "");
    const workspace = state.comp[key]?.workspaceId;
    if (workspace) requireGrant(workspace);
    if (!copy && tabKeys(state).filter((item) => item === key).length > keys.filter((item) => item === key).length)
      throw Error("Shared view");
  }
  const data: Fields = {
    drafts: copy ? {} : pick(state.drafts, targets),
    draftTokens: copy ? {} : pick(state.draftTokens, targets),
    draftMaterials: copy ? {} : pick(state.draftMaterials, targets),
    submissions: copy ? {} : pick(state.submissions, targets),
    comp: copy ? {} : pick(state.comp, targets),
    terms: pick(state.terms, keys.filter((key) => key.startsWith("term:")).map(arg)),
    browsers: pick(state.browsers, keys),
    fileSrc: pick(state.fileSrc, keys),
    companionTalkTargets: copy
      ? {}
      : pick(state.companionTalkTargets, keys.filter((key) => key.startsWith("companion-talk:")).map(arg)),
  };
  if (Object.values(data.submissions).some((item) => item.sending || item.checkingReceipt)) throw Error("Pending send");
  const queue = outboxStore.getState();
  const byAgent = copy ? {} : pick(queue.byAgent, agents);
  const answersByAgent = copy ? {} : pick(queue.answersByAgent, agents);
  if (
    [...Object.values(byAgent).flat(), ...Object.values(answersByAgent).flat()].some(
      (item) => item.status === "sending",
    )
  )
    throw Error("Pending command");
  return {
    version: 1,
    source: identity.id,
    scope,
    origin,
    origins,
    copy,
    group,
    ws,
    companion: state.selectedCompanionRef,
    authority: grants,
    data,
    queue: { byAgent, answersByAgent },
    extras: collectExtras(keys, copy),
    views: Object.fromEntries(
      keys.map((key) => [key, copy ? crypto.randomUUID() : (views[key] ?? crypto.randomUUID())]),
    ),
  };
}
export async function verifyAttachments(transfer: Transfer) {
  const refs = [
    ...Object.values(transfer.data.draftMaterials).flat(),
    ...Object.values(transfer.data.submissions).flatMap((item) => item.materials ?? []),
    ...Object.values(transfer.queue.byAgent).flatMap((list) => list.flatMap((item) => item.pendingBlobs ?? [])),
  ];
  for (const item of refs)
    if ("blobKey" in item && item.blobKey && !(await draftBlobStore.get(item.blobKey)))
      throw Error("Missing attachment");
}
export function landGroup(previous: Group | undefined, incoming: Group, drop?: DropTarget): Group {
  if (!previous || !allKeys(previous).length) return incoming;
  if (allKeys(incoming).some((key) => allKeys(previous).includes(key))) throw Error("Target already has this view");
  const target: DropTarget = drop ?? { pane: previous.focus, dir: "center" };
  if (!findPane(previous, target.pane)) throw Error("Invalid drop target");
  if (incoming.root.kind === "split") return insertSubtree(previous, incoming, target, newId);
  let next = previous;
  let dest = target;
  for (const key of allKeys(incoming)) {
    next = dropKey(next, key, null, dest, newId).group;
    if (dest.dir !== "center") dest = { pane: next.focus, dir: "center" };
  }
  return selectTab(next, next.focus, activeKey(incoming) ?? "");
}

export function blankSeed(state: UiState, scope: string) {
  const root = state.groups[scope]?.root;
  const key = `new:${scope.slice(10)}:initial`;
  return (
    scope.startsWith("workbench@") &&
    root?.kind === "pane" &&
    root.id === "p1" &&
    root.tabs.length === 1 &&
    root.tabs[0] === key &&
    !state.drafts[key] &&
    !state.draftMaterials[key]?.length &&
    !state.draftTokens[key]?.length &&
    !state.submissions[key] &&
    !state.comp[key]
  );
}

function assertVacant(state: UiState, transfer: Transfer, scope: string) {
  const keys = allKeys(transfer.group);
  const occupied = Object.entries(state.groups)
    .filter(([id]) => id !== scope || !blankSeed(state, scope))
    .flatMap(([, group]) => allKeys(group));
  if (keys.some((key) => occupied.includes(key))) throw Error("Existing view");
  for (const field of fields) {
    if (Object.keys(transfer.data[field]).some((key) => Object.hasOwn(state[field], key)))
      throw Error("Conflicting state");
  }
  for (const key of keys) {
    const target = targetOf(key);
    if (
      state.drafts[target] ||
      state.draftTokens[target]?.length ||
      state.draftMaterials[target]?.length ||
      state.submissions[target]
    )
      throw Error("Existing draft");
    if (
      key.startsWith("agent:") &&
      (outboxStore.getState().byAgent[arg(key)] || outboxStore.getState().answersByAgent[arg(key)])
    )
      throw Error("Existing outbox");
  }
}

function placedTransfer(transfer: Transfer): Transfer {
  const drafts = allKeys(transfer.group).filter((key) => key.startsWith("new:") && key.endsWith(":initial"));
  if (!drafts.length) return transfer;
  const placed = structuredClone(transfer);
  for (const key of drafts) {
    const view = transfer.views[key];
    if (!view) throw Error("Missing draft view");
    const next = key.replace(/:initial$/, `:${view}`);
    placed.group = replaceKey(placed.group, key, next);
    for (const map of [placed.views, placed.origins, placed.extras.selections, ...Object.values(placed.data)]) {
      if (!map || !Object.hasOwn(map, key)) continue;
      Object.assign(map, { [next]: map[key] });
      delete map[key];
    }
  }
  return placed;
}

export function landing(identity: WindowIdentity, state: UiState, incoming: Transfer, drop?: DropTarget): Landing {
  const transfer = drop ? placedTransfer(incoming) : incoming;
  const returning = !drop && identity.kind === "workbench";
  const scope =
    drop ||
    (identity.kind === "float" &&
      Object.entries(state.groups).some(([id, group]) => allKeys(group).length && !blankSeed(state, id)))
      ? state.dest === "companion"
        ? `companion@${state.selectedCompanionRef?.companionId ?? "-"}`
        : `workbench@${state.ws ?? "-"}`
      : returning
        ? transfer.origin.scope
        : transfer.scope;
  if (scope.startsWith("companion@") !== transfer.scope.startsWith("companion@")) throw Error("Incompatible group");
  if (scope.startsWith("companion@") && scope !== transfer.scope) throw Error("Incompatible companion");
  assertVacant(state, transfer, scope);
  const existing = state.groups[scope];
  const original = returning && existing && findPane(existing, transfer.origin.pane);
  const before = transfer.origin.before;
  const group = landGroup(
    blankSeed(state, scope) &&
      ((!drop && identity.kind === "float") || allKeys(transfer.group).includes(`new:${scope.slice(10)}:initial`))
      ? undefined
      : existing,
    transfer.group,
    drop ??
      (original
        ? { pane: original.id, dir: "center", before: before && original.tabs.includes(before) ? before : undefined }
        : undefined),
  );
  return {
    id: identity.id,
    ...(transfer !== incoming ? { placedDrafts: true } : {}),
    previous: existing ?? null,
    scope,
    group,
    ws: scope.startsWith("workbench@") ? (scope.slice(10) === "-" ? null : scope.slice(10)) : transfer.ws,
  };
}

function stage(id: string, token: string, key: string, payload: Transfer | Landing) {
  if (localStorage.getItem(pending(id)) || localStorage.getItem(key)) throw Error("Transfer already pending");
  localStorage.setItem(key, JSON.stringify(payload));
  try {
    localStorage.setItem(pending(id), token);
  } catch (error) {
    localStorage.removeItem(key);
    throw error;
  }
}
export function stageSource(token: string, transfer: Transfer) {
  stage(transfer.source, token, prefix + token, transfer);
}
export function readTransfer(token: string): Transfer {
  const transfer: Transfer = JSON.parse(localStorage.getItem(prefix + token) ?? "null");
  if (transfer?.version !== 1 || localStorage.getItem(pending(transfer.source)) !== token)
    throw Error("Expired transfer");
  return transfer;
}
export function stageTarget(token: string, target: Landing) {
  if (readTransfer(token).source === target.id) throw Error("Invalid target");
  stage(target.id, token, `${prefix}${token}.target`, target);
}
export function commitTransfer(token: string, state: UiState) {
  const transfer = readTransfer(token);
  const target: Landing = JSON.parse(localStorage.getItem(`${prefix}${token}.target`) ?? "null");
  if (!target || localStorage.getItem(pending(target.id)) !== token) throw Error("Target unavailable");
  if (
    JSON.stringify(state.groups[target.scope] ?? null) !== JSON.stringify(target.previous) &&
    !(target.previous === null && blankSeed(state, target.scope))
  )
    throw Error("Target layout changed");
  assertVacant(state, target.placedDrafts ? placedTransfer(transfer) : transfer, target.scope);
  localStorage.setItem(`${prefix}${token}.commit`, target.id);
}
export function resolveTransfer(ui: UiStore, id: string, token: string, host?: HostStore) {
  if (localStorage.getItem(pending(id)) !== token) return false;
  const base = prefix + token;
  const original: Transfer = JSON.parse(localStorage.getItem(base) ?? "null");
  const target: Landing | null = JSON.parse(localStorage.getItem(`${base}.target`) ?? "null");
  const decision = localStorage.getItem(`${base}.commit`);
  if (decision !== null && decision !== target?.id) throw Error("Unknown transfer result");
  const committed = !!target && decision === target.id;
  if (original?.version !== 1 || (original.source !== id && target?.id !== id)) throw Error("Unknown transfer");
  const receiving = id === target?.id;
  const transfer = receiving && target.placedDrafts ? placedTransfer(original) : original;
  if (receiving && committed && host && !authorized(host, transfer)) throw Error("Authority unavailable");
  if (committed && (receiving || !transfer.copy)) {
    const state = ui.getState();
    const patch: Partial<UiState> = {};
    for (const field of fields)
      Object.assign(patch, { [field]: changeMap<unknown>(state[field], transfer.data[field], receiving) });
    const queue = outboxStore.getState();
    outboxStore.setState({
      byAgent: changeMap(queue.byAgent, transfer.queue.byAgent, receiving),
      answersByAgent: changeMap(queue.answersByAgent, transfer.queue.answersByAgent, receiving),
    });
    const origins = readMap<Origin>(originsKey(id));
    const keys = allKeys(transfer.group);
    if (receiving) {
      for (const key of keys) rememberSelection(targetOf(key));
      loadExtras(transfer.extras);
      patch.browserLanding = null;
      patch.groups = { ...state.groups, [target.scope]: target.group };
      patch.ws = target.ws;
      patch.dest = target.scope.startsWith("companion@") ? "companion" : "workbench";
      if (patch.dest === "companion") {
        patch.selectedCompanionRef = transfer.companion;
        patch.companionView = "talk";
      }
      for (const key of keys) origins[key] = transfer.origins?.[key] ?? transfer.origin;
    } else {
      let group = state.groups[transfer.scope] ?? createGroup([]);
      for (const pane of panes(transfer.group.root))
        for (const key of pane.tabs) {
          if (findPane(group, pane.id)?.tabs.includes(key)) group = closeTab(group, key, pane.id);
          if (key.startsWith("file:")) clearFileSession(key);
          rememberSelection(targetOf(key));
          delete origins[key];
        }
      patch.groups = { ...state.groups, [transfer.scope]: group };
      patch.closed = state.closed.filter((item) => !keys.includes(item.key));
    }
    localStorage.setItem(originsKey(id), JSON.stringify(origins));
    localStorage.setItem(
      viewKey(id),
      JSON.stringify(changeMap(readMap<string>(viewKey(id)), transfer.views, receiving)),
    );
    ui.setState(patch);
    flushWindow(ui, id, host);
  }
  localStorage.removeItem(pending(id));
  if (
    localStorage.getItem(pending(transfer.source)) !== token &&
    (!target || localStorage.getItem(pending(target.id)) !== token)
  ) {
    localStorage.removeItem(`${base}.commit`);
    localStorage.removeItem(`${base}.target`);
    localStorage.removeItem(base);
  }
  return committed;
}
export function restoreWindow(ui: UiStore, id: string, host?: HostStore) {
  if (host && !checkWindowOwners(id, host)) throw Error("Window authority unavailable");
  const stored = localStorage.getItem(extrasKey(id));
  const token = localStorage.getItem(pending(id));
  if (token && host && localStorage.getItem(`${prefix}${token}.commit`) === id) {
    const transfer: Transfer = JSON.parse(localStorage.getItem(prefix + token) ?? "null");
    if (transfer?.version !== 1 || !authorized(host, transfer)) throw Error("Waiting for original authority");
  }
  if (stored) loadExtras(JSON.parse(stored));
  if (token) resolveTransfer(ui, id, token, host);
}
