import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon, SafeFavicon } from "../../icons.tsx";
import type { BrowserDiscoveredServer } from "../../platform.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import {
  type BrowserBookmark,
  type BrowserHistoryItem,
  type BrowserSearchEngine,
  browserLibrary,
  useShortcutChord,
  useUi,
} from "../../state/ui-store.ts";
import { watchEmbeddedFocus } from "../../ui/embedded-focus.ts";
import { buildOmniboxSuggestions, SEARCH_ENGINES } from "./model.ts";
import type { CaptureMode, OmniboxSuggestion } from "./types.ts";

const EMPTY_HISTORY: BrowserHistoryItem[] = [];
const EMPTY_BOOKMARKS: BrowserBookmark[] = [];

export interface BrowserToolbarProps {
  streamToolsRef?: React.RefCallback<HTMLDivElement> | undefined;
  profileId?: string;
  url: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  captureMode: CaptureMode;
  devToolsOpen?: boolean;
  devToolsErrorCount?: number;
  copilotOpen?: boolean;
  webFallback?: boolean;
  zoom: number;
  viewportLabel: string | null;
  servers: BrowserDiscoveredServer[];
  history?: BrowserHistoryItem[];
  bookmarks?: BrowserBookmark[];
  searchEngine: BrowserSearchEngine;
  focusInputRef: React.RefObject<HTMLInputElement | null>;
  onBack(): void;
  onForward(): void;
  onReload(): void;
  onStop(): void;
  onNavigateInput(raw: string): void;
  onNavigateUrl(url: string): void;
  onToggleCapture(): void;
  onToggleDevTools?: (() => void) | undefined;
  onToggleCopilot?: (() => void) | undefined;
  onOpenExternal?: (() => void) | undefined;
  downloads?: number;
  onOpenActivity?(section: "downloads" | "permissions"): void;
  onOpenMenu(anchor: HTMLElement): void;
  onResetZoom(): void;
  onResetViewport(): void;
}

export const BrowserToolbar = memo(function BrowserToolbar(p: BrowserToolbarProps) {
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const backKbd = useShortcutChord("browser-back");
  const forwardKbd = useShortcutChord("browser-forward");
  const reloadKbd = useShortcutChord("browser-reload");
  const externalKbd = useShortcutChord("browser-open-external");
  const captureKbd = useShortcutChord("browser-capture");
  const devToolsKbd = useShortcutChord("browser-devtools");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(p.url);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [failedFavicon, setFailedFavicon] = useState<string | null>(null);
  const [prevSelectScope, setPrevSelectScope] = useState({ draft, dropdownOpen });
  if (prevSelectScope.draft !== draft || prevSelectScope.dropdownOpen !== dropdownOpen) {
    setPrevSelectScope({ draft, dropdownOpen });
    if (selectedIdx !== 0) setSelectedIdx(0);
  }
  const formRef = useRef<HTMLFormElement>(null);
  const dropInteractingRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const dirtyRef = useRef(false);
  const focusInputRef = p.focusInputRef;

  // Subscribe to history/bookmarks ONLY while the omnibox suggestion dropdown is open so
  // browsing in any tab causes zero re-renders of toolbar chrome across other open tabs.
  const storeHistory = useUi((s) =>
    dropdownOpen && !p.history
      ? browserLibrary(s.browserData, p.profileId ?? s.browserData.activeProfileId).history
      : EMPTY_HISTORY,
  );
  const storeBookmarks = useUi((s) =>
    dropdownOpen && !p.bookmarks
      ? browserLibrary(s.browserData, p.profileId ?? s.browserData.activeProfileId).bookmarks
      : EMPTY_BOOKMARKS,
  );
  const effectiveHistory = p.history ?? storeHistory;
  const effectiveBookmarks = p.bookmarks ?? storeBookmarks;

  useEffect(() => {
    if (!dropdownOpen) return;
    const dismissOutside = (target: Node) => {
      if (formRef.current?.contains(target)) return;
      dropInteractingRef.current = false;
      dirtyRef.current = false;
      setDropdownOpen(false);
      setEditing(false);
    };
    const onOutsidePointer = (e: PointerEvent) => {
      if (e.target instanceof Node) dismissOutside(e.target);
    };
    const stopWatching = watchEmbeddedFocus(dismissOutside);
    window.addEventListener("pointerdown", onOutsidePointer, true);
    return () => {
      stopWatching();
      window.removeEventListener("pointerdown", onOutsidePointer, true);
    };
  }, [dropdownOpen]);

  useEffect(
    () => () => {
      if (blurTimerRef.current !== null) {
        clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    // Never clobber text the user has actively typed in the focused omnibox when a
    // background redirect or SPA route change updates `p.url`, while still syncing
    // cleanly when the input was merely auto-focused (e.g. Start Page).
    const inputEl = focusInputRef.current;
    if (editingRef.current && dirtyRef.current && inputEl && document.activeElement === inputEl) return;
    dirtyRef.current = false;
    setDraft(p.url);
    setEditing(false);
    setDropdownOpen(false);
  }, [focusInputRef, p.url]);

  const suggestions = useMemo(
    () =>
      dropdownOpen
        ? buildOmniboxSuggestions(editing ? draft : "", p.servers, effectiveHistory, effectiveBookmarks, p.searchEngine)
        : [],
    [dropdownOpen, editing, draft, p.servers, effectiveHistory, effectiveBookmarks, p.searchEngine],
  );

  const commitSuggestion = (item: OmniboxSuggestion) => {
    dirtyRef.current = false;
    setDropdownOpen(false);
    setEditing(false);
    p.focusInputRef.current?.blur();
    p.onNavigateUrl(item.url);
  };

  const showFavicon = !!p.url && !!p.favicon && failedFavicon !== p.favicon && !editing;
  const externalLabel = t(
    p.webFallback ? (env.runtime === "browser" ? "links.newTab" : "browser.openSystem") : "browser.openExternal",
  );
  const captureActive = p.captureMode !== "off";

  return (
    <nav className="wbb-toolbar" aria-label={t("browser.nav")}>
      <div className="wbb-nav-btns">
        <button
          type="button"
          className="ibtn wbb-nav-btn"
          data-wbb-act="back"
          aria-label={t("browser.back")}
          data-tip={t("browser.back")}
          data-kbd={isVirtualKb ? undefined : backKbd}
          disabled={!p.canGoBack}
          onClick={p.onBack}
        >
          <Icon name="back" cls="sm" />
        </button>
        <button
          type="button"
          className="ibtn wbb-nav-btn"
          data-wbb-act="forward"
          aria-label={t("browser.forward")}
          data-tip={t("browser.forward")}
          data-kbd={isVirtualKb ? undefined : forwardKbd}
          disabled={!p.canGoForward}
          onClick={p.onForward}
        >
          <Icon name="fwd" cls="sm" />
        </button>
        <button
          type="button"
          className="ibtn wbb-nav-btn"
          data-wbb-act="reload"
          aria-label={p.loading ? t("browser.stop") : t("browser.reload")}
          data-tip={p.loading ? t("browser.stop") : t("browser.reload")}
          data-kbd={isVirtualKb ? undefined : p.loading ? "Esc" : reloadKbd}
          disabled={!p.url && !p.loading}
          onClick={p.loading ? p.onStop : p.onReload}
        >
          <Icon name={p.loading ? "x" : "reload"} cls="sm" />
        </button>
      </div>

      <form
        ref={formRef}
        className={`wbb-omnibox${editing ? " is-editing" : ""}${p.loading ? " is-loading" : ""}`}
        onSubmit={(e) => {
          e.preventDefault();
          const picked = dropdownOpen && suggestions[selectedIdx];
          if (picked && draft.trim() && picked.kind !== "navigate" && picked.kind !== "search" && selectedIdx > 0) {
            commitSuggestion(picked);
            return;
          }
          dirtyRef.current = false;
          setDropdownOpen(false);
          setEditing(false);
          p.focusInputRef.current?.blur();
          p.onNavigateInput(draft);
        }}
      >
        <span className="wbb-omnibox-icon" aria-hidden="true">
          {showFavicon ? (
            <img
              src={p.favicon as string}
              alt=""
              width={15}
              height={15}
              className="wbb-favicon"
              onError={() => setFailedFavicon(p.favicon)}
            />
          ) : (
            <Icon name="globe" cls="sm" />
          )}
        </span>
        <input
          ref={p.focusInputRef}
          className="wbb-omnibox-input"
          type="text"
          role="combobox"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-label={t("browser.address")}
          aria-expanded={dropdownOpen && suggestions.length > 0}
          aria-controls="wbb-suggest-list"
          aria-autocomplete="list"
          placeholder={t("browser.address")}
          value={editing ? draft : p.url}
          onFocus={(e) => {
            if (blurTimerRef.current !== null) {
              clearTimeout(blurTimerRef.current);
              blurTimerRef.current = null;
            }
            dirtyRef.current = false;
            setEditing(true);
            setDraft(p.url);
            if (p.url) setDropdownOpen(true);
            const el = e.currentTarget;
            requestAnimationFrame(() => el.select());
          }}
          onBlur={() => {
            // Never close prematurely while the user is touching/scrolling inside the suggestion dropdown.
            if (dropInteractingRef.current) return;
            if (blurTimerRef.current !== null) clearTimeout(blurTimerRef.current);
            blurTimerRef.current = setTimeout(() => {
              blurTimerRef.current = null;
              if (dropInteractingRef.current || formRef.current?.contains(document.activeElement)) return;
              dirtyRef.current = false;
              setDropdownOpen(false);
              setEditing(false);
            }, 120);
          }}
          onChange={(e) => {
            const next = e.currentTarget.value;
            dirtyRef.current = true;
            setDraft(next);
            setDropdownOpen(next.trim().length > 0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") {
              e.preventDefault();
              dirtyRef.current = false;
              setDraft(p.url);
              setDropdownOpen(false);
              setEditing(false);
              e.currentTarget.blur();
              return;
            }
            if (!dropdownOpen && e.key === "ArrowDown") {
              e.preventDefault();
              setDropdownOpen(true);
              return;
            }
            if (!dropdownOpen || !suggestions.length) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIdx((i) => (i + 1) % suggestions.length);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
            } else if (e.key === "Enter" && selectedIdx > 0 && suggestions[selectedIdx]) {
              e.preventDefault();
              commitSuggestion(suggestions[selectedIdx] as OmniboxSuggestion);
            }
          }}
        />
        {editing && draft ? (
          <button
            type="button"
            className="ibtn sm wbb-omnibox-clear"
            aria-label={t("browser.clearAddress")}
            tabIndex={-1}
            onPointerDown={(e) => {
              e.preventDefault();
            }}
            onClick={() => {
              dirtyRef.current = true;
              setDraft("");
              p.focusInputRef.current?.focus();
            }}
          >
            <Icon name="x" cls="xs" />
          </button>
        ) : null}
        {p.loading ? <span className="wbb-progress" aria-hidden="true" /> : null}

        {dropdownOpen && suggestions.length > 0 ? (
          <div
            id="wbb-suggest-list"
            className="wbb-suggest-drop"
            role="listbox"
            aria-label={t("browser.address")}
            onPointerDown={() => {
              dropInteractingRef.current = true;
              if (blurTimerRef.current !== null) {
                clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
            }}
            onPointerUp={() => {
              dropInteractingRef.current = false;
            }}
            onPointerCancel={() => {
              dropInteractingRef.current = false;
            }}
            onScroll={() => {
              if (blurTimerRef.current !== null) {
                clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
            }}
          >
            {suggestions.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === selectedIdx}
                className={`wbb-suggest-row${idx === selectedIdx ? " is-active" : ""}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse") e.preventDefault();
                }}
                onClick={() => {
                  dropInteractingRef.current = false;
                  commitSuggestion(item);
                }}
              >
                <span className="wbb-suggest-ic" aria-hidden="true">
                  {item.kind === "search" ? (
                    <Icon name="search" cls="sm" />
                  ) : item.kind === "server" ? (
                    <span className="wbb-live-dot" />
                  ) : item.favicon ? (
                    <SafeFavicon
                      src={item.favicon}
                      fallback={item.kind === "history" ? "history" : "globe"}
                      size={14}
                      className="wbb-favicon"
                    />
                  ) : (
                    <Icon name={item.kind === "history" ? "history" : "globe"} cls="sm" />
                  )}
                </span>
                <span className="wbb-suggest-main">
                  <span className="wbb-suggest-title">
                    {item.kind === "search"
                      ? t("browser.omniboxSearch", {
                          engine: SEARCH_ENGINES[p.searchEngine].label,
                          query: item.title,
                        })
                      : item.kind === "navigate"
                        ? t("browser.omniboxGo", { url: item.title })
                        : item.title}
                  </span>
                  <span className="wbb-suggest-sub">{item.subtitle}</span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </form>

      <div className="wbb-end-btns">
        {p.downloads ? (
          <button
            className="btn sm"
            type="button"
            aria-label={t("browser.downloads")}
            title={t("browser.downloads")}
            onClick={() => p.onOpenActivity?.("downloads")}
          >
            <Icon name="download" cls="sm" />
            {p.downloads}
          </button>
        ) : null}
        {p.viewportLabel ? (
          <button
            type="button"
            className="wbb-status-chip"
            data-tip={t("browser.viewportResponsive")}
            onClick={p.onResetViewport}
          >
            <Icon name="monitor" cls="xs" />
            <span className="num">{p.viewportLabel}</span>
          </button>
        ) : null}
        {Math.abs(p.zoom - 1) > 0.01 ? (
          <button
            type="button"
            className="wbb-status-chip num"
            data-tip={t("browser.zoomReset")}
            onClick={p.onResetZoom}
          >
            {Math.round(p.zoom * 100)}%
          </button>
        ) : null}
        {p.url && p.onOpenExternal ? (
          <button
            type="button"
            className="ibtn wbb-nav-btn"
            data-wbb-act="open-external"
            aria-label={externalLabel}
            data-tip={externalLabel}
            data-kbd={isVirtualKb ? undefined : externalKbd}
            onClick={p.onOpenExternal}
          >
            <Icon name="externalLink" cls="sm" />
          </button>
        ) : null}
        {!p.webFallback ? (
          <button
            type="button"
            className={`wbb-inspect-btn${captureActive ? " is-active" : ""}`}
            aria-label={t("browser.grabElement")}
            aria-pressed={captureActive}
            data-tip={t("browser.grabElement")}
            data-kbd={isVirtualKb ? undefined : captureKbd}
            disabled={!p.url}
            onClick={p.onToggleCapture}
          >
            <Icon name="inspect" cls="sm" />
          </button>
        ) : null}
        {p.onToggleDevTools ? (
          <button
            type="button"
            className={`wbb-inspect-btn wbb-dt-btn${p.devToolsOpen ? " is-active" : ""}`}
            aria-label={p.devToolsOpen ? t("browser.devtoolsClose") : t("browser.devtools")}
            aria-pressed={Boolean(p.devToolsOpen)}
            data-tip={p.devToolsOpen ? t("browser.devtoolsClose") : t("browser.devtools")}
            data-kbd={isVirtualKb ? undefined : devToolsKbd}
            disabled={!p.url}
            onClick={p.onToggleDevTools}
          >
            <Icon name="code" cls="sm" />
            {(p.devToolsErrorCount ?? 0) > 0 ? (
              <span className="wbb-dt-badge num" aria-hidden="true">
                {(p.devToolsErrorCount ?? 0) > 99 ? "99+" : p.devToolsErrorCount}
              </span>
            ) : null}
          </button>
        ) : null}
        {p.onToggleCopilot ? (
          <button
            type="button"
            className={`wbb-inspect-btn${p.copilotOpen ? " is-active" : ""}`}
            data-wbb-act="copilot"
            aria-label={t("browser.copilot.title")}
            aria-pressed={Boolean(p.copilotOpen)}
            data-tip={t("browser.copilot.title")}
            onClick={p.onToggleCopilot}
          >
            <Icon name="sparkles" cls="sm" />
          </button>
        ) : null}
        <button
          type="button"
          className="ibtn wbb-nav-btn"
          aria-label={t("browser.more")}
          aria-haspopup="menu"
          data-tip={t("browser.more")}
          onClick={(e) => p.onOpenMenu(e.currentTarget)}
        >
          <Icon name="more" cls="sm" />
        </button>
      </div>
      {p.streamToolsRef ? <div className="wbb-stream-tools" ref={p.streamToolsRef} /> : null}
    </nav>
  );
});
