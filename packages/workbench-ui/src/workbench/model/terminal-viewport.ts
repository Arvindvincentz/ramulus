import type { ITerminalDimensions } from "@xterm/addon-fit";
import type { IBuffer, Terminal } from "@xterm/xterm";

// xterm's WebGL viewport uses CSS cells × DPR, while its backing canvas
// follows the browser's device pixel box. Allow pixel-edge rounding only.
export function terminalPixelScaleMatches(
  css: ResizeObserverSize | undefined,
  pixels: ResizeObserverSize | undefined,
  dpr: number,
): boolean {
  if (!css || !pixels || !pixels.inlineSize || !pixels.blockSize) return true;
  return (
    Math.abs(css.inlineSize * dpr - pixels.inlineSize) <= 1 && Math.abs(css.blockSize * dpr - pixels.blockSize) <= 1
  );
}

// A double-width glyph that would straddle a wrap leaves the last cell empty.
function wrappedWidth(buffer: IBuffer, row: number, cols: number) {
  const last = buffer.getLine(row)?.getCell(cols - 1);
  if (last?.getWidth() !== 1 || last.getCode() !== 0) return cols;
  return buffer
    .getLine(row + 1)
    ?.getCell(0)
    ?.getWidth() === 2
    ? cols - 1
    : cols;
}

// When xterm 6 trims older rows during reflow, even surviving markers can move
// by the wrong amount. Hard line breaks back from the cursor remain stable.
function historyAnchor(buffer: IBuffer, cols: number, y: number, x = 0) {
  let breaks = 0;
  for (let row = buffer.baseY + buffer.cursorY; row > y; row--) {
    if (!buffer.getLine(row)?.isWrapped) breaks++;
  }
  let offset = x;
  for (let row = y; row > 0 && buffer.getLine(row)?.isWrapped; row--) {
    offset += wrappedWidth(buffer, row - 1, cols);
  }
  return { breaks, offset };
}

function resolveAnchor(buffer: IBuffer, cols: number, { breaks, offset }: ReturnType<typeof historyAnchor>) {
  let row = buffer.baseY + buffer.cursorY;
  while (row > 0 && breaks > 0) {
    if (!buffer.getLine(row)?.isWrapped) breaks--;
    row--;
  }
  while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
  if (breaks > 0 || buffer.getLine(row)?.isWrapped) return null;
  while (buffer.getLine(row + 1)?.isWrapped) {
    const width = wrappedWidth(buffer, row, cols);
    if (offset < width) break;
    offset -= width;
    row++;
  }
  return { row, col: offset };
}

export function fitTerminalViewport(term: Terminal, size: ITerminalDimensions | undefined, keepMatch = false): void {
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
  if (term.cols === size.cols && term.rows === size.rows) return;

  const buffer = term.buffer.active;
  const previousTop = buffer.viewportY;
  const anchor = previousTop < buffer.baseY ? historyAnchor(buffer, term.cols, previousTop) : null;
  const selection = keepMatch && buffer.type === "normal" ? term.getSelectionPosition() : undefined;
  const match =
    selection && selection.start.y <= buffer.baseY + buffer.cursorY
      ? historyAnchor(buffer, term.cols, selection.start.y, selection.start.x)
      : null;
  const previousCols = term.cols;
  term.resize(size.cols, size.rows);
  if (buffer.type !== "normal") return;
  // A row change clears xterm's selection. Without a starting position, the
  // search addon's delayed refresh silently selects the last hit in history.
  if (match && selection) {
    const point = resolveAnchor(buffer, term.cols, match);
    const length = (selection.end.y - selection.start.y) * previousCols + selection.end.x - selection.start.x;
    if (point && point.col < term.cols) term.select(point.col, point.row, length);
    else term.clearSelection();
  }
  if (!anchor) {
    // After a manual return to the tail, xterm 6 can keep the scrollbar at
    // the old maximum when wrapping adds rows. The next wheel tick then jumps
    // back there. Sync its range and restore follow mode in the same paint.
    if (buffer.baseY > previousTop) {
      term.scrollLines(-1);
      term.scrollToBottom();
    }
    return;
  }

  const target = Math.min(resolveAnchor(buffer, term.cols, anchor)?.row ?? 0, buffer.baseY);
  if (buffer.viewportY === target && previousTop === target) return;
  // xterm 6 still applies the first delta to the pre-fit scrollbar, even
  // when the buffer has already clamped viewportY to the new base. If
  // only the height changed, one step also forces the range to sync.
  term.scrollLines(target === previousTop ? -1 : target - previousTop);
  if (buffer.viewportY !== target) term.scrollToLine(target);
}
