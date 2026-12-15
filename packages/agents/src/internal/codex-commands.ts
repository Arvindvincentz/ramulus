// Classify Codex v2 `commandExecution` items from `commandActions` or a strictly conservative read-only shell parser.
import { isAbsolute, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Location, ToolKind } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";
import { normalizeWorkspacePath } from "./paths.ts";

export interface ClassifiedCodexCommand {
  toolKind: ToolKind;
  title: string;
  locations: Location[];
}

type ParsedAction =
  | { kind: "read"; path: string | null; line: number | null; external?: boolean }
  | { kind: "listFiles"; path: string | null; external?: boolean }
  | { kind: "search"; query: string | null; paths: Location[] };

type ShellOp = "|" | "&&" | "||" | ";" | "\n";

type ShellToken =
  | { kind: "word"; value: string; quoted: boolean; hasVar: boolean }
  | { kind: "op"; value: ShellOp }
  | { kind: "stderr_discard" };

interface ShellSegment {
  words: string[];
  wordHasVar: boolean[];
  prevOp: ShellOp | null;
  nextOp: ShellOp | null;
}

const SAFE_SYSTEM_BIN_PREFIXES = ["/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/"] as const;
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_SET_OPTIONS = new Set(["pipefail", "errexit", "nounset"]);
const SIMPLE_VAR_PREFIX_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/;
const SIMPLE_VAR_REF_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/;
const ALLOWED_VAR_ARG_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "sed",
  "ls",
  "find",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "stat",
  "wc",
  "nl",
  "bat",
  "batcat",
  "file",
  "echo",
  "printf",
]);

const FIND_MUTATING_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

const FIND_SEARCH_PREDICATES = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
]);

const RG_VALUE_FLAGS = new Set([
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "-d",
  "--max-depth",
  "--color",
  "--sort",
  "--sortr",
  "-E",
  "--encoding",
  "--engine",
  "--type-add",
  "-M",
  "--max-columns",
  "--max-filesize",
  "-f",
  "--file",
  "--context-separator",
  "--field-context-separator",
  "--field-match-separator",
  "--path-separator",
  "-r",
  "--replace",
  "-j",
  "--threads",
]);

const RG_SHORT_VALUE_CHARS = new Set(["g", "t", "T", "m", "A", "B", "C", "d", "E", "M", "f", "r", "j", "e"]);

const GREP_VALUE_FLAGS = new Set([
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--color",
  "--binary-files",
  "-D",
  "--devices",
  "-d",
  "--directories",
  "-f",
  "--file",
  "--label",
]);

const GREP_SHORT_VALUE_CHARS = new Set(["m", "A", "B", "C", "D", "d", "f", "e"]);

const AG_VALUE_FLAGS = new Set([
  "-G",
  "-A",
  "--after",
  "-B",
  "--before",
  "-C",
  "--context",
  "-m",
  "--max-count",
  "--depth",
  "--ignore",
  "--ignore-dir",
  "--color",
  "--width",
  "--file-search-regex",
]);

const AG_SHORT_VALUE_CHARS = new Set(["G", "A", "B", "C", "m"]);

const GIT_GREP_VALUE_FLAGS = new Set([
  "-A",
  "-B",
  "-C",
  "-m",
  "--max-count",
  "--max-depth",
  "--threads",
  "--color",
  "-f",
  "--parent-basename",
]);

const GIT_GREP_SHORT_VALUE_CHARS = new Set(["A", "B", "C", "m", "f", "e"]);

const LS_VALUE_FLAGS = new Set([
  "-I",
  "-T",
  "-w",
  "--ignore",
  "--hide",
  "--color",
  "--time-style",
  "--sort",
  "--format",
  "--quoting-style",
  "--indicator-style",
  "--block-size",
  "--tabsize",
  "--width",
]);

const TREE_VALUE_FLAGS = new Set(["-L", "-I", "-P", "--charset", "--sort", "--timefmt", "--filelimit"]);

const NL_VALUE_FLAGS = new Set([
  "-b",
  "-d",
  "-f",
  "-h",
  "-i",
  "-l",
  "-n",
  "-s",
  "-v",
  "-w",
  "--body-numbering",
  "--section-delimiter",
  "--footer-numbering",
  "--header-numbering",
  "--line-increment",
  "--join-blank-lines",
  "--number-format",
  "--number-separator",
  "--starting-line-number",
  "--number-width",
]);

const NL_SHORT_VALUE_CHARS = new Set(["b", "d", "f", "h", "i", "l", "n", "s", "v", "w"]);

const BAT_VALUE_FLAGS = new Set([
  "-r",
  "--line-range",
  "-l",
  "--language",
  "-H",
  "--highlight-line",
  "--paging",
  "--color",
  "--style",
  "--tabs",
  "--wrap",
  "--terminal-width",
  "--theme",
  "--decorations",
  "--file-name",
]);

const BAT_ALLOWED_BOOL_FLAGS = new Set([
  "-n",
  "-p",
  "-pp",
  "-P",
  "-A",
  "--plain",
  "--number",
  "--show-all",
  "--no-paging",
]);

const CAT_ALLOWED_LONG_FLAGS = new Set([
  "--number",
  "--number-nonblank",
  "--squeeze-blank",
  "--show-all",
  "--show-ends",
  "--show-tabs",
  "--show-nonprinting",
]);

const WC_ALLOWED_LONG_FLAGS = new Set(["--lines", "--words", "--bytes", "--chars", "--max-line-length"]);

const STAT_VALUE_FLAGS = new Set(["-f", "-c", "--format", "--printf"]);
const STAT_ALLOWED_LONG_FLAGS = new Set(["--dereference", "--terse"]);

const FILE_ALLOWED_LONG_FLAGS = new Set(["--brief", "--mime", "--mime-type", "--mime-encoding", "--dereference"]);

const CUT_VALUE_FLAGS = new Set([
  "-b",
  "-c",
  "-d",
  "-f",
  "--bytes",
  "--characters",
  "--delimiter",
  "--fields",
  "--output-delimiter",
]);

const UNIQ_VALUE_FLAGS = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function normalizeCommandName(raw: string): string | null {
  if (!raw) return null;
  for (const prefix of SAFE_SYSTEM_BIN_PREFIXES) {
    if (raw.startsWith(prefix)) {
      const rest = raw.slice(prefix.length);
      return rest && !rest.includes("/") ? rest : null;
    }
  }
  return raw.includes("/") ? null : raw;
}

function stripFileUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^file:\/\//i.test(trimmed)) {
    if (!trimmed.includes("#") && !trimmed.includes("?")) {
      try {
        return fileURLToPath(trimmed);
      } catch {
        // Fall through to manual stripping for non-standard host or malformed percent-encoding.
      }
    }
    const rest = trimmed.replace(/^file:\/\//i, "");
    const withoutHost = /^localhost(?=\/)/i.test(rest) ? rest.slice("localhost".length) : rest;
    try {
      return decodeURIComponent(withoutHost);
    } catch {
      return withoutHost;
    }
  }
  if (/^file:/i.test(trimmed)) {
    const rest = trimmed.slice(5);
    if (rest.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rest)) {
      try {
        return decodeURIComponent(rest);
      } catch {
        return rest;
      }
    }
  }
  return trimmed;
}

function shellQuoteArg(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function unwrapShellArgv(words: readonly string[]): string | null {
  if (words.length < 3) return null;
  let idx = 0;
  // Strip leading static env assignments on wrapper itself (e.g. `LC_ALL=C /bin/zsh -lc ...`)
  while (idx < words.length && ENV_ASSIGN_RE.test(words[idx] ?? "")) idx++;
  const firstWord = words[idx];
  if (firstWord === undefined) return null;

  const firstCmd = normalizeCommandName(firstWord);
  if (firstCmd === "env") {
    idx++;
    while (idx < words.length && ENV_ASSIGN_RE.test(words[idx] ?? "")) idx++;
    if (idx >= words.length) return null;
  }

  const shellWord = words[idx];
  if (shellWord === undefined) return null;
  const shellName = normalizeCommandName(shellWord);
  if (!shellName || !SHELL_WRAPPERS.has(shellName)) return null;
  idx++;

  let sawC = false;
  while (idx < words.length) {
    const flag = words[idx] ?? "";
    if (!flag.startsWith("-") || flag === "-") break;
    if (flag === "--") {
      idx++;
      break;
    }
    if (/^-[lc]+$/.test(flag)) {
      if (flag.includes("c")) sawC = true;
      idx++;
      continue;
    }
    return null;
  }

  const script = words[idx];
  if (!sawC || idx !== words.length - 1 || script === undefined) return null;
  return script;
}

/**
 * Normalize Codex `item.command` (string or `string[]`) into a shell command string.
 * Unwraps `[shell, -lc, script]` wrappers directly and shell-quotes other argv arrays without losing boundaries.
 */
export function normalizeCodexCommandText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts = raw.filter((v): v is string => typeof v === "string");
    if (parts.length === 0) return "";
    const unwrapped = unwrapShellArgv(parts);
    if (unwrapped !== null) return unwrapped;
    return parts.map(shellQuoteArg).join(" ");
  }
  return "";
}

function joinEffectiveCwd(currentCwd: string, nextDir: string): string {
  const clean = stripFileUri(nextDir);
  if (!clean) return currentCwd;
  if (isAbsolute(clean)) return resolve(clean);
  if (!currentCwd) return posix.normalize(clean.replaceAll("\\", "/"));
  if (isAbsolute(currentCwd)) return resolve(currentCwd, clean);
  return posix.normalize(posix.join(currentCwd.replaceAll("\\", "/"), clean.replaceAll("\\", "/")));
}

function resolveCommandLocation(
  rawPath: string,
  effectiveCwd: string,
  workspaceCwd: string,
  normRoot: string,
  line: number | null = null,
): Location | null {
  const trimmed = stripFileUri(rawPath);
  if (!trimmed || trimmed === "-") return null;
  if (trimmed === "~" || trimmed.startsWith("~/") || SIMPLE_VAR_REF_RE.test(trimmed)) {
    return { path: trimmed, line, external: true };
  }
  const baseCwd = stripFileUri(effectiveCwd) || stripFileUri(workspaceCwd);
  let target: string;
  if (!baseCwd) {
    target = trimmed;
  } else if (isAbsolute(trimmed)) {
    target = resolve(trimmed);
  } else if (isAbsolute(baseCwd)) {
    target = resolve(baseCwd, trimmed);
  } else {
    target = posix.normalize(posix.join(baseCwd.replaceAll("\\", "/"), trimmed.replaceAll("\\", "/")));
  }
  const norm = normalizeWorkspacePath(target, stripFileUri(normRoot));
  if (!norm.path) return null;
  return { path: norm.path, line, ...(norm.external ? { external: true } : {}) };
}

function dedupeLocations(locations: Location[]): Location[] {
  const out: Location[] = [];
  const indexByPath = new Map<string, number>();
  for (const loc of locations) {
    if (!loc.path) continue;
    const existingIdx = indexByPath.get(loc.path);
    if (existingIdx === undefined) {
      indexByPath.set(loc.path, out.length);
      out.push(loc);
    } else {
      const existing = out[existingIdx];
      if (!existing) continue;
      if (existing.line === null && loc.line !== null) {
        out[existingIdx] = loc;
      } else if (existing.line !== null && loc.line !== null && existing.line !== loc.line) {
        if (!out.some((item) => item.path === loc.path && item.line === loc.line)) {
          out.push(loc);
        }
      }
    }
  }
  return out;
}

function summarizeActions(actions: ParsedAction[]): ClassifiedCodexCommand | null {
  if (actions.length === 0) return null;
  const hasSearch = actions.some((a) => a.kind === "search");
  const allListFiles = actions.every((a) => a.kind === "listFiles");

  const rawLocations: Location[] = [];
  for (const action of actions) {
    if (action.kind === "read" && action.path) {
      rawLocations.push({ path: action.path, line: action.line, ...(action.external ? { external: true } : {}) });
    } else if (action.kind === "listFiles" && action.path) {
      rawLocations.push({ path: action.path, line: null, ...(action.external ? { external: true } : {}) });
    } else if (action.kind === "search") {
      rawLocations.push(...action.paths);
    }
  }
  const locations = dedupeLocations(rawLocations);
  const uniquePaths = [...new Set(locations.map((loc) => loc.path))];

  if (hasSearch) {
    const queries = [
      ...new Set(actions.flatMap((a) => (a.kind === "search" && a.query?.trim() ? [a.query.trim()] : []))),
    ];
    const scopePaths = uniquePaths.filter((p) => p !== ".");
    let title: string;
    if (queries.length === 1 && queries[0]) {
      const q = clip(queries[0], 60);
      if (scopePaths.length === 0) title = `Search ${q}`;
      else if (scopePaths.length === 1) title = `Search ${q} in ${scopePaths[0]}`;
      else if (scopePaths.length === 2) title = `Search ${q} in ${scopePaths[0]}, ${scopePaths[1]}`;
      else title = `Search ${q} in ${scopePaths.length} paths`;
    } else if (queries.length === 2 && queries[0] && queries[1]) {
      title = `Search ${clip(queries[0], 36)}, ${clip(queries[1], 36)}`;
    } else if (queries.length > 2) {
      title = `Search ${queries.length} queries`;
    } else if (uniquePaths.length === 1) {
      title = `Search ${uniquePaths[0]}`;
    } else if (uniquePaths.length === 2) {
      title = `Search ${uniquePaths[0]}, ${uniquePaths[1]}`;
    } else if (uniquePaths.length > 2) {
      title = `Search ${uniquePaths.length} paths`;
    } else {
      title = "Search files";
    }
    return { toolKind: "search", title, locations };
  }

  if (allListFiles) {
    let title: string;
    if (uniquePaths.length === 0) title = "List files";
    else if (uniquePaths.length === 1) title = `List ${uniquePaths[0]}`;
    else if (uniquePaths.length === 2) title = `List ${uniquePaths[0]}, ${uniquePaths[1]}`;
    else title = `List ${uniquePaths.length} directories`;
    return { toolKind: "read", title, locations };
  }

  let title: string;
  if (uniquePaths.length === 0) title = actions.length === 1 ? "Read file" : "Read files";
  else if (uniquePaths.length === 1) title = `Read ${uniquePaths[0]}`;
  else if (uniquePaths.length === 2) title = `Read ${uniquePaths[0]}, ${uniquePaths[1]}`;
  else title = `Read ${uniquePaths.length} files`;
  return { toolKind: "read", title, locations };
}

function parseSafeSedPrintExpr(expr: string): { valid: boolean; firstLine: number | null } {
  const clauses = expr
    .split(";")
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length === 0) return { valid: false, firstLine: null };
  let firstLine: number | null = null;
  let hasPrint = false;
  for (const clause of clauses) {
    const printMatch = /^(\d+)(?:\s*,\s*(?:(\d+)|\$|\+(\d+)))?\s*p$/.exec(clause);
    if (printMatch?.[1]) {
      hasPrint = true;
      const line = Number.parseInt(printMatch[1], 10);
      if (firstLine === null && Number.isInteger(line) && line >= 1) firstLine = line;
      continue;
    }
    if (/^\d+\s*q$/.test(clause)) {
      continue;
    }
    return { valid: false, firstLine: null };
  }
  return { valid: hasPrint, firstLine };
}

function extractLineHintFromCommand(command: string): number | null {
  if (!command) return null;
  const sedMatch = /\bsed\b[^\n]*?-n\s+(?:(?:-e\s+)?)['"]?(\d+)(?:,(?:\d+|\$|\+\d+))?p\b/.exec(command);
  if (sedMatch?.[1]) {
    const line = Number.parseInt(sedMatch[1], 10);
    if (Number.isInteger(line) && line >= 1) return line;
  }
  const tailMatch = /\btail\b[^\n]*?(?:-n\s*|--lines=)\+(\d+)\b/.exec(command);
  if (tailMatch?.[1]) {
    const line = Number.parseInt(tailMatch[1], 10);
    if (Number.isInteger(line) && line >= 1) return line;
  }
  return null;
}

function isBoundaryChar(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === "|" ||
    ch === "&" ||
    ch === ";"
  );
}

function isDollarExpansionStart(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === "(" || ch === "{" || ch === "'" || /[A-Za-z_0-9@*#?$!-]/.test(ch);
}

function tryReadSimpleVarRef(input: string, index: number): string | null {
  const match = SIMPLE_VAR_PREFIX_RE.exec(input.slice(index));
  return match ? match[0] : null;
}

/**
 * Strictly conservative POSIX shell lexer.
 * Returns `null` on ANY construct that could write, redirect output (except `2>/dev/null` and `2>&1`),
 * perform command/process substitution or non-simple parameter expansion, run background/subshell jobs,
 * or leave quotes unterminated. Simple pure `$IDENT` / `${IDENT}` references are tagged with `hasVar: true`
 * so downstream evaluation restricts them strictly to arguments of pure read-only commands.
 */
function lexSafeShell(input: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < len && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ kind: "op", value: "\n" });
      i++;
      continue;
    }
    if (ch === ";") {
      if (input[i + 1] === ";") return null;
      tokens.push({ kind: "op", value: ";" });
      i++;
      continue;
    }
    if (ch === "|") {
      if (input[i + 1] === "|") {
        tokens.push({ kind: "op", value: "||" });
        i += 2;
        continue;
      }
      if (input[i + 1] === "&") return null;
      tokens.push({ kind: "op", value: "|" });
      i++;
      continue;
    }
    if (ch === "&") {
      if (input[i + 1] === "&") {
        tokens.push({ kind: "op", value: "&&" });
        i += 2;
        continue;
      }
      return null;
    }
    if (ch === ">" || ch === "<" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }

    // Allow only harmless stderr discarding (`2>/dev/null`, `2> /dev/null`, `2>&1`).
    if (ch === "2" && input[i + 1] === ">") {
      if (input.startsWith("2>&1", i) && isBoundaryChar(input[i + 4])) {
        tokens.push({ kind: "stderr_discard" });
        i += 4;
        continue;
      }
      const rest = input.slice(i + 2);
      const devNullMatch = /^[ \t]*\/dev\/null(?=[ \t\r\n|&;]|$)/.exec(rest);
      if (devNullMatch) {
        tokens.push({ kind: "stderr_discard" });
        i += 2 + devNullMatch[0].length;
        continue;
      }
      return null;
    }

    let value = "";
    let quoted = false;
    let hasVar = false;
    while (i < len) {
      const c = input[i] ?? "";
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "|" || c === "&" || c === ";") {
        break;
      }
      if (c === ">" || c === "<" || c === "(" || c === ")" || c === "`") {
        return null;
      }
      if (c === "\\") {
        const next = input[i + 1];
        if (next === undefined) return null;
        if (next === "\n") {
          i += 2;
          continue;
        }
        value += next;
        quoted = true;
        i += 2;
        continue;
      }
      if (c === "'") {
        quoted = true;
        i++;
        const close = input.indexOf("'", i);
        if (close < 0) return null;
        value += input.slice(i, close);
        i = close + 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i++;
        let closed = false;
        while (i < len) {
          const dc = input[i] ?? "";
          if (dc === '"') {
            i++;
            closed = true;
            break;
          }
          if (dc === "`") return null;
          if (dc === "$") {
            if (isDollarExpansionStart(input[i + 1])) {
              const varRef = tryReadSimpleVarRef(input, i);
              if (!varRef) return null;
              value += varRef;
              hasVar = true;
              i += varRef.length;
              continue;
            }
            value += "$";
            i++;
            continue;
          }
          if (dc === "\\") {
            const next = input[i + 1];
            if (next === undefined) return null;
            if (next === "\n") {
              i += 2;
              continue;
            }
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              value += next;
            } else {
              value += `\\${next}`;
            }
            i += 2;
            continue;
          }
          value += dc;
          i++;
        }
        if (!closed) return null;
        continue;
      }
      if (c === "$") {
        if (input[i + 1] === '"') return null;
        if (isDollarExpansionStart(input[i + 1])) {
          const varRef = tryReadSimpleVarRef(input, i);
          if (!varRef) return null;
          value += varRef;
          hasVar = true;
          i += varRef.length;
          continue;
        }
      }
      value += c;
      i++;
    }
    tokens.push({ kind: "word", value, quoted, hasVar });
  }

  return tokens;
}

function splitSegments(tokens: ShellToken[]): ShellSegment[] | null {
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let wordHasVar: boolean[] = [];
  let prevOp: ShellOp | null = null;

  for (const tok of tokens) {
    if (tok.kind === "stderr_discard") continue;
    if (tok.kind === "word") {
      words.push(tok.value);
      wordHasVar.push(tok.hasVar);
      continue;
    }
    if (words.length === 0) {
      if (tok.value === ";" || tok.value === "\n") {
        prevOp = tok.value;
        continue;
      }
      return null;
    }
    segments.push({ words, wordHasVar, prevOp, nextOp: tok.value });
    words = [];
    wordHasVar = [];
    prevOp = tok.value;
  }

  if (words.length > 0) {
    segments.push({ words, wordHasVar, prevOp, nextOp: null });
  } else if (prevOp === "|" || prevOp === "&&" || prevOp === "||") {
    return null;
  }

  return segments;
}

/** Unwrap benign shell wrappers such as `/bin/zsh -lc "..."` or `/usr/bin/env bash -lc "..."`. */
function unwrapShellWrapper(command: string, depth = 0): string | null {
  if (depth > 2) return null;
  const tokens = lexSafeShell(command);
  if (!tokens) return null;
  const segments = splitSegments(tokens);
  if (!segments || segments.length !== 1) return command;
  const firstSegment = segments[0];
  if (!firstSegment) return command;
  if (firstSegment.wordHasVar.some(Boolean)) return command;
  const script = unwrapShellArgv(firstSegment.words);
  if (script === null) return command;
  return unwrapShellWrapper(script, depth + 1);
}

function isSafeSetCommand(args: string[]): boolean {
  let i = 0;
  if (args.length === 0) return false;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "-o" || arg === "+o") {
      const opt = args[i + 1];
      if (!opt || !SAFE_SET_OPTIONS.has(opt)) return false;
      i += 2;
      continue;
    }
    if (/^[+-][eux]+$/.test(arg)) {
      i++;
      continue;
    }
    if (/^[+-][eux]*o$/.test(arg)) {
      const opt = args[i + 1];
      if (!opt || !SAFE_SET_OPTIONS.has(opt)) return false;
      i += 2;
      continue;
    }
    return false;
  }
  return true;
}

function parseHeadTail(cmd: "head" | "tail", args: string[]): { files: string[]; startLine: number | null } | null {
  const files: string[] = [];
  let startLine: number | null = null;
  let endFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags || !arg.startsWith("-") || arg === "-") {
      if (arg !== "-") files.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (cmd === "tail") {
      if (
        arg === "--follow" ||
        arg.startsWith("--follow=") ||
        arg === "--retry" ||
        arg === "--pid" ||
        arg.startsWith("--pid=")
      ) {
        return null;
      }
    }
    if (arg === "-n" || arg === "--lines" || arg === "-c" || arg === "--bytes") {
      const val = args[++i];
      if (!val) return null;
      if (cmd === "tail" && (arg === "-n" || arg === "--lines")) {
        const plusMatch = /^\+(\d+)$/.exec(val);
        if (plusMatch?.[1]) {
          const line = Number.parseInt(plusMatch[1], 10);
          if (Number.isInteger(line) && line >= 1) startLine = line;
        }
      }
      continue;
    }
    if (arg.startsWith("--lines=") || arg.startsWith("--bytes=")) {
      if (cmd === "tail" && arg.startsWith("--lines=")) {
        const val = arg.slice("--lines=".length);
        const plusMatch = /^\+(\d+)$/.exec(val);
        if (plusMatch?.[1]) {
          const line = Number.parseInt(plusMatch[1], 10);
          if (Number.isInteger(line) && line >= 1) startLine = line;
        }
      }
      continue;
    }
    if (arg === "-q" || arg === "--quiet" || arg === "--silent" || arg === "-v" || arg === "--verbose") {
      continue;
    }
    if (/^-\d+$/.test(arg)) {
      continue;
    }
    if (/^-n\+?(\d+)$/.test(arg)) {
      if (cmd === "tail" && arg.startsWith("-n+")) {
        const line = Number.parseInt(arg.slice(3), 10);
        if (Number.isInteger(line) && line >= 1) startLine = line;
      }
      continue;
    }
    if (/^-c\+?(\d+[A-Za-z]*)$/.test(arg)) {
      continue;
    }
    return null;
  }

  return { files, startLine };
}

function parseSedReadOnly(args: string[]): { files: string[]; firstLine: number | null } | null {
  let hasQuiet = false;
  const expressions: string[] = [];
  const positionals: string[] = [];
  let endFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags || !arg.startsWith("-") || arg === "-") {
      if (arg !== "-") positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (
      arg === "-i" ||
      arg.startsWith("-i") ||
      arg === "--in-place" ||
      arg.startsWith("--in-place=") ||
      arg === "-f" ||
      arg.startsWith("-f") ||
      arg === "--file" ||
      arg.startsWith("--file=")
    ) {
      return null;
    }
    if (arg === "--quiet" || arg === "--silent") {
      hasQuiet = true;
      continue;
    }
    if (arg === "--regexp-extended" || arg === "--posix") {
      continue;
    }
    if (arg === "-e" || arg === "--expression") {
      const expr = args[++i];
      if (!expr) return null;
      expressions.push(expr);
      continue;
    }
    if (arg.startsWith("--expression=")) {
      expressions.push(arg.slice("--expression=".length));
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      const chars = arg.slice(1);
      for (let j = 0; j < chars.length; j++) {
        const flag = chars[j] ?? "";
        if (flag === "n") {
          hasQuiet = true;
        } else if (flag === "E" || flag === "r") {
          // safe extended regex flag
        } else if (flag === "e") {
          const attached = chars.slice(j + 1);
          if (attached) {
            expressions.push(attached);
          } else {
            const nextExpr = args[++i];
            if (!nextExpr) return null;
            expressions.push(nextExpr);
          }
          break;
        } else {
          return null;
        }
      }
      continue;
    }
    return null;
  }

  if (!hasQuiet) return null;
  let files = positionals;
  if (expressions.length === 0) {
    const firstPos = positionals[0];
    if (firstPos === undefined) return null;
    expressions.push(firstPos);
    files = positionals.slice(1);
  }

  let firstLine: number | null = null;
  for (const expr of expressions) {
    const parsed = parseSafeSedPrintExpr(expr);
    if (!parsed.valid) return null;
    if (firstLine === null && parsed.firstLine !== null) firstLine = parsed.firstLine;
  }
  return { files, firstLine };
}

function parseBat(args: string[]): { files: string[]; startLine: number | null } | null {
  const files: string[] = [];
  let startLine: number | null = null;
  let endFlags = false;

  const extractRange = (val: string) => {
    const match = /^(\d+)(?::\d*)?$/.exec(val.trim());
    if (match?.[1]) {
      const line = Number.parseInt(match[1], 10);
      if (Number.isInteger(line) && line >= 1 && startLine === null) startLine = line;
    }
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags || !arg.startsWith("-") || arg === "-") {
      if (arg !== "-") files.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (BAT_ALLOWED_BOOL_FLAGS.has(arg)) continue;
    if (BAT_VALUE_FLAGS.has(arg)) {
      const val = args[++i];
      if (!val) return null;
      if (arg === "-r" || arg === "--line-range") extractRange(val);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && BAT_VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (flag === "--line-range") extractRange(val);
      continue;
    }
    if (/^-r(\d+(?::\d*)?)$/.test(arg)) {
      extractRange(arg.slice(2));
      continue;
    }
    return null;
  }
  return { files, startLine };
}

function parseNl(args: string[]): string[] | null {
  const files: string[] = [];
  let endFlags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags || !arg.startsWith("-") || arg === "-") {
      if (arg !== "-") files.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (NL_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) return null;
      i++;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && NL_VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length >= 2 && NL_SHORT_VALUE_CHARS.has(arg[1] ?? "")) {
      continue;
    }
    return null;
  }
  return files;
}

function parseSearchCommand(
  cmd: "rg" | "grep" | "egrep" | "fgrep" | "ag",
  args: string[],
): { mode: "search" | "listFiles"; query: string | null; paths: string[] } | null {
  const valueFlags = cmd === "rg" ? RG_VALUE_FLAGS : cmd === "ag" ? AG_VALUE_FLAGS : GREP_VALUE_FLAGS;
  const shortValueChars =
    cmd === "rg" ? RG_SHORT_VALUE_CHARS : cmd === "ag" ? AG_SHORT_VALUE_CHARS : GREP_SHORT_VALUE_CHARS;
  const patterns: string[] = [];
  const positionals: string[] = [];
  let filesMode = false;
  let globHint: string | null = null;
  let hasPatternFile = false;
  let endFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags || !arg.startsWith("-") || arg === "-") {
      if (arg !== "-") positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (cmd === "rg") {
      if (arg === "--pre" || arg.startsWith("--pre=") || arg === "--pre-glob" || arg.startsWith("--pre-glob=")) {
        return null;
      }
      if (arg === "--files") {
        filesMode = true;
        continue;
      }
    }
    if (arg === "-e" || arg === "--regexp") {
      const pat = args[++i];
      if (pat === undefined) return null;
      patterns.push(pat);
      continue;
    }
    if (arg.startsWith("--regexp=")) {
      patterns.push(arg.slice("--regexp=".length));
      continue;
    }
    if (valueFlags.has(arg)) {
      const val = args[++i];
      if (val === undefined) return null;
      if (arg === "-f" || arg === "--file") hasPatternFile = true;
      if ((arg === "-g" || arg === "--glob" || arg === "--iglob") && !globHint) globHint = val;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (flag === "--file") hasPatternFile = true;
      if ((flag === "--glob" || flag === "--iglob") && !globHint) globHint = val;
      continue;
    }
    if (!arg.startsWith("--")) {
      const chars = arg.slice(1);
      for (let j = 0; j < chars.length; j++) {
        const flagChar = chars[j] ?? "";
        if (shortValueChars.has(flagChar)) {
          const attached = chars.slice(j + 1);
          const val = attached || args[++i];
          if (val === undefined) return null;
          if (flagChar === "e") patterns.push(val);
          if (flagChar === "f") hasPatternFile = true;
          if (flagChar === "g" && !globHint) globHint = val;
          break;
        }
      }
    }
  }

  if (filesMode) {
    if (globHint) return { mode: "search", query: globHint, paths: positionals };
    return { mode: "listFiles", query: null, paths: positionals };
  }

  if (patterns.length > 0 || hasPatternFile) {
    return { mode: "search", query: patterns[0] ?? null, paths: positionals };
  }
  const firstQuery = positionals[0];
  if (firstQuery === undefined) return null;
  return { mode: "search", query: firstQuery, paths: positionals.slice(1) };
}

function parseGitGrep(args: string[]): { gitDir: string | null; query: string | null; paths: string[] } | null {
  let i = 0;
  let gitDir: string | null = null;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--no-pager") {
      i++;
      continue;
    }
    if (arg === "-C") {
      const dir = args[++i];
      if (!dir) return null;
      gitDir = dir;
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      // Reject `-c` or other global git flags that could invoke hooks/pagers/filters.
      return null;
    }
    break;
  }
  if (args[i] !== "grep") return null;
  i++;

  const patterns: string[] = [];
  const beforeDash: string[] = [];
  const afterDash: string[] = [];
  let hasPatternFile = false;
  let endFlags = false;

  for (; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags) {
      afterDash.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (arg === "-O" || arg === "--open-files-in-pager" || arg.startsWith("--open-files-in-pager=")) {
      return null;
    }
    if (!arg.startsWith("-") || arg === "-") {
      if (arg !== "-") beforeDash.push(arg);
      continue;
    }
    if (arg === "-e") {
      const pat = args[++i];
      if (pat === undefined) return null;
      patterns.push(pat);
      continue;
    }
    if (GIT_GREP_VALUE_FLAGS.has(arg)) {
      const val = args[++i];
      if (val === undefined) return null;
      if (arg === "-f") hasPatternFile = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      const chars = arg.slice(1);
      for (let j = 0; j < chars.length; j++) {
        const flagChar = chars[j] ?? "";
        if (flagChar === "O") return null;
        if (GIT_GREP_SHORT_VALUE_CHARS.has(flagChar)) {
          const attached = chars.slice(j + 1);
          const val = attached || args[++i];
          if (val === undefined) return null;
          if (flagChar === "e") patterns.push(val);
          if (flagChar === "f") hasPatternFile = true;
          break;
        }
      }
    }
  }

  let query: string | null = patterns[0] ?? null;
  let paths: string[] = [...afterDash];
  if (query === null && !hasPatternFile) {
    const firstBefore = beforeDash[0];
    if (firstBefore === undefined) return null;
    query = firstBefore;
    if (paths.length === 0 && beforeDash.length > 1) {
      paths = beforeDash.slice(1);
    }
  } else if (paths.length === 0 && beforeDash.length > 0) {
    paths = beforeDash;
  }

  return { gitDir, query, paths };
}

function parseFind(args: string[]): { mode: "search" | "listFiles"; query: string | null; roots: string[] } | null {
  for (const arg of args) {
    if (FIND_MUTATING_FLAGS.has(arg)) return null;
  }
  const roots: string[] = [];
  let i = 0;
  // Optional leading BSD/GNU find flags before root paths (`-H`, `-L`, `-P`, `-E`, `-O1`).
  while (i < args.length && /^-(?:[HLPE]|O\d)$/.test(args[i] ?? "")) {
    i++;
  }
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg.startsWith("-") || arg === "!" || arg === "(" || arg === ")") break;
    roots.push(arg);
    i++;
  }
  let query: string | null = null;
  for (; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (FIND_SEARCH_PREDICATES.has(arg)) {
      const pat = args[i + 1];
      if (pat && query === null) query = pat;
      i++;
    }
  }
  if (query !== null) {
    return { mode: "search", query, roots };
  }
  return { mode: "listFiles", query: null, roots };
}

function parseLsOrTree(cmd: "ls" | "tree", args: string[]): string[] | null {
  const valueFlags = cmd === "ls" ? LS_VALUE_FLAGS : TREE_VALUE_FLAGS;
  const paths: string[] = [];
  let endFlags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (endFlags || !arg.startsWith("-") || arg === "-") {
      if (arg !== "-") paths.push(arg);
      continue;
    }
    if (arg === "--") {
      endFlags = true;
      continue;
    }
    if (
      cmd === "tree" &&
      (arg === "-o" ||
        arg.startsWith("-o") ||
        arg === "--output" ||
        arg.startsWith("--output=") ||
        (!arg.startsWith("--") && arg.includes("o")))
    ) {
      return null;
    }
    if (valueFlags.has(arg)) {
      if (i + 1 >= args.length) return null;
      i++;
    }
  }
  return paths;
}

function isSafePipedFilter(cmd: string, args: string[]): boolean {
  if (cmd === "sort") {
    let endFlags = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (endFlags || !arg.startsWith("-") || arg === "-") {
        if (arg !== "-") return false;
        continue;
      }
      if (arg === "--") {
        endFlags = true;
        continue;
      }
      if (
        arg === "-o" ||
        arg.startsWith("-o") ||
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "--compress-program" ||
        arg.startsWith("--compress-program=") ||
        arg === "--files0-from" ||
        arg.startsWith("--files0-from=")
      ) {
        return false;
      }
      if (
        arg === "-k" ||
        arg === "-t" ||
        arg === "-T" ||
        arg === "-S" ||
        arg === "--key" ||
        arg === "--field-separator"
      ) {
        if (i + 1 >= args.length) return false;
        i++;
        continue;
      }
      if (!arg.startsWith("--") && arg.includes("o")) return false;
    }
    return true;
  }

  if (cmd === "uniq") {
    let endFlags = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (endFlags || !arg.startsWith("-") || arg === "-") {
        if (arg !== "-") return false;
        continue;
      }
      if (arg === "--") {
        endFlags = true;
        continue;
      }
      if (UNIQ_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= args.length) return false;
        i++;
      }
    }
    return true;
  }

  if (cmd === "cut") {
    let endFlags = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (endFlags || !arg.startsWith("-") || arg === "-") {
        if (arg !== "-") return false;
        continue;
      }
      if (arg === "--") {
        endFlags = true;
        continue;
      }
      if (CUT_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= args.length) return false;
        i++;
      }
    }
    return true;
  }

  if (cmd === "tr") {
    let positionalCount = 0;
    let endFlags = false;
    for (const arg of args) {
      if (endFlags || !arg.startsWith("-") || arg === "-") {
        positionalCount++;
        continue;
      }
      if (arg === "--") {
        endFlags = true;
        continue;
      }
      if (
        !/^-[cCdst]+$/.test(arg) &&
        !["--complement", "--delete", "--squeeze-repeats", "--truncate-set1"].includes(arg)
      ) {
        return false;
      }
    }
    return positionalCount >= 1 && positionalCount <= 2;
  }

  return false;
}

function classifyConservativeShell(
  command: string,
  itemCwd: string,
  workspaceCwd: string,
  normRoot: string,
): ClassifiedCodexCommand | null {
  const unwrapped = unwrapShellWrapper(command);
  if (!unwrapped) return null;
  const tokens = lexSafeShell(unwrapped);
  if (!tokens) return null;
  const segments = splitSegments(tokens);
  if (!segments || segments.length === 0) return null;

  let effectiveCwd = itemCwd || workspaceCwd;
  let cdTargetLoc: Location | null = null;
  const actions: ParsedAction[] = [];

  for (const segment of segments) {
    let idx = 0;
    while (idx < segment.words.length && ENV_ASSIGN_RE.test(segment.words[idx] ?? "")) {
      if (segment.wordHasVar[idx]) return null;
      idx++;
    }
    const rest = segment.words.slice(idx);
    const cmdRaw = rest[0];
    if (cmdRaw === undefined) {
      // Bare static assignment (`FOO=bar; ...`): harmless setup only if not piped.
      if (segment.prevOp === "|" || segment.nextOp === "|") return null;
      continue;
    }

    // Never allow variable expansion in word 0 (command position), e.g. `"$RAMULUS_CLI_BIN" context --json`.
    if (segment.wordHasVar[idx]) return null;
    const cmd = normalizeCommandName(cmdRaw);
    if (!cmd) return null;
    const args = rest.slice(1);
    const argsHaveVar = segment.wordHasVar.slice(idx + 1).some(Boolean);
    if (argsHaveVar && !ALLOWED_VAR_ARG_COMMANDS.has(cmd)) return null;

    // Benign setup / no-op segments.
    if (cmd === "set") {
      if (segment.prevOp === "|" || segment.nextOp === "|" || !isSafeSetCommand(args)) return null;
      continue;
    }
    if (cmd === "export") {
      if (
        segment.prevOp === "|" ||
        segment.nextOp === "|" ||
        args.length === 0 ||
        !args.every((a) => ENV_ASSIGN_RE.test(a))
      ) {
        return null;
      }
      continue;
    }
    if (cmd === "cd") {
      if (segment.prevOp === "|" || segment.nextOp === "|" || segment.nextOp === "||") return null;
      let cdArgs = args;
      while (cdArgs.length > 0 && (cdArgs[0] === "-L" || cdArgs[0] === "-P")) cdArgs = cdArgs.slice(1);
      if (cdArgs[0] === "--") cdArgs = cdArgs.slice(1);
      if (cdArgs.length !== 1 || !cdArgs[0] || cdArgs[0] === "-") return null;
      effectiveCwd = joinEffectiveCwd(effectiveCwd, cdArgs[0]);
      cdTargetLoc = resolveCommandLocation(effectiveCwd, "", workspaceCwd, normRoot, null);
      continue;
    }
    if (cmd === "true" || cmd === ":") {
      if (args.length > 0 || segment.prevOp !== "||") return null;
      continue;
    }
    // Harmless separator `echo` / `printf` inside read chains (standalone returns null because `actions` stays empty).
    if (cmd === "echo" || cmd === "printf") {
      if (segment.prevOp === "|" || segment.nextOp === "|") return null;
      if (cmd === "printf" && (args[0] === "-v" || (args[0]?.startsWith("-v") ?? false))) return null;
      continue;
    }

    // File readers.
    if (cmd === "cat") {
      const files: string[] = [];
      let endFlags = false;
      for (const arg of args) {
        if (endFlags || !arg.startsWith("-") || arg === "-") {
          if (arg !== "-") files.push(arg);
          continue;
        }
        if (arg === "--") {
          endFlags = true;
          continue;
        }
        if (!/^-[AbenstTuv]+$/.test(arg) && !CAT_ALLOWED_LONG_FLAGS.has(arg)) return null;
      }
      if (files.length === 0) {
        if (segment.prevOp !== "|") return null;
        continue;
      }
      for (const file of files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, null);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: null,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "head" || cmd === "tail") {
      const parsed = parseHeadTail(cmd, args);
      if (!parsed) return null;
      if (parsed.files.length === 0) {
        if (segment.prevOp !== "|") return null;
        if (parsed.startLine !== null) {
          const prev = actions.at(-1);
          if (prev?.kind === "read" && prev.line === null) prev.line = parsed.startLine;
        }
        continue;
      }
      for (const file of parsed.files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, parsed.startLine);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: loc?.line ?? parsed.startLine,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "nl") {
      const files = parseNl(args);
      if (!files) return null;
      if (files.length === 0) {
        if (segment.prevOp !== "|") return null;
        continue;
      }
      for (const file of files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, null);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: null,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "sed") {
      const parsed = parseSedReadOnly(args);
      if (!parsed) return null;
      if (parsed.files.length === 0) {
        if (segment.prevOp !== "|") return null;
        if (parsed.firstLine !== null) {
          const prev = actions.at(-1);
          if (prev?.kind === "read" && prev.line === null) prev.line = parsed.firstLine;
        }
        continue;
      }
      for (const file of parsed.files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, parsed.firstLine);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: loc?.line ?? parsed.firstLine,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "bat" || cmd === "batcat") {
      const parsed = parseBat(args);
      if (!parsed) return null;
      if (parsed.files.length === 0) {
        if (segment.prevOp !== "|") return null;
        continue;
      }
      for (const file of parsed.files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, parsed.startLine);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: loc?.line ?? parsed.startLine,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "wc") {
      const files: string[] = [];
      let endFlags = false;
      for (const arg of args) {
        if (endFlags || !arg.startsWith("-") || arg === "-") {
          if (arg !== "-") files.push(arg);
          continue;
        }
        if (arg === "--") {
          endFlags = true;
          continue;
        }
        if (!/^-[lwcmL]+$/.test(arg) && !WC_ALLOWED_LONG_FLAGS.has(arg)) return null;
      }
      if (files.length === 0) {
        if (segment.prevOp !== "|") return null;
        continue;
      }
      for (const file of files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, null);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: null,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "stat") {
      const files: string[] = [];
      let endFlags = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? "";
        if (endFlags || !arg.startsWith("-") || arg === "-") {
          if (arg !== "-") files.push(arg);
          continue;
        }
        if (arg === "--") {
          endFlags = true;
          continue;
        }
        if (STAT_VALUE_FLAGS.has(arg)) {
          if (i + 1 >= args.length) return null;
          i++;
          continue;
        }
        if (arg.startsWith("--format=") || arg.startsWith("--printf=")) continue;
        if (!/^-[Lxstrq]+$/.test(arg) && !STAT_ALLOWED_LONG_FLAGS.has(arg)) return null;
      }
      if (files.length === 0) return null;
      for (const file of files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, null);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: null,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    if (cmd === "file") {
      const files: string[] = [];
      let endFlags = false;
      for (const arg of args) {
        if (endFlags || !arg.startsWith("-") || arg === "-") {
          if (arg !== "-") files.push(arg);
          continue;
        }
        if (arg === "--") {
          endFlags = true;
          continue;
        }
        if (!/^-[biILhsz]+$/.test(arg) && !FILE_ALLOWED_LONG_FLAGS.has(arg)) return null;
      }
      if (files.length === 0) return null;
      for (const file of files) {
        const loc = resolveCommandLocation(file, effectiveCwd, workspaceCwd, normRoot, null);
        actions.push({
          kind: "read",
          path: loc?.path ?? null,
          line: null,
          ...(loc?.external ? { external: true } : {}),
        });
      }
      continue;
    }

    // Directory listers.
    if (cmd === "ls" || cmd === "tree") {
      const paths = parseLsOrTree(cmd, args);
      if (!paths) return null;
      if (paths.length === 0) {
        actions.push({
          kind: "listFiles",
          path: cdTargetLoc?.path ?? null,
          ...(cdTargetLoc?.external ? { external: true } : {}),
        });
      } else {
        for (const p of paths) {
          const loc = resolveCommandLocation(p, effectiveCwd, workspaceCwd, normRoot, null);
          actions.push({ kind: "listFiles", path: loc?.path ?? null, ...(loc?.external ? { external: true } : {}) });
        }
      }
      continue;
    }

    if (cmd === "find") {
      const parsed = parseFind(args);
      if (!parsed) return null;
      const rootLocs = parsed.roots
        .map((r) => resolveCommandLocation(r, effectiveCwd, workspaceCwd, normRoot, null))
        .filter((loc): loc is Location => loc !== null);
      if (rootLocs.length === 0 && cdTargetLoc) rootLocs.push(cdTargetLoc);
      if (parsed.mode === "search") {
        actions.push({ kind: "search", query: parsed.query, paths: rootLocs });
      } else if (rootLocs.length > 0) {
        for (const loc of rootLocs) {
          actions.push({ kind: "listFiles", path: loc.path, ...(loc.external ? { external: true } : {}) });
        }
      } else {
        actions.push({ kind: "listFiles", path: null });
      }
      continue;
    }

    // Searchers.
    if (cmd === "rg" || cmd === "grep" || cmd === "egrep" || cmd === "fgrep" || cmd === "ag") {
      const parsed = parseSearchCommand(cmd, args);
      if (!parsed) return null;
      const locs = parsed.paths
        .map((p) => resolveCommandLocation(p, effectiveCwd, workspaceCwd, normRoot, null))
        .filter((loc): loc is Location => loc !== null);
      if (locs.length === 0 && cdTargetLoc && segment.prevOp !== "|") locs.push(cdTargetLoc);
      if (parsed.mode === "listFiles") {
        if (locs.length > 0) {
          for (const loc of locs) {
            actions.push({ kind: "listFiles", path: loc.path, ...(loc.external ? { external: true } : {}) });
          }
        } else {
          actions.push({ kind: "listFiles", path: null });
        }
      } else {
        actions.push({ kind: "search", query: parsed.query, paths: locs });
      }
      continue;
    }

    if (cmd === "git") {
      const parsed = parseGitGrep(args);
      if (!parsed) return null;
      const gitBaseCwd = parsed.gitDir ? joinEffectiveCwd(effectiveCwd, parsed.gitDir) : effectiveCwd;
      const locs = parsed.paths
        .map((p) => resolveCommandLocation(p, gitBaseCwd, workspaceCwd, normRoot, null))
        .filter((loc): loc is Location => loc !== null);
      if (locs.length === 0 && parsed.gitDir) {
        const dirLoc = resolveCommandLocation(gitBaseCwd, "", workspaceCwd, normRoot, null);
        if (dirLoc) locs.push(dirLoc);
      } else if (locs.length === 0 && cdTargetLoc && segment.prevOp !== "|") {
        locs.push(cdTargetLoc);
      }
      actions.push({ kind: "search", query: parsed.query, paths: locs });
      continue;
    }

    // Pure read-only pipeline filters (only when receiving piped stdin).
    if (segment.prevOp === "|" && isSafePipedFilter(cmd, args)) {
      continue;
    }

    // Anything else is NOT provably pure read-only: fall back to `"execute"`.
    return null;
  }

  return summarizeActions(actions);
}

/**
 * Classify a Codex v2 `commandExecution` item into `{ toolKind, title, locations }`.
 * Prefers structured `commandActions` when all actions are known (`read`/`listFiles`/`search`),
 * and falls back to a strictly conservative read-only shell classifier only when `commandActions`
 * is empty or contains only `"unknown"` actions.
 */
export function classifyCodexCommand(item: JsonObject, workspaceCwd = ""): ClassifiedCodexCommand {
  const rawCommand = normalizeCodexCommandText(item.command);
  const fallback = (): ClassifiedCodexCommand => ({
    toolKind: "execute",
    title: rawCommand || "Run command",
    locations: [],
  });

  const itemCwd = stripFileUri(str(item.cwd));
  const cleanWorkspaceCwd = stripFileUri(workspaceCwd);
  const normRoot = cleanWorkspaceCwd || itemCwd;
  const rawActions = arr(item.commandActions ?? item.command_actions ?? item.parsed_cmd);

  if (rawActions.length > 0) {
    const parsed: ParsedAction[] = [];
    let unknownCount = 0;

    for (const raw of rawActions) {
      const action = obj(raw);
      const type = str(action.type).toLowerCase();
      if (type === "read") {
        const rawPath = str(action.path).trim() || str(action.name).trim();
        const line = extractLineHintFromCommand(str(action.command) || str(action.cmd));
        const loc = rawPath ? resolveCommandLocation(rawPath, itemCwd, cleanWorkspaceCwd, normRoot, line) : null;
        parsed.push({
          kind: "read",
          path: loc?.path ?? null,
          line: loc?.line ?? line,
          ...(loc?.external ? { external: true } : {}),
        });
      } else if (type === "listfiles" || type === "list_files") {
        const rawPath = str(action.path).trim();
        const loc = rawPath ? resolveCommandLocation(rawPath, itemCwd, cleanWorkspaceCwd, normRoot, null) : null;
        parsed.push({
          kind: "listFiles",
          path: loc?.path ?? null,
          ...(loc?.external ? { external: true } : {}),
        });
      } else if (type === "search") {
        const query = str(action.query).trim() || null;
        const rawPath = str(action.path).trim();
        const loc = rawPath ? resolveCommandLocation(rawPath, itemCwd, cleanWorkspaceCwd, normRoot, null) : null;
        parsed.push({
          kind: "search",
          query,
          paths: loc ? [loc] : [],
        });
      } else {
        unknownCount++;
      }
    }

    if (unknownCount === 0 && parsed.length > 0) {
      return summarizeActions(parsed) ?? fallback();
    }
    if (unknownCount < rawActions.length) {
      // Mixed known + unknown actions stay `"execute"`.
      return fallback();
    }
    // All actions are "unknown": fall through to the conservative shell classifier.
  }

  if (!rawCommand.trim()) return fallback();
  return classifyConservativeShell(rawCommand, itemCwd, cleanWorkspaceCwd, normRoot) ?? fallback();
}
