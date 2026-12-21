import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

const STEPS = [
  { title: "computer.gesture.touchMode", body: "computer.gesture.hintDirect", icon: "hand" as const },
  { title: "computer.keys.title", body: "computer.gesture.keyboard", icon: "keyboard" as const },
  { title: "computer.keys.pointerLock", body: "computer.gesture.hintTouchpad", icon: "cursor" as const },
] as const;

export function ComputerTutorialOverlay({
  step,
  onStep,
  onClose,
}: {
  step: number | null;
  onStep(next: number): void;
  onClose(): void;
}) {
  const t = useT();
  if (step === null) return null;
  const current = STEPS[step] ?? STEPS[0];
  const last = step === STEPS.length - 1;

  return (
    <div className="comp-tutorial-layer" data-computer-swipe-lock="true">
      <section className="comp-tutorial-card" role="dialog" aria-modal="true" aria-label={t(current.title)}>
        <div className="comp-tutorial-art" aria-hidden="true">
          <span className="comp-tutorial-glow" />
          <Icon name={current.icon} cls="xl" />
        </div>
        <div className="comp-tutorial-copy">
          <span className="comp-tutorial-step num">
            {step + 1} / {STEPS.length}
          </span>
          <h2>{t(current.title)}</h2>
          <p>{t(current.body)}</p>
        </div>
        <div className="comp-tutorial-actions">
          <button type="button" className="ibtn md" aria-label={t("common.close")} onClick={onClose}>
            <Icon name="x" cls="sm" />
          </button>
          <button
            type="button"
            className="btn primary comp-tutorial-next"
            onClick={() => (last ? onClose() : onStep(step + 1))}
          >
            {t("common.confirm")}
          </button>
        </div>
      </section>
    </div>
  );
}
