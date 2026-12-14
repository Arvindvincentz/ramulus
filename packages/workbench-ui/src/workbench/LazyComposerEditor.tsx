// Lazy-loading bridge for `ComposerEditor` (TipTap + ProseMirror, ~330 KB raw).
// Keeps `@tiptap/*` and `prosemirror-*` out of initial boot JS and Service Worker precache,
// while rendering a lightweight interactive textarea shell until the chunk finishes loading
// (and preloading silently in browser idle slices so opening a chat feels instant).
import type { Mention } from "@ramulus/core";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type {
  ComposerEditorHandle,
  ComposerEditorProps,
  ComposerTrigger,
  InlineTokenSpec,
  LeadingCommandState,
} from "./ComposerEditor.tsx";

export type { ComposerEditorHandle, ComposerEditorProps, ComposerTrigger, InlineTokenSpec, LeadingCommandState };

type ComposerEditorComponent = typeof import("./ComposerEditor.tsx").ComposerEditor;

let loadedEditor: ComposerEditorComponent | null = null;
let loadPromise: Promise<ComposerEditorComponent> | null = null;

/** Preloads `ComposerEditor` + TipTap chunks on demand or during idle slices. */
export function preloadComposerEditor(): Promise<ComposerEditorComponent> {
  if (loadedEditor) return Promise.resolve(loadedEditor);
  if (!loadPromise) {
    loadPromise = import("./ComposerEditor.tsx")
      .then((mod) => {
        loadedEditor = mod.ComposerEditor;
        return mod.ComposerEditor;
      })
      .catch((err) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

export const LazyComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function LazyComposerEditor(props, ref) {
    const [EditorImpl, setEditorImpl] = useState<ComposerEditorComponent | null>(() => loadedEditor);
    const innerRef = useRef<ComposerEditorHandle | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const wantFocusRef = useRef(Boolean(props.autoFocus));
    const valueRef = useRef(props.value);
    valueRef.current = props.value;
    const tokensRef = useRef<readonly Mention[]>(props.tokens ?? []);
    tokensRef.current = props.tokens ?? [];

    useEffect(() => {
      if (EditorImpl) return;
      let active = true;
      void preloadComposerEditor()
        .then((comp) => {
          if (active) setEditorImpl(() => comp);
        })
        .catch(() => {});
      return () => {
        active = false;
      };
    }, [EditorImpl]);

    useEffect(() => {
      if (!EditorImpl || !wantFocusRef.current) return;
      wantFocusRef.current = false;
      innerRef.current?.focus();
    }, [EditorImpl]);

    useImperativeHandle(
      ref,
      () => ({
        focus() {
          if (innerRef.current) {
            innerRef.current.focus();
            return;
          }
          wantFocusRef.current = true;
          const ta = textareaRef.current;
          if (ta) {
            ta.focus({ preventScroll: true });
            const end = ta.value.length;
            try {
              ta.setSelectionRange(end, end);
            } catch {
              // Ignore unsupported selection range on disabled/detached inputs.
            }
            if (ta.scrollHeight > ta.clientHeight) ta.scrollTop = ta.scrollHeight;
          }
        },
        blur() {
          wantFocusRef.current = false;
          if (innerRef.current) innerRef.current.blur();
          else textareaRef.current?.blur();
        },
        insertToken(spec, replaceRange) {
          if (innerRef.current) {
            innerRef.current.insertToken(spec, replaceRange);
            return;
          }
          const nextText = valueRef.current ? `${valueRef.current} ${spec.token} ` : `${spec.token} `;
          props.onChange(nextText, [...tokensRef.current]);
        },
        armCommand(spec, replaceRange) {
          if (innerRef.current) {
            innerRef.current.armCommand(spec, replaceRange);
            return;
          }
          props.onChange(`${spec.token} ${valueRef.current}`.trimStart(), [...tokensRef.current]);
        },
        switchTrigger(nextKind, range) {
          innerRef.current?.switchTrigger(nextKind, range);
        },
        triggerSymbol(kind) {
          if (innerRef.current) {
            innerRef.current.triggerSymbol(kind);
            return;
          }
          wantFocusRef.current = true;
          const cur = valueRef.current;
          const sep = cur.length > 0 && !/\s$/.test(cur) ? " " : "";
          props.onChange(`${cur}${sep}${kind}`, [...tokensRef.current]);
          textareaRef.current?.focus();
        },
        triggerMention() {
          if (innerRef.current) {
            innerRef.current.triggerMention();
            return;
          }
          wantFocusRef.current = true;
          const cur = valueRef.current;
          const sep = cur.length > 0 && !/\s$/.test(cur) ? " " : "";
          props.onChange(`${cur}${sep}@`, [...tokensRef.current]);
          textareaRef.current?.focus();
        },
        insertText(text, replaceRange) {
          if (innerRef.current) {
            innerRef.current.insertText(text, replaceRange);
            return;
          }
          props.onChange(`${valueRef.current}${text}`, [...tokensRef.current]);
        },
        setText(text, tokens) {
          if (innerRef.current) {
            innerRef.current.setText(text, tokens);
            return;
          }
          props.onChange(text, tokens ? [...tokens] : []);
        },
        format(action) {
          innerRef.current?.format(action);
        },
        clear() {
          if (innerRef.current) {
            innerRef.current.clear();
            return;
          }
          props.onChange("", []);
        },
        isEmpty() {
          if (innerRef.current) return innerRef.current.isEmpty();
          return valueRef.current.trim().length === 0;
        },
        getTokens() {
          if (innerRef.current) return innerRef.current.getTokens();
          return [...tokensRef.current];
        },
        getLeadingCommand() {
          return innerRef.current?.getLeadingCommand() ?? null;
        },
      }),
      [props],
    );

    if (EditorImpl) {
      return <EditorImpl ref={innerRef} {...props} />;
    }

    return (
      <div
        className={`composer-editor-wrap${props.expanded ? " is-expanded" : ""}${props.className ? ` ${props.className}` : ""}`}
      >
        <textarea
          ref={textareaRef}
          className="composer-editor-pm"
          rows={1}
          value={props.value}
          placeholder={props.placeholder}
          aria-label={props.ariaLabel}
          disabled={props.disabled}
          enterKeyHint={props.enterKeyHint}
          style={{
            width: "100%",
            border: 0,
            outline: 0,
            resize: "none",
            background: "transparent",
            color: "inherit",
          }}
          onChange={(e) => props.onChange(e.target.value, [...tokensRef.current])}
          onFocus={() => {
            wantFocusRef.current = true;
            props.onFocus?.();
          }}
          onBlur={() => {
            wantFocusRef.current = false;
            props.onBlur?.();
          }}
          onKeyDown={(e) => {
            const handled = props.onKeyDown?.(e.nativeEvent);
            if (handled) e.preventDefault();
          }}
        />
      </div>
    );
  },
);
