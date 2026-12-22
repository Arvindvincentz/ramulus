// Settings › Keyboard shortcuts:
// Keymap presets, terminal precedence + custom allowlist, record-to-search, scope filter & badges,
// live held-modifier preview, reserved-key advisories, and swap/replace conflict resolution.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n.tsx";
import { ExecMark, Icon, Kbd } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import {
  applyShortcutPreset,
  captureShortcutEvent,
  chordSearchKey,
  countModifiedShortcuts,
  defaultChords,
  detectShortcutPreset,
  effectiveChords,
  effectiveTerminalAllowIds,
  findChordOwners,
  findShortcutConflicts,
  formatChordText,
  formatHeldModifiers,
  isMacPlatform,
  isShortcutCleared,
  isShortcutModified,
  isSystemShortcut,
  reservedChordKind,
  resetAllShortcuts,
  resetShortcut,
  SHORTCUT_BY_ID,
  SHORTCUT_GROUPS,
  SHORTCUT_PRESETS,
  SHORTCUTS,
  type ShortcutDef,
  type ShortcutId,
  type ShortcutPrefs,
  type ShortcutPresetId,
  setShortcutChords,
  shortcutLabel,
  swapShortcutChords,
  TERMINAL_ALLOWLIST_CANDIDATES,
  type TerminalShortcutPolicy,
  toggleTerminalAllowId,
} from "../state/shortcuts.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { PageHead, Row, Seg, SetSection } from "./controls.tsx";

type FilterKind = "all" | "modified" | "conflicts" | "scoped";
type CaptureTarget = { id: ShortcutId; index: number };
type ConflictPrompt = { id: ShortcutId; chord: string; owners: ShortcutId[]; index: number };

export function KeysPage() {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const shortcuts = useUi((s) => s.prefs.shortcuts);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterKind>("all");
  const [capturing, setCapturing] = useState<CaptureTarget | null>(null);
  const [recordingSearch, setRecordingSearch] = useState(false);
  const [heldMods, setHeldMods] = useState("");
  const [captureFeedback, setCaptureFeedback] = useState<string | null>(null);
  const [reservedWarn, setReservedWarn] = useState<{ id: ShortcutId; kind: "web" | "os" } | null>(null);
  const [conflict, setConflict] = useState<ConflictPrompt | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const mac = isMacPlatform();

  const updateShortcuts = useCallback(
    (fn: (cur: ShortcutPrefs) => ShortcutPrefs) => {
      api.ui.getState().set((s) => ({
        prefs: { ...s.prefs, shortcuts: fn(s.prefs.shortcuts) },
      }));
    },
    [api],
  );

  const applyChord = useCallback(
    (id: ShortcutId, chord: string, index: number) => {
      updateShortcuts((cur) => {
        const list = effectiveChords(id, cur);
        const next = index < 0 ? [...list, chord] : list.map((c, i) => (i === index ? chord : c));
        return setShortcutChords(cur, id, next);
      });
      const reserved = reservedChordKind(chord, { isWeb: api.platform.kind === "web", mac });
      if (reserved === "web" && api.platform.kind === "web") {
        setReservedWarn({ id, kind: "web" });
      } else if (reserved === "os") {
        setReservedWarn({ id, kind: "os" });
      } else {
        setReservedWarn((cur) => (cur?.id === id ? null : cur));
      }
    },
    [api.platform.kind, mac, updateShortcuts],
  );

  const clearAction = useCallback(
    (id: ShortcutId) => {
      setConflict((cur) => (cur?.id === id ? null : cur));
      setReservedWarn((cur) => (cur?.id === id ? null : cur));
      updateShortcuts((cur) => setShortcutChords(cur, id, []));
    },
    [updateShortcuts],
  );

  const resetOne = useCallback(
    (id: ShortcutId) => {
      setConflict((cur) => (cur?.id === id ? null : cur));
      setReservedWarn((cur) => (cur?.id === id ? null : cur));
      updateShortcuts((cur) => resetShortcut(cur, id));
    },
    [updateShortcuts],
  );

  const startCapture = useCallback((id: ShortcutId, index: number) => {
    setRecordingSearch(false);
    setConflict(null);
    setCaptureFeedback(null);
    setHeldMods("");
    setCapturing({ id, index });
  }, []);

  // Capture key chord for editing a shortcut row, with live modifier preview.
  useEffect(() => {
    if (!capturing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isSystemShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const result = captureShortcutEvent(e);
      if (!result.ok) {
        if (result.reason === "cancel") {
          setCapturing(null);
          setCaptureFeedback(null);
          setHeldMods("");
        } else if (result.reason === "modifier-only") {
          setHeldMods(formatHeldModifiers(e, mac).join(mac ? "" : "+"));
        } else if (result.reason === "needs-modifier" || result.reason === "unsupported") {
          setCaptureFeedback(t("keys.captureNeedsMod"));
          setHeldMods("");
        }
        return;
      }
      const cur = api.ui.getState().prefs.shortcuts;
      const owners = findChordOwners(result.chord, capturing.id, cur);
      setCapturing(null);
      setCaptureFeedback(null);
      setHeldMods("");
      if (owners.length > 0) {
        setConflict({ id: capturing.id, chord: result.chord, owners, index: capturing.index });
      } else {
        applyChord(capturing.id, result.chord, capturing.index);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      setHeldMods(formatHeldModifiers(e, mac).join(mac ? "" : "+"));
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest(".kb-cap.rec")) return;
      setCapturing(null);
      setCaptureFeedback(null);
      setHeldMods("");
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    const timer = window.setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [capturing, api, applyChord, mac, t]);

  // Capture key chord for Record-to-Search ("按键反查").
  useEffect(() => {
    if (!recordingSearch) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isSystemShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const result = captureShortcutEvent(e);
      if (!result.ok) {
        if (result.reason === "cancel") {
          setRecordingSearch(false);
        }
        return;
      }
      setRecordingSearch(false);
      setFilter("all");
      setQuery(result.chord);
      searchRef.current?.focus();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest(".kb-rec-search")) return;
      setRecordingSearch(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    const timer = window.setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [recordingSearch]);

  const conflicts = useMemo(() => findShortcutConflicts(shortcuts), [shortcuts]);
  const modifiedCount = useMemo(() => countModifiedShortcuts(shortcuts), [shortcuts]);
  const conflictCount = conflicts.size;
  const activePreset = useMemo(() => detectShortcutPreset(shortcuts), [shortcuts]);
  const scopedCount = useMemo(() => SHORTCUTS.filter((d) => d.scope !== "global" && d.scope !== "tabs").length, []);
  const terminalAllowIds = useMemo(() => new Set(effectiveTerminalAllowIds(shortcuts)), [shortcuts]);

  const needle = query.trim().toLowerCase();
  const chordNeedle = chordSearchKey(needle);

  const visibleGroups = useMemo(() => {
    const matchesQuery = (def: ShortcutDef, groupLabel: string) => {
      if (!needle) return true;
      const label = shortcutLabel(def, t).toLowerCase();
      const scopeLabel = t(`keys.scope.${def.scope}`).toLowerCase();
      if (label.includes(needle) || groupLabel.toLowerCase().includes(needle) || scopeLabel.includes(needle)) {
        return true;
      }
      if (!chordNeedle) return false;
      return effectiveChords(def.id, shortcuts).some((chord) => chordSearchKey(chord).includes(chordNeedle));
    };
    return SHORTCUT_GROUPS.map((group) => {
      const groupLabel = t(group.label);
      const rows = SHORTCUTS.filter((def) => {
        if (def.id === "new-window" && !api.platform.desktop?.windows) return false;
        if (def.group !== group.id) return false;
        if (!matchesQuery(def, groupLabel)) return false;
        if (filter === "modified") return isShortcutModified(def.id, shortcuts);
        if (filter === "conflicts") return conflicts.has(def.id);
        if (filter === "scoped") return def.scope !== "global" && def.scope !== "tabs";
        return true;
      });
      return { ...group, title: groupLabel, rows };
    }).filter((g) => g.rows.length > 0);
  }, [needle, chordNeedle, filter, shortcuts, conflicts, t, api.platform.desktop?.windows]);

  const resolveConflictReplace = () => {
    if (!conflict) return;
    const { id, chord, owners, index } = conflict;
    updateShortcuts((cur) => {
      let next = cur;
      for (const otherId of owners) {
        next = setShortcutChords(
          next,
          otherId,
          effectiveChords(otherId, next).filter((c) => c !== chord),
        );
      }
      const list = effectiveChords(id, next);
      const updated = index < 0 ? [...list, chord] : list.map((c, i) => (i === index ? chord : c));
      return setShortcutChords(next, id, updated);
    });
    setConflict(null);
  };

  const resolveConflictSwap = () => {
    const firstOwner = conflict?.owners[0];
    if (!conflict || !firstOwner) return;
    const { id, chord, index } = conflict;
    updateShortcuts((cur) => swapShortcutChords(cur, id, index, chord, firstOwner));
    setConflict(null);
  };

  const selectPreset = (presetId: ShortcutPresetId) => {
    setConflict(null);
    setCapturing(null);
    setReservedWarn(null);
    updateShortcuts((cur) => applyShortcutPreset(cur, presetId));
    const preset = SHORTCUT_PRESETS.find((p) => p.id === presetId);
    if (preset) {
      api.overlays.toast(t("keys.preset.applied", { name: t(preset.label) }), { kind: "ok" });
    }
  };

  const confirmResetAll = () => {
    void api.overlays
      .confirm({
        title: t("keys.resetAllTitle"),
        body: t("keys.resetAllBody"),
        ok: t("keys.resetAll"),
      })
      .then((ok) => {
        if (!ok) return;
        setConflict(null);
        setCapturing(null);
        setReservedWarn(null);
        updateShortcuts((cur) => resetAllShortcuts(cur));
        api.overlays.toast(t("keys.resetAllDone"), { kind: "ok" });
      });
  };

  const setPolicy = (terminalPolicy: TerminalShortcutPolicy) => {
    updateShortcuts((cur) => ({ ...cur, terminalPolicy }));
  };

  const openRowMenu = (anchor: HTMLElement, def: ShortcutDef) => {
    const mod = isShortcutModified(def.id, shortcuts);
    const hasBinding = effectiveChords(def.id, shortcuts).length > 0;
    const items: MenuItem[] = [
      { label: t("keys.add"), icon: "plus", run: () => startCapture(def.id, -1) },
      ...(mod ? [{ label: t("keys.resetOne"), icon: "reset" as const, run: () => resetOne(def.id) }] : []),
      ...(hasBinding ? [{ label: t("keys.disable"), icon: "x" as const, run: () => clearAction(def.id) }] : []),
    ];
    api.overlays.menu(anchor, items, { align: "end" });
  };

  const emptyMessage = needle
    ? t("keys.empty.search", { q: query.trim() })
    : filter === "modified"
      ? t("keys.empty.modified")
      : filter === "scoped"
        ? t("keys.empty.scoped")
        : t("keys.empty.conflicts");

  const activePresetDef = SHORTCUT_PRESETS.find((p) => p.id === activePreset);
  const behaviorSummary = [
    activePresetDef ? t(activePresetDef.label) : t("set.typo.presetCustom"),
    shortcuts.terminalPolicy === "app" ? t("keys.terminal.app") : t("keys.terminal.term"),
  ].join(" · ");

  return (
    <>
      <PageHead
        title={t("set.keys")}
        lead={t("set.keys.lead")}
        actions={
          <button type="button" className="btn sm" onClick={() => api.openCheatsheet()}>
            <Icon name="keyboard" cls="xs" />
            <span>{t("keys.cheatsheet")}</span>
            <Kbd k={effectiveChords("shortcuts-cheatsheet", shortcuts)[0] ?? "⌘/"} size="sm" />
          </button>
        }
      />

      {api.platform.kind === "web" ? (
        <div className="set-note kb-web-note">
          <Icon name="info" cls="sm" />
          <span className="kb-web-note-copy">{t("set.keys.webNote")}</span>
          {activePreset !== "web-safe" ? (
            <button type="button" className="btn xs primary" onClick={() => selectPreset("web-safe")}>
              {t("keys.webSafeCta")}
            </button>
          ) : null}
        </div>
      ) : null}
      {env.input.keyboardMode === "virtual" || env.input.primaryPointer === "coarse" ? (
        <div className="set-note kb-touch-note">
          <Icon name="keyboard" cls="sm" />
          <span>{t("ob.gestures.tablet.keyboardDesc")}</span>
        </div>
      ) : null}

      <Disclosure
        variant="section"
        className="set-disc-standalone"
        summary={t("keys.behavior.section")}
        trailing={<span className="tag">{behaviorSummary}</span>}
      >
        <Row
          setting="keys.preset.title"
          title={t("keys.preset.title")}
          sub={activePresetDef ? t(activePresetDef.description) : undefined}
        >
          <Seg<ShortcutPresetId | "custom">
            label={t("keys.preset.title")}
            value={activePreset}
            options={SHORTCUT_PRESETS.filter(
              (preset) => preset.id !== "web-safe" || api.platform.kind === "web" || activePreset === "web-safe",
            ).map((preset) => [preset.id, t(preset.label)] as const)}
            onChange={(id) => {
              if (id !== "custom") selectPreset(id);
            }}
          />
        </Row>
        <Row
          setting="keys.terminal.title"
          title={t("keys.terminal.title")}
          sub={shortcuts.terminalPolicy === "app" ? t("keys.terminal.appSub") : t("keys.terminal.termSub")}
        >
          <Seg<TerminalShortcutPolicy>
            label={t("keys.terminal.title")}
            value={shortcuts.terminalPolicy}
            options={[
              ["app", t("keys.terminal.app")],
              ["term", t("keys.terminal.term")],
            ]}
            onChange={(val) => setPolicy(val)}
          />
        </Row>
        {shortcuts.terminalPolicy === "term" ? (
          <div className="kb-allowlist" data-setting="keys.terminal.allowlist">
            <div className="kb-allowlist-head">
              <b>{t("keys.terminal.allowlist")}</b>
              <span className="set-sub">{t("keys.terminal.allowlistSub")}</span>
            </div>
            <div className="kb-allowlist-chips">
              {TERMINAL_ALLOWLIST_CANDIDATES.map((id) => {
                const def = SHORTCUT_BY_ID[id];
                const enabled = terminalAllowIds.has(id);
                const chord = effectiveChords(id, shortcuts)[0];
                if (def.executor && !chord && !enabled) return null;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`kb-allow-chip${enabled ? " is-on" : ""}`}
                    aria-pressed={enabled}
                    onClick={() => updateShortcuts((cur) => toggleTerminalAllowId(cur, id))}
                  >
                    {def.executor ? <ExecMark executor={def.executor} /> : null}
                    <span>{shortcutLabel(def, t)}</span>
                    {chord ? <Kbd k={chord} size="sm" /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </Disclosure>

      <div className="set-toolbar kb-toolbar">
        <div className="input-wrap kb-q">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            placeholder={recordingSearch ? t("keys.recordSearchActive") : t("keys.search")}
            aria-label={t("keys.searchAria")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("set.clearSearch")}
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
          <button
            type="button"
            className={`btn xs ghost kb-rec-search${recordingSearch ? " is-rec" : ""}`}
            aria-pressed={recordingSearch}
            aria-label={t("keys.recordSearchAria")}
            data-tip={t("keys.recordSearchAria")}
            onClick={() => {
              setCapturing(null);
              setRecordingSearch((v) => !v);
            }}
          >
            <Icon name="keyboard" cls="xs" />
            <span>{t("keys.recordSearch")}</span>
          </button>
        </div>
        <fieldset className="seg" aria-label={t("keys.filterAria")}>
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            {t("keys.filter.all")}
          </button>
          <button type="button" aria-pressed={filter === "modified"} onClick={() => setFilter("modified")}>
            {t("keys.filter.modified")}
            {modifiedCount > 0 ? <span className="kb-count">{modifiedCount}</span> : null}
          </button>
          <button type="button" aria-pressed={filter === "scoped"} onClick={() => setFilter("scoped")}>
            {t("keys.filter.scoped")}
            <span className="kb-count">{scopedCount}</span>
          </button>
          {conflictCount > 0 || filter === "conflicts" ? (
            <button type="button" aria-pressed={filter === "conflicts"} onClick={() => setFilter("conflicts")}>
              {t("keys.filter.conflicts")}
              {conflictCount > 0 ? <span className="kb-count att">{conflictCount}</span> : null}
            </button>
          ) : null}
        </fieldset>
        {modifiedCount > 0 ? (
          <button type="button" className="btn sm" onClick={confirmResetAll}>
            <Icon name="reset" cls="xs" />
            {t("keys.resetAll")}
          </button>
        ) : null}
      </div>

      <div className="kb-groups">
        {visibleGroups.length ? (
          visibleGroups.map((group) => (
            <SetSection key={group.id} title={group.title}>
              {group.rows.map((def) => {
                const label = shortcutLabel(def, t);
                const chords = effectiveChords(def.id, shortcuts);
                const mod = isShortcutModified(def.id, shortcuts);
                const cleared = isShortcutCleared(def.id, shortcuts);
                const conflictIds = conflicts.get(def.id);
                const conflictOther = conflictIds?.[0] ? shortcutLabel(SHORTCUT_BY_ID[conflictIds[0]], t) : null;
                const defaults = defaultChords(def.id, mac);
                const defaultText = defaults.length
                  ? defaults.map((c) => formatChordText(c, mac)).join(" / ")
                  : t("keys.status.unset");
                const isRec = (idx: number) => capturing?.id === def.id && capturing.index === idx;
                const activeConflict = conflict?.id === def.id ? conflict : null;
                const activeWarn = reservedWarn?.id === def.id ? reservedWarn : null;

                return (
                  <div
                    key={def.id}
                    className={`kb-row${conflictIds ? " conf" : ""}`}
                    data-setting={`keys.${def.id}`}
                    tabIndex={-1}
                  >
                    <div className="kb-name">
                      {def.executor ? <ExecMark executor={def.executor} /> : null}
                      <span className="kb-label-row">
                        <span className="kb-label">{label}</span>
                        {def.scope !== "global" && def.scope !== "tabs" ? (
                          <span className="kb-scope-pill" title={t("keys.scopeNote")}>
                            {t(`keys.scope.${def.scope}`)}
                          </span>
                        ) : null}
                      </span>
                      {conflictOther ? (
                        <span className="kb-note att">{t("keys.status.conflict", { other: conflictOther })}</span>
                      ) : cleared ? (
                        <span className="kb-note">{t("keys.status.cleared", { def: defaultText })}</span>
                      ) : mod ? (
                        <span className="kb-note">{t("keys.status.modified", { def: defaultText })}</span>
                      ) : def.note ? (
                        <span className="kb-note">{t(def.note)}</span>
                      ) : null}
                      {activeWarn ? (
                        <span className="kb-note att" role="status">
                          {t(activeWarn.kind === "web" ? "keys.reservedWeb" : "keys.reservedOs")}
                        </span>
                      ) : null}
                      {activeConflict ? (
                        <div className="set-error kb-conf" role="alert">
                          <Kbd k={activeConflict.chord} size="sm" />
                          <span>
                            {(() => {
                              const firstOwner = activeConflict.owners[0];
                              const ownerDef = firstOwner ? SHORTCUT_BY_ID[firstOwner] : undefined;
                              const label = ownerDef ? shortcutLabel(ownerDef, t) : "";
                              return t("keys.conflict.usedBy", {
                                other:
                                  activeConflict.owners.length > 1
                                    ? `${label} ${t("keys.conflict.more", { count: activeConflict.owners.length })}`
                                    : label,
                              });
                            })()}
                          </span>
                          {activeConflict.owners.length === 1 && chords.length > 0 ? (
                            <button type="button" className="link-btn" onClick={resolveConflictSwap}>
                              {t("keys.conflict.swap")}
                            </button>
                          ) : null}
                          <button type="button" className="link-btn" onClick={resolveConflictReplace}>
                            {t("keys.conflict.replace")}
                          </button>
                          <button type="button" className="link-btn" onClick={() => setConflict(null)}>
                            {t("common.cancel")}
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <div className="kb-keys">
                      {(() => {
                        const seenChords = new Map<string, number>();
                        return chords.map((chord, idx) => {
                          const occ = (seenChords.get(chord) ?? 0) + 1;
                          seenChords.set(chord, occ);
                          const chordKey = `${chord}#${occ}`;
                          return isRec(idx) ? (
                            <span key={`rec-${chordKey}`} className="kb-chord">
                              <span className="kb-cap rec" role="status">
                                {heldMods ? `${heldMods} …` : t("keys.recording")}
                              </span>
                            </span>
                          ) : (
                            <span key={chordKey} className="kb-chord">
                              <button
                                type="button"
                                className="kb-cap"
                                data-tip={t("keys.clickToEdit")}
                                aria-label={t("keys.editAria", { label, chord: formatChordText(chord, mac) })}
                                onClick={() => startCapture(def.id, idx)}
                              >
                                <Kbd k={chord} size="md" />
                              </button>
                            </span>
                          );
                        });
                      })()}
                      {isRec(-1) ? (
                        <span className="kb-chord">
                          <span className="kb-cap rec" role="status">
                            {heldMods ? `${heldMods} …` : t("keys.recording")}
                          </span>
                        </span>
                      ) : chords.length === 0 ? (
                        <button
                          type="button"
                          className="kb-empty"
                          aria-label={t("keys.setAria", { label })}
                          onClick={() => startCapture(def.id, -1)}
                        >
                          {t("keys.set")}
                        </button>
                      ) : null}
                    </div>

                    <div className="kb-act">
                      {mod ? (
                        <button
                          type="button"
                          className="ibtn sm kb-reset"
                          data-tip={t("keys.resetOne")}
                          aria-label={t("keys.resetOneAria", { label })}
                          onClick={() => resetOne(def.id)}
                        >
                          <Icon name="reset" cls="xs" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ibtn sm kb-more"
                        aria-label={t("common.more")}
                        aria-haspopup="menu"
                        onClick={(e) => openRowMenu(e.currentTarget, def)}
                      >
                        <Icon name="more" cls="sm" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </SetSection>
          ))
        ) : (
          <div className="set-section">
            <div className="set-group">
              <div className="set-empty-card">
                <p>{emptyMessage}</p>
                <div className="acts">
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setQuery("");
                      setFilter("all");
                    }}
                  >
                    {t("keys.showAll")}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {capturing
        ? createPortal(
            <div className="kb-capture-bar" role="status" aria-live="polite">
              <span className="kb-rec-dot" aria-hidden="true" />
              <span className="kb-rec-t">
                {captureFeedback ??
                  (heldMods
                    ? `${shortcutLabel(SHORTCUT_BY_ID[capturing.id], t)} · ${heldMods} …`
                    : `${shortcutLabel(SHORTCUT_BY_ID[capturing.id], t)} · ${t("keys.recording")}`)}
              </span>
              <span className="kb-rec-hint dim">{t("keys.captureHint")}</span>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
