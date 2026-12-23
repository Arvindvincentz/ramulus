import type { HostStore } from "@ramulus/client";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectWindowBlobKeys, outboxKey, sharedWindowKey, windowStorageKey } from "../windows.ts";
import { clearScrollMemoryForTests, readScrollMemory, saveScrollMemory } from "../workbench/use-thread-scroll.ts";
import { composerSelection, rememberSelection } from "./composer-selection.ts";
import { draftBlobStore } from "./draft-store.ts";
import { activeKey, allKeys, createGroup, panes } from "./layout.ts";
import { outboxStore, setOutboxStorageKey } from "./outbox-store.ts";
import { createUiStore, type UiStore } from "./ui-store.ts";
import {
  authorized,
  canTransfer,
  checkWindowOwners,
  commitTransfer,
  flushWindow,
  landGroup,
  landing,
  resolveTransfer,
  restoreWindow,
  snapshotTransfer,
  stageSource,
  stageTarget,
  verifyAttachments,
} from "./window-transfer.ts";

const main = { id: "initial", kind: "workbench", pinned: false, compact: false } as const;
const floating = { id: "second", kind: "float", pinned: false, compact: true } as const;
const host = {
  scopeForResource: () => ({ hostId: "a", dataEpoch: "1", grantId: "alice" }),
  getState: () => ({ connection: "live" }),
} as unknown as HostStore;
const scope = "workbench@ws";
const key = "agent:abc";
const group = createGroup([key]);
const stores: UiStore[] = [];
function open(id: string) {
  const storageKey = windowStorageKey(id);
  setOutboxStorageKey(outboxKey(storageKey));
  const ui = createUiStore(storageKey, { desktopWindow: true });
  stores.push(ui);
  restoreWindow(ui, id);
  return ui;
}
let browser: Window;
beforeEach(() => {
  browser = new Window();
  vi.stubGlobal("window", browser);
  vi.stubGlobal("localStorage", browser.localStorage);
  setOutboxStorageKey(null);
});
afterEach(() => {
  rememberSelection(key);
  clearScrollMemoryForTests();
  for (const ui of stores.splice(0)) ui.dispose();
  setOutboxStorageKey(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  void browser.happyDOM.close();
});
describe("window ownership", () => {
  it("adopts the single-window layout, attachment and interrupted commands once across repeated starts", async () => {
    const legacy = createUiStore("ramulus.workbench.v1");
    const blobKey = "ramulus.workbench.v1:abc:legacy";
    await draftBlobStore.put(key, blobKey, new Blob(["draft"]));
    legacy.setState({
      ws: "ws",
      onboarded: true,
      groups: { [scope]: group },
      drafts: { [key]: "old draft" },
      draftMaterials: {
        [key]: [{ id: "legacy", kind: "file", mime: "text/plain", name: "old.txt", size: 5, status: "ready", blobKey }],
      },
    });
    legacy.flush?.();
    legacy.dispose();
    setOutboxStorageKey("ramulus.outbox.v1");
    const before = outboxStore.getState();
    before.enqueue({ id: "pending", agentId: "abc", text: "offline", mentions: [] });
    before.enqueue({ id: "sent", agentId: "abc", text: "unconfirmed", mentions: [] });
    before.setMessageStatus("abc", "sent", "unconfirmed", undefined, "old-scope");
    before.enqueueAnswer({
      id: "original",
      agentId: "abc",
      requestId: "request",
      answer: { kind: "permission", optionId: "reject_once" },
      summaryLabel: "Deny",
    });
    before.markAnswerSending("abc", "original");
    for (const sibling of ["other", "another"]) {
      setOutboxStorageKey(null);
      const first = open("initial");
      expect(first.getState()).toMatchObject({ ws: "ws", onboarded: true, drafts: { [key]: "old draft" } });
      expect(activeKey(first.getState().groups[scope]!)).toBe(key);
      expect(first.getState().draftMaterials[key]).toMatchObject([{ blobKey }]);
      expect(outboxStore.getState().byAgent.abc?.map((item) => [item.id, item.status])).toEqual([
        ["pending", "queued"],
        ["sent", "unconfirmed"],
      ]);
      expect(outboxStore.getState().answersByAgent.abc).toMatchObject([{ id: "original", receiptOnly: true }]);
      flushWindow(first, main.id, host);
      const empty = open(sibling);
      expect(empty.getState()).toMatchObject({ onboarded: true, drafts: {}, draftMaterials: {} });
      expect(empty.getState().groups[scope]).toBeUndefined();
      expect(outboxStore.getState()).toMatchObject({ byAgent: {}, answersByAgent: {} });
      flushWindow(empty, sibling, host);
      const retained = new Set<string>();
      expect(collectWindowBlobKeys(localStorage, retained)).toBe(true);
      expect(retained.has(blobKey)).toBe(true);
    }
  });
  it("moves an unsent initial draft onto an untouched seed but refuses a second editor", () => {
    const initial = "new:ws:initial";
    const original = createGroup([initial]);
    const source = open(main.id);
    source.setState({ groups: { [scope]: original }, drafts: { [initial]: "unsent" } });
    const transfer = snapshotTransfer(source, host, main, scope, original, false, "ws");
    stageSource("initial", transfer);
    const target = open(floating.id);
    target.setState({ groups: { [scope]: original }, drafts: { [initial]: "unrelated" } });
    expect(() => landing(floating, target.getState(), transfer)).toThrow();
    target.setState({ drafts: {} });
    stageTarget("initial", landing(floating, target.getState(), transfer));
    commitTransfer("initial", target.getState());
    resolveTransfer(target, floating.id, "initial", host);
    expect(allKeys(target.getState().groups[scope]!)).toEqual([initial]);
    expect(target.getState().drafts[initial]).toBe("unsent");
  });
  it("protects queued commands without an open tab and fails closed on damaged ownership data", () => {
    const ui = open(main.id);
    outboxStore.getState().enqueue({ id: "queued", agentId: "abc", text: "pending", mentions: [] });
    flushWindow(ui, main.id, host);
    const revoked = { ...host, scopeForResource: () => null };
    expect(checkWindowOwners(main.id, revoked)).toBe(false);
    const storage = `${windowStorageKey(main.id)}.owners`;
    localStorage.setItem(storage, '{"abc":null}');
    expect(checkWindowOwners(main.id, revoked)).toBe(false);
    localStorage.setItem(storage, "[]");
    expect(() => restoreWindow(ui, main.id, host)).toThrow();
  });
  it("splits two initial drafts without mixing their text, selection or recovery keys", () => {
    const seed = "new:ws:initial";
    const original = createGroup([seed]);
    const source = open(main.id);
    source.setState({ ws: "ws", groups: { [scope]: original }, drafts: { [seed]: "moved" } });
    rememberSelection(seed, { from: 1, to: 4 });
    const transfer = snapshotTransfer(source, host, main, scope, original, false, "ws");
    stageSource("split", transfer);
    const target = open(floating.id);
    target.setState({ ws: "ws", groups: { [scope]: original }, drafts: { [seed]: "kept" } });
    const placed = landing(floating, target.getState(), transfer, { pane: "p1", dir: "right" });
    const moved = activeKey(placed.group)!;
    expect(moved).not.toBe(seed);
    expect(panes(placed.group.root).map((pane) => pane.tabs)).toEqual([[seed], [moved]]);
    stageTarget("split", placed);
    commitTransfer("split", target.getState());
    expect(resolveTransfer(source, main.id, "split", host)).toBe(true);
    expect(source.getState().drafts[seed]).toBeUndefined();
    restoreWindow(target, floating.id, host);
    expect(target.getState().drafts).toEqual({ [seed]: "kept", [moved]: "moved" });
    expect(composerSelection(moved)).toEqual({ from: 1, to: 4 });
    expect(activeKey(target.getState().groups[scope]!)).toBe(moved);
    rememberSelection(moved);
  });
  it("accepts a late blank workspace seed but never replaces its draft", () => {
    const source = open(main.id);
    const transfer = snapshotTransfer(source, host, main, scope, group, false, "ws");
    stageSource("seed", transfer);
    const target = open(floating.id);
    stageTarget("seed", landing(floating, target.getState(), transfer));
    const seed = "new:ws:initial";
    target.setState({ groups: { [scope]: createGroup([seed]) }, drafts: { [seed]: "keep" } });
    expect(() => commitTransfer("seed", target.getState())).toThrow("Target layout changed");
    target.setState({ drafts: {} });
    commitTransfer("seed", target.getState());
    expect(resolveTransfer(target, floating.id, "seed", host)).toBe(true);
    expect(allKeys(target.getState().groups[scope]!)).toEqual([key]);
  });
  it("replaces a float's empty startup tab and keeps an intentional drop beside it", () => {
    const transfer = snapshotTransfer(open(main.id), host, main, scope, group, false, "ws");
    const target = open(floating.id);
    const seed = "new:ws:initial";
    target.setState({ ws: "ws", groups: { [scope]: createGroup([seed]) } });
    expect(allKeys(landing(floating, target.getState(), transfer).group)).toEqual([key]);
    expect(allKeys(landing(floating, target.getState(), transfer, { pane: "p1", dir: "right" }).group)).toEqual([
      seed,
      key,
    ]);
    target.setState({ drafts: { [seed]: "keep" } });
    expect(allKeys(landing(floating, target.getState(), transfer).group)).toEqual([seed, key]);
  });
  it("holds saved drafts for the original grant and data epoch until that identity returns", () => {
    const ui = open(main.id);
    ui.setState({ groups: { [scope]: group }, drafts: { [key]: "private" } });
    flushWindow(ui, main.id, host);
    for (const [dataEpoch, grantId] of [
      ["2", "alice"],
      ["1", "bob"],
    ]) {
      const changed = {
        ...host,
        scopeForResource: () => ({ hostId: "a", dataEpoch, grantId }),
      } as unknown as HostStore;
      expect(checkWindowOwners(main.id, changed)).toBe(false);
      expect(() => restoreWindow(ui, main.id, changed)).toThrow();
    }
    expect(checkWindowOwners(main.id, host)).toBe(true);
    restoreWindow(ui, main.id, host);
    expect(ui.getState().drafts[key]).toBe("private");
    ui.setState({ drafts: {} });
    flushWindow(ui, main.id, host);
    expect(checkWindowOwners(main.id, { ...host, scopeForResource: () => null })).toBe(true);
  });
  it("moves the editor selection and retains the original workspace in a mixed float", () => {
    const source = open(main.id);
    source.setState({ groups: { [scope]: group }, drafts: { [key]: "selected text" } });
    const selection = { from: 1, to: 9 };
    const bookmark = { pinned: false, scrollTop: 807, anchor: { entryId: "entry-3", offset: -27 } };
    saveScrollMemory("abc", bookmark);
    rememberSelection(key, selection);
    flushWindow(source, main.id);
    const copy = snapshotTransfer(source, host, main, scope, group, true, "ws");
    expect(copy.extras.selections).toEqual({});
    expect(copy.extras.bookmarks).toEqual({});
    const transfer = snapshotTransfer(source, host, main, scope, group, false, "ws");
    expect(copy.views[key]).not.toBe(transfer.views[key]);
    stageSource("mix", transfer);
    const target = open(floating.id);
    const otherScope = "workbench@other";
    target.setState({ dest: "workbench", ws: "other", groups: { [otherScope]: createGroup(["agent:other"]) } });
    const into = landing(floating, target.getState(), transfer);
    expect(into.scope).toBe(otherScope);
    expect(allKeys(into.group)).toEqual(["agent:other", key]);
    stageTarget("mix", into);
    commitTransfer("mix", target.getState());
    rememberSelection(key);
    clearScrollMemoryForTests();
    resolveTransfer(target, floating.id, "mix", host);
    expect(composerSelection(key)).toEqual(selection);
    expect(readScrollMemory("abc")).toEqual(bookmark);
    clearScrollMemoryForTests();
    const restored = open(floating.id);
    expect(readScrollMemory("abc")).toEqual(bookmark);
    expect(restored.getState().drafts[key]).toBe("selected text");
    expect(snapshotTransfer(restored, host, floating, otherScope, group, false, "other").origin).toMatchObject({
      scope,
      windowId: main.id,
    });
  });
  it("retains the sole floating draft when an automatic move back is cancelled", () => {
    const source = open(floating.id);
    source.setState({ groups: { [scope]: group }, drafts: { [key]: "still here" } });
    flushWindow(source, floating.id, host);
    const outgoing = snapshotTransfer(source, host, floating, scope, group, false, "ws");
    stageSource("closing", outgoing);
    const target = open(main.id);
    stageTarget("closing", landing(main, target.getState(), outgoing));
    expect(resolveTransfer(target, main.id, "closing", host)).toBe(false);
    expect(resolveTransfer(source, floating.id, "closing", host)).toBe(false);
    expect(open(main.id).getState().drafts[key]).toBeUndefined();
    const reopened = open(floating.id);
    expect(reopened.getState().drafts[key]).toBe("still here");
    expect(activeKey(reopened.getState().groups[scope]!)).toBe(key);
  });
  it("seeds new windows from their opener once, without taking layout or drafts", () => {
    const from = createUiStore(windowStorageKey(main.id), { desktopWindow: true, nativeGlass: true });
    stores.push(from);
    expect(from.getState().prefs).toMatchObject({ glass: 50, stageGlass: 10, darkGlass: 25, darkStageGlass: 5 });
    const local = {
      glass: 0,
      stageGlass: null,
      darkGlass: 45,
      darkStageGlass: 15,
      zoom: 1.3,
      stageScale: 1.15,
      textScale: "large" as const,
    };
    from.setState({
      prefs: {
        ...from.getState().prefs,
        ...local,
        locale: "en",
        rail: { ...from.getState().prefs.rail, visible: true },
      },
      drafts: { [key]: "private" },
      ws: "ws",
      groups: { [scope]: group },
    });
    from.flush?.();
    const makeChild = () =>
      createUiStore(windowStorageKey("child"), { desktopWindow: true, nativeGlass: true, preferencesFrom: main.id });
    const child = makeChild();
    stores.push(child);
    expect(child.getState()).toMatchObject({
      prefs: { ...local, locale: "en", rail: { visible: true } },
      drafts: {},
      groups: {},
      ws: null,
    });
    from.setState({ prefs: { ...from.getState().prefs, locale: "ja", glass: 80, zoom: 1 } });
    from.flush?.();
    browser.dispatchEvent(
      new browser.StorageEvent("storage", {
        key: sharedWindowKey,
        newValue: localStorage.getItem(sharedWindowKey) ?? "",
      }),
    );
    expect(child.getState().prefs).toMatchObject({ ...local, locale: "ja" });
    child.dispose();
    const reopened = makeChild();
    stores.push(reopened);
    expect(reopened.getState().prefs).toMatchObject({ ...local, locale: "ja" });
  });
  it.each([true, false])("keeps independent drafts and outboxes in either close order (%s)", (reverse) => {
    localStorage.setItem("ramulus.workbench.v1.drafts", JSON.stringify({ [key]: "legacy" }));
    const first = open(main.id);
    expect(first.getState().drafts[key]).toBe("legacy");
    first.setState({
      drafts: { [key]: "first", "agent:one": "1" },
      prefs: { ...first.getState().prefs, locale: "en", zoom: 1.3 },
    });
    outboxStore.getState().enqueue({ id: "c-first", agentId: "abc", text: "first", mentions: [] });
    flushWindow(first, main.id);
    const other = open(floating.id);
    expect(other.getState().prefs.locale).toBe("en");
    expect(other.getState().prefs.zoom).not.toBe(1.3);
    expect(other.getState().drafts).toEqual({});
    expect(outboxStore.getState().byAgent).toEqual({});
    other.setState({
      drafts: { [key]: "second", "agent:two": "2" },
      prefs: { ...other.getState().prefs, locale: "ja" },
    });
    outboxStore.getState().enqueue({ id: "c-second", agentId: "abc", text: "second", mentions: [] });
    other.flush?.();
    browser.dispatchEvent(
      new browser.StorageEvent("storage", {
        key: sharedWindowKey,
        newValue: localStorage.getItem(sharedWindowKey) ?? "",
      }),
    );
    expect(first.getState().prefs).toMatchObject({ locale: "ja", zoom: 1.3 });
    for (const store of reverse ? [other, first] : [first, other]) store.dispose();
    expect(open(main.id).getState().drafts).toEqual({ [key]: "first", "agent:one": "1" });
    expect(outboxStore.getState().byAgent.abc?.[0]?.id).toBe("c-first");
    expect(open(floating.id).getState().drafts).toEqual({ [key]: "second", "agent:two": "2" });
    expect(outboxStore.getState().byAgent.abc?.[0]?.id).toBe("c-second");
  });
  it.each(["before-target", "prepared", "committed", "target-applied", "source-applied"])(
    "recovers one owner at %s",
    (phase) => {
      const source = open(main.id);
      source.setState({
        groups: { [scope]: group },
        drafts: { [key]: "keep" },
        draftTokens: { [key]: [{ kind: "file", ref: "a.ts", label: "a.ts" }] },
      });
      outboxStore.getState().enqueue({ id: "c-once", agentId: "abc", text: "only once", mentions: [] });
      flushWindow(source, main.id);
      const packet = snapshotTransfer(source, host, main, scope, group, false, "ws");
      stageSource("token", packet);
      const target = open(floating.id);
      if (phase !== "before-target") stageTarget("token", landing(floating, target.getState(), packet));
      const committed = ["committed", "target-applied", "source-applied"].includes(phase);
      if (committed) commitTransfer("token", target.getState());
      if (phase === "target-applied") resolveTransfer(target, floating.id, "token");
      if (phase === "source-applied") {
        setOutboxStorageKey(outboxKey(windowStorageKey(main.id)));
        resolveTransfer(source, main.id, "token");
      }
      source.dispose();
      target.dispose();
      for (const id of [main.id, floating.id]) {
        const recovered = open(id).getState();
        const owner = id === (committed ? floating.id : main.id);
        expect(recovered.drafts[key]).toBe(owner ? "keep" : undefined);
        expect(recovered.draftTokens[key]?.[0]?.ref).toBe(owner ? "a.ts" : undefined);
        expect(outboxStore.getState().byAgent.abc?.[0]?.id).toBe(owner ? "c-once" : undefined);
        expect(Object.values(recovered.groups).flatMap(allKeys).includes(key)).toBe(owner);
      }
    },
  );
  it("preserves the only copy of pending answers, unconfirmed sends and attachments across a move", async () => {
    const source = open(main.id);
    const blobKey = `${windowStorageKey(main.id)}:abc:image`;
    await draftBlobStore.put(key, blobKey, new Blob(["image"]));
    source.setState({
      groups: { [scope]: group },
      draftMaterials: {
        [key]: [{ id: "blob", kind: "file", mime: "text/plain", name: "demo", size: 5, status: "ready", blobKey }],
      },
    });
    const queue = outboxStore.getState();
    queue.enqueue({ id: "once", agentId: "abc", text: "pending", mentions: [] });
    queue.setMessageStatus("abc", "once", "unconfirmed", undefined, "scope-a");
    queue.enqueueAnswer({
      id: "answer",
      agentId: "abc",
      requestId: "request",
      answer: { kind: "permission", optionId: "allow_once" },
      summaryLabel: "yes",
    });
    flushWindow(source, main.id);
    const packet = snapshotTransfer(source, host, main, scope, group, false, "ws");
    await verifyAttachments(packet);
    stageSource("move", packet);
    const target = open(floating.id);
    stageTarget("move", landing(floating, target.getState(), packet));
    commitTransfer("move", target.getState());
    resolveTransfer(target, floating.id, "move");
    setOutboxStorageKey(outboxKey(windowStorageKey(main.id)));
    resolveTransfer(source, main.id, "move");
    expect(outboxStore.getState().answersByAgent).toEqual({});
    expect(outboxStore.getState().byAgent).toEqual({});
    const refs = new Set<string>();
    expect(collectWindowBlobKeys(localStorage, refs)).toBe(true);
    await draftBlobStore.gcOrphans(refs, windowStorageKey(main.id));
    expect(await draftBlobStore.get(blobKey)).toBeTruthy();
    const reopened = open(floating.id);
    expect(reopened.getState().draftMaterials[key]).toHaveLength(1);
    expect(outboxStore.getState().byAgent.abc?.[0]).toMatchObject({
      id: "once",
      status: "unconfirmed",
      scopeKey: "scope-a",
    });
    expect(outboxStore.getState().answersByAgent.abc?.[0]?.id).toBe("answer");
    await draftBlobStore.remove(blobKey);
    await expect(verifyAttachments(packet)).rejects.toThrow();
  });
  it("rejects late edits, a changed layout and unknown authority before commitment", () => {
    const source = open(main.id);
    const packet = snapshotTransfer(source, host, main, scope, group, false, "ws");
    stageSource("first", packet);
    expect(() => stageSource("second", packet)).toThrow();
    const target = open(floating.id);
    stageTarget("first", landing(floating, target.getState(), packet));
    target.setState({ drafts: { [key]: "later" } });
    expect(() => commitTransfer("first", target.getState())).toThrow();
    target.setState({ drafts: {}, groups: { [scope]: createGroup(["file:ws:demo"]) } });
    expect(() => commitTransfer("first", target.getState())).toThrow();
    expect(
      authorized({ ...host, directory: { sourceForWorkspace: () => undefined } } as unknown as HostStore, packet),
    ).toBe(false);
    expect(resolveTransfer(source, main.id, "first")).toBe(false);
    expect(resolveTransfer(target, floating.id, "first")).toBe(false);
    expect(localStorage.getItem("ramulus.transfer.v1.first")).toBeNull();
  });
  it("does not forget a corrupt decision or expose the received draft to another grant", () => {
    const source = open(main.id);
    source.setState({ drafts: { [key]: "sensitive" } });
    const packet = snapshotTransfer(source, host, main, scope, group, false, "ws");
    stageSource("commit", packet);
    const target = open(floating.id);
    stageTarget("commit", landing(floating, target.getState(), packet));
    commitTransfer("commit", target.getState());
    const revoked = { ...host, scopeForResource: () => null };
    expect(() => restoreWindow(target, floating.id, revoked)).toThrow();
    expect(target.getState().drafts[key]).toBeUndefined();
    localStorage.setItem("ramulus.transfer.v1.commit.commit", "corrupt");
    expect(() => restoreWindow(target, floating.id, host)).toThrow();
    expect(localStorage.getItem(`${windowStorageKey(floating.id)}.pending`)).toBe("commit");
  });
  it("keeps split proportions, insertion side and focus even when pane ids collide", () => {
    const incoming = {
      root: {
        kind: "split",
        id: "s",
        dir: "row",
        ratio: 0.27,
        a: createGroup(["left"]).root,
        b: createGroup(["right"], "p2").root,
      },
      focus: "p2",
    } as const;
    const result = landGroup(createGroup(["base"]), incoming, { pane: "p1", dir: "up" });
    expect(result.root).toMatchObject({ kind: "split", dir: "col", a: { kind: "split", ratio: 0.27 } });
    expect(new Set(panes(result.root).map((pane) => pane.id)).size).toBe(3);
    expect(activeKey(result)).toBe("right");
    expect(allKeys(result)).toEqual(["left", "right", "base"]);
  });
  it("copies only a locator, refuses conflicting drafts and revoked authority", () => {
    const ui = open(main.id);
    ui.setState({ drafts: { [key]: "private" } });
    const packet = snapshotTransfer(ui, host, main, scope, group, true, "ws");
    expect(packet.data.drafts).toEqual({});
    expect(() => landing(floating, ui.getState(), packet)).toThrow();
    expect(authorized(host, packet)).toBe(true);
    expect(
      authorized({ ...host, scopeForResource: () => ({ hostId: "a", dataEpoch: "2", grantId: "alice" }) }, packet),
    ).toBe(false);
    expect(canTransfer(["agent:abc", "computer:1"], false)).toBe(false);
    expect(canTransfer(["browser:web"], true)).toBe(false);
    expect(canTransfer(["new:ws:id"], true)).toBe(false);
  });
  it("preserves order, insertion and focused tab for center and edge drops", () => {
    const original = createGroup(["left", "right"]);
    const incoming = createGroup(["one", "two"]);
    expect(allKeys(landGroup(original, incoming, { pane: "p1", dir: "center", before: "right" }))).toEqual([
      "left",
      "one",
      "two",
      "right",
    ]);
    for (const dir of ["left", "right", "up", "down"] as const) {
      const landed = landGroup(original, incoming, { pane: "p1", dir });
      expect(landed.root.kind).toBe("split");
      expect(activeKey(landed)).toBe("one");
      expect(allKeys(landed)).toHaveLength(4);
    }
  });
  it("keeps a failed draft write dirty and retries it before allowing close", () => {
    const ui = open(main.id);
    ui.setState({ drafts: { [key]: "keep" } });
    const fail = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw Error("Quota");
    });
    expect(ui.flush?.()).toBe(false);
    fail.mockRestore();
    expect(ui.flush?.()).toBe(true);
    expect(open(main.id).getState().drafts[key]).toBe("keep");
  });
});
