import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { MotionLabel } from "../ui/MotionLabel.tsx";

interface JumpToLatestProps {
  visible: boolean;
  unseen: number;
  executing?: boolean;
  attention?: boolean;
  onJump: () => void;
}

/** Keep the dock mounted so the IME and composer can track it even mid-transition. */
export function JumpToLatest({ visible, unseen, executing, attention, onJump }: JumpToLatestProps) {
  const t = useT();
  const replying = executing && !attention;
  const count = unseen > 0 && !attention ? t("companion.stream.jumpNewCount", { n: unseen }) : null;
  const jump = t("thread.jumpBottom");
  const label = attention ? t("thread.jumpApproval") : replying ? t("thread.jumpStreaming") : jump;
  // Keep the action visible in narrow panes. The dot and accessible name retain the live state.
  const caption = count ? `${count} · ${jump}` : label;
  const description = count && replying ? `${count} · ${label}` : caption;
  return (
    <div className="jump-dock" data-visible={visible ? "true" : "false"}>
      <button
        type="button"
        className="jump-target"
        aria-label={description}
        title={description}
        tabIndex={visible ? 0 : -1}
        aria-hidden={!visible || undefined}
        disabled={!visible}
        onPointerDown={(event) => event.preventDefault()}
        onClick={onJump}
      >
        <span className={`jump${attention ? " is-att" : replying ? " is-live" : ""}`}>
          {replying || attention ? <span className="jump-pulse" aria-hidden="true" /> : null}
          <Icon name="down" cls="xs" />
          {visible ? (
            <MotionLabel className="jump-caption" value={caption} />
          ) : (
            <span className="jump-caption">{caption}</span>
          )}
        </span>
      </button>
    </div>
  );
}
