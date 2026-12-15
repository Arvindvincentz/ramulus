// HTML file preview offering a strict zero-script sandboxed visual surface (with responsive device
// bezel presets) alongside the sanitized DocumentPreview reader mode.
import { useContext, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { ShellContext } from "../../shell/context.ts";
import { useResizeBoxFreeze } from "../../shell/use-resize-freeze.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { applyStaticHtmlCsp } from "../rich/InlineHtmlCard.tsx";
import DocumentPreview from "./DocumentPreview.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu } from "./header-slot.tsx";

type HtmlRenderMode = "sandbox" | "reader";
type HtmlViewport = "full" | "tablet" | "phone";

const VIEWPORT_WIDTH: Record<HtmlViewport, number | null> = {
  full: null,
  tablet: 820,
  phone: 390,
};

export default function HtmlPreview({
  html,
  ws,
  path,
  paneId,
  fullPath,
  sourceBranch,
  canSendSelection,
}: {
  html: string;
  ws: string;
  path: string;
  paneId?: string | undefined;
  fullPath?: string | undefined;
  sourceBranch?: string | null | undefined;
  canSendSelection?: boolean | undefined;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const [mode, setMode] = useState<HtmlRenderMode>("sandbox");
  const [viewport, setViewport] = useState<HtmlViewport>("full");
  const frameRef = useRef<HTMLIFrameElement>(null);
  const width = VIEWPORT_WIDTH[viewport];
  useResizeBoxFreeze(frameRef, mode === "sandbox" && width === null);
  const sandboxedHtml = useMemo(() => applyStaticHtmlCsp(html), [html]);
  const filename = path.split("/").at(-1) ?? path;

  const viewportItems: MenuItem[] = [
    {
      label: t("preview.viewportFull"),
      icon: "monitor",
      checked: viewport === "full",
      run: () => setViewport("full"),
    },
    {
      label: `${t("preview.viewportTablet")} (820px)`,
      icon: "tablet",
      checked: viewport === "tablet",
      run: () => setViewport("tablet"),
    },
    {
      label: `${t("preview.viewportPhone")} (390px)`,
      icon: "phone",
      checked: viewport === "phone",
      run: () => setViewport("phone"),
    },
  ];

  const buildMenu = (): MenuItem[] => [
    {
      label: t("preview.htmlSandbox"),
      checked: mode === "sandbox",
      run: () => setMode("sandbox"),
    },
    {
      label: t("preview.htmlReader"),
      checked: mode === "reader",
      run: () => setMode("reader"),
    },
    ...(mode === "sandbox" ? foldSubmenu(t("preview.viewport"), "monitor", viewportItems) : []),
  ];

  usePreviewHeaderMenu("html", buildMenu);

  const viewportIcon = viewport === "tablet" ? "tablet" : viewport === "phone" ? "phone" : "monitor";
  const viewportLabel =
    viewport === "tablet"
      ? t("preview.viewportTablet")
      : viewport === "phone"
        ? t("preview.viewportPhone")
        : t("preview.viewportFull");

  return (
    <div className="preview-body">
      <PreviewHeaderControls standaloneMenu={buildMenu}>
        {mode === "sandbox" ? (
          <button
            type="button"
            className={width !== null ? "btn xs ghost preview-vp-btn num" : "ibtn sm"}
            aria-label={t("preview.viewport")}
            aria-haspopup="menu"
            data-tip={viewportLabel}
            onClick={(e) => {
              if (shell) {
                shell.overlays.menu(e.currentTarget, viewportItems, { align: "end" });
              } else {
                setViewport((cur) => (cur === "full" ? "tablet" : cur === "tablet" ? "phone" : "full"));
              }
            }}
          >
            <Icon name={viewportIcon} cls="sm" />
            {width !== null ? <span>{width}px</span> : null}
          </button>
        ) : null}
      </PreviewHeaderControls>

      <div
        className="preview-scroll preview-html-stage"
        data-framed={width !== null ? "true" : undefined}
        data-device={viewport}
        style={mode === "sandbox" ? undefined : { display: "none" }}
        aria-hidden={mode !== "sandbox" || undefined}
      >
        <div
          className="preview-html-device"
          data-framed={width !== null ? "true" : undefined}
          style={width !== null ? { width: `${width}px` } : undefined}
        >
          {width !== null ? (
            <div className="preview-html-bezel" aria-hidden="true">
              <span className="preview-html-dots">
                <i />
                <i />
                <i />
              </span>
              <span className="preview-html-addr mono ell">{filename}</span>
              <span className="preview-meta num">{width}px</span>
            </div>
          ) : null}
          <iframe
            ref={frameRef}
            title={path}
            className="preview-html-frame"
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={sandboxedHtml}
          />
        </div>
      </div>
      {mode === "reader" ? (
        <DocumentPreview
          html={html}
          ws={ws}
          path={path}
          paneId={paneId}
          fullPath={fullPath}
          sourceBranch={sourceBranch}
          canSendSelection={canSendSelection}
          compactToolbar
        />
      ) : null}
    </div>
  );
}
