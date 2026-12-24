import { DEFAULT_VOICE_TERMS, type VoiceTerm, VoiceTerms } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { clipTableBody } from "../ui/table-scroll.ts";

function formatTerms(terms: readonly VoiceTerm[]) {
  return terms.map(({ term, pronunciation }) => (pronunciation ? `${term} = ${pronunciation}` : term)).join("\n");
}

export type VoiceVocabularyMode = "hotwords" | "normalize" | "browser" | "auto";

function hintKey(mode: VoiceVocabularyMode) {
  switch (mode) {
    case "hotwords":
      return "voice.termsHintHotwords" as const;
    case "browser":
      return "voice.termsHintBrowser" as const;
    case "auto":
      return "voice.termsHintAuto" as const;
    default:
      return "voice.termsHintNormalize" as const;
  }
}

export function VoiceVocabulary({
  terms,
  disabled,
  saved,
  save,
  mode = "normalize",
}: {
  terms: VoiceTerm[];
  disabled: boolean;
  saved: boolean;
  save: (terms: VoiceTerm[]) => void;
  mode?: VoiceVocabularyMode;
}) {
  const t = useT();
  const original = formatTerms(terms);
  const [edited, setDraft] = useState<string | null>(null);
  const draft = edited ?? original;
  const parsed = VoiceTerms.safeParse(
    draft
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const i = line.indexOf("=");
        return i < 0 ? { term: line } : { term: line.slice(0, i), pronunciation: line.slice(i + 1) };
      }),
  );
  const dirty = parsed.success ? formatTerms(parsed.data) !== original : true;
  useEffect(() => {
    if (saved && !dirty) setDraft(null);
  }, [saved, dirty]);
  return (
    <div className="voice-disc-anchor" data-setting="voice.terms">
      <Disclosure
        variant="section"
        className="set-disc-in-group"
        summary={t("voice.terms")}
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
          <div className="voice-vocab-hint" data-vocab-mode={mode}>
            <Icon name="mic" cls="sm voice-vocab-hint-icon" />
            <div className="voice-vocab-hint-copy">
              <b>{t("voice.termsHintTitle")}</b>
              <span>{t(hintKey(mode))}</span>
            </div>
          </div>
          {edited === null && terms.length > 0 ? (
            <>
              <div className="voice-term-table-wrap" onScroll={clipTableBody}>
                <table className="voice-term-table" aria-label={t("voice.terms")}>
                  <thead>
                    <tr>
                      <th scope="col">{t("voice.termColumn")}</th>
                      <th scope="col">{t("voice.pronunciationColumn")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {terms.map((item) => (
                      <tr key={item.term}>
                        <td className="voice-term-name">{item.term}</td>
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
                <button type="button" className="btn sm" disabled={disabled} onClick={() => setDraft(original)}>
                  {t("voice.termsEdit")}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="set-sub">{t("voice.termsSub")}</span>
              <textarea
                className="input voice-style-input voice-terms"
                rows={7}
                spellCheck={false}
                aria-label={t("voice.terms")}
                aria-invalid={!parsed.success}
                disabled={disabled}
                value={draft}
                placeholder={t("voice.termsPlaceholder")}
                onChange={(e) => setDraft(e.currentTarget.value)}
              />
              {!parsed.success ? (
                <div className="set-note err" role="alert">
                  {t("voice.termsInvalid")}
                </div>
              ) : null}
              <div className="voice-model-acts">
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={disabled || draft === formatTerms(DEFAULT_VOICE_TERMS)}
                  onClick={() => setDraft(formatTerms(DEFAULT_VOICE_TERMS))}
                >
                  {t("voice.defaults")}
                </button>
                {edited !== null && terms.length > 0 ? (
                  <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => setDraft(null)}>
                    {t("common.cancel")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={disabled || !dirty || !parsed.success}
                  onClick={() => {
                    if (parsed.success) save(parsed.data);
                  }}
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
