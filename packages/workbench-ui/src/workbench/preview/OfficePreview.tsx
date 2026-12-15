// Office preview for DOCX (via DocumentPreview), XLSX (via TablePreview) and PPTX
// (structured 16:9 slide stage with title/bullet hierarchy, embedded images, tables, speaker notes, filmstrip & outline mode).
import { type CSSProperties, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { ShellContext, useTabHidden } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useViewportZoomPan } from "../../ui/use-viewport-zoom-pan.ts";
import { useWheelSwipe } from "../../ui/use-wheel-swipe.ts";
import { PreviewPager, PreviewStatus, triggerBlobDownload } from "./Controls.tsx";
import DocumentPreview from "./DocumentPreview.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu, usePreviewHeaderState } from "./header-slot.tsx";
import type { OfficeKind, OfficeResult, OfficeWorkerRequest, OfficeWorkerResponse, PptxMediaAsset } from "./office.ts";
import { TablePreview } from "./TablePreview.tsx";
import { usePreviewKeyboard } from "./use-preview-keyboard.ts";

const OFFICE_WORKER_IDLE_MS = 60_000;
const OFFICE_JOB_TIMEOUT_MS = 12_000;

interface PendingOfficeJob {
  id: number;
  kind: OfficeKind;
  file: Blob;
  resolve: (output: OfficeResult) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: (() => void) | undefined;
}

let officeWorker: Worker | null = null;
let officeIdleTimer: ReturnType<typeof setTimeout> | null = null;
let nextOfficeJobId = 1;
let activeOfficeJobId: number | null = null;
const pendingOfficeJobs = new Map<number, PendingOfficeJob>();

function clearOfficeIdleTimer(): void {
  if (officeIdleTimer !== null) {
    clearTimeout(officeIdleTimer);
    officeIdleTimer = null;
  }
}

function scheduleOfficeWorkerIdle(): void {
  clearOfficeIdleTimer();
  if (pendingOfficeJobs.size > 0 || !officeWorker) return;
  officeIdleTimer = setTimeout(() => {
    officeIdleTimer = null;
    if (pendingOfficeJobs.size === 0 && officeWorker) {
      officeWorker.terminate();
      officeWorker = null;
    }
  }, OFFICE_WORKER_IDLE_MS);
}

function terminateOfficeWorker(): void {
  clearOfficeIdleTimer();
  const cur = officeWorker;
  officeWorker = null;
  if (cur) {
    cur.onmessage = null;
    cur.onerror = null;
    cur.onmessageerror = null;
    cur.terminate();
  }
}

function finishOfficeJob(id: number, result: OfficeResult, terminate = false): void {
  const job = pendingOfficeJobs.get(id);
  if (!job) return;
  pendingOfficeJobs.delete(id);
  clearTimeout(job.timer);
  job.cleanup?.();
  job.resolve(result);
  if (activeOfficeJobId !== id) return;
  activeOfficeJobId = null;
  if (terminate) terminateOfficeWorker();
  dispatchOfficeJob();
}

function ensureOfficeWorker(): Worker | null {
  if (officeWorker) return officeWorker;
  if (typeof Worker === "undefined") return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./office.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  worker.onmessage = (event: MessageEvent<OfficeWorkerResponse>) => {
    if (worker !== officeWorker || event.data.id !== activeOfficeJobId) return;
    finishOfficeJob(event.data.id, event.data.result);
  };
  const onFailure = () => {
    if (worker !== officeWorker) return;
    if (activeOfficeJobId !== null) finishOfficeJob(activeOfficeJobId, { kind: "error", tooLarge: false }, true);
    else terminateOfficeWorker();
  };
  worker.onerror = (error) => {
    error.preventDefault();
    onFailure();
  };
  worker.onmessageerror = onFailure;
  officeWorker = worker;
  return worker;
}

// Dispatch only the head of the queue. Cancelling an active CPU-bound parse can
// terminate its worker without losing or duplicating a visible sibling's job.
function dispatchOfficeJob(): void {
  if (activeOfficeJobId !== null) return;
  const job = pendingOfficeJobs.values().next().value;
  if (!job) {
    scheduleOfficeWorkerIdle();
    return;
  }
  clearOfficeIdleTimer();
  activeOfficeJobId = job.id;
  const worker = ensureOfficeWorker();
  if (!worker) {
    finishOfficeJob(job.id, { kind: "error", tooLarge: false });
    return;
  }
  job.timer = setTimeout(() => {
    finishOfficeJob(job.id, { kind: "error", tooLarge: true }, true);
  }, OFFICE_JOB_TIMEOUT_MS);
  try {
    const request: OfficeWorkerRequest = { id: job.id, kind: job.kind, file: job.file };
    worker.postMessage(request);
  } catch {
    finishOfficeJob(job.id, { kind: "error", tooLarge: false }, true);
  }
}

function runOfficeParse(kind: OfficeKind, file: Blob, signal: AbortSignal): Promise<OfficeResult> {
  if (signal.aborted) return Promise.resolve({ kind: "error", tooLarge: false });
  const id = nextOfficeJobId++;
  return new Promise<OfficeResult>((resolve) => {
    const onAbort = () => finishOfficeJob(id, { kind: "error", tooLarge: false }, true);
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    pendingOfficeJobs.set(id, { id, kind, file, resolve, cleanup });
    dispatchOfficeJob();
  });
}

export default function OfficePreview({
  file,
  kind,
  ws,
  path,
  paneId,
  fullPath,
  sourceBranch,
  canSendSelection,
  retry,
  keyboardActive,
}: {
  file: Blob;
  kind: OfficeKind;
  ws: string;
  path: string;
  paneId?: string | undefined;
  fullPath?: string | undefined;
  sourceBranch?: string | null | undefined;
  canSendSelection?: boolean | undefined;
  retry?: (() => void) | undefined;
  keyboardActive?: boolean | undefined;
}) {
  const t = useT();
  const tabHidden = useTabHidden();
  const [parsed, setParsed] = useState<{ file: Blob; kind: OfficeKind; output: OfficeResult } | null>(null);
  const result = parsed?.file === file && parsed.kind === kind ? parsed.output : null;
  useEffect(() => {
    if (result) return;
    setParsed(null);
    if (tabHidden) return;
    const controller = new AbortController();
    void runOfficeParse(kind, file, controller.signal).then((output) => {
      if (!controller.signal.aborted) setParsed({ file, kind, output });
    });
    return () => controller.abort();
  }, [file, kind, result, tabHidden]);

  const filename = path.split("/").at(-1) ?? `document.${kind}`;
  if (!result) return <PreviewStatus />;
  if (result.kind === "error")
    return <PreviewStatus error={t(result.tooLarge ? "preview.officeLimited" : "preview.officeError")} retry={retry} />;
  if (result.kind === "docx") {
    return result.html ? (
      <DocumentPreview
        html={result.html}
        ws={ws}
        path={path}
        paneId={paneId}
        fullPath={fullPath}
        sourceBranch={sourceBranch}
        canSendSelection={canSendSelection}
      />
    ) : (
      <EmptyState surface="stage" scene="files" title={t("preview.documentEmpty")} />
    );
  }
  if (result.kind === "xlsx") return <TablePreview sheets={result.sheets} exportName={filename} />;
  return (
    <Slides
      parts={result.parts}
      media={result.media}
      limited={result.limited}
      file={file}
      name={filename}
      keyboardActive={keyboardActive}
    />
  );
}

interface SlideParagraph {
  id: string;
  text: string;
  level: number;
  isTitle: boolean;
}

interface SlideImageRef {
  key: string;
  alt: string;
}

interface SlideTableCell {
  id: string;
  text: string;
}

interface SlideTableRow {
  id: string;
  isHeader: boolean;
  cells: SlideTableCell[];
}

interface SlideTable {
  id: string;
  rows: SlideTableRow[];
}

interface SlideNote {
  id: string;
  text: string;
}

interface ParsedSlide {
  number: number;
  title: string;
  paragraphs: SlideParagraph[];
  images: SlideImageRef[];
  tables: SlideTable[];
  notes: SlideNote[];
}

const SLIDE_MEDIA_SINGLE_STYLE: CSSProperties = {
  display: "flex",
  justifyContent: "center",
  marginTop: 14,
};

const SLIDE_MEDIA_GRID_STYLE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 12,
  marginTop: 14,
};

const SLIDE_IMAGE_STYLE: CSSProperties = {
  maxWidth: "100%",
  maxHeight: 300,
  width: "auto",
  height: "auto",
  objectFit: "contain",
  borderRadius: "var(--radius-nav)",
  border: "1px solid var(--hairline)",
  background: "var(--inset)",
};

const SLIDE_GRID_IMAGE_STYLE: CSSProperties = {
  ...SLIDE_IMAGE_STYLE,
  width: "100%",
  maxHeight: 220,
};

const STRIP_THUMB_IMG_STYLE: CSSProperties = {
  width: "100%",
  flex: 1,
  minHeight: 0,
  objectFit: "cover",
  borderRadius: "calc(var(--radius-nav) - 4px)",
};

function readXml(text: string | undefined) {
  return text && !text.includes("<!DOCTYPE") ? new DOMParser().parseFromString(text, "application/xml") : null;
}

function extractParagraphText(node: Element): string {
  return Array.from(node.getElementsByTagNameNS("*", "t"))
    .map((run) => run.textContent)
    .join("")
    .trim();
}

function readSlides(parts: Record<string, string>, mediaKeys: readonly string[]): ParsedSlide[] {
  const presentation = readXml(parts["ppt/presentation.xml"]);
  const relations = readXml(parts["ppt/_rels/presentation.xml.rels"]);
  const mediaKeyByLower = new Map<string, string>();
  for (const key of mediaKeys) mediaKeyByLower.set(key.toLowerCase(), key);
  const order = Array.from(presentation?.getElementsByTagNameNS("*", "sldId") ?? []).map(
    (slide) =>
      Array.from(slide.attributes).find((attribute) => attribute.localName === "id" && !!attribute.namespaceURI)
        ?.value ?? "",
  );
  const targets = new Map(
    Array.from(relations?.getElementsByTagNameNS("*", "Relationship") ?? []).map((node) => [
      node.getAttribute("Id"),
      node.getAttribute("Target"),
    ]),
  );
  const names = order.length
    ? order.map((id) => {
        const path = URL.parse(targets.get(id) ?? "", "https://deck.invalid/ppt/");
        return path?.origin === "https://deck.invalid" ? path.pathname.slice(1) : "";
      })
    : Object.keys(parts)
        .filter((key) => /^ppt\/slides\/slide\d+\.xml$/.test(key))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  return names.map((name, idx) => {
    const slideNum = idx + 1;
    const doc = readXml(parts[name]);
    const paragraphs: SlideParagraph[] = [];
    const tables: SlideTable[] = [];
    const images: SlideImageRef[] = [];
    let title = "";

    // Extract tables cleanly.
    for (const tbl of Array.from(doc?.getElementsByTagNameNS("*", "tbl") ?? [])) {
      const tableNum = tables.length + 1;
      const rows: SlideTableRow[] = [];
      for (const tr of Array.from(tbl.getElementsByTagNameNS("*", "tr"))) {
        const rowNum = rows.length + 1;
        const cells = Array.from(tr.getElementsByTagNameNS("*", "tc")).map((tc, ci) => ({
          id: `s${slideNum}-t${tableNum}-r${rowNum}-c${ci + 1}`,
          text: Array.from(tc.getElementsByTagNameNS("*", "p")).map(extractParagraphText).filter(Boolean).join("\n"),
        }));
        if (cells.length) {
          rows.push({
            id: `s${slideNum}-t${tableNum}-r${rowNum}`,
            isHeader: rows.length === 0,
            cells,
          });
        }
      }
      if (rows.length) tables.push({ id: `s${slideNum}-t${tableNum}`, rows });
    }

    // Extract text shapes (skipping paragraphs already inside tables).
    const shapes = Array.from(doc?.getElementsByTagNameNS("*", "sp") ?? []);
    for (const sp of shapes) {
      const ph = sp.getElementsByTagNameNS("*", "ph")[0];
      const phType = ph?.getAttribute("type") ?? "";
      const isTitleShape = phType === "title" || phType === "ctrTitle";
      for (const p of Array.from(sp.getElementsByTagNameNS("*", "p"))) {
        const text = extractParagraphText(p);
        if (!text) continue;
        const pPr = p.getElementsByTagNameNS("*", "pPr")[0];
        const level = Number(pPr?.getAttribute("lvl") ?? "0") || 0;
        if (isTitleShape && !title) title = text;
        paragraphs.push({ id: `s${slideNum}-p${paragraphs.length + 1}`, text, level, isTitle: isTitleShape });
      }
    }

    if (!title && paragraphs[0]) {
      title = paragraphs[0].text;
      paragraphs[0].isTitle = true;
    }

    // Resolve linked speaker notes & embedded media images via slide rels.
    const notes: SlideNote[] = [];
    const imageTargetsByRelId = new Map<string, string>();
    const slideBase = name.split("/").at(-1) ?? "";
    const relsDoc = readXml(parts[`ppt/slides/_rels/${slideBase}.rels`]);
    for (const rel of Array.from(relsDoc?.getElementsByTagNameNS("*", "Relationship") ?? [])) {
      const type = rel.getAttribute("Type") ?? "";
      const target = rel.getAttribute("Target") ?? "";
      const targetMode = rel.getAttribute("TargetMode") ?? "";
      if (targetMode === "External") continue;
      const resolved = URL.parse(target, "https://deck.invalid/ppt/slides/");
      const resolvedPath = resolved?.origin === "https://deck.invalid" ? resolved.pathname.slice(1) : "";
      if (!resolvedPath) continue;

      if (type.includes("notesSlide")) {
        const noteDoc = readXml(parts[resolvedPath]);
        for (const p of Array.from(noteDoc?.getElementsByTagNameNS("*", "p") ?? [])) {
          const text = extractParagraphText(p);
          if (text && text !== String(slideNum)) {
            notes.push({ id: `s${slideNum}-n${notes.length + 1}`, text });
          }
        }
      } else if (type.endsWith("/image") || type.includes("relationships/image")) {
        const relId = rel.getAttribute("Id") ?? "";
        const canonical = mediaKeyByLower.get(resolvedPath.toLowerCase());
        if (relId && canonical) imageTargetsByRelId.set(relId, canonical);
      }
    }

    if (imageTargetsByRelId.size > 0) {
      const seenMedia = new Set<string>();
      for (const pic of Array.from(doc?.getElementsByTagNameNS("*", "pic") ?? [])) {
        const cNvPr = pic.getElementsByTagNameNS("*", "cNvPr")[0];
        const alt = (cNvPr?.getAttribute("descr") || cNvPr?.getAttribute("name") || "").trim();
        for (const blip of Array.from(pic.getElementsByTagNameNS("*", "blip"))) {
          const rId =
            Array.from(blip.attributes).find((attr) => attr.localName === "embed" && !!attr.namespaceURI)?.value ?? "";
          const mediaKey = imageTargetsByRelId.get(rId);
          if (mediaKey && !seenMedia.has(mediaKey)) {
            seenMedia.add(mediaKey);
            images.push({ key: mediaKey, alt });
          }
        }
      }
      for (const mediaKey of imageTargetsByRelId.values()) {
        if (!seenMedia.has(mediaKey)) {
          seenMedia.add(mediaKey);
          images.push({ key: mediaKey, alt: "" });
        }
      }
    }

    return { number: slideNum, title, paragraphs, images, tables, notes };
  });
}

function SlideCard({
  slide,
  total,
  showNotes,
  mediaUrls,
}: {
  slide: ParsedSlide;
  total: number;
  showNotes: boolean;
  mediaUrls: Readonly<Record<string, string>>;
}) {
  const t = useT();
  const bodyItems = slide.paragraphs.filter((p, idx) => !(idx === 0 && p.isTitle && p.text === slide.title));
  const resolvedImages = slide.images.flatMap((img) => {
    const url = mediaUrls[img.key];
    return url ? [{ key: img.key, alt: img.alt, url }] : [];
  });
  return (
    <div className="preview-slide-wrap">
      <article className="preview-slide-sheet">
        <div className="preview-slide-num num">
          {slide.number} / {total}
        </div>
        {slide.title ? <h2 className="preview-slide-title">{slide.title}</h2> : null}
        {bodyItems.length ? (
          <div className="preview-slide-body">
            {bodyItems.map((item) => (
              <p
                key={item.id}
                className={item.isTitle ? "preview-slide-sub" : "preview-slide-p"}
                data-lvl={item.level > 0 ? Math.min(3, item.level) : undefined}
              >
                {item.text}
              </p>
            ))}
          </div>
        ) : !slide.title && !slide.tables.length && !resolvedImages.length ? (
          <p className="preview-meta">{t("preview.slideEmpty")}</p>
        ) : null}
        {resolvedImages.length > 0 ? (
          <div
            className="preview-slide-media"
            style={resolvedImages.length === 1 ? SLIDE_MEDIA_SINGLE_STYLE : SLIDE_MEDIA_GRID_STYLE}
          >
            {resolvedImages.map((img) => (
              <img
                key={img.key}
                src={img.url}
                alt={img.alt || slide.title || ""}
                loading="lazy"
                decoding="async"
                style={resolvedImages.length === 1 ? SLIDE_IMAGE_STYLE : SLIDE_GRID_IMAGE_STYLE}
              />
            ))}
          </div>
        ) : null}
        {slide.tables.map((table) => (
          <table key={table.id} className="preview-slide-table">
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.id}>
                  {row.cells.map((cell) =>
                    row.isHeader ? <th key={cell.id}>{cell.text}</th> : <td key={cell.id}>{cell.text}</td>,
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      </article>
      {showNotes && slide.notes.length > 0 ? (
        <aside className="preview-slide-notes">
          <div className="preview-slide-notes-head">{t("preview.slideNotes")}</div>
          {slide.notes.map((note) => (
            <p key={note.id}>{note.text}</p>
          ))}
        </aside>
      ) : null}
    </div>
  );
}

function Slides({
  parts,
  media,
  limited,
  file,
  name,
  keyboardActive,
}: {
  parts: Record<string, string>;
  media: Record<string, PptxMediaAsset>;
  limited: boolean;
  file: Blob;
  name: string;
  keyboardActive?: boolean | undefined;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const tabHidden = useTabHidden();
  const mediaKeys = useMemo(() => Object.keys(media), [media]);
  const slides = useMemo(() => readSlides(parts, mediaKeys), [parts, mediaKeys]);
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [mode, setMode] = useState<"deck" | "all">("deck");
  const [stripOpen, setStripOpen] = useState(true);
  const [showNotes, setShowNotes] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageScrollRef = useRef<HTMLDivElement>(null);
  const deckFrameRef = useRef<HTMLDivElement>(null);
  const lastKeyRepeatAtRef = useRef(0);

  const stepSlide = useCallback(
    (delta: -1 | 1) => {
      setPage((cur) => Math.max(1, Math.min(slides.length, cur + delta)));
    },
    [slides.length],
  );

  const applySlideSwipeOffset = useCallback((dx: number, interacting: boolean) => {
    const el = deckFrameRef.current;
    if (!el) return;
    if (interacting && Math.abs(dx) > 0.5) {
      const damped = Math.sign(dx) * Math.min(84, Math.abs(dx) * 0.4);
      el.style.transition = "none";
      el.style.transform = `translate3d(${damped}px, 0, 0)`;
      el.style.opacity = String(Math.max(0.72, 1 - Math.abs(damped) / 360));
      el.style.willChange = "transform";
    } else {
      el.style.transition = "";
      el.style.transform = "";
      el.style.opacity = "";
      el.style.willChange = "";
    }
  }, []);

  const swipeGesture = useViewportZoomPan({
    minScale: 1,
    maxScale: 1,
    baseScale: 1,
    allowPanAtBase: false,
    enableMousePan: false,
    disabled: mode !== "deck" || slides.length <= 1,
    onSwipe: (dir) => {
      triggerHaptic(shell?.platform, shell?.ui, "selection");
      stepSlide(dir);
    },
    onSwipeProgress: (dx, meta) => applySlideSwipeOffset(dx, meta.interacting),
  });

  useWheelSwipe(stageScrollRef, {
    enabled: mode === "deck" && slides.length > 1,
    onProgress: (offsetPx, interacting) => applySlideSwipeOffset(offsetPx / 0.4, interacting),
    onSwipe: (dir) => {
      triggerHaptic(shell?.platform, shell?.ui, "selection");
      stepSlide(dir);
    },
  });

  usePreviewKeyboard({
    enabled: mode === "deck" && slides.length > 1 && (keyboardActive ?? !tabHidden),
    rootRef,
    onKeyDown: (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < 90) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        stepSlide(-1);
      } else if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        if (e.repeat) {
          const now = performance.now();
          if (now - lastKeyRepeatAtRef.current < 90) return;
          lastKeyRepeatAtRef.current = now;
        } else {
          lastKeyRepeatAtRef.current = performance.now();
        }
        stepSlide(1);
      } else if (e.key === "Home") {
        e.preventDefault();
        setPage(1);
      } else if (e.key === "End") {
        e.preventDefault();
        setPage(slides.length);
      }
    },
  });

  useEffect(() => {
    if (tabHidden) {
      setMediaUrls({});
      return;
    }
    const created: Record<string, string> = {};
    for (const [key, asset] of Object.entries(media)) {
      created[key] = URL.createObjectURL(asset.blob);
    }
    setMediaUrls(created);
    return () => {
      for (const url of Object.values(created)) {
        URL.revokeObjectURL(url);
      }
    };
  }, [media, tabHidden]);

  const slide = slides[page - 1];
  const hasAnyNotes = useMemo(() => slides.some((s) => s.notes.length > 0), [slides]);
  const { hasHost } = usePreviewHeaderState();

  const buildMenu = () => [
    {
      label: t("preview.slideDeck"),
      checked: mode === "deck",
      run: () => setMode("deck"),
    },
    {
      label: t("preview.slideAll"),
      checked: mode === "all",
      run: () => setMode("all"),
    },
    ...(hasAnyNotes
      ? [
          { sep: true as const },
          {
            label: t("preview.slideNotes"),
            checked: showNotes,
            run: () => setShowNotes((v) => !v),
          },
        ]
      : []),
    ...(!hasHost
      ? [
          { sep: true as const },
          {
            label: t("preview.download"),
            icon: "download" as const,
            run: () => triggerBlobDownload(file, name),
          },
        ]
      : []),
  ];

  usePreviewHeaderMenu("slides", slide ? buildMenu : null);

  if (!slide) return <PreviewStatus error={t(limited ? "preview.officeLimited" : "preview.officeError")} />;

  return (
    <div ref={rootRef} className="preview-body" tabIndex={-1}>
      <PreviewHeaderControls standaloneMenu={buildMenu}>
        {mode === "deck" ? (
          <>
            {slides.length > 1 ? (
              <button
                type="button"
                className="ibtn sm"
                aria-pressed={stripOpen}
                data-tip={t("preview.slideList")}
                aria-label={t("preview.slideList")}
                onClick={() => setStripOpen((v) => !v)}
              >
                <Icon name="panels" cls="sm" />
              </button>
            ) : null}
            <PreviewPager page={page} pages={slides.length} onChange={setPage} />
          </>
        ) : null}
      </PreviewHeaderControls>
      {limited ? <div className="preview-notice">{t("preview.officeLimited")}</div> : null}

      <div className="doc-stage" data-toc={mode === "deck" && stripOpen && slides.length > 1 ? "open" : "closed"}>
        {mode === "deck" && stripOpen && slides.length > 1 ? (
          <nav className="doc-toc slide-strip" aria-label={t("preview.slideList")}>
            <div className="doc-toc-head">{t("preview.slideList")}</div>
            <ul>
              {slides.map((item) => {
                const excerpt = item.paragraphs
                  .filter((p, idx) => !(idx === 0 && p.isTitle && p.text === item.title))
                  .slice(0, 2);
                const thumbUrl = item.images[0] ? mediaUrls[item.images[0].key] : undefined;
                return (
                  <li key={item.number}>
                    <button
                      type="button"
                      className="slide-strip-card"
                      aria-current={item.number === page ? "location" : undefined}
                      onClick={() => setPage(item.number)}
                    >
                      <span className="slide-strip-mini">
                        <span className="slide-strip-num num">{item.number}</span>
                        <span className="slide-strip-title">{item.title || t("preview.slideEmpty")}</span>
                        {excerpt.length ? (
                          <span className="slide-strip-lines">
                            {excerpt.map((p) => (
                              <span key={p.id}>{p.text}</span>
                            ))}
                          </span>
                        ) : thumbUrl ? (
                          <img src={thumbUrl} alt="" loading="lazy" decoding="async" style={STRIP_THUMB_IMG_STYLE} />
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        ) : null}

        <div
          ref={stageScrollRef}
          className="preview-scroll preview-slide"
          data-deck={mode === "deck" ? "true" : undefined}
          data-gesture-lock={mode === "deck" && slides.length > 1 ? "all" : undefined}
          onPointerDown={mode === "deck" ? swipeGesture.onPointerDown : undefined}
          onPointerMove={mode === "deck" ? swipeGesture.onPointerMove : undefined}
          onPointerUp={mode === "deck" ? swipeGesture.onPointerUp : undefined}
          onPointerCancel={mode === "deck" ? swipeGesture.onPointerCancel : undefined}
        >
          {mode === "deck" ? (
            <div ref={deckFrameRef} className="preview-slide-deck-frame">
              <SlideCard slide={slide} total={slides.length} showNotes={showNotes} mediaUrls={mediaUrls} />
            </div>
          ) : (
            <div className="preview-slide-all">
              {slides.map((item) => (
                <SlideCard
                  key={item.number}
                  slide={item}
                  total={slides.length}
                  showNotes={showNotes}
                  mediaUrls={mediaUrls}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
