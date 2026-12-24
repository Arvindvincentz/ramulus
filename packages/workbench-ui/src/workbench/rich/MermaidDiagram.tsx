import { useT } from "../../i18n.tsx";
import { recoverableLazy } from "../../ui/lazy-chunk.tsx";

export function MermaidPlaceholder() {
  const t = useT();
  return (
    <div className="rich-card rich-mermaid" aria-busy="true">
      <div className="rich-card-head">
        <span className="rich-card-lang">Mermaid · {t("rich.mermaid.title")}</span>
      </div>
      <div className="rich-loading skel" style={{ minHeight: "var(--mermaid-loading-min, 180px)" }} />
    </div>
  );
}

// Reserve the diagram frame from the first paint, including the renderer import.
export const MermaidDiagram = recoverableLazy(
  () => import("./InlineMermaid.tsx").then((m) => ({ default: m.InlineMermaid })),
  <MermaidPlaceholder />,
);
