// Interactive Custom Theme Studio: OKLCH 3-seed palette builder, live embedded Workbench preview,
// WCAG contrast audit + auto-fix, collapsible 7-slot overrides, saved theme cards, and share-code codec.
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import {
  ACCENT_PICKER_CHIPS,
  auditCustomThemeContrast,
  autoFixCustomThemeVariant,
  BASE_TINT_CHIPS,
  CUSTOM_THEME_MAX_COUNT,
  CUSTOM_THEME_SLOT_KEYS,
  CUSTOM_THEME_STARTERS,
  type CustomThemePreset,
  type CustomThemeSlotKey,
  type CustomThemeStarterTemplate,
  type CustomThemeVariant,
  createCustomThemeFromPalette,
  createCustomThemeFromStarter,
  createCustomThemeId,
  decodeCustomThemeCode,
  deriveCustomThemeTokens,
  derivePairedVariant,
  encodeCustomThemeCode,
  normalizeHex,
  type Palette,
  type Prefs,
  useUi,
} from "../state/ui-store.ts";
import { transitionThemePrefs } from "../theme-transition.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { useColorInput } from "../ui/use-color-input.ts";
import { Seg } from "./controls.tsx";
import "../styles/custom-theme-studio.css";

interface CustomThemesSectionProps {
  dualPalette: boolean;
  activeEditingSlot: "light" | "dark";
  selectedBuiltInPalette: Palette;
}

function slotDerivedHex(tokens: ReturnType<typeof deriveCustomThemeTokens>, key: CustomThemeSlotKey): string {
  switch (key) {
    case "surface":
      return tokens.surface;
    case "sidebar":
      return tokens.sidebar;
    case "raised":
      return tokens.raised;
    case "text":
      return tokens.text;
    case "border":
      return tokens.border;
    case "accent":
      return tokens.button;
    case "userMessage":
      return tokens.surfaceUserMessage;
  }
}

function HexColorControl({
  id,
  label,
  value,
  onCommit,
}: {
  id: string;
  label: string;
  value: string;
  onCommit: (hex: string) => void;
}) {
  const t = useT();
  const picker = useColorInput(value, onCommit);
  const [draft, setDraft] = useState<string | null>(null);
  const finishHex = () => {
    const next = normalizeHex(draft);
    setDraft(null);
    if (next && next !== value) onCommit(next);
  };

  return (
    <div className="cts-color-field">
      <label className="cts-swatch-btn" style={{ backgroundColor: picker.value }} aria-label={label}>
        <input {...picker} aria-label={label} />
      </label>
      <input
        id={id}
        type="text"
        className="cts-hex-input"
        value={draft ?? picker.value}
        maxLength={7}
        spellCheck={false}
        autoComplete="off"
        aria-label={t("set.appearance.hexAria", { label })}
        onChange={(e) => {
          const raw = e.currentTarget.value;
          // A three-digit shorthand can still be the start of a six-digit color.
          const next = raw.length === 7 ? normalizeHex(raw) : null;
          setDraft(next ? null : raw);
          if (next && next !== value) onCommit(next);
        }}
        onBlur={finishHex}
        onKeyDown={(event) => {
          if (event.key === "Enter") finishHex();
        }}
      />
    </div>
  );
}

export function CustomThemesSection({
  dualPalette,
  activeEditingSlot,
  selectedBuiltInPalette,
}: CustomThemesSectionProps) {
  const api = useShell();
  const t = useT();
  const { appearance: resolvedAppearance } = useResolvedTheme();
  const prefs = useUi((s) => s.prefs);
  const radioName = useId();
  const baseInputId = useId();
  const accentInputId = useId();
  const cardPointer = useRef<{ id: string; x: number; y: number } | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [studioMode, setStudioMode] = useState<"light" | "dark">(() =>
    dualPalette ? activeEditingSlot : resolvedAppearance,
  );
  const [importOpen, setImportOpen] = useState(false);
  const [importDraft, setImportDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const previewAppearance: "light" | "dark" = dualPalette ? activeEditingSlot : resolvedAppearance;
  const activeCustomId = activeEditingSlot === "dark" && dualPalette ? prefs.darkCustomThemeId : prefs.customThemeId;
  const editingTheme = useMemo(
    () => (editingId ? (prefs.customThemes.find((ct) => ct.id === editingId) ?? null) : null),
    [editingId, prefs.customThemes],
  );

  useEffect(() => {
    if (editingId && !editingTheme) {
      setEditingId(null);
    }
  }, [editingId, editingTheme]);

  const parsedImport = useMemo(() => (importDraft.trim() ? decodeCustomThemeCode(importDraft) : null), [importDraft]);
  const importInvalid = importDraft.trim().length > 0 && !parsedImport;

  const setPrefs = (patch: Partial<Prefs>) => {
    api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...patch } }));
  };

  const activateCustomTheme = (id: string, origin?: { x: number; y: number } | HTMLElement | null) => {
    const patch = dualPalette && activeEditingSlot === "dark" ? { darkCustomThemeId: id } : { customThemeId: id };
    transitionThemePrefs(api.ui, patch, origin);
  };

  const upsertAndActivate = (nextPreset: CustomThemePreset, openEditor: boolean) => {
    const cur = api.ui.getState().prefs;
    if (cur.customThemes.length >= CUSTOM_THEME_MAX_COUNT) {
      api.overlays.toast(t("set.appearance.customLimitReached", { max: CUSTOM_THEME_MAX_COUNT }), { kind: "info" });
      return;
    }
    const nextList = [...cur.customThemes, nextPreset];
    const slotPatch =
      dualPalette && activeEditingSlot === "dark"
        ? { darkCustomThemeId: nextPreset.id }
        : { customThemeId: nextPreset.id };
    setPrefs({ customThemes: nextList, ...slotPatch });
    if (openEditor) {
      setStudioMode(previewAppearance);
      setEditingId(nextPreset.id);
    }
  };

  const handleCreateNew = () => {
    const index = prefs.customThemes.length + 1;
    const defaultName =
      index === 1 ? t("set.appearance.customNameDefault") : `${t("set.appearance.customNameDefault")} ${index}`;
    const created = createCustomThemeFromPalette(selectedBuiltInPalette, defaultName);
    upsertAndActivate(created, true);
  };

  const handleCreateFromStarter = (starter: CustomThemeStarterTemplate) => {
    const name = t(`set.appearance.customStarter.${starter.labelKey}`);
    const created = createCustomThemeFromStarter(starter, name);
    upsertAndActivate(created, true);
  };

  const handleDuplicate = (source: CustomThemePreset) => {
    const copy: CustomThemePreset = {
      ...source,
      id: createCustomThemeId(),
      name: `${source.name} 2`.slice(0, 40),
      light: { ...source.light, ...(source.light.overrides ? { overrides: { ...source.light.overrides } } : {}) },
      dark: { ...source.dark, ...(source.dark.overrides ? { overrides: { ...source.dark.overrides } } : {}) },
      updatedAt: Date.now(),
    };
    upsertAndActivate(copy, true);
  };

  const handleDelete = async (target: CustomThemePreset) => {
    const ok = await api.overlays.confirm({
      title: t("set.appearance.customDelete"),
      body: t("set.appearance.customDeleteConfirm", { name: target.name }),
      ok: t("set.appearance.customDelete"),
      danger: true,
    });
    if (!ok) return;
    const cur = api.ui.getState().prefs;
    const nextThemes = cur.customThemes.filter((ct) => ct.id !== target.id);
    setPrefs({
      customThemes: nextThemes,
      customThemeId: cur.customThemeId === target.id ? null : cur.customThemeId,
      darkCustomThemeId: cur.darkCustomThemeId === target.id ? null : cur.darkCustomThemeId,
    });
    if (editingId === target.id) setEditingId(null);
  };

  const handleImportSubmit = () => {
    if (!parsedImport) return;
    upsertAndActivate(parsedImport, false);
    setImportDraft("");
    setImportOpen(false);
    api.overlays.toast(t("set.appearance.customImportDone", { name: parsedImport.name }), { kind: "ok" });
  };

  const updateEditingTheme = (updater: (theme: CustomThemePreset) => CustomThemePreset) => {
    if (!editingTheme) return;
    const cur = api.ui.getState().prefs;
    const nextThemes = cur.customThemes.map((ct) =>
      ct.id === editingTheme.id ? { ...updater(ct), updatedAt: Date.now() } : ct,
    );
    setPrefs({ customThemes: nextThemes });
  };

  const updateEditingVariant = (patch: Partial<CustomThemeVariant>) => {
    updateEditingTheme((ct) => ({
      ...ct,
      [studioMode]: {
        ...ct[studioMode],
        ...patch,
      },
    }));
  };

  const setSlotOverride = (slot: CustomThemeSlotKey, hex: string | null) => {
    updateEditingTheme((ct) => {
      const curVar = ct[studioMode];
      const nextOverrides = { ...(curVar.overrides ?? {}) };
      if (hex) {
        nextOverrides[slot] = hex;
      } else {
        delete nextOverrides[slot];
      }
      const hasAny = Object.keys(nextOverrides).length > 0;
      return {
        ...ct,
        [studioMode]: {
          base: curVar.base,
          accent: curVar.accent,
          contrast: curVar.contrast,
          ...(hasAny ? { overrides: nextOverrides } : {}),
        },
      };
    });
  };

  const handleSyncPair = () => {
    if (!editingTheme) return;
    const targetMode: "light" | "dark" = studioMode === "dark" ? "light" : "dark";
    const derived = derivePairedVariant(editingTheme[studioMode], targetMode);
    updateEditingTheme((ct) => ({ ...ct, [targetMode]: derived }));
    api.overlays.toast(
      t("set.appearance.customSyncPairDone", {
        target: t(targetMode === "dark" ? "set.appearance.customVariantDark" : "set.appearance.customVariantLight"),
      }),
      { kind: "ok" },
    );
  };

  const handleCopyCode = async (preset: CustomThemePreset) => {
    const code = encodeCustomThemeCode(preset);
    await copyClientText(code, api.platform);
    setCopiedId(preset.id);
    api.overlays.toast(t("set.appearance.customCodeCopied"), { kind: "ok" });
    setTimeout(() => {
      setCopiedId((cur) => (cur === preset.id ? null : cur));
    }, 1800);
  };

  const editingVariant = editingTheme ? editingTheme[studioMode] : null;
  const editingTokens = useMemo(
    () => (editingVariant ? deriveCustomThemeTokens(editingVariant, studioMode) : null),
    [editingVariant, studioMode],
  );
  const contrastAudit = useMemo(
    () => (editingTokens ? auditCustomThemeContrast(editingTokens) : null),
    [editingTokens],
  );

  const previewStyle = useMemo<CSSProperties | undefined>(() => {
    if (!editingTokens) return undefined;
    return {
      "--pv-surface": editingTokens.surface,
      "--pv-sidebar": editingTokens.sidebar,
      "--pv-raised": editingTokens.raised,
      "--pv-inset": editingTokens.inset,
      "--pv-border": editingTokens.border,
      "--pv-text": editingTokens.text,
      "--pv-secondary": editingTokens.secondary,
      "--pv-selection": editingTokens.selection,
      "--pv-accent": editingTokens.brandAccent,
      "--pv-link": editingTokens.link,
      "--pv-button": editingTokens.button,
      "--pv-button-text": editingTokens.buttonText,
      "--pv-user": editingTokens.surfaceUserMessage,
    } as CSSProperties;
  }, [editingTokens]);

  const oppositeModeLabel = t(
    studioMode === "dark" ? "set.appearance.customVariantLight" : "set.appearance.customVariantDark",
  );
  const overrideCount = editingVariant?.overrides ? Object.keys(editingVariant.overrides).length : 0;

  return (
    <div className="cts-wrap" data-setting="set.appearance.customThemes">
      <div className="cts-head">
        <div className="cts-head-copy">
          <b>{t("set.appearance.customThemes")}</b>
          <small>{t("set.appearance.customThemesSub")}</small>
        </div>
        <div className="cts-head-actions">
          <button
            type="button"
            className="btn xs ghost"
            aria-expanded={importOpen}
            onClick={() => setImportOpen((v) => !v)}
          >
            <Icon name="importData" cls="xs" />
            <span>{t("set.appearance.customImport")}</span>
          </button>
          <button
            type="button"
            className="btn xs"
            disabled={prefs.customThemes.length >= CUSTOM_THEME_MAX_COUNT}
            onClick={handleCreateNew}
          >
            <Icon name="plus" cls="xs" />
            <span>{t("set.appearance.customNew")}</span>
          </button>
        </div>
      </div>

      {importOpen ? (
        <div className="cts-import-box">
          <div className="cts-import-row">
            <input
              type="text"
              className="input"
              aria-label={t("set.appearance.customImportTitle")}
              placeholder={t("set.appearance.customImportPlaceholder")}
              value={importDraft}
              onChange={(e) => setImportDraft(e.currentTarget.value)}
            />
            <button type="button" className="btn sm primary" disabled={!parsedImport} onClick={handleImportSubmit}>
              <Icon name="check" cls="xs" />
              <span>{t("set.appearance.customImportBtn")}</span>
            </button>
          </div>
          {importInvalid ? <div className="cts-import-err">{t("set.appearance.customImportInvalid")}</div> : null}
          {parsedImport ? (
            <div className="cts-import-preview">
              <div className="cts-import-preview-meta">
                <span className="cts-import-swatches" aria-hidden="true">
                  <i style={{ backgroundColor: parsedImport.light.base }} />
                  <i style={{ backgroundColor: parsedImport.light.accent }} />
                  <i style={{ backgroundColor: parsedImport.dark.base }} />
                  <i style={{ backgroundColor: parsedImport.dark.accent }} />
                </span>
                <b>{parsedImport.name}</b>
              </div>
              <span className="cts-pill is-ok">OKLCH</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {prefs.customThemes.length === 0 ? (
        <div className="cts-empty-starters">
          <span className="cts-starter-label">{t("set.appearance.customStarters")}</span>
          {CUSTOM_THEME_STARTERS.map((starter) => {
            const v = previewAppearance === "dark" ? starter.dark : starter.light;
            return (
              <button
                key={starter.id}
                type="button"
                className="cts-starter-pill"
                onClick={() => handleCreateFromStarter(starter)}
              >
                <span
                  className="cts-starter-dot"
                  aria-hidden="true"
                  style={{ background: `linear-gradient(135deg, ${v.base} 0 46%, ${v.accent} 46% 100%)` }}
                />
                <span>{t(`set.appearance.customStarter.${starter.labelKey}`)}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="theme-cards" role="radiogroup" aria-label={t("set.appearance.customThemes")}>
          {prefs.customThemes.map((ct) => {
            const derived = deriveCustomThemeTokens(
              previewAppearance === "dark" ? ct.dark : ct.light,
              previewAppearance,
            );
            const isSelected = activeCustomId === ct.id;
            const isEditing = editingId === ct.id;
            const swatchStyle = {
              "--tp-sb": derived.sidebar,
              "--tp-bg": derived.surface,
              "--tp-card": derived.raised,
              "--tp-ac": derived.button,
              "--tp-fg": derived.text,
            } as CSSProperties;
            return (
              <div
                key={ct.id}
                className={`theme-card cts-card${isEditing ? " is-editing" : ""}`}
                onPointerDown={(e) => {
                  cardPointer.current = { id: ct.id, x: e.clientX, y: e.clientY };
                }}
              >
                <label style={{ display: "contents", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name={radioName}
                    checked={isSelected}
                    onChange={(e) => {
                      const pt = cardPointer.current?.id === ct.id ? cardPointer.current : null;
                      cardPointer.current = null;
                      activateCustomTheme(ct.id, pt ? { x: pt.x, y: pt.y } : e.currentTarget.closest(".theme-card"));
                    }}
                  />
                  <span className="theme-prev" style={swatchStyle} aria-hidden="true">
                    <span className="tp-sb" />
                    <span className="tp-main">
                      <em />
                      <u />
                      <u />
                    </span>
                  </span>
                  <span className="theme-card-foot">
                    <b>{ct.name}</b>
                    <span className="theme-check" aria-hidden="true">
                      <Icon name="check" cls="xs" />
                    </span>
                  </span>
                </label>
                <div className="cts-card-actions">
                  <button
                    type="button"
                    className="cts-card-act"
                    aria-label={`${t("set.appearance.customEdit")} · ${ct.name}`}
                    data-tip={t("set.appearance.customEdit")}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!isSelected) activateCustomTheme(ct.id, e.currentTarget);
                      setStudioMode(previewAppearance);
                      setEditingId((cur) => (cur === ct.id ? null : ct.id));
                    }}
                  >
                    <Icon name="edit" cls="xs" />
                  </button>
                  <button
                    type="button"
                    className="cts-card-act"
                    aria-label={`${t("set.appearance.customDuplicate")} · ${ct.name}`}
                    data-tip={t("set.appearance.customDuplicate")}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDuplicate(ct);
                    }}
                  >
                    <Icon name="copy" cls="xs" />
                  </button>
                  <button
                    type="button"
                    className="cts-card-act is-danger"
                    aria-label={`${t("set.appearance.customDelete")} · ${ct.name}`}
                    data-tip={t("set.appearance.customDelete")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDelete(ct);
                    }}
                  >
                    <Icon name="trash" cls="xs" />
                  </button>
                </div>
              </div>
            );
          })}
          {prefs.customThemes.length < CUSTOM_THEME_MAX_COUNT ? (
            <button type="button" className="theme-card cts-card-new" onClick={handleCreateNew}>
              <Icon name="plus" cls="sm" />
              <span>{t("set.appearance.customNew")}</span>
            </button>
          ) : null}
        </div>
      )}

      {editingTheme && editingVariant && editingTokens && contrastAudit ? (
        <section className="cts-editor" aria-label={t("set.appearance.customThemes")}>
          <div className="cts-editor-bar">
            <input
              type="text"
              className="cts-name-input"
              aria-label={t("set.appearance.customName")}
              value={editingTheme.name}
              maxLength={40}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                updateEditingTheme((ct) => ({ ...ct, name: raw.slice(0, 40) || ct.name }));
              }}
            />
            <Seg<"light" | "dark">
              label={t("appearance.mode")}
              value={studioMode}
              options={[
                ["light", t("set.appearance.customVariantLight")],
                ["dark", t("set.appearance.customVariantDark")],
              ]}
              onChange={(m) => setStudioMode(m)}
            />
            <div className="cts-editor-tools">
              <button type="button" className="btn xs ghost" onClick={handleSyncPair}>
                <Icon name="spark" cls="xs" />
                <span>{t("set.appearance.customSyncPair", { target: oppositeModeLabel })}</span>
              </button>
              <button type="button" className="btn xs ghost" onClick={() => void handleCopyCode(editingTheme)}>
                <Icon name={copiedId === editingTheme.id ? "check" : "copy"} cls="xs" />
                <span>{t("set.appearance.customCopyCode")}</span>
              </button>
              <button type="button" className="btn xs primary" onClick={() => setEditingId(null)}>
                <Icon name="check" cls="xs" />
                <span>{t("set.appearance.customDone")}</span>
              </button>
            </div>
          </div>

          <div className="cts-preview-shell">
            <div className="cts-preview" style={previewStyle} aria-hidden="true">
              <div className="cts-pv-sb">
                <div className="cts-pv-dots">
                  <i />
                  <i />
                  <i />
                </div>
                <div className="cts-pv-nav is-active">
                  <i />
                  <span>Ramulus</span>
                </div>
                <div className="cts-pv-nav">
                  <i />
                  <span>{t("rail.spec")}</span>
                </div>
              </div>
              <div className="cts-pv-stage">
                <div className="cts-pv-head">
                  <span className="cts-pv-badge">{t("set.appearance.customPreviewBadge")}</span>
                  <span className="cts-pv-btn">{t("set.appearance.customPreviewAction")}</span>
                </div>
                <div className="cts-pv-user">{t("set.appearance.customPreviewUser")}</div>
                <div className="cts-pv-reply">
                  <span>{t("set.appearance.customPreviewReply")}</span>
                  <div className="cts-pv-reply-foot">
                    <span className="cts-pv-code">oklch()</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="cts-audit">
              <div className="cts-audit-pills">
                <span className={`cts-pill ${contrastAudit.issues.includes("text") ? "is-warn" : "is-ok"}`}>
                  {t("set.appearance.customContrastText", { ratio: contrastAudit.textOnSurface })}
                </span>
                <span className={`cts-pill ${contrastAudit.issues.includes("button") ? "is-warn" : "is-ok"}`}>
                  {t("set.appearance.customContrastButton", { ratio: contrastAudit.buttonTextOnButton })}
                </span>
                <span className={`cts-pill ${contrastAudit.grade === "warn" ? "is-warn" : "is-ok"}`}>
                  {contrastAudit.grade === "warn"
                    ? t("set.appearance.customContrastWarn")
                    : `WCAG ${contrastAudit.grade}`}
                </span>
              </div>
              {contrastAudit.issues.length > 0 ? (
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => {
                    const fixed = autoFixCustomThemeVariant(editingVariant, studioMode);
                    updateEditingTheme((ct) => ({ ...ct, [studioMode]: fixed }));
                  }}
                >
                  <Icon name="spark" cls="xs" />
                  <span>{t("set.appearance.customContrastFix")}</span>
                </button>
              ) : null}
            </div>
          </div>

          <div className="cts-empty-starters">
            <span className="cts-starter-label">{t("set.appearance.customStarters")}</span>
            {CUSTOM_THEME_STARTERS.map((starter) => {
              const v = studioMode === "dark" ? starter.dark : starter.light;
              return (
                <button
                  key={starter.id}
                  type="button"
                  className="cts-starter-pill"
                  onClick={() =>
                    updateEditingTheme((ct) => ({
                      ...ct,
                      light: { ...starter.light },
                      dark: { ...starter.dark },
                    }))
                  }
                >
                  <span
                    className="cts-starter-dot"
                    aria-hidden="true"
                    style={{ background: `linear-gradient(135deg, ${v.base} 0 46%, ${v.accent} 46% 100%)` }}
                  />
                  <span>{t(`set.appearance.customStarter.${starter.labelKey}`)}</span>
                </button>
              );
            })}
          </div>

          <div className="cts-seeds" key={`${editingTheme.id}-${studioMode}`}>
            <div className="cts-seed-card">
              <div className="cts-seed-top">
                <label htmlFor={baseInputId}>{t("set.appearance.customBase")}</label>
                <span className="cts-seed-val">{editingVariant.base}</span>
              </div>
              <HexColorControl
                id={baseInputId}
                label={t("set.appearance.customBase")}
                value={editingVariant.base}
                onCommit={(hex) => updateEditingVariant({ base: hex })}
              />
              <div className="cts-chip-row">
                {BASE_TINT_CHIPS[studioMode].map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className={`cts-chip${editingVariant.base === chip ? " is-active" : ""}`}
                    style={{ backgroundColor: chip }}
                    aria-label={`${t("set.appearance.customBase")} ${chip}`}
                    aria-pressed={editingVariant.base === chip}
                    onClick={() => updateEditingVariant({ base: chip })}
                  />
                ))}
              </div>
            </div>

            <div className="cts-seed-card">
              <div className="cts-seed-top">
                <label htmlFor={accentInputId}>{t("set.appearance.customAccent")}</label>
                <span className="cts-seed-val">{editingVariant.accent}</span>
              </div>
              <HexColorControl
                id={accentInputId}
                label={t("set.appearance.customAccent")}
                value={editingVariant.accent}
                onCommit={(hex) => updateEditingVariant({ accent: hex })}
              />
              <div className="cts-chip-row">
                {ACCENT_PICKER_CHIPS[studioMode].map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className={`cts-chip${editingVariant.accent === chip ? " is-active" : ""}`}
                    style={{ backgroundColor: chip }}
                    aria-label={`${t("set.appearance.customAccent")} ${chip}`}
                    aria-pressed={editingVariant.accent === chip}
                    onClick={() => updateEditingVariant({ accent: chip })}
                  />
                ))}
              </div>
            </div>

            <div className="cts-seed-card is-wide">
              <div className="cts-seed-top">
                <span>{t("set.appearance.customContrast")}</span>
              </div>
              <div className="cts-contrast-row">
                <RangeSlider
                  deferWhileDragging
                  label={t("set.appearance.customContrast")}
                  value={editingVariant.contrast}
                  min={0}
                  max={100}
                  step={1}
                  defaultValue={50}
                  unit="%"
                  onChange={(next) => updateEditingVariant({ contrast: next })}
                />
                <div className="cts-contrast-ticks">
                  <span>{t("set.appearance.customContrastSoft")}</span>
                  <span>{t("set.appearance.customContrastBalanced")}</span>
                  <span>{t("set.appearance.customContrastCrisp")}</span>
                </div>
              </div>
            </div>
          </div>

          <Disclosure
            variant="section"
            className="cts-advanced"
            summary={
              overrideCount > 0
                ? `${t("set.appearance.customAdvanced")} (${overrideCount})`
                : t("set.appearance.customAdvanced")
            }
          >
            <div className="cts-slots-grid" key={`${editingTheme.id}-${studioMode}`}>
              {CUSTOM_THEME_SLOT_KEYS.map((slot) => {
                const overriddenHex = editingVariant.overrides?.[slot] ?? null;
                const effectiveHex = overriddenHex ?? slotDerivedHex(editingTokens, slot);
                const slotLabel = t(`set.appearance.customSlot.${slot}`);
                return (
                  <div key={slot} className={`cts-slot${overriddenHex ? " is-tuned" : ""}`}>
                    <div className="cts-slot-head">
                      <span>{slotLabel}</span>
                      <span className="cts-slot-meta">
                        <span className="cts-slot-tag">
                          {overriddenHex ? t("set.appearance.customSlotTuned") : t("set.appearance.customSlotAuto")}
                        </span>
                        {overriddenHex ? (
                          <button
                            type="button"
                            className="cts-card-act"
                            aria-label={`${t("set.appearance.customSlotReset")} · ${slotLabel}`}
                            data-tip={t("set.appearance.customSlotReset")}
                            onClick={() => setSlotOverride(slot, null)}
                          >
                            <Icon name="undo" cls="xs" />
                          </button>
                        ) : null}
                      </span>
                    </div>
                    <HexColorControl
                      id={`${baseInputId}-slot-${slot}`}
                      label={slotLabel}
                      value={effectiveHex}
                      onCommit={(hex) => setSlotOverride(slot, hex)}
                    />
                  </div>
                );
              })}
            </div>
            {overrideCount > 0 ? (
              <div className="cts-advanced-foot">
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() =>
                    updateEditingTheme((ct) => ({
                      ...ct,
                      [studioMode]: {
                        base: ct[studioMode].base,
                        accent: ct[studioMode].accent,
                        contrast: ct[studioMode].contrast,
                      },
                    }))
                  }
                >
                  <Icon name="reset" cls="xs" />
                  <span>{t("set.appearance.customAdvancedReset")}</span>
                </button>
              </div>
            ) : null}
          </Disclosure>
        </section>
      ) : null}
    </div>
  );
}
