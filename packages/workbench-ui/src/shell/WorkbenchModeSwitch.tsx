import type { ReactNode } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShortcutChord } from "../state/ui-store.ts";

type Mode = "workbench" | "companion";

export function WorkbenchModeSwitch({
  mode,
  companionMark,
  companionTip,
  onSelect,
  onPreload,
}: {
  mode: Mode | null;
  companionMark: ReactNode;
  companionTip?: string;
  onSelect: (mode: Mode) => void;
  onPreload?: (mode: Mode) => void;
}) {
  const t = useT();
  const companionKbd = useShortcutChord("go-companion");
  return (
    <fieldset className="wb-mode-switch" data-mode={mode ?? "other"} aria-label={t("shell.switchMode")}>
      {(["workbench", "companion"] as const).map((item) => {
        const label = t(item === "workbench" ? "rail.workbench" : "shell.companionMode");
        return (
          <button
            key={item}
            type="button"
            data-act={item === "companion" ? "enter-companion-mode" : "return-to-workbench"}
            aria-label={label}
            aria-pressed={mode === item}
            data-tip={item === "companion" ? companionTip : undefined}
            data-kbd={item === "companion" ? companionKbd : undefined}
            onPointerEnter={() => onPreload?.(item)}
            onFocus={() => onPreload?.(item)}
            onClick={() => {
              if (mode !== item) onSelect(item);
            }}
          >
            {item === "workbench" ? <Icon name="panels" cls="sm" /> : companionMark}
            <span className="wb-mode-label">{label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}
