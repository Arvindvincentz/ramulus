import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchNativeKeyboardEvent } from "../shell/keyboard.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { applyTerminalModifiers, TerminalAccessoryBar } from "../workbench/TerminalAccessoryBar.tsx";
import { BottomSheet, rubberBandOffset, type SheetDetent } from "./BottomSheet.tsx";
import { CoachHint } from "./CoachHint.tsx";
import { PullToRefresh } from "./PullToRefresh.tsx";
import { alignmentPatternPositions, encodeQrMatrix, QrCode, type QrMatrix } from "./QrCode.tsx";
import { closeAllSwipeableRows, SwipeableRow } from "./SwipeableRow.tsx";
import { useLongPress } from "./use-long-press.ts";
import { useViewportZoomPan, type ViewportTransform } from "./use-viewport-zoom-pan.ts";

afterEach(() => {
  closeAllSwipeableRows();
  vi.useRealTimers();
  cleanup();
});

function pointerInit(init: {
  pointerId?: number;
  pointerType?: string;
  clientX?: number;
  clientY?: number;
  button?: number;
}): PointerEventInit {
  return {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    pointerId: init.pointerId ?? 1,
    pointerType: init.pointerType ?? "touch",
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  };
}

// ── Independent ISO/IEC 18004 QR Code verifier & decoder ─────────────────────

const VERIFY_ECC_PER_BLOCK_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const VERIFY_NUM_BLOCKS_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

function gfMul(a: number, b: number): number {
  let p = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) p ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi !== 0) x ^= 0x1d;
    y >>>= 1;
  }
  return p;
}

function gfPowAlpha(exp: number): number {
  let v = 1;
  for (let i = 0; i < exp; i++) v = gfMul(v, 2);
  return v;
}

function evalPolyGf(coeffs: readonly number[], x: number): number {
  // coeffs[0] is highest-degree term
  let acc = 0;
  for (const c of coeffs) {
    acc = gfMul(acc, x) ^ c;
  }
  return acc;
}

function bchRemainder(val: number, poly: number, dataBits: number, totalBits: number): number {
  let rem = val;
  const shift = totalBits - dataBits;
  for (let i = totalBits - 1; i >= shift; i--) {
    if (((rem >>> i) & 1) !== 0) {
      rem ^= poly << (i - shift);
    }
  }
  return rem;
}

function verifyAndDecodeQrMatrix(qr: QrMatrix): { version: number; mask: number; decoded: string } {
  const { version, size, modules } = qr;
  expect(size).toBe(17 + version * 4);
  expect(modules.length).toBe(size);

  const at = (r: number, c: number) => Boolean(modules[r]?.[c]);
  const isFunc = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const markFn = (r: number, c: number) => {
    const row = isFunc[r];
    if (row && c >= 0 && c < size) row[c] = true;
  };

  // 1. Verify all 3 finder patterns + light separators
  const checkFinder = (cr: number, cc: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = cr + dr;
        const c = cc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        expect(at(r, c)).toBe(dist !== 2 && dist !== 4);
        markFn(r, c);
      }
    }
  };
  checkFinder(3, 3);
  checkFinder(3, size - 4);
  checkFinder(size - 4, 3);

  // 2. Verify timing patterns
  for (let i = 8; i < size - 8; i++) {
    expect(at(6, i)).toBe(i % 2 === 0);
    expect(at(i, 6)).toBe(i % 2 === 0);
  }
  for (let i = 0; i < size; i++) {
    markFn(6, i);
    markFn(i, 6);
  }

  // 3. Verify alignment patterns
  const align = alignmentPatternPositions(version);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
        continue;
      }
      const cr = align[i] ?? 0;
      const cc = align[j] ?? 0;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          expect(at(cr + dr, cc + dc)).toBe(Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          markFn(cr + dr, cc + dc);
        }
      }
    }
  }

  // 4. Verify dark module
  expect(at(4 * version + 9, 8)).toBe(true);
  markFn(4 * version + 9, 8);

  // 5. Verify both copies of Format Information + BCH(15, 5)
  let fmt1 = 0;
  for (let i = 0; i <= 5; i++) {
    fmt1 |= (at(i, 8) ? 1 : 0) << i;
    markFn(i, 8);
  }
  fmt1 |= (at(7, 8) ? 1 : 0) << 6;
  markFn(7, 8);
  fmt1 |= (at(8, 8) ? 1 : 0) << 7;
  markFn(8, 8);
  fmt1 |= (at(8, 7) ? 1 : 0) << 8;
  markFn(8, 7);
  for (let i = 9; i < 15; i++) {
    fmt1 |= (at(8, 14 - i) ? 1 : 0) << i;
    markFn(8, 14 - i);
  }

  let fmt2 = 0;
  for (let i = 0; i < 8; i++) {
    fmt2 |= (at(8, size - 1 - i) ? 1 : 0) << i;
    markFn(8, size - 1 - i);
  }
  for (let i = 8; i < 15; i++) {
    fmt2 |= (at(size - 15 + i, 8) ? 1 : 0) << i;
    markFn(size - 15 + i, 8);
  }

  expect(fmt1).toBe(fmt2);
  const unmaskedFmt = fmt1 ^ 0x5412;
  expect(bchRemainder(unmaskedFmt, 0x537, 5, 15)).toBe(0);
  const eccBits = (unmaskedFmt >>> 13) & 0b11;
  const decodedMask = (unmaskedFmt >>> 10) & 0b111;
  expect(eccBits).toBe(0b00); // Level M
  expect(decodedMask).toBe(qr.mask);

  // 6. Verify both copies of Version Information + BCH(18, 6) for version >= 7
  if (version >= 7) {
    let vTopRight = 0;
    let vBottomLeft = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      vTopRight |= (at(b, a) ? 1 : 0) << i;
      vBottomLeft |= (at(a, b) ? 1 : 0) << i;
      markFn(b, a);
      markFn(a, b);
    }
    expect(vTopRight).toBe(vBottomLeft);
    expect(bchRemainder(vTopRight, 0x1f25, 6, 18)).toBe(0);
    expect(vTopRight >>> 12).toBe(version);
  }

  // 7. Unmask & read zigzag bits
  const maskBit = (r: number, c: number): boolean => {
    switch (decodedMask) {
      case 0:
        return (r + c) % 2 === 0;
      case 1:
        return r % 2 === 0;
      case 2:
        return c % 3 === 0;
      case 3:
        return (r + c) % 3 === 0;
      case 4:
        return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5:
        return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7:
        return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default:
        return false;
    }
  };

  const bits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r]?.[c]) continue;
        const bit = at(r, c) !== maskBit(r, c) ? 1 : 0;
        bits.push(bit);
      }
    }
    upward = !upward;
  }

  const totalCw = Math.floor(bits.length / 8);
  const codewords: number[] = [];
  for (let i = 0; i < totalCw; i++) {
    let cw = 0;
    for (let b = 0; b < 8; b++) cw = (cw << 1) | (bits[i * 8 + b] ?? 0);
    codewords.push(cw);
  }

  // 8. De-interleave & verify EVERY Reed-Solomon block syndrome === 0 across alpha^0 .. alpha^(ecPerBlock-1)
  const numBlocks = VERIFY_NUM_BLOCKS_M[version] ?? 1;
  const ecPerBlock = VERIFY_ECC_PER_BLOCK_M[version] ?? 10;
  const numShort = numBlocks - (totalCw % numBlocks);
  const shortTotal = Math.floor(totalCw / numBlocks);
  const shortData = shortTotal - ecPerBlock;

  const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
  const eccBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
  let cursor = 0;
  for (let i = 0; i < shortData; i++) {
    for (let b = 0; b < numBlocks; b++) dataBlocks[b]?.push(codewords[cursor++] ?? 0);
  }
  for (let b = numShort; b < numBlocks; b++) dataBlocks[b]?.push(codewords[cursor++] ?? 0);
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) eccBlocks[b]?.push(codewords[cursor++] ?? 0);
  }
  expect(cursor).toBe(totalCw);

  for (let b = 0; b < numBlocks; b++) {
    const fullBlock = [...(dataBlocks[b] ?? []), ...(eccBlocks[b] ?? [])];
    for (let rootIdx = 0; rootIdx < ecPerBlock; rootIdx++) {
      expect(evalPolyGf(fullBlock, gfPowAlpha(rootIdx))).toBe(0);
    }
  }

  // 9. Decode Byte-mode payload back to UTF-8 string
  const streamBits: number[] = [];
  for (const block of dataBlocks) {
    for (const cw of block) {
      for (let i = 7; i >= 0; i--) streamBits.push((cw >>> i) & 1);
    }
  }
  let pos = 0;
  const readBits = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | (streamBits[pos++] ?? 0);
    return v;
  };
  const mode = readBits(4);
  expect(mode).toBe(0b0100);
  const countBits = version <= 9 ? 8 : 16;
  const byteLen = readBits(countBits);
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) out[i] = readBits(8);

  return { version, mask: decodedMask, decoded: new TextDecoder().decode(out) };
}

// ── 1. BottomSheet ───────────────────────────────────────────────────────────

describe("BottomSheet", () => {
  it("hands the last finger position to a snap even before the pending frame", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    render(
      <BottomSheet open ariaLabel="Inspector" onClose={() => {}}>
        Files
      </BottomSheet>,
    );
    const sheet = screen.getByRole("dialog");
    const grab = sheet.querySelector<HTMLElement>(".rsheet-grab")!;
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    Object.defineProperty(sheet, "animate", { value: animate });
    Object.defineProperty(sheet, "offsetHeight", { value: 700 });
    fireEvent.pointerDown(grab, pointerInit({ clientY: 400 }));
    fireEvent.pointerMove(grab, pointerInit({ clientY: 340 }));
    fireEvent.pointerUp(grab, pointerInit({ clientY: 308 }));
    expect(animate).toHaveBeenCalledWith(
      [{ transform: "translateY(calc(30% + -92px))" }, { transform: "translateY(var(--rsheet-y, 0%))" }],
      expect.objectContaining({ duration: expect.any(Number) }),
    );
    act(() => vi.advanceTimersToNextFrame());
    expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 0%))");
  });

  it("keeps the closing body painted and follows only its own transform through a reversal", () => {
    vi.useFakeTimers();
    const view = (open: boolean) => (
      <BottomSheet open={open} ariaLabel="Inspector" onClose={() => {}}>
        <div>Files</div>
      </BottomSheet>
    );
    const { rerender } = render(view(true));
    const sheet = screen.getByRole("dialog");
    const files = screen.getByText("Files");
    Object.defineProperty(sheet, "offsetHeight", { value: 720 });
    const transition = (target: Element, type: string, propertyName = "transform") =>
      fireEvent(target, Object.assign(new Event(type, { bubbles: true }), { propertyName }));

    rerender(view(false));
    expect(sheet.hasAttribute("inert")).toBe(true);
    expect(sheet.dataset.sheetAnimating).toBeUndefined();
    transition(sheet, "transitionrun");
    transition(files, "transitionend");
    transition(sheet, "transitionend", "visibility");
    expect(sheet.dataset.sliding).toBe("true");
    act(() => vi.advanceTimersByTime(100));
    expect(files.isConnected).toBe(true);
    rerender(view(true));
    transition(sheet, "transitioncancel");
    expect(sheet.dataset.sliding).toBeUndefined();
    transition(sheet, "transitionrun");
    transition(sheet, "transitionend");
    act(() => vi.advanceTimersByTime(300));
    expect(sheet.dataset.sliding).toBeUndefined();
    expect(sheet.hasAttribute("inert")).toBe(false);
    expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 30%))");
    expect(screen.getByText("Files")).toBe(files);
  });

  it("uses pure transform: translateY (never animating height) and cycles detents on grabber tap", () => {
    const onClose = vi.fn();
    const onDetentChange = vi.fn();
    const onHaptic = vi.fn();

    render(
      <BottomSheet
        open
        onClose={onClose}
        ariaLabel="Inspector"
        detents={["half", "full"]}
        initialDetent="half"
        onDetentChange={onDetentChange}
        onHaptic={onHaptic}
        header={<span>Details</span>}
      >
        <div>Body content</div>
      </BottomSheet>,
    );

    const sheet = screen.getByRole("dialog", { name: "Inspector" });
    expect(sheet.getAttribute("data-detent")).toBe("half");
    expect(sheet.style.height).toBe("");
    expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 30%))");

    // Tap grabber pill -> cycles half -> full
    const pill = screen.getByRole("button", { name: "Resize sheet" });
    fireEvent.click(pill);
    expect(sheet.getAttribute("data-detent")).toBe("full");
    expect(sheet.style.height).toBe("");
    expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 0%))");
    expect(onDetentChange).toHaveBeenCalledWith("full");
    expect(onHaptic).toHaveBeenCalledWith("light");

    // Tap grabber pill again -> cycles full -> half
    fireEvent.click(pill);
    expect(sheet.getAttribute("data-detent")).toBe("half");
    expect(onDetentChange).toHaveBeenCalledWith("half");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on grabber tap in autoHeight single-detent mode and respects closeOnScrim", () => {
    const onClose = vi.fn();
    const onHaptic = vi.fn();

    const { rerender } = render(
      <BottomSheet open onClose={onClose} ariaLabel="Actions" autoHeight closeOnScrim={false} onHaptic={onHaptic}>
        <div>Action item</div>
      </BottomSheet>,
    );

    const scrim = document.querySelector(".rsheet-scrim") as HTMLElement;
    fireEvent.click(scrim);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close sheet" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onHaptic).toHaveBeenCalledWith("light");

    rerender(
      <BottomSheet open onClose={onClose} ariaLabel="Actions" autoHeight closeOnScrim onHaptic={onHaptic}>
        <div>Action item</div>
      </BottomSheet>,
    );
    fireEvent.click(scrim);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("auto-expands a half-detent BottomSheet to full when an editable input inside receives focus", () => {
    const onDetentChange = vi.fn();
    render(
      <BottomSheet
        open
        onClose={() => {}}
        ariaLabel="Inspector"
        detents={["half", "full"]}
        initialDetent="half"
        onDetentChange={onDetentChange}
      >
        <textarea aria-label="Commit message" />
      </BottomSheet>,
    );

    const sheet = screen.getByRole("dialog", { name: "Inspector" });
    expect(sheet.getAttribute("data-detent")).toBe("half");
    const textarea = screen.getByLabelText("Commit message");
    fireEvent.focusIn(textarea);
    expect(sheet.getAttribute("data-detent")).toBe("full");
    expect(onDetentChange).toHaveBeenCalledWith("full");
  });

  it("auto-expands a half-detent BottomSheet to full when the soft keyboard opens without prior focusin", () => {
    const onDetentChange = vi.fn();
    try {
      render(
        <BottomSheet
          open
          onClose={() => {}}
          ariaLabel="Inspector"
          detents={["half", "full"]}
          initialDetent="half"
          onDetentChange={onDetentChange}
        >
          <div>Inspector content</div>
        </BottomSheet>,
      );

      const sheet = screen.getByRole("dialog", { name: "Inspector" });
      expect(sheet.getAttribute("data-detent")).toBe("half");
      expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 30%))");

      act(() => {
        dispatchNativeKeyboardEvent({ height: 320, phase: "open", durationMs: 250 });
      });

      expect(sheet.getAttribute("data-detent")).toBe("full");
      expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 0%))");
      expect(onDetentChange).toHaveBeenCalledWith("full");
    } finally {
      act(() => {
        dispatchNativeKeyboardEvent({ height: 0, phase: "closed", durationMs: 0 });
      });
    }
  });

  it("snaps detents on upward drag, scrubs scrim opacity downward, applies rubber-band, and NEVER closes on pointercancel", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const onClose = vi.fn();
    const onDetentChange = vi.fn();
    const onHaptic = vi.fn();
    const detents: SheetDetent[] = ["peek", "half", "full"];

    render(
      <BottomSheet
        open
        onClose={onClose}
        ariaLabel="Sheet"
        detents={detents}
        initialDetent="half"
        onDetentChange={onDetentChange}
        onHaptic={onHaptic}
      >
        <div>Scrollable body</div>
      </BottomSheet>,
    );

    const sheet = screen.getByRole("dialog", { name: "Sheet" });
    const grab = document.querySelector(".rsheet-grab") as HTMLElement;
    const scrim = document.querySelector(".rsheet-scrim") as HTMLElement;

    // 1. Upward drag past threshold -> snaps half -> full
    fireEvent.pointerDown(grab, pointerInit({ pointerId: 1, clientY: 400 }));
    fireEvent.pointerMove(grab, pointerInit({ pointerId: 1, clientY: 280 }));
    expect(sheet.getAttribute("data-dragging")).toBe("true");
    expect(sheet.style.height).toBe("");
    expect(sheet.style.transform).toContain("translateY(");
    fireEvent.pointerUp(grab, pointerInit({ pointerId: 1, clientY: 280 }));
    expect(sheet.getAttribute("data-detent")).toBe("full");
    expect(onDetentChange).toHaveBeenLastCalledWith("full");

    // 2. Dragging upward past top detent applies logarithmic rubber-band (bounded < raw overshoot)
    expect(rubberBandOffset(100)).toBeGreaterThan(0);
    expect(rubberBandOffset(100)).toBeLessThan(40);
    fireEvent.pointerDown(grab, pointerInit({ pointerId: 2, clientY: 300 }));
    fireEvent.pointerMove(grab, pointerInit({ pointerId: 2, clientY: 100 }));
    act(() => vi.advanceTimersToNextFrame());
    const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(sheet.style.transform);
    expect(match).not.toBeNull();
    const pulledPx = Number(match?.[1] ?? 0);
    expect(pulledPx).toBeLessThan(0);
    expect(Math.abs(pulledPx)).toBeLessThan(50);
    fireEvent.pointerCancel(grab, pointerInit({ pointerId: 2, clientY: 100 }));
    expect(sheet.getAttribute("data-dragging")).toBeNull();

    // 3. Downward drag past lowest detent into dismiss zone, then pointerCancel -> MUST reset and NEVER close!
    fireEvent.pointerDown(grab, pointerInit({ pointerId: 3, clientY: 120 }));
    fireEvent.pointerMove(grab, pointerInit({ pointerId: 3, clientY: 680 }));
    act(() => vi.advanceTimersToNextFrame());
    const scrubbedOpacity = Number(scrim.style.opacity);
    expect(scrubbedOpacity).toBeGreaterThanOrEqual(0);
    expect(scrubbedOpacity).toBeLessThan(1);
    onHaptic.mockClear();
    fireEvent.pointerCancel(grab, pointerInit({ pointerId: 3, clientY: 680 }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onHaptic).not.toHaveBeenCalled();
    expect(sheet.getAttribute("data-detent")).toBe("full");

    // 4. Downward drag on .rsheet-body at scrollTop === 0 hands off seamlessly to step down / dismiss
    const body = document.querySelector(".rsheet-body") as HTMLElement;
    Object.defineProperty(body, "scrollTop", { value: 40, writable: true, configurable: true });
    fireEvent.pointerDown(body, pointerInit({ pointerId: 4, clientY: 200 }));
    fireEvent.pointerMove(body, pointerInit({ pointerId: 4, clientY: 380 }));
    // Should NOT engage while scrolled down
    expect(sheet.getAttribute("data-dragging")).toBeNull();
    fireEvent.pointerUp(body, pointerInit({ pointerId: 4, clientY: 380 }));

    // Now at scrollTop === 0 -> engages and steps down
    Object.defineProperty(body, "scrollTop", { value: 0, writable: true, configurable: true });
    fireEvent.pointerDown(body, pointerInit({ pointerId: 5, clientY: 200 }));
    fireEvent.pointerMove(body, pointerInit({ pointerId: 5, clientY: 220 }));
    expect(sheet.getAttribute("data-dragging")).toBe("true");
    fireEvent.pointerMove(body, pointerInit({ pointerId: 5, clientY: 460 }));
    fireEvent.pointerUp(body, pointerInit({ pointerId: 5, clientY: 460 }));
    expect(sheet.getAttribute("data-detent")).toBe("half");

    // 5. Dragging past dismiss threshold on release closes sheet with light haptic
    onHaptic.mockClear();
    fireEvent.pointerDown(grab, pointerInit({ pointerId: 6, clientY: 100 }));
    fireEvent.pointerMove(grab, pointerInit({ pointerId: 6, clientY: 700 }));
    fireEvent.pointerUp(grab, pointerInit({ pointerId: 6, clientY: 700 }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onHaptic).toHaveBeenCalledWith("light");
  });

  it("does not clobber active GPU keyboard glide transforms when BottomSheet re-renders", () => {
    const { rerender } = render(
      <BottomSheet open onClose={() => {}} ariaLabel="Inspector" detents={["half", "full"]} initialDetent="full">
        <div>Body 1</div>
      </BottomSheet>,
    );
    const sheet = screen.getByRole("dialog", { name: "Inspector" });
    expect(sheet.style.transform).toBe("translateY(var(--rsheet-y, 0%))");

    // Simulate active streaming keyboard glide driven by keyboard-motion.ts
    sheet.dataset.kbGlide = "true";
    sheet.style.transform = "translate3d(0, -184px, 0)";

    // React re-render mid-glide MUST preserve the live compositor transform
    rerender(
      <BottomSheet open onClose={() => {}} ariaLabel="Inspector" detents={["half", "full"]} initialDetent="full">
        <div>Body 2</div>
      </BottomSheet>,
    );
    expect(sheet.style.transform).toBe("translate3d(0, -184px, 0)");

    delete sheet.dataset.kbGlide;
  });

  it("yields to inner scrollable containers on SVG targets, native scroll cancel, mid-gesture scroll, and external release", () => {
    const onClose = vi.fn();
    render(
      <BottomSheet open onClose={onClose} ariaLabel="Inspector" detents={["half", "full"]} initialDetent="full">
        <div className="inner-scroller" data-testid="inner-scroller">
          <svg data-testid="row-svg" viewBox="0 0 16 16" aria-hidden="true">
            <path data-testid="row-path" d="M0 0h16v16H0z" />
          </svg>
        </div>
      </BottomSheet>,
    );

    const sheet = screen.getByRole("dialog", { name: "Inspector" });
    const body = document.querySelector<HTMLElement>(".rsheet-body")!;
    const inner = screen.getByTestId("inner-scroller");
    const svgPath = screen.getByTestId("row-path");

    // 1. Touching an SVG <path> inside a scrolled inner container MUST NOT engage drag or preventDefault touchmove
    Object.defineProperty(body, "scrollTop", { value: 0, writable: true, configurable: true });
    Object.defineProperty(inner, "scrollTop", { value: 180, writable: true, configurable: true });
    fireEvent.pointerDown(svgPath, pointerInit({ pointerId: 31, clientX: 120, clientY: 300 }));
    const tmScrolled = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(tmScrolled, "touches", { value: [{ identifier: 31, clientX: 120, clientY: 340 }] });
    const notPreventedScrolled = svgPath.dispatchEvent(tmScrolled);
    fireEvent.pointerMove(svgPath, pointerInit({ pointerId: 31, clientX: 120, clientY: 380 }));
    expect(notPreventedScrolled).toBe(true);
    expect(sheet.getAttribute("data-dragging")).toBeNull();
    fireEvent.pointerUp(svgPath, pointerInit({ pointerId: 31, clientX: 120, clientY: 380 }));

    // 2. Native scroll takeover (pointercancel while unengaged at scrollTop=0) MUST NOT flash data-sheet-animating or call animate()
    Object.defineProperty(inner, "scrollTop", { value: 0, writable: true, configurable: true });
    const animateSpy = vi.fn(() => ({ cancel: vi.fn(), onfinish: null, oncancel: null }));
    Object.defineProperty(sheet, "animate", { value: animateSpy, configurable: true });
    Object.defineProperty(sheet, "offsetHeight", { value: 760, configurable: true });
    fireEvent.pointerDown(inner, pointerInit({ pointerId: 32, clientX: 120, clientY: 500 }));
    fireEvent.pointerCancel(inner, pointerInit({ pointerId: 32, clientX: 120, clientY: 460 }));
    expect(sheet.dataset.sheetAnimating).toBeUndefined();
    expect(animateSpy).not.toHaveBeenCalled();

    // 3. Starting at scrollTop=0, scrolling inner container mid-gesture, then reversing downward MUST yield without preventDefault
    fireEvent.pointerDown(inner, pointerInit({ pointerId: 33, clientX: 120, clientY: 400 }));
    Object.defineProperty(inner, "scrollTop", { value: 36, writable: true, configurable: true });
    fireEvent.scroll(inner);
    const tmAfterScroll = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(tmAfterScroll, "touches", { value: [{ identifier: 33, clientX: 120, clientY: 440 }] });
    const notPreventedAfterScroll = inner.dispatchEvent(tmAfterScroll);
    fireEvent.pointerMove(inner, pointerInit({ pointerId: 33, clientX: 120, clientY: 460 }));
    expect(notPreventedAfterScroll).toBe(true);
    expect(sheet.getAttribute("data-dragging")).toBeNull();
    fireEvent.pointerUp(inner, pointerInit({ pointerId: 33, clientX: 120, clientY: 460 }));

    // 4. Releasing an unengaged body touch outside .rsheet-body cleans up the pending touchmove listener
    Object.defineProperty(inner, "scrollTop", { value: 0, writable: true, configurable: true });
    fireEvent.pointerDown(inner, pointerInit({ pointerId: 34, clientX: 120, clientY: 200 }));
    fireEvent.pointerUp(window, pointerInit({ pointerId: 34, clientX: 120, clientY: 198 }));
    const tmAfterExternalUp = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(tmAfterExternalUp, "touches", { value: [{ identifier: 35, clientX: 120, clientY: 360 }] });
    expect(inner.dispatchEvent(tmAfterExternalUp)).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });
});

// ── 2. useLongPress ──────────────────────────────────────────────────────────

describe("useLongPress", () => {
  function LongPressHarness({
    onLongPress,
    onClick,
    haptic,
    delayMs = 420,
    moveThresholdPx = 10,
  }: {
    onLongPress: (ev: { x: number; y: number; target: EventTarget | null }) => void;
    onClick: () => void;
    haptic?: () => void;
    delayMs?: number;
    moveThresholdPx?: number;
  }) {
    const { pressing, ...handlers } = useLongPress({
      onLongPress,
      delayMs,
      moveThresholdPx,
      ...(haptic ? { haptic } : {}),
    });
    return (
      <button
        type="button"
        data-testid="lp-target"
        data-pressing={pressing ? "true" : "false"}
        {...handlers}
        onClick={onClick}
      >
        Hold me
      </button>
    );
  }

  it("activates on touch/pen, sets pressing at 120ms, fires at 420ms, and suppresses trailing click", () => {
    vi.useFakeTimers();
    const onLongPress = vi.fn();
    const onClick = vi.fn();
    const haptic = vi.fn();

    render(<LongPressHarness onLongPress={onLongPress} onClick={onClick} haptic={haptic} />);
    const btn = screen.getByTestId("lp-target");

    // Mouse pointer is completely ignored
    fireEvent.pointerDown(btn, pointerInit({ pointerType: "mouse", clientX: 50, clientY: 60 }));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onLongPress).not.toHaveBeenCalled();
    expect(btn.getAttribute("data-pressing")).toBe("false");

    // Touch pointer activates anticipation at 120ms and fires at 420ms
    fireEvent.pointerDown(btn, pointerInit({ pointerId: 2, pointerType: "touch", clientX: 80, clientY: 90 }));
    act(() => {
      vi.advanceTimersByTime(119);
    });
    expect(btn.getAttribute("data-pressing")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(btn.getAttribute("data-pressing")).toBe("true");
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(onLongPress.mock.calls[0]?.[0]).toMatchObject({ x: 80, y: 90, target: btn });
    expect(haptic).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute("data-pressing")).toBe("false");

    // Trailing click immediately after long press MUST be suppressed
    fireEvent.pointerUp(btn, pointerInit({ pointerId: 2, pointerType: "touch", clientX: 80, clientY: 90 }));
    fireEvent.click(btn, { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();

    // A later normal tap works normally
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("consumes only the original release over a newly focused menu after a capture transfer", () => {
    vi.useFakeTimers();
    const onLongPress = vi.fn();
    const action = vi.fn();
    render(
      <>
        <LongPressHarness onLongPress={onLongPress} onClick={vi.fn()} />
        <button type="button" onClick={action}>
          Rename
        </button>
      </>,
    );
    const row = screen.getByTestId("lp-target");
    const menu = screen.getByText("Rename");
    fireEvent.pointerDown(row, pointerInit({ pointerId: 10 }));
    fireEvent.pointerUp(document.body, pointerInit({ pointerId: 10 }));
    fireEvent.pointerDown(row, pointerInit({ pointerId: 11 }));
    act(() => vi.advanceTimersByTime(480));
    expect(onLongPress).toHaveBeenCalledOnce();
    fireEvent.pointerUp(row, pointerInit({ pointerId: 11 }));
    fireEvent.blur(menu);
    fireEvent.click(menu, { detail: 1 });
    expect(action).not.toHaveBeenCalled();
    fireEvent.pointerDown(row, pointerInit({ pointerId: 12 }));
    act(() => vi.advanceTimersByTime(850));
    fireEvent.pointerUp(row, pointerInit({ pointerId: 12 }));
    fireEvent.click(menu, { detail: 0 });
    fireEvent.pointerDown(menu, pointerInit({ pointerId: 13 }));
    fireEvent.click(menu, { detail: 1 });
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("cancels on >10px movement, second touch pointer, or pointercancel", () => {
    vi.useFakeTimers();
    const onLongPress = vi.fn();
    const onClick = vi.fn();

    render(<LongPressHarness onLongPress={onLongPress} onClick={onClick} />);
    const btn = screen.getByTestId("lp-target");

    // 1. Move > 10px cancels
    fireEvent.pointerDown(btn, pointerInit({ pointerId: 1, pointerType: "touch", clientX: 100, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(btn.getAttribute("data-pressing")).toBe("true");
    fireEvent.pointerMove(btn, pointerInit({ pointerId: 1, pointerType: "touch", clientX: 112, clientY: 100 }));
    expect(btn.getAttribute("data-pressing")).toBe("false");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(onLongPress).not.toHaveBeenCalled();
    fireEvent.pointerUp(btn, pointerInit({ pointerId: 1, pointerType: "touch", clientX: 112, clientY: 100 }));

    // 2. 2nd pointer cancels
    fireEvent.pointerDown(btn, pointerInit({ pointerId: 2, pointerType: "touch", clientX: 100, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(btn.getAttribute("data-pressing")).toBe("true");
    fireEvent.pointerDown(btn, pointerInit({ pointerId: 3, pointerType: "touch", clientX: 150, clientY: 100 }));
    expect(btn.getAttribute("data-pressing")).toBe("false");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(onLongPress).not.toHaveBeenCalled();
    fireEvent.pointerUp(btn, pointerInit({ pointerId: 2, pointerType: "touch" }));
    fireEvent.pointerUp(btn, pointerInit({ pointerId: 3, pointerType: "touch" }));

    // 3. pointercancel cancels
    fireEvent.pointerDown(btn, pointerInit({ pointerId: 4, pointerType: "pen", clientX: 100, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(btn.getAttribute("data-pressing")).toBe("true");
    fireEvent.pointerCancel(btn, pointerInit({ pointerId: 4, pointerType: "pen", clientX: 100, clientY: 100 }));
    expect(btn.getAttribute("data-pressing")).toBe("false");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });
});

// ── 3. SwipeableRow ──────────────────────────────────────────────────────────

describe("SwipeableRow", () => {
  it("reveals actions on horizontal swipe, auto-commits full swipe >55%, enforces singleton open, and ignores vertical/cancel", () => {
    const onPinA = vi.fn();
    const onArchiveA = vi.fn();
    const onArchiveB = vi.fn();
    const onHaptic = vi.fn();

    render(
      <div>
        <SwipeableRow
          id="row-a"
          leftActions={[{ id: "pin", label: "Pin", icon: "pin", tone: "accent", onTrigger: onPinA }]}
          rightActions={[{ id: "archive", label: "Archive", icon: "archive", tone: "danger", onTrigger: onArchiveA }]}
          onHaptic={onHaptic}
        >
          <div data-testid="content-a">Agent A</div>
        </SwipeableRow>
        <SwipeableRow
          id="row-b"
          rightActions={[{ id: "archive", label: "Archive", icon: "archive", tone: "danger", onTrigger: onArchiveB }]}
          onHaptic={onHaptic}
        >
          <div data-testid="content-b">Agent B</div>
        </SwipeableRow>
      </div>,
    );

    const rowA = document.querySelector('[data-swipe-id="row-a"]') as HTMLElement;
    const rowB = document.querySelector('[data-swipe-id="row-b"]') as HTMLElement;
    const contentA = rowA.querySelector(".swipe-content") as HTMLElement;
    const contentB = rowB.querySelector(".swipe-content") as HTMLElement;

    // Vertical scroll does NOT engage swipe
    fireEvent.pointerDown(contentA, pointerInit({ pointerId: 1, clientX: 200, clientY: 100 }));
    fireEvent.pointerMove(contentA, pointerInit({ pointerId: 1, clientX: 192, clientY: 160 }));
    expect(rowA.getAttribute("data-dragging")).toBeNull();
    fireEvent.pointerUp(contentA, pointerInit({ pointerId: 1, clientX: 192, clientY: 160 }));
    expect(rowA.getAttribute("data-swipe-open")).toBeNull();

    // Horizontal swipe left opens Row A right tray
    fireEvent.pointerDown(contentA, pointerInit({ pointerId: 2, clientX: 240, clientY: 100 }));
    fireEvent.pointerMove(contentA, pointerInit({ pointerId: 2, clientX: 170, clientY: 102 }));
    fireEvent.pointerUp(contentA, pointerInit({ pointerId: 2, clientX: 170, clientY: 102 }));
    expect(rowA.getAttribute("data-swipe-open")).toBe("right");
    expect(onHaptic).toHaveBeenCalledWith("selection");

    // Opening Row B closes Row A via singleton coordinator
    fireEvent.pointerDown(contentB, pointerInit({ pointerId: 3, clientX: 240, clientY: 200 }));
    expect(rowA.getAttribute("data-swipe-open")).toBeNull();
    fireEvent.pointerMove(contentB, pointerInit({ pointerId: 3, clientX: 160, clientY: 200 }));
    fireEvent.pointerUp(contentB, pointerInit({ pointerId: 3, clientX: 160, clientY: 200 }));
    expect(rowB.getAttribute("data-swipe-open")).toBe("right");

    // Clicking revealed Archive button triggers action and closes Row B
    fireEvent.click(rowB.querySelector(".swipe-act") as HTMLElement);
    expect(onArchiveB).toHaveBeenCalledTimes(1);
    expect(rowB.getAttribute("data-swipe-open")).toBeNull();

    // Full swipe right (>55% of default 360px = >198px) arms haptic("medium") and auto-commits Pin on release
    onHaptic.mockClear();
    fireEvent.pointerDown(contentA, pointerInit({ pointerId: 4, clientX: 20, clientY: 100 }));
    fireEvent.pointerMove(contentA, pointerInit({ pointerId: 4, clientX: 250, clientY: 102 }));
    expect(rowA.getAttribute("data-swipe-armed")).toBe("left");
    expect(onHaptic).toHaveBeenCalledWith("medium");
    fireEvent.pointerUp(contentA, pointerInit({ pointerId: 4, clientX: 250, clientY: 102 }));
    expect(onPinA).toHaveBeenCalledTimes(1);
    expect(rowA.getAttribute("data-swipe-open")).toBeNull();

    // Full swipe left followed by pointerCancel NEVER commits Archive
    fireEvent.pointerDown(contentA, pointerInit({ pointerId: 5, clientX: 300, clientY: 100 }));
    fireEvent.pointerMove(contentA, pointerInit({ pointerId: 5, clientX: 40, clientY: 100 }));
    fireEvent.pointerCancel(contentA, pointerInit({ pointerId: 5, clientX: 40, clientY: 100 }));
    expect(onArchiveA).not.toHaveBeenCalled();
    expect(rowA.getAttribute("data-swipe-open")).toBeNull();
  });

  it("keeps a long drag outside React after axis lock and cancels an armed action on a second contact", () => {
    const trigger = vi.fn();
    const commit = vi.fn();
    render(
      <Profiler id="row" onRender={commit}>
        <SwipeableRow id="motion" rightActions={[{ id: "archive", label: "Archive", onTrigger: trigger }]}>
          Item
        </SwipeableRow>
      </Profiler>,
    );
    const el = document.querySelector<HTMLElement>(".swipe-content")!;
    fireEvent.pointerDown(el, pointerInit({ clientX: 300 }));
    fireEvent.pointerMove(el, pointerInit({ clientX: 280 }));
    commit.mockClear();
    for (const x of [276, 265, 250, 225, 202]) fireEvent.pointerMove(el, pointerInit({ clientX: x }));
    expect(commit).not.toHaveBeenCalled();
    fireEvent.pointerMove(el, pointerInit({ clientX: 50 }));
    fireEvent.pointerDown(el, { ...pointerInit({ pointerId: 2, clientX: 50 }), isPrimary: false });
    fireEvent.pointerUp(el, pointerInit({ clientX: 50 }));
    expect(trigger).not.toHaveBeenCalled();
    expect(el.style.transform).toBe("");
  });

  it("clips hidden swipe trays cleanly at rest, supports compact pill rows, and ignores draggable/input targets", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const onSteer = vi.fn();
    const onWithdraw = vi.fn();

    render(
      <SwipeableRow
        id="row-compact"
        compact
        rightActions={[
          { id: "steer", label: "立即引导", icon: "bolt", tone: "accent", onTrigger: onSteer },
          { id: "withdraw", label: "撤回", icon: "x", tone: "danger", onTrigger: onWithdraw },
        ]}
      >
        <div>
          <span data-testid="grip" draggable>
            grip
          </span>
          <input data-testid="field" defaultValue="hello" />
          <span data-testid="body">继续</span>
        </div>
      </SwipeableRow>,
    );

    const row = document.querySelector('[data-swipe-id="row-compact"]') as HTMLElement;
    const rightTray = row.querySelector(".swipe-actions.is-right") as HTMLElement;
    const content = row.querySelector(".swipe-content") as HTMLElement;

    expect(row.classList.contains("is-compact")).toBe(true);
    // At rest, tray is hidden and fully clipped so it never bleeds behind transparent rows.
    expect(rightTray.getAttribute("aria-hidden")).toBe("true");
    expect(rightTray.style.width).toBe("188px");
    expect(rightTray.style.clipPath).toBe("inset(0 0 0 188px)");

    // Starting a drag on a draggable grip or input must NOT engage swipe.
    const grip = screen.getByTestId("grip");
    fireEvent.pointerDown(grip, pointerInit({ pointerId: 10, clientX: 240, clientY: 50 }));
    fireEvent.pointerMove(grip, pointerInit({ pointerId: 10, clientX: 120, clientY: 50 }));
    fireEvent.pointerUp(grip, pointerInit({ pointerId: 10, clientX: 120, clientY: 50 }));
    expect(row.getAttribute("data-swipe-open")).toBeNull();

    const field = screen.getByTestId("field");
    fireEvent.pointerDown(field, pointerInit({ pointerId: 11, clientX: 240, clientY: 50 }));
    fireEvent.pointerMove(field, pointerInit({ pointerId: 11, clientX: 120, clientY: 50 }));
    fireEvent.pointerUp(field, pointerInit({ pointerId: 11, clientX: 120, clientY: 50 }));
    expect(row.getAttribute("data-swipe-open")).toBeNull();

    // Swiping left on the row reveals the exact exposed slice and opens cleanly to 0px clip.
    fireEvent.pointerDown(content, pointerInit({ pointerId: 12, clientX: 260, clientY: 50 }));
    fireEvent.pointerMove(content, pointerInit({ pointerId: 12, clientX: 190, clientY: 51 }));
    act(() => vi.advanceTimersToNextFrame());
    expect(rightTray.getAttribute("aria-hidden")).toBeNull();
    expect(rightTray.style.clipPath).toBe("inset(0 0 0 118px)");
    fireEvent.pointerUp(content, pointerInit({ pointerId: 12, clientX: 190, clientY: 51 }));
    expect(row.getAttribute("data-swipe-open")).toBe("right");
    expect(rightTray.style.clipPath).toBe("inset(0 0 0 0px)");

    // Full swipe left past 55% commits the OUTERMOST trailing action (`withdraw`), NOT the inner `steer` action!
    fireEvent.pointerDown(content, pointerInit({ pointerId: 13, clientX: 300, clientY: 50 }));
    fireEvent.pointerMove(content, pointerInit({ pointerId: 13, clientX: 40, clientY: 50 }));
    expect(row.getAttribute("data-swipe-armed")).toBe("right");
    fireEvent.pointerUp(content, pointerInit({ pointerId: 13, clientX: 40, clientY: 50 }));
    expect(onWithdraw).toHaveBeenCalledTimes(1);
    expect(onSteer).not.toHaveBeenCalled();
  });

  it("does not arm or auto-commit a disabled outermost swipe action while still allowing tap feedback", () => {
    const onPin = vi.fn();
    const onBlockedArchive = vi.fn();
    render(
      <SwipeableRow
        id="row-disabled-outer"
        rightActions={[
          { id: "pin", label: "Pin", icon: "pin", tone: "accent", onTrigger: onPin },
          {
            id: "archive",
            label: "Archive",
            icon: "archive",
            tone: "danger",
            disabled: true,
            onTrigger: onBlockedArchive,
          },
        ]}
      >
        <div>Agent Card</div>
      </SwipeableRow>,
    );
    const row = document.querySelector('[data-swipe-id="row-disabled-outer"]') as HTMLElement;
    const content = row.querySelector(".swipe-content") as HTMLElement;

    // Full swipe left does NOT arm or commit when outermost action is disabled; opens tray cleanly instead.
    fireEvent.pointerDown(content, pointerInit({ pointerId: 20, clientX: 300, clientY: 50 }));
    fireEvent.pointerMove(content, pointerInit({ pointerId: 20, clientX: 40, clientY: 50 }));
    expect(row.getAttribute("data-swipe-armed")).toBeNull();
    fireEvent.pointerUp(content, pointerInit({ pointerId: 20, clientX: 40, clientY: 50 }));
    expect(onBlockedArchive).not.toHaveBeenCalled();
    expect(onPin).not.toHaveBeenCalled();
    expect(row.getAttribute("data-swipe-open")).toBe("right");

    const archiveBtn = row.querySelectorAll<HTMLButtonElement>(".swipe-act")[1]!;
    expect(archiveBtn.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(archiveBtn);
    expect(onBlockedArchive).toHaveBeenCalledTimes(1);
  });
});

// ── 4. PullToRefresh ─────────────────────────────────────────────────────────

describe("PullToRefresh", () => {
  it("lets a list own a downward pull inside an inspector, and cancels on a second finger", () => {
    const close = vi.fn();
    const refresh = vi.fn();
    render(
      <BottomSheet open ariaLabel="Files" onClose={close}>
        <PullToRefresh onRefresh={refresh}>Files</PullToRefresh>
      </BottomSheet>,
    );
    const list = document.querySelector<HTMLElement>(".ptr-root")!;
    const point = (clientY: number) => ({ identifier: 1, clientY, clientX: 120 });
    fireEvent.pointerDown(list, pointerInit({ clientY: 80 }));
    fireEvent.touchStart(list, { touches: [point(80)] });
    fireEvent.pointerMove(list, pointerInit({ clientY: 220 }));
    fireEvent.touchMove(list, { touches: [point(220)], cancelable: true });
    expect(list.dataset.ptrState).toBe("armed");
    expect(document.querySelector(".rsheet")?.getAttribute("data-dragging")).toBeNull();
    fireEvent.touchStart(list, { touches: [point(220), { ...point(228), identifier: 2 }] });
    fireEvent.touchEnd(list, { touches: [], changedTouches: [point(220)] });
    fireEvent.pointerUp(list, pointerInit({ clientY: 220 }));
    expect(list.dataset.ptrState).toBe("idle");
    expect(close).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("engages on touch at scrollTop=0, fires threshold haptic, runs async refresh, and aborts cleanly on touchcancel", async () => {
    let resolveRefresh!: () => void;
    const onRefresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const onHaptic = vi.fn();

    render(
      <PullToRefresh onRefresh={onRefresh} threshold={64} onHaptic={onHaptic}>
        <div>List body</div>
      </PullToRefresh>,
    );

    const root = document.querySelector(".ptr-root") as HTMLElement;

    const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", id: number, y: number) => {
      const point = { identifier: id, clientX: 100, clientY: y };
      fireEvent[type](root, {
        touches: type === "touchStart" || type === "touchMove" ? [point] : [],
        changedTouches: [point],
      });
    };
    // 1. Mouse pull is ignored
    fireEvent.pointerDown(root, pointerInit({ pointerId: 1, pointerType: "mouse", clientY: 100 }));
    fireEvent.pointerMove(root, pointerInit({ pointerId: 1, pointerType: "mouse", clientY: 280 }));
    fireEvent.pointerUp(root, pointerInit({ pointerId: 1, pointerType: "mouse", clientY: 280 }));
    expect(onRefresh).not.toHaveBeenCalled();

    // 2. Touch pull when scrolled down (scrollTop > 0) does NOT engage
    Object.defineProperty(root, "scrollTop", { value: 30, writable: true, configurable: true });
    touch("touchStart", 2, 100);
    touch("touchMove", 2, 280);
    expect(root.getAttribute("data-ptr-state")).toBe("idle");
    touch("touchEnd", 2, 280);
    expect(onRefresh).not.toHaveBeenCalled();

    // 3. Touch pull past threshold at scrollTop=0 then pointerCancel aborts cleanly
    Object.defineProperty(root, "scrollTop", { value: 0, writable: true, configurable: true });
    touch("touchStart", 3, 50);
    touch("touchMove", 3, 64); // engages
    touch("touchMove", 3, 210); // crosses threshold
    expect(root.getAttribute("data-ptr-state")).toBe("armed");
    expect(onHaptic).toHaveBeenCalledWith("selection");
    touch("touchCancel", 3, 210);
    expect(root.getAttribute("data-ptr-state")).toBe("idle");
    expect(onRefresh).not.toHaveBeenCalled();

    // 4. Touch pull past threshold + release runs async onRefresh and settles cleanly
    onHaptic.mockClear();
    touch("touchStart", 4, 50);
    touch("touchMove", 4, 64);
    touch("touchMove", 4, 210);
    expect(onHaptic).toHaveBeenCalledWith("selection");
    touch("touchEnd", 4, 210);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(root.getAttribute("data-ptr-state")).toBe("refreshing");

    await act(async () => {
      resolveRefresh();
      await Promise.resolve();
    });
    expect(root.getAttribute("data-ptr-state")).toBe("idle");
  });

  it("never hijacks scroll-up on SVG descendants, scrolled ancestor sheet bodies, or after scroll starts", () => {
    const onRefresh = vi.fn();
    render(
      <BottomSheet open ariaLabel="Files" onClose={() => {}}>
        <PullToRefresh onRefresh={onRefresh}>
          <div className="ptr-row">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path data-testid="ptr-svg-path" d="M0 0h16v16H0z" />
            </svg>
          </div>
        </PullToRefresh>
      </BottomSheet>,
    );

    const sheetBody = document.querySelector<HTMLElement>(".rsheet-body")!;
    const root = document.querySelector<HTMLElement>(".ptr-root")!;
    const svgPath = screen.getByTestId("ptr-svg-path");

    // 1. Scrolled ancestor (.rsheet-body) while .ptr-root.scrollTop === 0 MUST NOT hijack scroll-up
    Object.defineProperty(sheetBody, "scrollTop", { value: 240, writable: true, configurable: true });
    Object.defineProperty(root, "scrollTop", { value: 0, writable: true, configurable: true });
    const pt = (id: number, y: number) => ({ identifier: id, clientX: 100, clientY: y });
    fireEvent.touchStart(svgPath, { touches: [pt(41, 200)], changedTouches: [pt(41, 200)] });
    const tmAncestor = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(tmAncestor, "touches", { value: [pt(41, 280)] });
    expect(svgPath.dispatchEvent(tmAncestor)).toBe(true);
    expect(root.dataset.ptrState).toBe("idle");
    fireEvent.touchEnd(svgPath, { touches: [], changedTouches: [pt(41, 280)] });

    // 2. Scrolled .ptr-root touched on an SVG <path> MUST NOT engage pull-to-refresh
    Object.defineProperty(sheetBody, "scrollTop", { value: 0, writable: true, configurable: true });
    Object.defineProperty(root, "scrollTop", { value: 120, writable: true, configurable: true });
    fireEvent.touchStart(svgPath, { touches: [pt(42, 200)], changedTouches: [pt(42, 200)] });
    const tmSvg = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(tmSvg, "touches", { value: [pt(42, 280)] });
    expect(svgPath.dispatchEvent(tmSvg)).toBe(true);
    expect(root.dataset.ptrState).toBe("idle");
    fireEvent.touchEnd(svgPath, { touches: [], changedTouches: [pt(42, 280)] });

    // 3. Native scroll firing while unengaged aborts pending pull immediately
    Object.defineProperty(root, "scrollTop", { value: 0, writable: true, configurable: true });
    fireEvent.touchStart(svgPath, { touches: [pt(43, 200)], changedTouches: [pt(43, 200)] });
    Object.defineProperty(root, "scrollTop", { value: 24, writable: true, configurable: true });
    fireEvent.scroll(root);
    const tmAfterScroll = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(tmAfterScroll, "touches", { value: [pt(43, 280)] });
    expect(svgPath.dispatchEvent(tmAfterScroll)).toBe(true);
    expect(root.dataset.ptrState).toBe("idle");
    fireEvent.touchEnd(svgPath, { touches: [], changedTouches: [pt(43, 280)] });
    expect(onRefresh).not.toHaveBeenCalled();
  });
});

// ── 5. useViewportZoomPan ────────────────────────────────────────────────────

describe("useViewportZoomPan", () => {
  function ViewportHarness({
    onChange,
    onSingleTap,
    onSwipe,
    onPullDismiss,
  }: {
    onChange?: (t: ViewportTransform) => void;
    onSingleTap?: (pt: { x: number; y: number }) => void;
    onSwipe?: (dir: -1 | 1) => void;
    onPullDismiss?: () => void;
  }) {
    const vp = useViewportZoomPan({
      minScale: 0.5,
      maxScale: 3,
      doubleTapScale: 2,
      ...(onChange ? { onChange } : {}),
      ...(onSingleTap ? { onSingleTap } : {}),
      ...(onSwipe ? { onSwipe } : {}),
      ...(onPullDismiss ? { onPullDismiss } : {}),
    });
    return (
      <div
        data-testid="vp"
        data-scale={vp.transform.scale.toFixed(2)}
        data-x={vp.transform.x.toFixed(1)}
        data-y={vp.transform.y.toFixed(1)}
        data-pinching={vp.pinching ? "true" : "false"}
        onPointerDown={vp.onPointerDown}
        onPointerMove={vp.onPointerMove}
        onPointerUp={vp.onPointerUp}
        onPointerCancel={vp.onPointerCancel}
      />
    );
  }

  it("handles continuous 2-finger focal-point pinch zoom with clamping, 280ms double-tap toggle, and strict pointercancel safety", () => {
    vi.useFakeTimers();
    const onSingleTap = vi.fn();
    const onSwipe = vi.fn();
    const onPullDismiss = vi.fn();

    render(<ViewportHarness onSingleTap={onSingleTap} onSwipe={onSwipe} onPullDismiss={onPullDismiss} />);
    const el = screen.getByTestId("vp");

    // 1. Two-finger pinch centered at (100, 100): dist 100 -> 200 doubles scale to 2.00 keeping focal point pinned!
    fireEvent.pointerDown(el, pointerInit({ pointerId: 1, clientX: 50, clientY: 100 }));
    fireEvent.pointerDown(el, pointerInit({ pointerId: 2, clientX: 150, clientY: 100 }));
    expect(el.getAttribute("data-pinching")).toBe("true");

    fireEvent.pointerMove(el, pointerInit({ pointerId: 1, clientX: 0, clientY: 100 }));
    fireEvent.pointerMove(el, pointerInit({ pointerId: 2, clientX: 200, clientY: 100 }));
    expect(Number(el.getAttribute("data-scale"))).toBeCloseTo(2, 1);
    // Focal point (100, 100): content point u=100, new x = 100 - 100*2 = -100, y = -100
    expect(Number(el.getAttribute("data-x"))).toBeCloseTo(-100, 0);
    expect(Number(el.getAttribute("data-y"))).toBeCloseTo(-100, 0);

    // Extreme pinch clamps to maxScale = 3
    fireEvent.pointerMove(el, pointerInit({ pointerId: 1, clientX: -200, clientY: 100 }));
    fireEvent.pointerMove(el, pointerInit({ pointerId: 2, clientX: 400, clientY: 100 }));
    expect(Number(el.getAttribute("data-scale"))).toBeCloseTo(3, 1);

    fireEvent.pointerUp(el, pointerInit({ pointerId: 1, clientX: -200, clientY: 100 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 2, clientX: 400, clientY: 100 }));
    expect(el.getAttribute("data-pinching")).toBe("false");
    // Lifting pinch fingers must NEVER trigger tap/swipe/dismiss
    expect(onSingleTap).not.toHaveBeenCalled();
    expect(onSwipe).not.toHaveBeenCalled();
    expect(onPullDismiss).not.toHaveBeenCalled();

    // 2. Custom 280ms double-tap while zoomed resets back to 1.0 (0, 0)
    fireEvent.pointerDown(el, pointerInit({ pointerId: 3, clientX: 120, clientY: 80 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 3, clientX: 120, clientY: 80 }));
    act(() => {
      vi.advanceTimersByTime(140);
    });
    fireEvent.pointerDown(el, pointerInit({ pointerId: 4, clientX: 122, clientY: 82 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 4, clientX: 122, clientY: 82 }));
    expect(Number(el.getAttribute("data-scale"))).toBeCloseTo(1, 2);
    expect(Number(el.getAttribute("data-x"))).toBeCloseTo(0, 1);
    expect(Number(el.getAttribute("data-y"))).toBeCloseTo(0, 1);

    // 3. Double-tap at base scale zooms to 2.0 centered on tap coordinate (60, 40) -> (-60, -40)
    act(() => {
      vi.advanceTimersByTime(400);
    });
    fireEvent.pointerDown(el, pointerInit({ pointerId: 5, clientX: 60, clientY: 40 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 5, clientX: 60, clientY: 40 }));
    act(() => {
      vi.advanceTimersByTime(120);
    });
    fireEvent.pointerDown(el, pointerInit({ pointerId: 6, clientX: 60, clientY: 40 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 6, clientX: 60, clientY: 40 }));
    expect(Number(el.getAttribute("data-scale"))).toBeCloseTo(2, 2);
    expect(Number(el.getAttribute("data-x"))).toBeCloseTo(-60, 1);
    expect(Number(el.getAttribute("data-y"))).toBeCloseTo(-40, 1);

    // 4. pointercancel mid-pull / mid-swipe NEVER emits tap, swipe, or pullDismiss
    onSingleTap.mockClear();
    onSwipe.mockClear();
    onPullDismiss.mockClear();
    // Reset to base scale via double-tap
    act(() => {
      vi.advanceTimersByTime(400);
    });
    fireEvent.pointerDown(el, pointerInit({ pointerId: 7, clientX: 60, clientY: 40 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 7, clientX: 60, clientY: 40 }));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerDown(el, pointerInit({ pointerId: 8, clientX: 60, clientY: 40 }));
    fireEvent.pointerUp(el, pointerInit({ pointerId: 8, clientX: 60, clientY: 40 }));
    onSingleTap.mockClear();

    // Large downward pull cancelled -> no pullDismiss
    fireEvent.pointerDown(el, pointerInit({ pointerId: 9, clientX: 100, clientY: 100 }));
    fireEvent.pointerMove(el, pointerInit({ pointerId: 9, clientX: 100, clientY: 260 }));
    fireEvent.pointerCancel(el, pointerInit({ pointerId: 9, clientX: 100, clientY: 260 }));
    expect(onPullDismiss).not.toHaveBeenCalled();
    expect(onSwipe).not.toHaveBeenCalled();
    expect(onSingleTap).not.toHaveBeenCalled();

    // Large horizontal swipe cancelled -> no swipe
    fireEvent.pointerDown(el, pointerInit({ pointerId: 10, clientX: 250, clientY: 100 }));
    fireEvent.pointerMove(el, pointerInit({ pointerId: 10, clientX: 100, clientY: 102 }));
    fireEvent.pointerCancel(el, pointerInit({ pointerId: 10, clientX: 100, clientY: 102 }));
    expect(onSwipe).not.toHaveBeenCalled();
    expect(onSingleTap).not.toHaveBeenCalled();
  });
});

// ── 6. CoachHint ─────────────────────────────────────────────────────────────

describe("CoachHint", () => {
  it("renders once until dismissed and persists seenHints[hintId] = true in UiStore", () => {
    const store = createUiStore(null);
    const onDismiss = vi.fn();

    const { rerender } = render(
      <UiContext.Provider value={store}>
        <CoachHint
          hintId="hint.mobile.longPress"
          text="Long press any card for actions"
          icon="spark"
          onDismiss={onDismiss}
        />
      </UiContext.Provider>,
    );

    expect(screen.getByText("Long press any card for actions")).toBeTruthy();
    expect(store.getState().seenHints["hint.mobile.longPress"]).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(store.getState().seenHints["hint.mobile.longPress"]).toBe(true);
    expect(screen.queryByText("Long press any card for actions")).toBeNull();

    // Remounting with the same store keeps it dismissed, while another hint still shows
    rerender(
      <UiContext.Provider value={store}>
        <CoachHint hintId="hint.mobile.longPress" text="Long press any card for actions" />
        <CoachHint hintId="hint.mobile.sheetPull" text="Drag handle to resize" />
      </UiContext.Provider>,
    );
    expect(screen.queryByText("Long press any card for actions")).toBeNull();
    expect(screen.getByText("Drag handle to resize")).toBeTruthy();
  });
});

// ── 7. QrCode ────────────────────────────────────────────────────────────────

describe("QrCode", () => {
  it("generates ISO/IEC 18004 valid QR matrices with zero Reed-Solomon syndrome for short pair URL, UTF-8 text, and 400+ char invite token", () => {
    const shortUrl = "https://mac.local:8765/pair#A1B2-C3D4-E5F6";
    const shortQr = encodeQrMatrix(shortUrl);
    expect(shortQr.version).toBeLessThanOrEqual(4);
    const shortVerified = verifyAndDecodeQrMatrix(shortQr);
    expect(shortVerified.decoded).toBe(shortUrl);

    const utf8Text = "https://ramulus.local/pair#工作区-αβγ";
    const utf8Verified = verifyAndDecodeQrMatrix(encodeQrMatrix(utf8Text));
    expect(utf8Verified.decoded).toBe(utf8Text);

    // 412-character ramulus-invite: token -> requires Version >= 15 (tests Version Info BCH + 10-block RS interleaving!)
    const longInvite = `ramulus-invite:${"eyJ2IjoxLCJob3N0IjoibWFjYm9vay1wcm8ubG9jYWwiLCJyb3V0ZXMiOlsiaHR0cHM6Ly8xOTIuMTY4LjEuMTA6ODc2NSIsImh0dHBzOi8vMTAwLjc4LjQ0LjI0Ojg3NjUiXSwidG9rZW4iOiJhYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3ODkiLCJzY29wZSI6WyJ3b3Jrc3BhY2U6cmVhZCIsIndvcmtzcGFjZTp3cml0ZSIsImFnZW50OnJ1biJdfQ".repeat(1)}:${"0123456789abcdef".repeat(8)}`;
    expect(longInvite.length).toBeGreaterThan(400);
    const longQr = encodeQrMatrix(longInvite);
    expect(longQr.version).toBeGreaterThanOrEqual(14);
    expect(longQr.version).toBeLessThanOrEqual(20);
    const longVerified = verifyAndDecodeQrMatrix(longQr);
    expect(longVerified.decoded).toBe(longInvite);
  });

  it("renders accessible <svg class='qr-svg' role='img'> with currentColor modules and quiet zone", () => {
    const url = "https://host.local/pair#998877";
    render(<QrCode value={url} label="Pairing QR code" size={176} quietZone={4} />);

    const svg = screen.getByRole("img", { name: "Pairing QR code" });
    expect(svg.classList.contains("qr-svg")).toBe(true);
    expect(svg.getAttribute("width")).toBe("176");
    expect(svg.getAttribute("height")).toBe("176");

    const qrSize = Number(svg.getAttribute("data-qr-size"));
    expect(qrSize).toBeGreaterThanOrEqual(21);
    // Quiet zone of 4 on each side adds +8 to viewBox
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${qrSize + 8} ${qrSize + 8}`);

    const path = svg.querySelector("path");
    expect(path?.getAttribute("fill")).toBe("currentColor");
    expect((path?.getAttribute("d") ?? "").length).toBeGreaterThan(20);
  });
});

// ── 8. TerminalAccessoryBar ──────────────────────────────────────────────────

describe("TerminalAccessoryBar", () => {
  it("supports sticky Ctrl (one-shot & locked), Alt, direct ^C, arrows, focus preservation, and auth mode", () => {
    const onSend = vi.fn();
    const onPaste = vi.fn();
    const onDismissKeyboard = vi.fn();
    const onToggleSelectionMode = vi.fn();
    const onHaptic = vi.fn();

    const { rerender } = render(
      <TerminalAccessoryBar
        mode="terminal"
        onSend={onSend}
        onPaste={onPaste}
        onDismissKeyboard={onDismissKeyboard}
        selectionMode={false}
        onToggleSelectionMode={onToggleSelectionMode}
        onHaptic={onHaptic}
      />,
    );

    // Pure modifier helper verification
    expect(applyTerminalModifiers("c", { ctrl: true, alt: false })).toBe("\x03");
    expect(applyTerminalModifiers("b", { ctrl: false, alt: true })).toBe("\x1bb");
    expect(applyTerminalModifiers("\x1b[D", { ctrl: true, alt: false })).toBe("\x1b[1;5D");

    // PointerDown prevents default so xterm's hidden textarea keeps focus
    const escBtn = screen.getByRole("button", { name: "Escape" });
    const pdEvent = new Event("pointerdown", { bubbles: true, cancelable: true });
    escBtn.dispatchEvent(pdEvent);
    expect(pdEvent.defaultPrevented).toBe(true);

    // Direct keys: Esc, Tab, ^C, arrows, symbols
    fireEvent.click(escBtn);
    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Interrupt (Ctrl+C)" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow Up" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow Down" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow Left" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow Right" }));
    fireEvent.click(screen.getByRole("button", { name: "Pipe" }));
    expect(onSend.mock.calls.map((c) => c[0])).toEqual([
      "\x1b",
      "\t",
      "\x03",
      "\x1b[A",
      "\x1b[B",
      "\x1b[D",
      "\x1b[C",
      "|",
    ]);

    // Sticky Ctrl one-shot: press Ctrl -> armed -> type 'c' -> sends \x03 and disarms to off
    onSend.mockClear();
    const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });
    fireEvent.click(ctrlBtn);
    expect(ctrlBtn.getAttribute("data-mod-state")).toBe("armed");
    expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "c" });
    expect(onSend).toHaveBeenCalledWith("\x03");
    expect(ctrlBtn.getAttribute("data-mod-state")).toBe("off");

    // Double-tap Ctrl -> locked -> stays locked across multiple keystrokes until 3rd tap
    onSend.mockClear();
    fireEvent.click(ctrlBtn); // armed
    fireEvent.click(ctrlBtn); // locked
    expect(ctrlBtn.getAttribute("data-mod-state")).toBe("locked");

    fireEvent.keyDown(window, { key: "c" });
    fireEvent.keyDown(window, { key: "d" });
    expect(onSend.mock.calls.map((c) => c[0])).toEqual(["\x03", "\x04"]);
    expect(ctrlBtn.getAttribute("data-mod-state")).toBe("locked");

    fireEvent.click(ctrlBtn); // off
    expect(ctrlBtn.getAttribute("data-mod-state")).toBe("off");

    // Sticky Alt + 'b' sends \x1bb
    onSend.mockClear();
    const altBtn = screen.getByRole("button", { name: "Alt" });
    fireEvent.click(altBtn);
    fireEvent.keyDown(window, { key: "b" });
    expect(onSend).toHaveBeenCalledWith("\x1bb");
    expect(altBtn.getAttribute("data-mod-state")).toBe("off");

    // Paste, Select, Dismiss keyboard callbacks
    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    fireEvent.click(screen.getByRole("button", { name: "Selection mode" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss keyboard" }));
    expect(onPaste).toHaveBeenCalledTimes(1);
    expect(onToggleSelectionMode).toHaveBeenCalledTimes(1);
    expect(onDismissKeyboard).toHaveBeenCalledTimes(1);

    // Auth mode renders interactive wizard essentials (Enter, Space, Arrows, Tab, Esc, ^C)
    onSend.mockClear();
    rerender(<TerminalAccessoryBar mode="auth" onSend={onSend} onPaste={onPaste} />);
    expect(screen.queryByRole("button", { name: "Ctrl" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
    fireEvent.click(screen.getByRole("button", { name: "Space" }));
    expect(onSend.mock.calls.map((c) => c[0])).toEqual(["\r", " "]);
  });
});
