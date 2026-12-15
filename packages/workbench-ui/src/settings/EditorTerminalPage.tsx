// Settings › Code, Terminal & Browser: streamlined defaults for CodeMirror 6, Git diff, xterm.js and embedded browser.
import { useMemo } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import {
  type BrowserAppearancePref,
  type BrowserSearchEngine,
  type BrowserSettings,
  browserLibrary,
  defaultBrowserSettings,
  defaultEditorPrefs,
  defaultTerminalPrefs,
  type EditorIndent,
  type EditorPrefs,
  type TerminalPrefs,
  updateBrowserLibrary,
  useUi,
} from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { BROWSER_ZOOMS } from "../workbench/browser/model.ts";
import { PageHead, Row, Seg, SetSection, useSavedFlash } from "./controls.tsx";

export function EditorTerminalPage() {
  const api = useShell();
  const t = useT();
  const editor = useUi((s) => s.prefs.editor);
  const terminal = useUi((s) => s.prefs.terminal);
  const browserData = useUi((s) => s.browserData);
  const browserSettings = browserData.settings;
  const library = browserLibrary(browserData, browserData.activeProfileId);
  const [saved, markSaved] = useSavedFlash();
  const mac = isMacPlatform();

  const patchEditor = (patch: Partial<EditorPrefs>, flashKey: string) => {
    api.ui.getState().set((s) => ({
      prefs: { ...s.prefs, editor: { ...s.prefs.editor, ...patch } },
    }));
    triggerHaptic(api.platform, api.ui, "selection");
    markSaved(flashKey);
  };

  const patchTerminal = (patch: Partial<TerminalPrefs>, flashKey: string) => {
    api.ui.getState().set((s) => ({
      prefs: { ...s.prefs, terminal: { ...s.prefs.terminal, ...patch } },
    }));
    triggerHaptic(api.platform, api.ui, "selection");
    markSaved(flashKey);
  };

  const patchBrowser = (patch: Partial<BrowserSettings>, flashKey: string) => {
    api.ui.getState().set((s) => ({
      browserData: {
        ...s.browserData,
        settings: { ...s.browserData.settings, ...patch },
      },
    }));
    triggerHaptic(api.platform, api.ui, "selection");
    markSaved(flashKey);
  };

  const defEditor = useMemo(() => defaultEditorPrefs(), []);
  const defTerminal = useMemo(() => defaultTerminalPrefs(), []);
  const defBrowser = useMemo(() => defaultBrowserSettings(), []);

  const isCustomized =
    editor.indent !== defEditor.indent ||
    editor.diffLayout !== defEditor.diffLayout ||
    editor.wordWrap !== defEditor.wordWrap ||
    editor.lineNumbers !== defEditor.lineNumbers ||
    editor.showWhitespace !== defEditor.showWhitespace ||
    terminal.cursorStyle !== defTerminal.cursorStyle ||
    terminal.scrollback !== defTerminal.scrollback ||
    terminal.cursorBlink !== defTerminal.cursorBlink ||
    terminal.macOptionIsMeta !== defTerminal.macOptionIsMeta ||
    terminal.copyOnSelect !== defTerminal.copyOnSelect ||
    terminal.confirmClose !== defTerminal.confirmClose ||
    browserSettings.searchEngine !== defBrowser.searchEngine ||
    browserSettings.discoverLocalServers !== defBrowser.discoverLocalServers ||
    browserSettings.autoCopyOnGrab !== defBrowser.autoCopyOnGrab ||
    browserSettings.defaultZoom !== defBrowser.defaultZoom ||
    browserSettings.defaultAppearance !== defBrowser.defaultAppearance;

  const resetAll = () => {
    api.ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        editor: { ...defEditor, fontSize: s.prefs.editor.fontSize, lineHeight: s.prefs.editor.lineHeight },
        terminal: { ...defTerminal, fontSize: s.prefs.terminal.fontSize, lineHeight: s.prefs.terminal.lineHeight },
      },
      browserData: { ...s.browserData, settings: defBrowser },
    }));
    triggerHaptic(api.platform, api.ui, "medium");
    api.overlays.toast(t("set.saved"), { kind: "ok" });
  };

  const browserZoomIdx = useMemo(() => {
    let best = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    BROWSER_ZOOMS.forEach((z, idx) => {
      const dist = Math.abs(z - browserSettings.defaultZoom);
      if (dist < bestDist) {
        best = idx;
        bestDist = dist;
      }
    });
    return best;
  }, [browserSettings.defaultZoom]);

  const activeProfile =
    browserData.profiles.find((p) => p.id === browserData.activeProfileId) ?? browserData.profiles[0];
  const activeProfileLabel =
    !activeProfile || activeProfile.id === "default" ? t("browser.profileDefault") : activeProfile.name;

  const handleClearBrowserHistory = async () => {
    const count = library.history.length;
    if (count === 0) return;
    const ok = await api.overlays.confirm({
      title: t("set.browser.clearHistoryTitle"),
      body: t("set.browser.clearHistoryBody", { count }),
      ok: t("set.browser.clearHistory"),
      danger: true,
    });
    if (!ok) return;
    api.ui.getState().set((s) => ({
      browserData: updateBrowserLibrary(s.browserData, browserData.activeProfileId, { history: [] }),
    }));
    triggerHaptic(api.platform, api.ui, "medium");
    api.overlays.toast(t("set.browser.historyCleared"), { kind: "ok" });
  };

  return (
    <div className="et-page">
      <PageHead
        title={t("set.editor")}
        lead={t("set.editor.lead")}
        actions={
          isCustomized ? (
            <button type="button" className="btn sm ghost" onClick={resetAll}>
              <Icon name="reset" cls="xs" />
              {t("set.editor.resetAll")}
            </button>
          ) : null
        }
      />

      {/* 1. Code Editor & Diff Viewer */}
      <SetSection setting="set.editor.codeSection" title={t("set.editor.codeSection")}>
        <Row
          setting="set.editor.indent"
          title={t("set.editor.indent")}
          sub={t("set.editor.indentSub")}
          saved={saved === "ed.indent"}
        >
          <Seg<EditorIndent>
            label={t("set.editor.indent")}
            value={editor.indent}
            options={[
              [2, t("set.editor.indent2")],
              [4, t("set.editor.indent4")],
              ["tab", t("set.editor.indentTab")],
            ]}
            onChange={(indent) => patchEditor({ indent }, "ed.indent")}
          />
        </Row>

        <Row
          setting="set.editor.diffLayout"
          title={t("set.editor.diffLayout")}
          sub={t("set.editor.diffLayoutSub")}
          saved={saved === "ed.diff"}
        >
          <Seg<"split" | "unified">
            label={t("set.editor.diffLayout")}
            value={editor.diffLayout}
            options={[
              [
                "split",
                <>
                  <Icon name="compare" cls="xs" />
                  <span>{t("set.editor.diffSplit")}</span>
                </>,
              ],
              [
                "unified",
                <>
                  <Icon name="list" cls="xs" />
                  <span>{t("set.editor.diffUnified")}</span>
                </>,
              ],
            ]}
            onChange={(diffLayout) => patchEditor({ diffLayout }, "ed.diff")}
          />
        </Row>

        <Row
          setting="set.editor.wordWrap"
          title={t("set.editor.wordWrap")}
          sub={t("set.editor.wordWrapSub")}
          saved={saved === "ed.wrap"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={editor.wordWrap}
            aria-label={t("set.editor.wordWrap")}
            onClick={() => patchEditor({ wordWrap: !editor.wordWrap }, "ed.wrap")}
          />
        </Row>

        <Row
          setting="set.editor.lineNumbers"
          title={t("set.editor.lineNumbers")}
          sub={t("set.editor.lineNumbersSub")}
          saved={saved === "ed.lines"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={editor.lineNumbers}
            aria-label={t("set.editor.lineNumbers")}
            onClick={() => patchEditor({ lineNumbers: !editor.lineNumbers }, "ed.lines")}
          />
        </Row>

        <Disclosure variant="section" className="set-disc-in-group" summary={t("set.editor.moreOptions")}>
          <Row
            setting="set.editor.whitespace"
            title={t("set.editor.whitespace")}
            sub={t("set.editor.whitespaceSub")}
            saved={saved === "ed.ws"}
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={editor.showWhitespace}
              aria-label={t("set.editor.whitespace")}
              onClick={() => patchEditor({ showWhitespace: !editor.showWhitespace }, "ed.ws")}
            />
          </Row>
        </Disclosure>
      </SetSection>

      {/* 2. Terminal */}
      <SetSection setting="set.term.section" title={t("set.term.section")}>
        <Row
          setting="set.term.cursorStyle"
          title={t("set.term.cursorStyle")}
          sub={t("set.term.cursorStyleSub")}
          saved={saved === "term.cursor"}
        >
          <Seg<"bar" | "block" | "underline">
            label={t("set.term.cursorStyle")}
            value={terminal.cursorStyle}
            options={[
              [
                "bar",
                <>
                  <i className="et-cur-ic is-bar" aria-hidden="true" />
                  <span>{t("set.term.cursorBar")}</span>
                </>,
              ],
              [
                "block",
                <>
                  <i className="et-cur-ic is-block" aria-hidden="true" />
                  <span>{t("set.term.cursorBlock")}</span>
                </>,
              ],
              [
                "underline",
                <>
                  <i className="et-cur-ic is-underline" aria-hidden="true" />
                  <span>{t("set.term.cursorUnderline")}</span>
                </>,
              ],
            ]}
            onChange={(cursorStyle) => patchTerminal({ cursorStyle }, "term.cursor")}
          />
        </Row>

        <Disclosure variant="section" className="set-disc-in-group" summary={t("set.term.moreOptions")}>
          <Row
            setting="set.term.scrollback"
            title={t("set.term.scrollback")}
            sub={t("set.term.scrollbackSub")}
            saved={saved === "term.sb"}
          >
            <Seg<number>
              label={t("set.term.scrollback")}
              value={terminal.scrollback}
              options={[
                [2000, "2,000"],
                [5000, "5,000"],
                [10000, "10,000"],
                [25000, "25,000"],
              ]}
              onChange={(scrollback) => patchTerminal({ scrollback }, "term.sb")}
            />
          </Row>

          <Row
            setting="set.term.cursorBlink"
            title={t("set.term.cursorBlink")}
            sub={t("set.term.cursorBlinkSub")}
            saved={saved === "term.blink"}
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={terminal.cursorBlink}
              aria-label={t("set.term.cursorBlink")}
              onClick={() => patchTerminal({ cursorBlink: !terminal.cursorBlink }, "term.blink")}
            />
          </Row>

          {mac ? (
            <Row
              setting="set.term.macOptionIsMeta"
              title={t("set.term.macOptionIsMeta")}
              sub={t("set.term.macOptionIsMetaSub")}
              saved={saved === "term.meta"}
            >
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={terminal.macOptionIsMeta}
                aria-label={t("set.term.macOptionIsMeta")}
                onClick={() => patchTerminal({ macOptionIsMeta: !terminal.macOptionIsMeta }, "term.meta")}
              />
            </Row>
          ) : null}

          <Row
            setting="set.term.copyOnSelect"
            title={t("set.term.copyOnSelect")}
            sub={t("set.term.copyOnSelectSub")}
            saved={saved === "term.copy"}
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={terminal.copyOnSelect}
              aria-label={t("set.term.copyOnSelect")}
              onClick={() => patchTerminal({ copyOnSelect: !terminal.copyOnSelect }, "term.copy")}
            />
          </Row>

          <Row
            setting="set.term.confirmClose"
            title={t("set.term.confirmClose")}
            sub={t("set.term.confirmCloseSub")}
            saved={saved === "term.confirmClose"}
          >
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={terminal.confirmClose}
              aria-label={t("set.term.confirmClose")}
              onClick={() => patchTerminal({ confirmClose: !terminal.confirmClose }, "term.confirmClose")}
            />
          </Row>
        </Disclosure>
      </SetSection>

      {/* 3. Embedded Browser */}
      <SetSection setting="set.browser.section" title={t("set.browser.section")}>
        <Row
          setting="set.browser.searchEngine"
          title={t("set.browser.searchEngine")}
          sub={t("set.browser.searchEngineSub")}
          saved={saved === "br.engine"}
        >
          <Seg<BrowserSearchEngine>
            label={t("set.browser.searchEngine")}
            value={browserSettings.searchEngine}
            options={[
              ["google", "Google"],
              ["bing", "Bing"],
              ["duckduckgo", "DuckDuckGo"],
              ["baidu", "Baidu"],
            ]}
            onChange={(searchEngine) => patchBrowser({ searchEngine }, "br.engine")}
          />
        </Row>

        <Row
          setting="set.browser.defaultZoom"
          title={t("set.browser.defaultZoom")}
          sub={t("set.browser.defaultZoomSub")}
          saved={saved === "br.zoom"}
        >
          <span className="zrow">
            <button
              type="button"
              className="ibtn sm zreset"
              hidden={Math.abs(browserSettings.defaultZoom - 1) < 0.005}
              aria-label={t("set.appearance.reset")}
              data-tip={t("set.appearance.reset")}
              onClick={() => patchBrowser({ defaultZoom: 1 }, "br.zoom")}
            >
              <Icon name="reset" cls="sm" />
            </button>
            <span className="nstep pstep">
              <button
                type="button"
                className="nstep-b"
                aria-label={t("appearance.zoomOut")}
                disabled={browserZoomIdx <= 0}
                onClick={() => patchBrowser({ defaultZoom: BROWSER_ZOOMS[browserZoomIdx - 1] ?? 1 }, "br.zoom")}
              >
                <Icon name="minus" cls="sm" />
              </button>
              <span className="nstep-v">
                <output aria-live="polite">{Math.round(browserSettings.defaultZoom * 100)}%</output>
              </span>
              <button
                type="button"
                className="nstep-b"
                aria-label={t("appearance.zoomIn")}
                disabled={browserZoomIdx >= BROWSER_ZOOMS.length - 1}
                onClick={() => patchBrowser({ defaultZoom: BROWSER_ZOOMS[browserZoomIdx + 1] ?? 1 }, "br.zoom")}
              >
                <Icon name="plus" cls="sm" />
              </button>
            </span>
          </span>
        </Row>

        <Row
          setting="set.browser.defaultAppearance"
          title={t("set.browser.defaultAppearance")}
          sub={t("set.browser.defaultAppearanceSub")}
          saved={saved === "br.appearance"}
        >
          <Seg<BrowserAppearancePref>
            label={t("set.browser.defaultAppearance")}
            value={browserSettings.defaultAppearance}
            options={[
              ["system", t("appearance.system")],
              ["light", t("appearance.light")],
              ["dark", t("appearance.dark")],
            ]}
            onChange={(defaultAppearance) => patchBrowser({ defaultAppearance }, "br.appearance")}
          />
        </Row>

        <Row
          setting="set.browser.discoverLocal"
          title={t("set.browser.discoverLocal")}
          sub={t("set.browser.discoverLocalSub")}
          saved={saved === "br.local"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={browserSettings.discoverLocalServers}
            aria-label={t("set.browser.discoverLocal")}
            onClick={() => patchBrowser({ discoverLocalServers: !browserSettings.discoverLocalServers }, "br.local")}
          />
        </Row>

        <Row
          setting="set.browser.autoCopyOnGrab"
          title={t("set.browser.autoCopyOnGrab")}
          sub={t("set.browser.autoCopyOnGrabSub")}
          saved={saved === "br.grabCopy"}
        >
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={browserSettings.autoCopyOnGrab}
            aria-label={t("set.browser.autoCopyOnGrab")}
            onClick={() => patchBrowser({ autoCopyOnGrab: !browserSettings.autoCopyOnGrab }, "br.grabCopy")}
          />
        </Row>

        <Row
          setting="set.browser.profileData"
          title={t("set.browser.profileData")}
          sub={t("set.browser.profileDataSub", {
            profile: activeProfileLabel,
            history: library.history.length,
            bookmarks: library.bookmarks.length,
          })}
          saved={saved === "br.profile"}
        >
          {browserData.profiles.length > 1 ? (
            <button
              type="button"
              className="btn xs"
              aria-haspopup="menu"
              onClick={(e) =>
                api.overlays.menu(
                  e.currentTarget,
                  browserData.profiles.map((prof) => ({
                    label: prof.id === "default" ? t("browser.profileDefault") : prof.name,
                    icon: "user" as const,
                    checked: prof.id === browserData.activeProfileId,
                    run: () => {
                      api.ui.getState().set((s) => ({
                        browserData: { ...s.browserData, activeProfileId: prof.id },
                      }));
                      triggerHaptic(api.platform, api.ui, "selection");
                      markSaved("br.profile");
                    },
                  })),
                )
              }
            >
              <span className="set-title-inline">
                <Icon name="user" cls="xs" />
                <span>{activeProfileLabel}</span>
              </span>
              <Icon name="down" cls="xs" />
            </button>
          ) : (
            <span className="set-status">{activeProfileLabel}</span>
          )}
          {library.history.length > 0 ? (
            <button type="button" className="btn xs ghost" onClick={() => void handleClearBrowserHistory()}>
              <Icon name="trash" cls="xs" />
              {t("set.browser.clearHistory")}
            </button>
          ) : null}
        </Row>
      </SetSection>
    </div>
  );
}
