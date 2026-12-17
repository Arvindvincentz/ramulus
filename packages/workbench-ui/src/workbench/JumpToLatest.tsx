import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

interface JumpToLatestProps {
  visible: boolean;
  label: string;
  unseen: number;
  executing?: boolean;
  attention?: boolean;
  onJump: () => void;
}

/** Keep the dock mounted so the IME and composer can track it even mid-transition. */
export function JumpToLatest({ visible, label, unseen, executing, attention, onJump }: JumpToLatestProps) {
  const t = useT();
  const count = unseen > 0 ? t("companion.stream.jumpNewCount", { n: unseen }) : null;
  const caption = attention ? label : count;
  return (
    <div className="jump-dock" data-visible={visible ? "true" : "false"}>
      <button
        type="button"
        className="jump-target"
        aria-label={count && !attention ? `${count} · ${label}` : label}
        title={label}
        tabIndex={visible ? 0 : -1}
        aria-hidden={!visible || undefined}
        disabled={!visible}
        onPointerDown={(event) => event.preventDefault()}
        onClick={onJump}
      >
        <span className={`jump${executing ? " is-live" : ""}${attention ? " is-att" : ""}`}>
          {executing || attention ? <span className="jump-pulse" aria-hidden="true" /> : null}
          <Icon name="arrowDown" />
          {caption ? <span className="jump-caption">{caption}</span> : null}
        </span>
      </button>
    </div>
  );
}
