// Tier-4 frosted glass popover for inspecting, editing, switching mode (Text/Code for pastes,
// With-code/Reference-only for file selections), copying, jumping back to source lines,
// or expanding a snippet chip inline.
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import type { DraftMaterial } from "../state/draft-store.ts";
import { writeClipboardText } from "./actions.tsx";
import { formatSnippetForPrompt } from "./model/composer-snippet.ts";
import { CodeBlock } from "./rich/CodeBlock.tsx";
import { UserMessageContent } from "./UserMessageContent.tsx";

export type SnippetDraftMaterial = Extract<DraftMaterial, { kind: "snippet" }>;

function formatSnippetLoc(snip: SnippetDraftMaterial): string {
  if (snip.lineStart != null) {
    return snip.lineEnd != null && snip.lineEnd !== snip.lineStart
      ? `L${snip.lineStart}–${snip.lineEnd}`
      : `L${snip.lineStart}`;
  }
  if (snip.sourceTurnIndex != null && snip.sourceTurnIndex > 0) {
    return `#T${snip.sourceTurnIndex}`;
  }
  return snip.locationLabel ?? "";
}

function formatFullLocation(snip: SnippetDraftMaterial): string {
  if (!snip.sourcePath) return snip.name;
  if (snip.lineStart != null) {
    return snip.lineEnd != null && snip.lineEnd !== snip.lineStart
      ? `${snip.sourcePath}:${snip.lineStart}-${snip.lineEnd}`
      : `${snip.sourcePath}:${snip.lineStart}`;
  }
  return snip.locationLabel ? `${snip.sourcePath} · ${snip.locationLabel}` : snip.sourcePath;
}

export function SnippetPopover({
  initial,
  onUpdate,
  onExpandInline,
  onJumpToSource,
  close,
}: {
  initial: SnippetDraftMaterial;
  onUpdate: (next: SnippetDraftMaterial) => void;
  onExpandInline: (current: SnippetDraftMaterial) => void;
  onJumpToSource?: ((current: SnippetDraftMaterial) => void) | undefined;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const [cur, setCur] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFileSource = Boolean(cur.sourcePath);
  const isQuoteSource = !isFileSource && Boolean(cur.sourceKind && cur.sourceKind !== "file");
  const hasNote = Boolean(cur.note?.trim());
  const pasteMode: "text" | "code" = cur.pasteMode ?? (isFileSource ? "code" : "text");
  const referenceOnly = Boolean(cur.referenceOnly);
  const baseName = cur.sourcePath ? (cur.sourcePath.split(/[\\/]/).at(-1) ?? cur.name) : cur.name;
  const resolvedLang =
    cur.lang ?? (cur.sourcePath?.includes(".") ? (cur.sourcePath.split(".").pop()?.toLowerCase() ?? "") : "");
  const locBadge = formatSnippetLoc(cur);
  const fullRef = formatFullLocation(cur);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const commit = (patch: Partial<SnippetDraftMaterial> & { clearNote?: boolean }) => {
    const { clearNote, ...restPatch } = patch;
    const nextContent = restPatch.content ?? cur.content;
    const nextLines = nextContent ? nextContent.split("\n").length : 0;
    const nextMode = restPatch.pasteMode ?? pasteMode;
    const nextName =
      restPatch.name ??
      (isFileSource || isQuoteSource
        ? cur.name
        : t(nextMode === "code" ? "composer.pasteChipCode" : "composer.pasteChip", {
            lines: nextLines,
          }));
    const updated: SnippetDraftMaterial = {
      ...cur,
      ...restPatch,
      content: nextContent,
      lineCount: nextLines,
      pasteMode: nextMode,
      name: nextName,
    };
    if (clearNote) {
      delete updated.note;
    }
    setCur(updated);
    onUpdate(updated);
  };

  const quoteSourceTag = isQuoteSource
    ? cur.sourceTurnIndex != null && cur.sourceTurnIndex > 0
      ? t("sel.snippet.quoteSource", { turn: cur.sourceTurnIndex })
      : cur.sourceKind === "companion"
        ? t("sel.snippet.companionQuote")
        : cur.sourceKind === "history"
          ? t("sel.snippet.historyQuote")
          : null
    : null;

  return (
    <div className="snippet-panel">
      <div className="snippet-panel-head">
        <div className="snippet-panel-title" title={fullRef}>
          {isFileSource ? (
            <span className="snippet-file-ic" aria-hidden="true">
              <FileIcon name={baseName} />
            </span>
          ) : (
            <Icon
              name={hasNote ? "annotate" : isQuoteSource ? "quote" : pasteMode === "code" ? "code" : "file"}
              cls="xs"
            />
          )}
          <b className="ell">{cur.name || t("composer.pastePreviewTitle")}</b>
          {quoteSourceTag ? <span className="snippet-branch-tag num">{quoteSourceTag}</span> : null}
          {cur.sourceBranch ? (
            <span className="snippet-branch-tag">
              <Icon name="branch" cls="xs" />
              <span>{cur.sourceBranch}</span>
            </span>
          ) : null}
        </div>
        <span className="snippet-panel-meta num">
          {t("composer.pasteLinesChars", { lines: cur.lineCount, chars: cur.content.length })}
        </span>
      </div>
      <label className="snippet-note-field">
        <span className="snippet-note-label">
          <Icon name="annotate" cls="xs" />
          <span>{t("sel.snippet.noteLabel")}</span>
        </span>
        <input
          type="text"
          className="snippet-note-input"
          value={cur.note ?? ""}
          placeholder={t("sel.snippet.notePlaceholder")}
          onChange={(e) => {
            const val = e.target.value;
            commit(val ? { note: val } : { clearNote: true });
          }}
        />
      </label>
      <div className="snippet-panel-bar">
        {isFileSource ? (
          <fieldset className="rich-seg" aria-label={t("composer.pastePreviewTitle")}>
            <button
              type="button"
              aria-pressed={!referenceOnly}
              disabled={!cur.content.trim()}
              onClick={() => {
                if (!referenceOnly) return;
                triggerHaptic(api.platform, api.ui, "selection");
                commit({ referenceOnly: false });
              }}
            >
              {t("sel.snippet.includeCode")}
            </button>
            <button
              type="button"
              aria-pressed={referenceOnly}
              onClick={() => {
                if (referenceOnly) return;
                triggerHaptic(api.platform, api.ui, "selection");
                setEditing(false);
                commit({ referenceOnly: true });
              }}
            >
              {t("sel.snippet.refOnly")}
            </button>
          </fieldset>
        ) : (
          <fieldset className="rich-seg" aria-label={t("composer.pastePreviewTitle")}>
            <button
              type="button"
              aria-pressed={pasteMode === "text"}
              onClick={() => {
                if (pasteMode === "text") return;
                triggerHaptic(api.platform, api.ui, "selection");
                commit({ pasteMode: "text" });
              }}
            >
              {t("composer.pasteModeText")}
            </button>
            <button
              type="button"
              aria-pressed={pasteMode === "code"}
              onClick={() => {
                if (pasteMode === "code") return;
                triggerHaptic(api.platform, api.ui, "selection");
                commit({ pasteMode: "code" });
              }}
            >
              {t("composer.pasteModeCode")}
            </button>
          </fieldset>
        )}
        {!referenceOnly ? (
          <button
            type="button"
            className={`btn xs${editing ? " primary" : " ghost"}`}
            aria-pressed={editing}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setEditing((v) => !v);
            }}
          >
            <Icon name={editing ? "read" : "edit"} cls="xs" />
            <span>{editing ? t("composer.previewMode") : t("composer.pasteEdit")}</span>
          </button>
        ) : null}
      </div>
      {referenceOnly ? (
        <div className="snippet-ref-card">
          <code className="snippet-ref-path">{fullRef}</code>
          <p className="snippet-ref-hint">{t("sel.snippet.refOnlyHint")}</p>
        </div>
      ) : editing ? (
        <textarea
          className="snippet-panel-edit"
          value={cur.content}
          aria-label={t("composer.pasteEdit")}
          onChange={(e) => commit({ content: e.target.value })}
        />
      ) : pasteMode === "code" || isFileSource ? (
        <div className="snippet-panel-code">
          <CodeBlock
            code={cur.content}
            lang={resolvedLang}
            foldThreshold={999}
            compact
            onCopy={(txt) => void writeClipboardText(txt)}
          />
        </div>
      ) : (
        <div className="snippet-panel-body">
          <UserMessageContent text={cur.content} foldable={false} onCopy={(txt) => void writeClipboardText(txt)} />
        </div>
      )}
      <div className="snippet-panel-foot">
        <button
          type="button"
          className="btn xs ghost"
          data-copied={copied ? "true" : undefined}
          onClick={() => {
            const payload = referenceOnly ? fullRef : cur.content;
            void writeClipboardText(payload).then((ok) => {
              if (ok) {
                triggerHaptic(api.platform, api.ui, "light");
                setCopied(true);
                if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
                api.overlays.toast(t("msg.copied"), { kind: "ok" });
              }
            });
          }}
        >
          <span className="copy-morph" data-copied={copied ? "true" : undefined} aria-hidden="true">
            <span className="copy-ic is-copy">
              <Icon name="copy" cls="xs" />
            </span>
            <span className="copy-ic is-check">
              <Icon name="check" cls="xs" />
            </span>
          </span>
          <span>{t("common.copy")}</span>
        </button>
        <div className="snippet-panel-foot-r">
          {isFileSource && onJumpToSource ? (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                close();
                onJumpToSource(cur);
              }}
            >
              <Icon name="externalLink" cls="xs" />
              <span>{t("sel.snippet.jumpToSource", { loc: locBadge || baseName })}</span>
            </button>
          ) : isQuoteSource && cur.sourceTurnIndex != null && onJumpToSource ? (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                close();
                onJumpToSource(cur);
              }}
            >
              <Icon name="externalLink" cls="xs" />
              <span>{t("sel.snippet.jumpToTurn", { turn: cur.sourceTurnIndex })}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="btn xs ghost"
            onClick={() =>
              onExpandInline({
                ...cur,
                content: isFileSource || isQuoteSource || hasNote ? formatSnippetForPrompt(cur) : cur.content,
              })
            }
          >
            <Icon name="up" cls="xs" />
            <span>{t("composer.pasteExpandInline")}</span>
          </button>
          <button type="button" className="btn xs primary" onClick={close}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
