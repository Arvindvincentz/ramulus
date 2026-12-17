// @vitest-environment node
import type { Agent, HistorySessionSummary } from "@ramulus/core";
import { parseRamulusUri, scopeIdentifier } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { describe, expect, it, vi } from "vitest";
import type { ShellApi } from "../shell/api.ts";
import { agentCopyItems, entityCopyItems, fileCopyItems, historyCopyItems } from "./entity-copy.ts";
import { buildRamulusEntityIndex, resolveInlineRamulusIdentifier } from "./ramulus-entities.ts";
import { openRamulusUri } from "./ramulus-navigation.ts";
import { draftReferences, pastedReference } from "./reference-paste.ts";

const source = (host: string) => encodeURIComponent(JSON.stringify([host, "epoch", "private-grant"]));
const scoped = (id: string, host = "second") => scopeIdentifier(source(host), id);

function fixture() {
  const write = vi.fn(async (_text: string) => {});
  const toast = vi.fn();
  const openTab = vi.fn();
  const state = {
    agents: ["first", "second"].map((host) => ({
      id: scoped("a-demo", host),
      title: host,
      workspaceId: scoped("w-demo", host),
      executor: "codex",
    })),
    workspaces: ["first", "second"].map((host) => ({ id: scoped("w-demo", host), hostId: host, path: "/repo" })),
    terminals: ["first", "second"].map((host) => ({ id: scoped("term-1", host), title: host })),
  };
  const api = {
    t: createI18n("en").t,
    platform: { device: { writeClipboardText: write } },
    overlays: { toast },
    ui: { getState: () => ({}) },
    host: { getState: () => state },
    openTab,
  } as unknown as ShellApi;
  return { api, write, toast, openTab };
}

describe("identity actions", () => {
  it("keeps relative paths, absolute paths, line references and links distinct across Workbench and Companion", async () => {
    const { api, write, toast, openTab } = fixture();
    const workspaceId = scoped("w-demo");
    const path = "docs/设计 (1) #2.md";
    const items = fileCopyItems(api, { kind: "file", workspaceId, path, line: 18, col: 7, endLine: 26 }, "/repo/");
    const uri = "ramulus://file/w-demo/docs/%E8%AE%BE%E8%AE%A1%20%281%29%20%232.md?host=second#L18C7-L26";
    expect(items.map((item) => item.preview)).toEqual([path, `/repo/${path}`, `${path}:18:7-26`, uri]);
    for (const [i, row] of items.entries()) {
      row.run?.();
      await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(i + 1));
      expect(write).toHaveBeenLastCalledWith(row.preview);
      const reference = pastedReference(api.host, "companionfs_demo", row.preview!);
      expect(reference?.token).toContain(i < 2 ? uri.split("#")[0] : uri);
      expect(reference?.token).not.toContain("private-grant");
    }
    openRamulusUri(api, uri);
    expect(openTab).toHaveBeenCalledWith(`file:${workspaceId}:${path}`, expect.anything());
    const diff = fileCopyItems(api, { kind: "diff", workspaceId, path: "a/b.ts", area: "staged" }, "C:\\repo\\");
    expect(diff[1]?.preview).toBe("C:\\repo\\a\\b.ts");
    openRamulusUri(api, diff[2]!.preview!);
    expect(openTab).toHaveBeenCalledWith(`diff:${workspaceId}:staged:a/b.ts`, expect.anything());
  });

  it("leaves unrelated text, unknown IDs and ambiguous paths alone", () => {
    const { api } = fixture();
    for (const input of [
      "normal prose",
      "a-unknown",
      "example.ts",
      "/repo/example.ts",
      "https://example.test",
      "ramulus://pair#sample",
      "a-demo\ncommand",
    ]) {
      expect(pastedReference(api.host, scoped("w-demo"), input)).toBeNull();
    }
    const dir = fileCopyItems(api, { kind: "file", workspaceId: "w-main", path: "src" }, "/repo", true);
    expect(dir.map((i) => i.preview)).toEqual(["src", "/repo/src"]);
  });

  it("restores literal path labels and avoids converting folders or prose to files", () => {
    const { api } = fixture();
    const host = {
      ...api.host,
      getState: () => ({ ...api.host.getState(), workspaces: [{ id: "w-main", path: "/repo" }] }),
    } as typeof api.host;
    const path = "/repo/docs/[a_b] (draft).md:3-5";
    const reference = pastedReference(host, "w-main", path)!;
    expect(reference.label).toBe(path);
    expect(draftReferences(host, "w-main", reference.token)[0]?.mention).toEqual(reference);
    expect(pastedReference(host, "w-main", "/repo/docs")).toBeNull();
    expect(pastedReference(host, "w-main", "/repo/docs/index.md is missing")).toBeNull();
  });
  it("copies a raw Agent ID, qualified URI and opaque subagent ID, and opens the same owner", () => {
    const { api, write, openTab } = fixture();
    const nativeId = "thread~abc/def:ghi%00";
    const agent = { ...api.host.getState().agents[1], nativeSubagent: { nativeId } } as Agent;
    const items = agentCopyItems(api, agent);
    for (const item of items) item.run?.();
    const uri = "ramulus://agent/second/a-demo";
    expect(write.mock.calls).toEqual([["a-demo"], [uri], [nativeId]]);
    const index = buildRamulusEntityIndex(api.host.getState());
    const chip = resolveInlineRamulusIdentifier(uri, index);
    expect(chip?.label).toBe("second");
    expect(chip?.uri).toBe(uri);
    openRamulusUri(api, uri);
    expect(openTab).toHaveBeenCalledWith(`agent:${agent.id}`, expect.anything());
  });

  it("never falls through to an identically named item on another Host", () => {
    const { api, toast, openTab } = fixture();
    for (const uri of ["ramulus://agent/other/a-demo", "ramulus://terminal/term-1?host=other"]) {
      openRamulusUri(api, uri);
      expect(openTab).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(api.t("err.notFound"), { kind: "err" });
    }
  });

  it("only offers real IDs and never copies the workspace source, epoch or grant", () => {
    const { api, write, openTab } = fixture();
    const targets = [
      [{ kind: "workspace", workspaceId: scoped("w-demo") }, "w-demo"],
      [{ kind: "project", projectId: scoped("p-1") }, "p-1"],
      [{ kind: "coordination", coordinationId: scoped("coord-1") }, "coord-1"],
      [{ kind: "terminal", terminalId: scoped("term-1") }, "term-1"],
      [{ kind: "browser", sessionId: scoped("br-1") }, "br-1"],
      [{ kind: "computer", sessionId: scoped("cs-1") }, "cs-1"],
      [{ kind: "plan", scheduleId: scoped("s-1") }, "s-1"],
      [{ kind: "run", runId: scoped("r-1"), scheduleId: scoped("s-1") }, "r-1"],
      [{ kind: "companion", companionId: scoped("companion-1") }, "companion-1"],
    ] as const;
    for (const [target, id] of targets) {
      const rows = entityCopyItems(api, target);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.submenu).toBeUndefined();
        row.run?.();
        expect(write).toHaveBeenLastCalledWith(row.preview);
      }
      expect(rows[0]?.preview).toBe(id);
      const uri = rows[1]!.preview!;
      expect(uri).not.toMatch(/~|epoch|private-grant/);
      expect(parseRamulusUri(uri)).toMatchObject({ kind: target.kind, hostId: "second" });
      if (target.kind === "terminal") openRamulusUri(api, uri);
    }
    expect(openTab).toHaveBeenCalledWith(`term:${scoped("term-1")}`, expect.anything());
    expect(entityCopyItems(api, { kind: "plan" })).toEqual([]);
    expect(entityCopyItems(api, { kind: "spec", specId: "spc-1" }).map((i) => i.preview)).toEqual([
      "spc-1",
      "ramulus://spec/spc-1",
    ]);
  });

  it("keeps the executor and Host when a native-only history ID is pasted into Companion", async () => {
    const { api, write, toast } = fixture();
    const entry = {
      hostId: "second",
      agentId: null,
      nativeRef: { executor: scoped("custom:review"), nativeId: "foo~/file:bar" },
    } as HistorySessionSummary;
    const [id, uri] = historyCopyItems(api, entry);
    id!.run?.();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(pastedReference(api.host, "companionfs_demo", id!.preview!)?.token).toBe(uri!.preview);
    uri!.run?.();
    expect(write.mock.calls).toEqual([
      ["foo~/file:bar"],
      ["ramulus://session/native/custom%3Areview/foo~%2Ffile%3Abar?host=second"],
    ]);
    expect(historyCopyItems(api, { ...entry, nativeRef: null })).toEqual([]);
  });

  it("reports rejection and retries the same value even after the menu closes", async () => {
    const { api, toast, write } = fixture();
    write.mockRejectedValueOnce(new Error("denied"));
    const [action] = entityCopyItems(api, { kind: "agent", agentId: "a-example" });
    action!.run?.();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledWith(api.t("common.copyFailed"), expect.objectContaining({ kind: "err" }));
    toast.mock.calls[0]![1].action.run();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(api.t("agent.copiedAgentId"), { kind: "ok" }));
    expect(write.mock.calls).toEqual([["a-example"], ["a-example"]]);
  });
});
