import {
  DEFAULT_VOICE_TERMS,
  VOICE_TERM_MAX_ALIASES,
  VOICE_TERM_MAX_CHARS,
  VOICE_TERMS_MAX,
  VoiceTerm,
  VoiceTerms,
  type VoiceTerm as VoiceTermType,
} from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { clipTableBody } from "../ui/table-scroll.ts";

const TERM_PATTERN = /^[\p{L}\p{N}._+# /-]+$/u;
const ALIAS_PATTERN = /^[\p{L}\p{N}\p{M}._+# /-]+$/u;

type DraftRow = {
  id: string;
  term: string;
  aliases: string;
  pronunciation: string;
};

let draftRowSequence = 0;

type RowErrorKey =
  | "voice.termErrorEmpty"
  | "voice.termErrorDuplicate"
  | "voice.termErrorLong"
  | "voice.termErrorChars"
  | "voice.termErrorAliases"
  | "voice.termErrorAliasLong"
  | "voice.termErrorAliasChars"
  | "voice.termErrorPronunciationLong"
  | "voice.termErrorPronunciationChars";

function toDraftRow(item: VoiceTermType): DraftRow {
  return {
    id: `voice-term-${++draftRowSequence}`,
    term: item.term,
    aliases: item.aliases?.join(", ") ?? "",
    pronunciation: item.pronunciation ?? "",
  };
}

const emptyDraftRow = (): DraftRow => ({
  id: `voice-term-${++draftRowSequence}`,
  term: "",
  aliases: "",
  pronunciation: "",
});

function draftRowsFor(terms: readonly VoiceTermType[]): DraftRow[] {
  return terms.map(toDraftRow);
}

function splitAliases(raw: string): string[] {
  return raw
    .split(/[,\uFF0C\u3001]/u)
    .map((value) => value.trim())
    .filter(Boolean);
}

function draftValues(rows: readonly DraftRow[]) {
  return rows.map(({ id: _id, ...row }) => row);
}

function validateRows(rows: readonly DraftRow[]) {
  const seen = new Set<string>();
  const errors: Array<RowErrorKey[]> = rows.map(() => []);
  const normalized: VoiceTermType[] = [];
  rows.forEach((row, index) => {
    const rowErrors = errors[index] ?? [];
    const term = row.term.trim();
    const aliases = splitAliases(row.aliases);
    const pronunciation = row.pronunciation.trim();
    if (!term) rowErrors.push("voice.termErrorEmpty");
    else if (term.length > VOICE_TERM_MAX_CHARS) rowErrors.push("voice.termErrorLong");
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
  });
  if (rows.length > VOICE_TERMS_MAX) return { errors, normalized, listError: true };
  const parsed = VoiceTerms.safeParse(normalized);
  return { errors, normalized, listError: !parsed.success && normalized.length > VOICE_TERMS_MAX };
}

export type VoiceVocabularyMode = "hotwords" | "normalize" | "browser" | "auto";

export function VoiceVocabulary({
  terms,
  disabled,
  saved,
  save,
  mode = "normalize",
}: {
  terms: VoiceTermType[];
  disabled: boolean;
  saved: boolean;
  save: (terms: VoiceTermType[]) => void;
  mode?: VoiceVocabularyMode;
}) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState<DraftRow[]>(() => draftRowsFor(terms));
  const validation = useMemo(() => validateRows(rows), [rows]);
  const original = useMemo(() => {
    const parsed = VoiceTerms.safeParse(terms);
    return JSON.stringify(parsed.success ? parsed.data : terms);
  }, [terms]);
  const current = JSON.stringify(validation.normalized);
  const dirty = current !== original;
  const hasErrors =
    validation.listError ||
    validation.normalized.length !== rows.length ||
    validation.errors.some((row) => row.length > 0);

  useEffect(() => {
    if (!editing) setRows(draftRowsFor(terms));
  }, [editing, terms]);
  useEffect(() => {
    if (saved && !dirty) setEditing(false);
  }, [saved, dirty]);

  const updateRow = (index: number, field: keyof DraftRow, value: string) => {
    setRows((currentRows) =>
      currentRows.map((row, rowIndex) => (rowIndex === index ? { ...row, [field]: value } : row)),
    );
  };
  const addRow = () => setRows((currentRows) => [...currentRows, emptyDraftRow()]);
  const removeRow = (index: number) =>
    setRows((currentRows) => currentRows.filter((_, rowIndex) => rowIndex !== index));
  const restoreDefaults = () => setRows(DEFAULT_VOICE_TERMS.map(toDraftRow));

  return (
    <div className="voice-disc-anchor" data-setting="voice.terms">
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
          {mode === "browser" ? (
            <p className="set-sub voice-vocab-browser-note" data-vocab-mode="browser">
              {t("voice.termsHintBrowser")}
            </p>
          ) : null}
          {!editing && terms.length > 0 ? (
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
                            item.aliases.join(locale.startsWith("zh") ? String.fromCodePoint(0x3001) : ", ")
                          ) : (
                            <span className="voice-term-empty">—</span>
                          )}
                        </td>
                        <td className="voice-term-reading">
                          {item.pronunciation ? (
                            <>
                              <span aria-hidden="true">=</span>
                              {item.pronunciation}
                            </>
                          ) : (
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
                <button type="button" className="btn sm" disabled={disabled} onClick={() => setEditing(true)}>
                  {t("voice.termsEdit")}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="set-sub">{t("voice.termsSub")}</span>
              {validation.listError ? (
                <div className="set-note err" role="alert">
                  {t("voice.termsLimitError")}
                </div>
              ) : null}
              <fieldset className="voice-term-editor">
                <legend className="sr-only">{t("voice.terms")}</legend>
                {rows.map((row, index) => {
                  const rowErrors = validation.errors[index] ?? [];
                  const hasError = (...keys: RowErrorKey[]) => keys.some((key) => rowErrors.includes(key));
                  return (
                    <div
                      className={`voice-term-editor-row${rowErrors.length ? " has-error" : ""}`}
                      data-row-index={index}
                      key={row.id}
                    >
                      <div className="voice-term-editor-fields">
                        <label>
                          <span>{t("voice.termColumn")}</span>
                          <input
                            className="input"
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
                            aria-invalid={hasError(
                              "voice.termErrorAliases",
                              "voice.termErrorAliasLong",
                              "voice.termErrorAliasChars",
                            )}
                            disabled={disabled}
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
                            aria-invalid={hasError(
                              "voice.termErrorPronunciationLong",
                              "voice.termErrorPronunciationChars",
                            )}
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
                          {rowErrors.map((error) => (
                            <span key={error}>{t(error)}</span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </fieldset>
              <div className="voice-model-acts voice-vocab-footer">
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={disabled || rows.length >= VOICE_TERMS_MAX}
                  onClick={addRow}
                >
                  <Icon name="plus" cls="sm" />
                  {t("voice.addTerm")}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={
                    disabled ||
                    JSON.stringify(draftValues(rows)) ===
                      JSON.stringify(draftValues(DEFAULT_VOICE_TERMS.map(toDraftRow)))
                  }
                  onClick={restoreDefaults}
                >
                  {t("voice.defaults")}
                </button>
                {editing ? (
                  <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => setEditing(false)}>
                    {t("common.cancel")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={disabled || !dirty || hasErrors}
                  onClick={() => save(validation.normalized)}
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
