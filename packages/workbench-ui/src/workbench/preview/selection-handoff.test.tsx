import { EditorSelection, EditorState } from "@codemirror/state";
import { createHostStore } from "@ramulus/client";
import { companionFsWorkspaceId, hostFsLocation, specFsWorkspaceId } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider, type T } from "../../i18n.tsx";
import { webPlatform } from "../../platform.ts";
import { createShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../actions.tsx";
import { workbenchDest } from "../index.tsx";
import { agentKey, fileKey } from "../keys.ts";
import { formatSnippetForPrompt } from "../model/composer-markdown.ts";
import {
  buildDiffHunkSelection,
  buildJsonNodeSelection,
  buildSnippetMaterialFromSelection,
  clearHandoffMemoryForTest,
  deliverSelectionToTarget,
  type FileSelectionPayload,
  findMarkdownSelectionLines,
  LARGE_SELECTION_INLINE_CHARS,
  normalizeCodeMirrorSelection,
  quickAskWithSelection,
  resolveHandoffTargets,
} from "../model/selection-handoff.ts";
import { SnippetPopover } from "../SnippetPopover.tsx";
import {
  attachQuoteToTarget,
  buildQuoteSnippetMaterial,
  ThreadSelectionBar,
  type ThreadSelectionQuote,
} from "../ThreadSelectionBar.tsx";
import { parseUnifiedDiff } from "./diff.ts";
import JsonPreview from "./JsonPreview.tsx";
import { SelectionHandoffBar } from "./SelectionHandoffBar.tsx";
import { VirtualizedDiff } from "./VirtualizedDiff.tsx";

async function connectHost(host: ReturnType<typeof createHostStore>) {
  host.start();
  await waitFor(() => expect(host.getState().connection).toBe("live"));
}

function createTestHarness() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(client, { reconnectDelayMs: 50 });
  const ui = createUiStore(null);
  const i18n = createI18n("en");
  const overlays = {
    popover: vi.fn(() => () => {}),
    menu: vi.fn(() => () => {}),
    dialog: vi.fn(() => () => {}),
    confirm: vi.fn(async () => true),
    toast: vi.fn(),
    closeAll: vi.fn(),
    hasOverlay: () => false,
  };
  const api = createShellApi({
    host,
    ui,
    platform: webPlatform(),
    overlays,
    dests: { workbench: workbenchDest() } as unknown as Parameters<typeof createShellApi>[0]["dests"],
    actions: createWorkbenchActions,
    t: i18n.t as unknown as T,
  });
  return { client, host, ui, i18n, overlays, api };
}

beforeEach(() => {
  clearHandoffMemoryForTest();
});

afterEach(() => {
  cleanup();
  clearHandoffMemoryForTest();
});

describe("selection-handoff pure model", () => {
  it("normalizes CodeMirror selection ranges, fixes col-0 off-by-one, supports multi-selection and large selections", () => {
    const doc = ["line 1", "line 2", "line 3", "line 4", "line 5"].join("\n");
    const line2 = doc.indexOf("line 2");
    const line4Start = doc.indexOf("line 4");

    // Dragging full lines 2–3 stops at col 0 of line 4: must report L2–3, not L2–4.
    const fullLineState = EditorState.create({
      doc,
      selection: EditorSelection.range(line2, line4Start),
    });
    const normFull = normalizeCodeMirrorSelection(fullLineState);
    expect(normFull).toEqual({
      fromLine: 2,
      toLine: 3,
      text: "line 2\nline 3",
      charCount: line4Start - line2,
      referenceOnly: false,
    });

    // Multi-selection spans line 1 and line 5 cleanly.
    const multiState = EditorState.create({
      doc,
      selection: EditorSelection.create([
        EditorSelection.range(0, 6),
        EditorSelection.range(doc.indexOf("line 5"), doc.length),
      ]),
      extensions: [EditorState.allowMultipleSelections.of(true)],
    });
    const normMulti = normalizeCodeMirrorSelection(multiState);
    expect(normMulti?.fromLine).toBe(1);
    expect(normMulti?.toLine).toBe(5);
    expect(normMulti?.text).toBe("line 1\n...\nline 5");

    // Selections exceeding 8000 chars never disappear; they switch cleanly to referenceOnly.
    const hugeLine = "x".repeat(LARGE_SELECTION_INLINE_CHARS + 500);
    const hugeState = EditorState.create({
      doc: `head\n${hugeLine}\ntail`,
      selection: EditorSelection.range(5, 5 + hugeLine.length),
    });
    const normHuge = normalizeCodeMirrorSelection(hugeState);
    expect(normHuge).not.toBeNull();
    expect(normHuge?.fromLine).toBe(2);
    expect(normHuge?.toLine).toBe(2);
    expect(normHuge?.referenceOnly).toBe(true);
    expect(normHuge?.charCount).toBe(hugeLine.length);

    // Whitespace-only selection is ignored.
    const wsState = EditorState.create({
      doc: "   \n  ",
      selection: EditorSelection.range(0, 5),
    });
    expect(normalizeCodeMirrorSelection(wsState)).toBeNull();
  });

  it("maps rendered Markdown selection text back to 1-based source lines", () => {
    const src = [
      "# Architecture Guide",
      "",
      "The **Host** owns `authorization` and SQLite transactions.",
      "Every client connects through `@ramulus/client`.",
      "",
      "- Keep dependencies one-way",
    ].join("\n");

    const single = findMarkdownSelectionLines(src, "The Host owns authorization and SQLite transactions.");
    expect(single).toEqual({ fromLine: 3, toLine: 3 });

    const multi = findMarkdownSelectionLines(
      src,
      "The Host owns authorization and SQLite transactions.\nEvery client connects through @ramulus/client.",
    );
    expect(multi).toEqual({ fromLine: 3, toLine: 4 });
  });

  it("formats file snippets with clickable path:line code spans, referenceOnly, branch tags, and JSONPath", () => {
    const codeSnip = buildSnippetMaterialFromSelection(
      {
        sourceWorkspaceId: "ws-feat",
        path: "src/auth.ts",
        name: "auth.ts",
        fromLine: 10,
        toLine: 14,
        text: "const ok = verify(req);",
        charCount: 23,
        sourceBranch: "feat/auth",
        origin: "source",
      },
      "ws-main",
    );
    expect(codeSnip.sourceBranch).toBe("feat/auth");
    expect(formatSnippetForPrompt(codeSnip)).toBe(
      "[feat/auth] `src/auth.ts:10-14`\n```ts\nconst ok = verify(req);\n```",
    );

    const refOnlySnip = { ...codeSnip, referenceOnly: true };
    expect(formatSnippetForPrompt(refOnlySnip)).toBe("[feat/auth] `src/auth.ts:10-14`");

    const jsonSel = buildJsonNodeSelection({
      sourceWorkspaceId: "ws-main",
      path: "package.json",
      jsonPath: "$.scripts.dev",
      value: "vite --port 5173",
    });
    const jsonMat = buildSnippetMaterialFromSelection(jsonSel, "ws-main");
    expect(formatSnippetForPrompt(jsonMat)).toBe('`package.json` ($.scripts.dev)\n```json\n"vite --port 5173"\n```');
  });
});

describe("selection-handoff target routing, accumulation, deduplication & Quick Ask", () => {
  it("defaults to the companion Agent in the adjacent split pane and accumulates multiple snippets cleanly", async () => {
    const { host, ui, api, client } = createTestHarness();
    try {
      await connectHost(host);
      const ws = host.getState().workspaces.find((w) => !w.archived);
      expect(ws).toBeTruthy();
      const wsId = ws?.id ?? "";
      const agents = host.getState().agents.filter((a) => a.workspaceId === wsId && !a.archived);
      expect(agents.length).toBeGreaterThanOrEqual(1);
      const companion = agents[0];
      if (!companion) throw new Error("expected companion agent");

      // Open companion Agent in pane 1 and a file in split pane 2 beside it.
      ui.getState().set(() => ({ dest: "workbench", ws: wsId }));
      api.openTab(agentKey(companion.id), { dest: "workbench" });
      api.openTab(fileKey(wsId, "src/app.ts"), { dest: "workbench", split: "right" });

      const group = api.group();
      expect(group.root.kind).toBe("split");
      const filePaneId = group.focus;

      const resolved = resolveHandoffTargets(api, wsId, filePaneId);
      expect(resolved.defaultTarget?.kind).toBe("agent");
      if (resolved.defaultTarget?.kind === "agent") {
        expect(resolved.defaultTarget.agentId).toBe(companion.id);
        expect(resolved.defaultTarget.inAdjacentPane).toBe(true);
      }

      const sel1: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/app.ts",
        name: "app.ts",
        fromLine: 10,
        toLine: 15,
        text: "const a = 1;\nconst b = 2;",
        charCount: 25,
        origin: "source",
      };
      const r1 = deliverSelectionToTarget(api, sel1, resolved.defaultTarget!, {
        paneId: filePaneId,
        stayInFile: true,
        adjacentTabKey: resolved.adjacentTabKey,
      });
      expect(r1.targetKey).toBe(agentKey(companion.id));
      expect(r1.duplicate).toBe(false);
      expect(ui.getState().draftMaterials[agentKey(companion.id)]).toHaveLength(1);
      // Stay-in-file leaves focus on the file pane.
      expect(api.group().focus).toBe(filePaneId);

      // Duplicate delivery does not add a second chip.
      const rDup = deliverSelectionToTarget(api, sel1, resolved.defaultTarget!, {
        paneId: filePaneId,
        stayInFile: true,
        adjacentTabKey: resolved.adjacentTabKey,
      });
      expect(rDup.duplicate).toBe(true);
      expect(ui.getState().draftMaterials[agentKey(companion.id)]).toHaveLength(1);

      // Second distinct selection accumulates into the SAME companion Agent.
      const sel2: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/app.ts",
        name: "app.ts",
        fromLine: 40,
        toLine: 45,
        text: "export function run() {}",
        charCount: 24,
        origin: "source",
      };
      const r2 = deliverSelectionToTarget(api, sel2, resolved.defaultTarget!, {
        paneId: filePaneId,
        stayInFile: true,
        adjacentTabKey: resolved.adjacentTabKey,
      });
      expect(r2.duplicate).toBe(false);
      expect(ui.getState().draftMaterials[agentKey(companion.id)]).toHaveLength(2);
    } finally {
      client.dispose();
    }
  });

  it("reuses a newly created draft across consecutive selections when New Agent is picked", async () => {
    const { host, ui, api, client } = createTestHarness();
    try {
      await connectHost(host);
      const ws = host.getState().workspaces.find((w) => !w.archived);
      const wsId = ws?.id ?? "";
      ui.getState().set(() => ({ dest: "workbench", ws: wsId }));
      api.openTab(fileKey(wsId, "src/a.ts"), { dest: "workbench" });

      const resolved1 = resolveHandoffTargets(api, wsId);
      const newAgentTarget = resolved1.targets.find((t) => t.kind === "new_agent");
      expect(newAgentTarget).toBeTruthy();

      const sel1: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/a.ts",
        name: "a.ts",
        fromLine: 1,
        toLine: 3,
        text: "export const A = 1;",
        charCount: 19,
        origin: "source",
      };
      const first = deliverSelectionToTarget(api, sel1, newAgentTarget!, {
        adjacentTabKey: resolved1.adjacentTabKey,
      });
      expect(first.targetKey.startsWith("new:")).toBe(true);

      // Next selection should resolve the just-created draft as default and append to it (not spawn a 2nd draft).
      const resolved2 = resolveHandoffTargets(api, wsId);
      expect(resolved2.defaultTarget?.kind).toBe("draft");
      if (resolved2.defaultTarget?.kind === "draft") {
        expect(resolved2.defaultTarget.draftTabKey).toBe(first.targetKey);
      }

      const sel2: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/b.ts",
        name: "b.ts",
        fromLine: 5,
        toLine: 7,
        text: "export const B = 2;",
        charCount: 19,
        origin: "source",
      };
      const second = deliverSelectionToTarget(api, sel2, resolved2.defaultTarget!, {
        adjacentTabKey: resolved2.adjacentTabKey,
      });
      expect(second.targetKey).toBe(first.targetKey);
      expect(ui.getState().draftMaterials[first.targetKey]).toHaveLength(2);
    } finally {
      client.dispose();
    }
  });

  it("dispatches Quick Ask directly to a live existing Agent via agent.send", async () => {
    const { host, ui, api, client } = createTestHarness();
    const commandSpy = vi.spyOn(client, "command");
    try {
      await connectHost(host);
      const ws = host.getState().workspaces.find((w) => !w.archived);
      const wsId = ws?.id ?? "";
      const ag = host.getState().agents.find((a) => a.workspaceId === wsId && !a.archived);
      if (!ag) throw new Error("expected agent");

      ui.getState().set(() => ({ dest: "workbench", ws: wsId }));
      const resolved = resolveHandoffTargets(api, wsId);
      const target = resolved.targets.find((t) => t.kind === "agent" && t.agentId === ag.id);
      if (!target) throw new Error("expected agent target");

      const sel: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/guard.ts",
        name: "guard.ts",
        fromLine: 42,
        toLine: 46,
        text: "if (!token) return deny();",
        charCount: 26,
        origin: "source",
      };
      const result = await quickAskWithSelection(api, sel, target, "Why does this return early?");
      expect(result.sent).toBe(true);
      const sendCall = commandSpy.mock.calls.find(([type]) => type === "agent.send");
      expect(sendCall).toBeTruthy();
      const payload = sendCall?.[1] as { agentId: string; text: string };
      expect(payload.agentId).toBe(ag.id);
      expect(payload.text).toContain("Why does this return early?");
      expect(payload.text).toContain("`src/guard.ts:42-46`");
      expect(payload.text).toContain("if (!token) return deny();");
    } finally {
      client.dispose();
    }
  });
});

describe("SelectionHandoffBar, SnippetPopover, Diff & JSON preview UI integration", () => {
  it("renders SelectionHandoffBar with target picker and Quick Ask flow", async () => {
    const { host, ui, api, i18n, client } = createTestHarness();
    try {
      await connectHost(host);
      const ws = host.getState().workspaces.find((w) => !w.archived);
      const wsId = ws?.id ?? "";
      const ag = host.getState().agents.find((a) => a.workspaceId === wsId && !a.archived);
      if (!ag) throw new Error("expected agent");

      ui.getState().set(() => ({ dest: "workbench", ws: wsId }));
      api.openTab(agentKey(ag.id), { dest: "workbench" });

      const containerEl = document.createElement("div");
      containerEl.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          right: 640,
          bottom: 480,
          width: 640,
          height: 480,
          x: 0,
          y: 0,
          toJSON: () => {},
        }) as DOMRect;
      const containerRef = { current: containerEl };

      const sel: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/index.ts",
        name: "index.ts",
        fromLine: 12,
        toLine: 18,
        text: "export const ready = true;",
        charCount: 26,
        origin: "source",
      };

      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <ShellContext.Provider value={api}>
                <SelectionHandoffBar
                  selection={sel}
                  anchorRect={{ left: 100, right: 260, top: 180, bottom: 204 }}
                  containerRef={containerRef}
                />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      // Primary button shows companion Agent + L12–18 badge.
      expect(screen.getByText("L12–18")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Choose target Agent/i })).toBeTruthy();

      // Open Quick Ask inline input cleanly.
      fireEvent.click(screen.getByRole("button", { name: /Ask…/i }));
      const input = await screen.findByPlaceholderText(/Ask .* about this selection/i);
      expect(input).toBeTruthy();
    } finally {
      client.dispose();
    }
  });

  it("supports file snippet preview, reference-only toggle, edit without clobbering name, and Jump-to-Source in SnippetPopover", () => {
    const { host, api, i18n, client } = createTestHarness();
    const onUpdate = vi.fn();
    const onExpand = vi.fn();
    const onJump = vi.fn();
    const onClose = vi.fn();

    try {
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <ShellContext.Provider value={api}>
              <SnippetPopover
                initial={{
                  id: "snip-1",
                  kind: "snippet",
                  name: "auth.ts:42-46",
                  sourcePath: "src/auth.ts",
                  sourceWorkspaceId: "ws-1",
                  lineStart: 42,
                  lineEnd: 46,
                  lineCount: 2,
                  content: "const ok = true;\nreturn ok;",
                  pasteMode: "code",
                  lang: "ts",
                }}
                onUpdate={onUpdate}
                onExpandInline={onExpand}
                onJumpToSource={onJump}
                close={onClose}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      // Toggle to Reference only
      fireEvent.click(screen.getByRole("button", { name: "Reference only" }));
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "auth.ts:42-46",
          referenceOnly: true,
        }),
      );
      expect(screen.getByText("src/auth.ts:42-46")).toBeTruthy();

      // Switch back to With code and edit content -> preserves original filename:range name
      fireEvent.click(screen.getByRole("button", { name: "With code" }));
      fireEvent.click(screen.getByRole("button", { name: "Edit snippet" }));
      const textarea = screen.getByLabelText("Edit snippet");
      fireEvent.change(textarea, { target: { value: "return true;" } });
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "auth.ts:42-46",
          content: "return true;",
          lineCount: 1,
        }),
      );

      // Jump to source fires callback with current snippet and closes popover
      fireEvent.click(screen.getByRole("button", { name: "Jump to L42–46" }));
      expect(onClose).toHaveBeenCalled();
      expect(onJump).toHaveBeenCalledWith(
        expect.objectContaining({ sourcePath: "src/auth.ts", lineStart: 42, lineEnd: 46 }),
      );
    } finally {
      client.dispose();
    }
  });

  it("routes HostFS and Companion workspace file selections cleanly without losing sourcePath or dumping raw markdown", async () => {
    const { host, ui, api, client } = createTestHarness();
    try {
      await connectHost(host);
      const ws = host.getState().workspaces.find((w) => !w.archived);
      const wsId = ws?.id ?? "";
      ui.getState().set(() => ({ dest: "workbench", ws: wsId }));

      // HostFS file resolves to active workspace and preserves fullPath + line range + code fence
      const hostFsLoc = hostFsLocation("/etc/hosts");
      if (!hostFsLoc) throw new Error("expected hostFs location");
      const hostFsWs = hostFsLoc.workspaceId;
      const resolvedHostFs = resolveHandoffTargets(api, hostFsWs);
      expect(resolvedHostFs.defaultTarget).not.toBeNull();
      const hostFsSel: FileSelectionPayload = {
        sourceWorkspaceId: hostFsWs,
        path: "etc/hosts",
        fullPath: "/etc/hosts",
        name: "hosts",
        fromLine: 1,
        toLine: 2,
        text: "127.0.0.1 localhost",
        charCount: 19,
        origin: "source",
      };
      const hostFsRes = deliverSelectionToTarget(api, hostFsSel, resolvedHostFs.defaultTarget!, {
        stayInFile: true,
        adjacentTabKey: resolvedHostFs.adjacentTabKey,
      });
      const hostFsMat = ui.getState().draftMaterials[hostFsRes.targetKey]?.[0];
      expect(hostFsMat?.kind).toBe("snippet");
      if (hostFsMat?.kind === "snippet") {
        expect(hostFsMat.sourcePath).toBe("/etc/hosts");
        expect(hostFsMat.lineStart).toBe(1);
        expect(hostFsMat.lineEnd).toBe(2);
        expect(formatSnippetForPrompt(hostFsMat)).toContain("`/etc/hosts:1-2`");
        expect(formatSnippetForPrompt(hostFsMat)).toContain("```");
      }

      // Companion workspace file routes to structured companion-main:<companionId> draftMaterials instead of raw draft text
      const companion = (host.getState().allCompanions ?? host.getState().companions ?? []).find(
        (p) => p.status !== "archived",
      );
      if (companion) {
        const companionFsWs = companionFsWorkspaceId(companion.companionId);
        const resolvedCompanion = resolveHandoffTargets(api, companionFsWs);
        expect(resolvedCompanion.defaultTarget?.kind).toBe("companion");
        const companionSel: FileSelectionPayload = {
          sourceWorkspaceId: companionFsWs,
          path: "notes/todo.md",
          name: "todo.md",
          fromLine: 3,
          toLine: 3,
          text: "- Ship selection handoff",
          charCount: 24,
          origin: "markdown",
        };
        const companionRes = deliverSelectionToTarget(api, companionSel, resolvedCompanion.defaultTarget!, {
          stayInFile: true,
        });
        expect(companionRes.targetKey).toBe(`companion-main:${companion.companionId}`);
        const companionMat = ui.getState().draftMaterials[companionRes.targetKey]?.[0];
        expect(companionMat?.kind).toBe("snippet");
        if (companionMat?.kind === "snippet") {
          expect(companionMat.name).toBe("todo.md:3");
          expect(companionMat.sourcePath).toBe("notes/todo.md");
        }
      }
    } finally {
      client.dispose();
    }
  });

  it("exposes hunk send button in VirtualizedDiff and node send button in JsonPreview", async () => {
    const { host, ui, api, i18n, client } = createTestHarness();
    const onSendHunk = vi.fn();
    const onSendNode = vi.fn();
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@ export function demo()",
      " const x = 1;",
      "+const y = 2;",
      " export { x };",
    ].join("\n");
    const parsed = parseUnifiedDiff(patch, 500);
    const scrollRef = { current: null };

    function ShellBridge({ children }: { children: React.ReactNode }) {
      const ov = useOverlays();
      const wired = { ...api, overlays: ov };
      return <ShellContext.Provider value={wired}>{children}</ShellContext.Provider>;
    }

    try {
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <ShellBridge>
                  <VirtualizedDiff
                    parsed={parsed}
                    path="src/a.ts"
                    layout="unified"
                    wrap={false}
                    scrollRef={scrollRef}
                    onOpenLine={() => {}}
                    onSendHunk={onSendHunk}
                    truncatedLabel="Truncated"
                  />
                  <JsonPreview text='{"name":"ramulus","version":1}' onSendNode={onSendNode} />
                </ShellBridge>
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      const hunkBtn = screen.getByRole("button", { name: "Send hunk to Agent" });
      fireEvent.click(hunkBtn);
      await waitFor(() => expect(onSendHunk).toHaveBeenCalledTimes(1));
      const hunkPayload = buildDiffHunkSelection({
        sourceWorkspaceId: "ws-1",
        path: "src/a.ts",
        hunk: onSendHunk.mock.calls[0]?.[0],
      });
      expect(hunkPayload.fromLine).toBe(1);
      expect(hunkPayload.toLine).toBe(3);
      expect(hunkPayload.text).toContain("+const y = 2;");

      const nodeBtns = screen.getAllByRole("button", { name: "Send node to Agent" });
      expect(nodeBtns.length).toBeGreaterThan(0);
      fireEvent.click(nodeBtns[0]!);
      expect(onSendNode).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
    }
  });

  it("resolves specfs_<specId> selections to the owning workspace and pins linked Spec Agents first", async () => {
    const { host, api, client } = createTestHarness();
    try {
      await connectHost(host);
      const spec = (host.getState().specs ?? []).find((s) => s.linkedAgentIds.length > 0);
      expect(spec).toBeTruthy();
      const linkedId = spec!.linkedAgentIds[0]!;
      const resolved = resolveHandoffTargets(api, specFsWorkspaceId(spec!.id));
      expect(resolved.defaultTarget?.kind).toBe("agent");
      if (resolved.defaultTarget?.kind === "agent") {
        expect(resolved.defaultTarget.agentId).toBe(linkedId);
      }
      expect(resolved.targets[0]?.kind).toBe("agent");
    } finally {
      client.dispose();
    }
  });

  it("formats annotated file snippets and conversation/history/companion quotes cleanly for prompts", () => {
    const annotatedFile = buildSnippetMaterialFromSelection(
      {
        sourceWorkspaceId: "ws-1",
        path: "src/retry.ts",
        name: "retry.ts",
        fromLine: 8,
        toLine: 11,
        text: "if (attempt > 3) throw err;",
        charCount: 27,
        origin: "source",
      },
      "ws-1",
      "Check backoff jitter here",
    );
    expect(annotatedFile.note).toBe("Check backoff jitter here");
    expect(formatSnippetForPrompt(annotatedFile)).toBe(
      "`src/retry.ts:8-11`\n```ts\nif (attempt > 3) throw err;\n```\n\nNote: Check backoff jitter here",
    );

    const convQuote = buildQuoteSnippetMaterial({
      surface: "conversation",
      quote: {
        text: "Line one\nLine two",
        turnId: "t-3",
        turnIndex: 3,
        role: "assistant",
      },
      note: "Verify edge case on reconnect",
    });
    expect(formatSnippetForPrompt(convQuote)).toBe(
      "[Quote · Conversation #T3 (assistant)]\n> Line one\n> Line two\n\nNote: Verify edge case on reconnect",
    );

    const compQuote = buildQuoteSnippetMaterial({
      surface: "companion",
      quote: { text: "Ship the release checklist", role: "companion" },
    });
    expect(formatSnippetForPrompt(compQuote)).toBe("[Quote · Companion (companion)]\n> Ship the release checklist");
  });

  it("supports Annotate in SelectionHandoffBar (stays in file and updates duplicate range note in place)", async () => {
    const { host, ui, api, i18n, client } = createTestHarness();
    try {
      await connectHost(host);
      const ws = host.getState().workspaces.find((w) => !w.archived);
      const wsId = ws?.id ?? "";
      const ag = host.getState().agents.find((a) => a.workspaceId === wsId && !a.archived);
      if (!ag) throw new Error("expected agent");

      ui.getState().set(() => ({ dest: "workbench", ws: wsId }));
      api.openTab(agentKey(ag.id), { dest: "workbench" });

      const containerEl = document.createElement("div");
      containerEl.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          right: 640,
          bottom: 480,
          width: 640,
          height: 480,
          x: 0,
          y: 0,
          toJSON: () => {},
        }) as DOMRect;

      const sel: FileSelectionPayload = {
        sourceWorkspaceId: wsId,
        path: "src/index.ts",
        name: "index.ts",
        fromLine: 12,
        toLine: 18,
        text: "export const ready = true;",
        charCount: 26,
        origin: "source",
      };

      const { rerender } = render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <ShellContext.Provider value={api}>
                <SelectionHandoffBar
                  selection={sel}
                  anchorRect={{ left: 100, right: 260, top: 180, bottom: 204 }}
                  containerRef={{ current: containerEl }}
                />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
      const noteInput = await screen.findByPlaceholderText(/Add a note, or press Enter to quote/i);
      fireEvent.change(noteInput, { target: { value: "Rename ready flag" } });
      fireEvent.submit(noteInput.closest("form")!);

      const targetKey = agentKey(ag.id);
      const matsAfterFirst = ui.getState().draftMaterials[targetKey] ?? [];
      expect(matsAfterFirst).toHaveLength(1);
      expect(matsAfterFirst[0]?.kind === "snippet" && matsAfterFirst[0].note).toBe("Rename ready flag");

      // Re-annotating the same range updates the existing chip's note in place without duplicating it.
      rerender(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <ShellContext.Provider value={api}>
                <SelectionHandoffBar
                  selection={sel}
                  anchorRect={{ left: 100, right: 260, top: 180, bottom: 204 }}
                  containerRef={{ current: containerEl }}
                />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Annotate" }));
      const noteInput2 = await screen.findByPlaceholderText(/Add a note, or press Enter to quote/i);
      fireEvent.change(noteInput2, { target: { value: "Updated note text" } });
      fireEvent.submit(noteInput2.closest("form")!);

      const matsAfterSecond = ui.getState().draftMaterials[targetKey] ?? [];
      expect(matsAfterSecond).toHaveLength(1);
      expect(matsAfterSecond[0]?.kind === "snippet" && matsAfterSecond[0].note).toBe("Updated note text");
    } finally {
      client.dispose();
    }
  });

  it("edits annotation note and preserves quote+note when expanding inline in SnippetPopover", () => {
    const { host, api, i18n, client } = createTestHarness();
    const onUpdate = vi.fn();
    const onExpand = vi.fn();
    const onJump = vi.fn();
    const onClose = vi.fn();
    try {
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <ShellContext.Provider value={api}>
              <SnippetPopover
                initial={{
                  id: "snip-q1",
                  kind: "snippet",
                  name: "“Use atomic WAL backup”",
                  content: "Use atomic WAL backup",
                  sourceKind: "conversation",
                  sourceTurnId: "t-2",
                  sourceTurnIndex: 2,
                  sourceRole: "assistant",
                  lineCount: 1,
                  pasteMode: "text",
                }}
                onUpdate={onUpdate}
                onExpandInline={onExpand}
                onJumpToSource={onJump}
                close={onClose}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      const noteInput = screen.getByPlaceholderText(/Add an optional note/i);
      fireEvent.change(noteInput, { target: { value: "Confirm rollback behavior" } });
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "“Use atomic WAL backup”",
          note: "Confirm rollback behavior",
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Jump to turn #2" }));
      expect(onJump).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Move into editor" }));
      expect(onExpand).toHaveBeenCalledWith(
        expect.objectContaining({
          content: "[Quote · Conversation #T2 (assistant)]\n> Use atomic WAL backup\n\nNote: Confirm rollback behavior",
        }),
      );
    } finally {
      client.dispose();
    }
  });

  it("tracks DOM text selection in ThreadSelectionBar for Add to chat, Annotate, and Ask in fork", async () => {
    const { host, ui, api, i18n, client } = createTestHarness();
    const onAddToChat = vi.fn();
    const onAskInFork = vi.fn(async (_q: ThreadSelectionQuote, _question: string) => {});

    function ThreadHarness() {
      const containerRef = { current: null as HTMLDivElement | null };
      const scrollRef = { current: null as HTMLDivElement | null };
      return (
        <div
          ref={(el) => {
            containerRef.current = el;
            if (el) {
              el.getBoundingClientRect = () =>
                ({
                  left: 0,
                  top: 0,
                  right: 720,
                  bottom: 520,
                  width: 720,
                  height: 520,
                  x: 0,
                  y: 0,
                  toJSON: () => {},
                }) as DOMRect;
            }
          }}
          style={{ position: "relative" }}
        >
          <div
            ref={(el) => {
              scrollRef.current = el;
            }}
          >
            <div data-msg-turn-id="turn-7" data-msg-role="agent" data-msg-entry-id="entry-7">
              <p data-testid="msg-p">Keep dependencies strictly one-way across layers.</p>
            </div>
          </div>
          <ThreadSelectionBar
            containerRef={containerRef}
            scrollRef={scrollRef}
            surface="conversation"
            onAddToChat={onAddToChat}
            onAskInFork={onAskInFork}
            resolveTurnIndex={(id) => (id === "turn-7" ? 7 : null)}
            resolveForkStrategyBadge={() => "Native fork"}
          />
        </div>
      );
    }

    const selectMsgText = () => {
      const textNode = screen.getByTestId("msg-p").firstChild!;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 34);
      range.getBoundingClientRect = () =>
        ({
          left: 120,
          top: 160,
          right: 340,
          bottom: 184,
          width: 220,
          height: 24,
          x: 120,
          y: 160,
          toJSON: () => {},
        }) as DOMRect;
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      fireEvent.mouseUp(screen.getByTestId("msg-p"));
    };

    try {
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <ShellContext.Provider value={api}>
                <ThreadHarness />
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      // 1. Single Add to chat entry point (no duplicate Annotate pill); empty submit attaches bare quote
      selectMsgText();
      const addPrimary = await screen.findByRole("button", { name: "Add to chat" });
      expect(screen.queryByRole("button", { name: "Annotate" })).toBeNull();
      fireEvent.click(addPrimary);
      const quickSubmit = await screen.findByRole("button", { name: "Add to chat" });
      fireEvent.click(quickSubmit);
      expect(onAddToChat).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Keep dependencies strictly one-way",
          turnId: "turn-7",
          turnIndex: 7,
          role: "assistant",
          messageId: "entry-7",
        }),
        undefined,
      );

      // 2. Opening Add to chat keeps the quote frozen on focus and attaches an optional note
      selectMsgText();
      const addAgainBtn = await screen.findByRole("button", { name: "Add to chat" });
      fireEvent.click(addAgainBtn);
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      const noteInput = await screen.findByPlaceholderText(/Add a note, or press Enter to quote/i);
      fireEvent.change(noteInput, { target: { value: "Verify circular deps" } });
      expect(screen.getByRole("button", { name: "Add note" })).toBeTruthy();
      fireEvent.submit(noteInput.closest("form")!);
      expect(onAddToChat).toHaveBeenLastCalledWith(
        expect.objectContaining({ turnId: "turn-7", turnIndex: 7 }),
        "Verify circular deps",
      );

      // 3. Ask in fork shows strategy badge and submits question + quote
      selectMsgText();
      const forkBtn = await screen.findByRole("button", { name: "Ask in fork" });
      fireEvent.click(forkBtn);
      expect(await screen.findByText("Native fork")).toBeTruthy();
      expect(screen.getByText("#T7")).toBeTruthy();
      const forkInput = screen.getByPlaceholderText(/Ask in a new fork about this quote/i);
      fireEvent.change(forkInput, { target: { value: "Can we split this module?" } });
      fireEvent.submit(forkInput.closest("form")!);
      await waitFor(() =>
        expect(onAskInFork).toHaveBeenCalledWith(
          expect.objectContaining({ turnId: "turn-7", turnIndex: 7 }),
          "Can we split this module?",
        ),
      );

      // 4. attachQuoteToTarget dedupes & updates note cleanly
      const qMat1 = buildQuoteSnippetMaterial({
        surface: "conversation",
        quote: { text: "Dedupe me", turnId: "t-9", turnIndex: 9 },
      });
      const r1 = attachQuoteToTarget(api, "agent:a-1", qMat1);
      expect(r1.duplicate).toBe(false);
      const qMat2 = buildQuoteSnippetMaterial({
        surface: "conversation",
        quote: { text: "Dedupe me", turnId: "t-9", turnIndex: 9 },
        note: "Added annotation",
      });
      const r2 = attachQuoteToTarget(api, "agent:a-1", qMat2);
      expect(r2.duplicate).toBe(true);
      expect(r2.updatedNote).toBe(true);
      const stored = ui.getState().draftMaterials["agent:a-1"] ?? [];
      expect(stored).toHaveLength(1);
      expect(stored[0]?.kind === "snippet" && stored[0].note).toBe("Added annotation");
    } finally {
      client.dispose();
    }
  });
});
