import { useCompanionChromeSummary } from "../companion/companion-ref.ts";
import { Icon } from "../icons.tsx";
import { useUi } from "../state/ui-store.ts";
import { deferredSurface } from "../ui/lazy-chunk.tsx";

const LazyCompanionAvatar = deferredSurface(
  () => import("../companion/CompanionAvatar.tsx").then((m) => ({ default: m.CompanionAvatar })),
  <Icon name="companion" />,
);

export function CompanionPreviewMark() {
  const selected = useUi((s) => s.selectedCompanionRef);
  const { appearance, companion } = useCompanionChromeSummary(selected);
  return (
    <LazyCompanionAvatar companionId={companion?.companionId} appearance={appearance} size={92} motion="hero" glow />
  );
}
