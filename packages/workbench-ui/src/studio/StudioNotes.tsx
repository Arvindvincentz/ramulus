import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { isStudioDesktop } from "./camera.ts";

function sendNotes(detail: { text: string; speed: number } | null) {
  window.dispatchEvent(new CustomEvent("ramulus:studio-notes", { detail }));
}

// The draft is deliberately session-local. Only an explicit open sends text
// to the native prompter. Nothing is stored or passed to a Host or Agent.
export function StudioNotes({ active, disabled = false }: { active: boolean; disabled?: boolean }) {
  const t = useT();
  const [text, setText] = useState("");
  const [speed, setSpeed] = useState(32);
  const [visible, setVisible] = useState(false);
  const [paused, setPaused] = useState(true);
  const showing = useRef(false);
  const available = !disabled && isStudioDesktop();

  useEffect(() => {
    if (!available) return;
    const closed = () => {
      showing.current = false;
      setVisible(false);
    };
    window.addEventListener("ramulus:studio-notes-closed", closed);
    setVisible(false);
    return () => {
      window.removeEventListener("ramulus:studio-notes-closed", closed);
      if (showing.current) sendNotes(null);
      showing.current = false;
    };
  }, [available]);

  if (!available) return null;
  const open = () => {
    if (!text.trim()) return;
    const stopped = !active || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    showing.current = true;
    setVisible(true);
    setPaused(stopped);
    sendNotes({ text: text.trim(), speed: stopped ? 0 : speed });
  };
  const close = () => {
    showing.current = false;
    setVisible(false);
    sendNotes(null);
  };

  return (
    <div className="vs-stack">
      {!visible ? (
        <Disclosure summary={t("studio.notes.title")} bodyClassName="vs-stack">
          <label>
            {t("studio.notes.script")}
            <textarea
              className="input"
              rows={active ? 2 : 4}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              maxLength={4000}
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
            />
          </label>
          <div className="vs-row">
            <button type="button" className="btn sm" disabled={!text} onClick={() => setText("")}>
              {t("common.clear")}
            </button>
            <button type="button" className="btn sm" disabled={!text.trim()} onClick={open}>
              <Icon name="read" cls="sm" />
              {t("studio.notes.open")}
            </button>
          </div>
        </Disclosure>
      ) : (
        <div className="vs-row">
          <label className="vs-inline">
            {t("studio.notes.speed")}
            <input
              type="range"
              min={8}
              max={96}
              step={4}
              value={speed}
              onChange={(event) => {
                const next = event.currentTarget.valueAsNumber;
                setSpeed(next);
                if (!paused) sendNotes({ text: text.trim(), speed: next });
              }}
            />
            <output>{t("studio.notes.rate", { speed })}</output>
          </label>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setPaused(!paused);
              sendNotes({ text: text.trim(), speed: paused ? speed : 0 });
            }}
          >
            <Icon name={paused ? "play" : "pause"} cls="sm" />
            {t(paused ? "studio.play" : "studio.pause")}
          </button>
          <button type="button" className="btn sm" onClick={close}>
            {t("studio.notes.close")}
          </button>
        </div>
      )}
    </div>
  );
}
