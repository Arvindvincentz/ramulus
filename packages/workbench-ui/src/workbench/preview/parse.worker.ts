// Pooled background Web Worker for offloading heavy file parsing (large CSV/TSV) off the main thread.
import Papa from "papaparse";
import type { ParsedCsvResult, ParseWorkerRequest, ParseWorkerResponse } from "./parse-client.ts";
import { MAX_TABLE_ROWS, previewSheet, type TableCell } from "./table.ts";

function cellToText(value: TableCell | undefined): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function buildSearchCorpus(rows: TableCell[][]): string[] {
  const corpus = new Array<string>(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r];
    if (!cells) continue;
    let joined = "";
    for (let c = 0; c < cells.length; c++) {
      if (c > 0) joined += "\0";
      joined += cellToText(cells[c]);
    }
    corpus[r] = joined.toLowerCase();
  }
  return corpus;
}

function estimateColumnWidths(rows: TableCell[][], columns: number): number[] {
  const sampleCount = Math.min(rows.length, 64);
  const widths = new Array<number>(columns).fill(104);
  for (let c = 0; c < columns; c++) {
    let maxChars = 6;
    for (let r = 0; r < sampleCount; r++) {
      const len = cellToText(rows[r]?.[c]).length;
      if (len > maxChars) maxChars = len;
    }
    widths[c] = Math.max(96, Math.min(280, Math.round(maxChars * 7.6 + 34)));
  }
  return widths;
}

function handleParseCsv(text: string, path: string, isTsv: boolean): ParsedCsvResult {
  const parsed = Papa.parse<string[]>(text, {
    delimiter: isTsv ? "\t" : "",
    preview: MAX_TABLE_ROWS + 1,
    skipEmptyLines: true,
  });
  const delimiter = parsed.meta.delimiter || (isTsv ? "\t" : ",");
  const name = path.split("/").at(-1) ?? "";
  const sheet = previewSheet(name, parsed.data);
  return {
    sheet,
    delimiter,
    hasQuoteWarning: parsed.errors.some((error) => error.type === "Quotes"),
    searchCorpus: buildSearchCorpus(sheet.rows),
    colWidths: estimateColumnWidths(sheet.rows, sheet.columns),
  };
}

self.onmessage = (event: MessageEvent<ParseWorkerRequest>) => {
  if (event.origin && event.origin !== self.location?.origin) return;
  const req = event.data;
  try {
    if (req.op === "parseCsv") {
      const result = handleParseCsv(req.text, req.path, req.isTsv);
      const response: ParseWorkerResponse = { id: req.id, ok: true, op: "parseCsv", result };
      self.postMessage(response);
      return;
    }
    const response: ParseWorkerResponse = { id: req.id, ok: false, error: "Unsupported parse operation" };
    self.postMessage(response);
  } catch (err: unknown) {
    const response: ParseWorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
