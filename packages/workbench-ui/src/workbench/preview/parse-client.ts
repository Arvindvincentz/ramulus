// Singleton pooled background parse worker client with 60s idle auto-termination,
// request ID correlation, AbortSignal cancellation, and automatic synchronous fallback.
import Papa from "papaparse";
import { MAX_TABLE_ROWS, type PreviewSheet, previewSheet, type TableCell } from "./table.ts";

export const CSV_WORKER_THRESHOLD = 64_000;
const WORKER_IDLE_MS = 60_000;

export interface ParsedCsvResult {
  sheet: PreviewSheet;
  delimiter: string;
  hasQuoteWarning: boolean;
  searchCorpus: string[];
  colWidths: number[];
}

export type ParseWorkerRequest = {
  id: number;
  op: "parseCsv";
  text: string;
  path: string;
  isTsv: boolean;
};

export type ParseWorkerResponse =
  { id: number; ok: true; op: "parseCsv"; result: ParsedCsvResult } | { id: number; ok: false; error: string };

interface PendingRequest {
  resolve: (result: ParsedCsvResult) => void;
  reject: (err: Error) => void;
  cleanup?: (() => void) | undefined;
}

let parseWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;
const pending = new Map<number, PendingRequest>();

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") return new DOMException("Aborted", "AbortError");
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function cellToText(value: TableCell | undefined): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

export function buildSearchCorpus(rows: TableCell[][]): string[] {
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

export function estimateColumnWidths(rows: TableCell[][], columns: number): number[] {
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

/** Synchronous CSV/TSV parse used for small files (<= 64 KB) and non-Worker environments (tests). */
export function parseCsvSync(text: string, path: string, isTsv: boolean): ParsedCsvResult {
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

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTerminate(): void {
  clearIdleTimer();
  if (pending.size > 0 || !parseWorker) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0 && parseWorker) {
      parseWorker.terminate();
      parseWorker = null;
    }
  }, WORKER_IDLE_MS);
}

function resetWorker(reason: Error): void {
  clearIdleTimer();
  const cur = parseWorker;
  parseWorker = null;
  if (cur) {
    cur.onmessage = null;
    cur.onerror = null;
    cur.onmessageerror = null;
    cur.terminate();
  }
  const jobs = Array.from(pending.values());
  pending.clear();
  for (const job of jobs) {
    job.cleanup?.();
    job.reject(reason);
  }
}

function ensureWorker(): Worker | null {
  if (parseWorker) return parseWorker;
  if (typeof Worker === "undefined") return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./parse.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  worker.onmessage = (event: MessageEvent<ParseWorkerResponse>) => {
    const msg = event.data;
    const job = pending.get(msg.id);
    if (!job) return;
    pending.delete(msg.id);
    job.cleanup?.();
    if (pending.size === 0) scheduleIdleTerminate();
    if (msg.ok) {
      job.resolve(msg.result);
    } else {
      job.reject(new Error(msg.error));
    }
  };
  worker.onerror = (event: ErrorEvent) => {
    event.preventDefault();
    resetWorker(new Error(event.message || "Parse worker crashed"));
  };
  worker.onmessageerror = () => {
    resetWorker(new Error("Parse worker message deserialization failed"));
  };
  parseWorker = worker;
  return worker;
}

/**
 * Parses CSV/TSV text, running synchronously for small payloads or non-Worker environments
 * and offloading large files (> 64 KB) to the warm singleton background worker.
 */
export function parseCsvInWorker(
  text: string,
  path: string,
  isTsv: boolean,
  signal?: AbortSignal,
): Promise<ParsedCsvResult> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (text.length <= CSV_WORKER_THRESHOLD || typeof Worker === "undefined") {
    return Promise.resolve(parseCsvSync(text, path, isTsv));
  }
  const worker = ensureWorker();
  if (!worker) {
    return Promise.resolve(parseCsvSync(text, path, isTsv));
  }

  clearIdleTimer();
  const id = nextRequestId++;
  return new Promise<ParsedCsvResult>((resolve, reject) => {
    const onAbort = () => {
      if (!pending.delete(id)) return;
      if (pending.size === 0) scheduleIdleTerminate();
      reject(createAbortError());
    };
    const cleanup = signal ? () => signal.removeEventListener("abort", onAbort) : undefined;
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    pending.set(id, { resolve, reject, cleanup });
    try {
      const req: ParseWorkerRequest = { id, op: "parseCsv", text, path, isTsv };
      worker.postMessage(req);
    } catch {
      pending.delete(id);
      cleanup?.();
      resetWorker(new Error("Parse worker dispatch failed"));
      if (signal?.aborted) {
        reject(createAbortError());
      } else {
        resolve(parseCsvSync(text, path, isTsv));
      }
    }
  });
}
