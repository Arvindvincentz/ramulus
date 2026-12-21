// Scrollable GFM table card with sticky header, Markdown copy and TSV (Excel/Sheets) copy.
import type { Tokens } from "marked";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";

function tableToTsv(token: Tokens.Table): string {
  const esc = (s: string) => s.replace(/\t/g, " ").replace(/\r?\n/g, " ").trim();
  const lines = [token.header.map((c) => esc(c.text)).join("\t")];
  for (const row of token.rows) {
    lines.push(row.map((c) => esc(c.text)).join("\t"));
  }
  return lines.join("\n");
}

export const RichTable = memo(
  function RichTable({
    token,
    renderCellHtml,
    onCopy,
  }: {
    token: Tokens.Table;
    renderCellHtml: (raw: string) => string;
    onCopy?: ((text: string) => void) | undefined;
  }) {
    const t = useT();
    const [copiedMode, setCopiedMode] = useState<"md" | "tsv" | null>(null);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
      () => () => {
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
      },
      [],
    );

    const doCopy = useCallback(
      (mode: "md" | "tsv") => {
        const text = mode === "md" ? token.raw.trim() : tableToTsv(token);
        if (onCopy) onCopy(text);
        else void copyClientText(text);
        setCopiedMode(mode);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedMode((cur) => (cur === mode ? null : cur));
        }, 1400);
      },
      [onCopy, token],
    );

    const tableModel = useMemo(() => {
      const headerSeen = new Map<string, number>();
      const headers = token.header.map((cell, col) => {
        const count = (headerSeen.get(cell.text) ?? 0) + 1;
        headerSeen.set(cell.text, count);
        return {
          key: count === 1 ? `h:${cell.text}` : `h:${cell.text}#${count}`,
          align: token.align[col] ?? undefined,
          text: cell.text,
        };
      });
      const rowSeen = new Map<string, number>();
      const rows = token.rows.map((row) => {
        const rowSig = row.map((c) => c.text).join("\x1f");
        const rowCount = (rowSeen.get(rowSig) ?? 0) + 1;
        rowSeen.set(rowSig, rowCount);
        const rowKey = rowCount === 1 ? `r:${rowSig}` : `r:${rowSig}#${rowCount}`;
        const cellSeen = new Map<string, number>();
        const cells = row.map((cell, col) => {
          const colKey = headers[col]?.key ?? `c${col + 1}`;
          const base = `${colKey}:${cell.text}`;
          const cellCount = (cellSeen.get(base) ?? 0) + 1;
          cellSeen.set(base, cellCount);
          return {
            key: cellCount === 1 ? base : `${base}#${cellCount}`,
            align: token.align[col] ?? undefined,
            text: cell.text,
          };
        });
        return { key: rowKey, cells };
      });
      return { headers, rows };
    }, [token]);

    return (
      <div className="rich-card rich-table">
        <div className="rich-card-head rich-table-head">
          <span className="rich-card-meta num">
            {token.header.length} × {token.rows.length}
          </span>
          <span className="sp" />
          <button type="button" className="btn xs ghost" onClick={() => doCopy("md")}>
            <Icon name={copiedMode === "md" ? "check" : "copy"} cls="xs" />
            <span>{t("rich.table.copyMd")}</span>
          </button>
          <button type="button" className="btn xs ghost" onClick={() => doCopy("tsv")}>
            <span>{t("rich.table.copyTsv")}</span>
          </button>
        </div>
        <div
          className="rich-table-scroll"
          onScroll={({ currentTarget }) =>
            currentTarget.toggleAttribute("data-scrolled-y", currentTarget.scrollTop > 0)
          }
        >
          <table>
            <thead>
              <tr>
                {tableModel.headers.map((cell) => (
                  <th
                    key={cell.key}
                    style={cell.align ? { textAlign: cell.align } : undefined}
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: cell html sanitized via DOMPurify
                    dangerouslySetInnerHTML={{ __html: renderCellHtml(cell.text) }}
                  />
                ))}
              </tr>
            </thead>
            <tbody>
              {tableModel.rows.map((row) => (
                <tr key={row.key}>
                  {row.cells.map((cell) => (
                    <td
                      key={cell.key}
                      style={cell.align ? { textAlign: cell.align } : undefined}
                      // biome-ignore lint/security/noDangerouslySetInnerHtml: cell html sanitized via DOMPurify
                      dangerouslySetInnerHTML={{ __html: renderCellHtml(cell.text) }}
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  },
  (prev, next) =>
    prev.token.raw === next.token.raw && prev.renderCellHtml === next.renderCellHtml && prev.onCopy === next.onCopy,
);
