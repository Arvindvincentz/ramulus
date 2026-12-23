// Renders a crisp accessible `<svg className="qr-svg" role="img" aria-label={label}>` with `currentColor` modules
// and a configurable quiet zone (default 4 modules).
import { useMemo } from "react";
import { encodeQrMatrix, type QrMatrix } from "./qr-matrix.ts";

export { alignmentPatternPositions, encodeQrMatrix, type QrEccLevel, type QrMatrix } from "./qr-matrix.ts";

export interface QrCodeProps {
  value: string;
  label?: string;
  size?: number;
  quietZone?: number;
  className?: string;
}

/** Compacts dark modules into horizontal-run SVG path subpaths for crisp, hairline-free rendering. */
function buildQrSvgPath(matrix: QrMatrix, quietZone: number): string {
  const parts: string[] = [];
  const { size, modules } = matrix;
  for (let r = 0; r < size; r++) {
    const row = modules[r];
    if (!row) continue;
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && row[c]) c++;
      const runLen = c - start;
      parts.push(`M${start + quietZone} ${r + quietZone}h${runLen}v1h-${runLen}z`);
    }
  }
  return parts.join("");
}

export function QrCode({ value, label = "QR code", size, quietZone = 4, className }: QrCodeProps) {
  const encoded = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(value);
      const path = buildQrSvgPath(matrix, quietZone);
      const viewSize = matrix.size + quietZone * 2;
      return { matrix, path, viewSize, overflow: false as const };
    } catch {
      return { matrix: null, path: "", viewSize: 0, overflow: true as const };
    }
  }, [value, quietZone]);

  if (encoded.overflow || !encoded.matrix) {
    return (
      <svg
        className={className ? `qr-svg ${className}` : "qr-svg"}
        role="img"
        aria-label={label}
        viewBox="0 0 29 29"
        data-qr-overflow="true"
        {...(size !== undefined ? { width: size, height: size } : {})}
      />
    );
  }

  return (
    <svg
      className={className ? `qr-svg ${className}` : "qr-svg"}
      role="img"
      aria-label={label}
      viewBox={`0 0 ${encoded.viewSize} ${encoded.viewSize}`}
      shapeRendering="crispEdges"
      data-qr-version={encoded.matrix.version}
      data-qr-size={encoded.matrix.size}
      data-qr-ecc={encoded.matrix.ecc}
      {...(size !== undefined ? { width: size, height: size } : {})}
    >
      <path d={encoded.path} fill="currentColor" />
    </svg>
  );
}
