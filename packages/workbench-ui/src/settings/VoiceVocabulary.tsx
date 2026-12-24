import {
  DEFAULT_VOICE_TERMS,
  LEGACY_VOICE_TERM_MAX_CHARS,
  LEGACY_VOICE_TERMS_MAX,
  VOICE_TERM_MAX_ALIASES,
  VOICE_TERM_MAX_CHARS,
  VOICE_TERMS_MAX,
  VoiceTerm,
  type VoiceTerm as VoiceTermType,
} from "@ramulus/core";
import { formatList } from "@ramulus/i18n/runtime";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { clipTableBody } from "../ui/table-scroll.ts";

const TERM_PATTERN = /^[\p{L}\p{N}._+# /-]+$/u;
const ALIAS_PATTERN = /^[\p{L}\p{N}\p{M}._+# /-]+$/u;

type DraftRow = {
  id: number;
  term: string;
  aliases: string;
  pronunciation: string;
};

type RowErrorKey =
  | "voice.termsLegacy"
  | "voice.termErrorEmpty"
  | "voice.termErrorDuplicate"
  | "voice.termErrorLong"
  | "voice.termErrorChars"
  | "voice.termErrorAliases"
  | "voice.termErrorAliasLong"
  | "voice.termErrorAliasChars"
  | "voice.termErrorPronunciationLong"
  | "voice.termErrorPronunciationChars";

function toDraftRow(item: VoiceTermType, id: number): DraftRow {
  return {
    id,
    term: item.term,
    aliases: item.aliases?.join(", ") ?? "",
    pronunciation: item.pronunciation ?? "",
  };
}

function draftRowsFor(terms: readonly VoiceTermType[]): DraftRow[] {
  return terms.map(toDraftRow);
}

function splitAliases(raw: string): string[] {
  return raw
    .split(/[,\uFF0C\u3001]/u)
    .map((value) => value.trim())
    .filter(Boolean);
}

const defaults = JSON.stringify(DEFAULT_VOICE_TERMS);
function validateRows(rows: readonly DraftRow[], extended: boolean) {
  const seen = new Set<string>();
  const errors = new Map<number, RowErrorKey[]>();
  const normalized: VoiceTermType[] = [];
  rows.forEach((row, index) => {
    const rowErrors: RowErrorKey[] = [];
    const term = row.term.trim();
    const aliases = splitAliases(row.aliases);
    const pronunciation = row.pronunciation.trim();
    if (!term) rowErrors.push("voice.termErrorEmpty");
    else if (term.length > (extended ? VOICE_TERM_MAX_CHARS : LEGACY_VOICE_TERM_MAX_CHARS))
      rowErrors.push(extended ? "voice.termErrorLong" : "voice.termsLegacy");
    else if (!TERM_PATTERN.test(term)) rowErrors.push("voice.termErrorChars");
    const folded = term.toLowerCase();
    if (term && seen.has(folded)) rowErrors.push("voice.termErrorDuplicate");
    if (term) seen.add(folded);
    if (aliases.length > VOICE_TERM_MAX_ALIASES) rowErrors.push("voice.termErrorAliases");
    for (const alias of aliases) {
      if (alias.length > VOICE_TERM_MAX_CHARS) rowErrors.push("voice.termErrorAliasLong");
      else if (!ALIAS_PATTERN.test(alias)) rowErrors.push("voice.termErrorAliasChars");
    }
    if (pronunciation.length > VOICE_TERM_MAX_CHARS) rowErrors.push("voice.termErrorPronunciationLong");
    else if (pronunciation && !ALIAS_PATTERN.test(pronunciation)) rowErrors.push("voice.termErrorPronunciationChars");
    const parsed = VoiceTerm.safeParse({
      term,
      ...(aliases.length ? { aliases } : {}),
      ...(pronunciation ? { pronunciation } : {}),
    });
    if (rowErrors.length === 0 && parsed.success) normalized.push(parsed.data);
    if (rowErrors.length) errors.set(index, rowErrors);
  });
  return { errors, normalized, listError: rows.length > (extended ? VOICE_TERMS_MAX : LEGACY_VOICE_TERMS_MAX) };
}

const noErrors: RowErrorKey[] = [];
const TermRow = memo(function TermRow({
  row,
  index,
  extended,
  disabled,
  rowErrors,
  updateRow,
  removeRow,
}: {
  row: DraftRow;
  index: number;
  extended: boolean;
  disabled: boolean;
  rowErrors: RowErrorKey[];
  updateRow: (index: number, field: keyof DraftRow, value: string) => void;
  removeRow: (index: number) => void;
}) {
  const t = useT();
  const hasError = (...keys: RowErrorKey[]) => keys.some((key) => rowErrors.includes(key));
  return (
    <div className={`voice-term-editor-row${rowErrors.length ? " has-error" : ""}`} data-row-index={index}>
      <div className="voice-term-editor-fields">
        <label>
          <span>{t("voice.termColumn")}</span>
          <input
            className="input"
            maxLength={extended ? undefined : LEGACY_VOICE_TERM_MAX_CHARS}
            aria-label={`${t("voice.termColumn")} ${index + 1}`}
            aria-invalid={hasError(
              "voice.termErrorEmpty",
              "voice.termErrorDuplicate",
              "voice.termErrorLong",
              "voice.termErrorChars",
            )}
            disabled={disabled}
            value={row.term}
            placeholder={t("voice.termPlaceholder")}
            onChange={(event) => updateRow(index, "term", event.currentTarget.value)}
          />
        </label>
        <label>
          <span>{t("voice.aliasColumn")}</span>
          <input
            className="input"
            aria-label={`${t("voice.aliasColumn")} ${index + 1}`}
            aria-invalid={hasError("voice.termErrorAliases", "voice.termErrorAliasLong", "voice.termErrorAliasChars")}
            disabled={disabled || !extended}
            value={row.aliases}
            placeholder={t("voice.aliasPlaceholder")}
            onChange={(event) => updateRow(index, "aliases", event.currentTarget.value)}
          />
        </label>
        <label>
          <span>{t("voice.pronunciationColumn")}</span>
          <input
            className="input"
            aria-label={`${t("voice.pronunciationColumn")} ${index + 1}`}
            aria-invalid={hasError("voice.termErrorPronunciationLong", "voice.termErrorPronunciationChars")}
            disabled={disabled}
            value={row.pronunciation}
            placeholder={t("voice.pronunciationPlaceholder")}
            onChange={(event) => updateRow(index, "pronunciation", event.currentTarget.value)}
          />
        </label>
      </div>
      <button
        type="button"
        className="voice-term-remove"
        aria-label={`${t("voice.removeTerm")} ${index + 1}`}
        disabled={disabled}
        onClick={() => removeRow(index)}
      >
        <Icon name="x" cls="sm" />
      </button>
      {rowErrors.length ? (
        <div className="voice-term-row-errors" role="alert">
          {[...new Set(rowErrors)].map((error) => (
            <span key={error}>{t(error)}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
});

export function VoiceVocabulary({
  terms,
  extended,
  disabled,
  saved,
  save,
  browserOnly,
}: {
  terms: VoiceTermType[];
  extended: boolean;
  disabled: boolean;
  saved: boolean;
  save: (terms: VoiceTermType[]) => Promise<boolean>;
  browserOnly: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const [draft, setDraft] = useState<DraftRow[] | null>(null);
  const section = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLFieldSetElement>(null);
  const focusNew = useRef(false);
  const rows = useMemo(() => draft ?? [], [draft]);
  const validation = useMemo(() => validateRows(rows, extended), [rows, extended]);
  const original = useMemo(() => JSON.stringify(terms), [terms]);
  const current = JSON.stringify(validation.normalized);
  const dirty = current !== original;
  const hasErrors = validation.listError || validation.normalized.length !== rows.length;
  const updateRow = useCallback((index: number, field: keyof DraftRow, value: string) => {
    setDraft((items) => items?.map((row, i) => (i === index ? { ...row, [field]: value } : row)) ?? null);
  }, []);
  const removeRow = useCallback((index: number) => {
    setDraft((items) => items?.filter((_, i) => i !== index) ?? null);
  }, []);
  const addRow = () => {
    focusNew.current = true;
    setDraft([...rows, toDraftRow({ term: "" }, (rows.at(-1)?.id ?? -1) + 1)]);
  };
  useLayoutEffect(() => {
    if (!focusNew.current) return;
    focusNew.current = false;
    const added = editor.current?.querySelector<HTMLElement>(`[data-row-index="${rows.length - 1}"]`);
    added?.querySelector("input")?.focus({ preventScroll: true });
    added?.scrollIntoView({ block: "nearest" });
  }, [rows.length]);
  const saveDraft = async () => {
    if (hasErrors || !dirty || !(await save(validation.normalized))) return;
    setDraft((latest) => (latest === draft ? null : latest));
    // The shorter table can otherwise land above the phone viewport after the editor closes.
    requestAnimationFrame(() => {
      const root = section.current;
      if (root?.querySelector("details[open]") && !editor.current) root.scrollIntoView({ block: "nearest" });
    });
  };

  return (
    <div className="voice-disc-anchor" data-setting="voice.terms" ref={section}>
      <Disclosure
        variant="section"
        className="set-disc-in-group voice-vocab-disc"
        summary={
          <span className="voice-vocab-summary">
            <span className="voice-vocab-summary-title">{t("voice.terms")}</span>
            <span className="voice-vocab-summary-sub">{t("voice.termsSummarySub")}</span>
          </span>
        }
        trailing={
          saved ? (
            <span className="set-save" role="status">
              {t("set.saved")}
            </span>
          ) : (
            <span className="tag num">{terms.length}</span>
          )
        }
      >
        <div className="set-row voice-stack-row">
          {browserOnly ? (
            <p className="set-sub voice-vocab-browser-note" data-vocab-mode="browser">
              {t("voice.termsHintBrowser")}
            </p>
          ) : null}
          {!draft && terms.length > 0 ? (
            <>
              <div className="voice-term-table-wrap" onScroll={clipTableBody}>
                <table className="voice-term-table" aria-label={t("voice.terms")}>
                  <thead>
                    <tr>
                      <th scope="col">{t("voice.termColumn")}</th>
                      <th scope="col">{t("voice.aliasColumn")}</th>
                      <th scope="col">{t("voice.pronunciationColumn")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {terms.map((item) => (
                      <tr key={item.term}>
                        <td className="voice-term-name">{item.term}</td>
                        <td className="voice-term-aliases">
                          {item.aliases?.length ? (
                            formatList(item.aliases, locale)
                          ) : (
                            <span className="voice-term-empty">—</span>
                          )}
                        </td>
                        <td className="voice-term-reading">
                          {item.pronunciation || (
                            <span className="voice-term-empty" aria-hidden="true">
                              —
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="voice-model-acts">
                <button
                  type="button"
                  className="btn sm"
                  disabled={disabled}
                  onClick={() => setDraft(draftRowsFor(terms))}
                >
                  {t("voice.termsEdit")}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="set-sub">{t(extended ? "voice.termsSub" : "voice.termsLegacy")}</span>
              {validation.listError ? (
                <div className="set-note err" role="alert">
                  {t("voice.termsLimitError")}
                </div>
              ) : null}
              <fieldset ref={editor} className="voice-term-editor">
                <legend className="sr-only">{t("voice.terms")}</legend>
                {rows.map((row, index) => (
                  <TermRow
                    key={row.id}
                    row={row}
                    index={index}
                    extended={extended}
                    disabled={disabled}
                    rowErrors={validation.errors.get(index) ?? noErrors}
                    updateRow={updateRow}
                    removeRow={removeRow}
                  />
                ))}
              </fieldset>
              <div className="voice-model-acts voice-vocab-footer">
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={disabled || rows.length >= (extended ? VOICE_TERMS_MAX : LEGACY_VOICE_TERMS_MAX)}
                  onClick={addRow}
                >
                  <Icon name="plus" cls="sm" />
                  {t("voice.addTerm")}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={disabled || (!hasErrors && current === defaults)}
                  onClick={() => setDraft(draftRowsFor(DEFAULT_VOICE_TERMS))}
                >
                  {t("voice.defaults")}
                </button>
                {draft ? (
                  <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => setDraft(null)}>
                    {t("common.cancel")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={disabled || !dirty || hasErrors}
                  onClick={saveDraft}
                >
                  {t("common.save")}
                </button>
              </div>
            </>
          )}
        </div>
      </Disclosure>
    </div>
  );
}
