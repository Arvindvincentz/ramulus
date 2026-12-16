// Metadata-only listing when a CLI supports session/load but does not implement session/list.
// Never run a CLI listing command that can generate summaries with a model.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { type NativeSessionSummary, sanitizeNativeTitle, stripInjectedPromptEnvelopes } from "@ramulus/core";
import { normalizeCwdKey } from "../native-history.ts";
import { readJsonlHead, readJsonlTail } from "./bounded-jsonl.ts";
import { arr, contentText, obj, parseLine, redact, str } from "./json.ts";

type Executor = "gemini" | "codebuddy";
interface Candidate {
  path: string;
  time: number;
  size: number;
  directory: string;
}
const safeId = /^[a-z0-9_-]{1,160}$/i;
const headBytes = 128 * 1024;

function summarize(
  executor: Executor,
  rows: Record<string, unknown>[],
  candidate: Candidate,
  target: string | null,
): NativeSessionSummary | null {
  let id = "",
    directory = "",
    hash = "",
    title = "",
    preview = "";
  for (const item of rows) {
    if (item.isSidechain === true || item.kind === "subagent") return null;
    const row = typeof item.$set === "object" ? obj(item.$set) : item;
    id ||= str(row.sessionId);
    directory ||= str(row.cwd) || str(row.projectRoot) || str(arr(row.directories)[0]);
    hash ||= str(row.projectHash);
    const label = str(row.customTitle) || str(row.aiTitle) || str(row.summary);
    if (label) title = label;
    const messages = Array.isArray(row.messages) ? row.messages : [row];
    for (const message of messages) {
      const m = obj(message);
      if (m.type !== "user" || preview) continue;
      preview = contentText(obj(m.message).content ?? m.content);
    }
  }
  if (!safeId.test(id)) return null;
  if (!directory) directory = candidate.directory;
  if (!directory && target && hash === createHash("sha256").update(target).digest("hex")) directory = target;
  if (directory && !isAbsolute(directory)) return null;
  const clean = (s: string) => sanitizeNativeTitle(redact(stripInjectedPromptEnvelopes(s)));
  const label = clean(title) || clean(preview);
  if (!label) return null;
  return {
    executor,
    nativeId: id,
    title: label,
    cwd: directory || null,
    updatedAt: candidate.time,
    turnCount: null,
    preview: clean(preview) || null,
  };
}

async function projectDirectory(dir: string) {
  const marker = join(dir, ".project_root");
  const info = await lstat(marker).catch(() => null);
  if (!info?.isFile() || info.size > 4096) return "";
  return (await readFile(marker, "utf8").catch(() => "")).trim();
}

export async function listTranscriptSessions(
  executor: Executor,
  env: NodeJS.ProcessEnv,
  cwd: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<NativeSessionSummary[]> {
  if (signal?.aborted || limit <= 0) return [];
  const home = env.HOME || env.USERPROFILE || homedir();
  const gemini = executor === "gemini";
  const root = gemini
    ? join(env.GEMINI_CLI_HOME || home, ".gemini", "tmp")
    : join(env.CODEBUDDY_CONFIG_DIR || join(home, ".codebuddy"), "projects");
  const target = cwd === null ? null : await normalizeCwdKey(cwd);
  const files: Candidate[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (signal?.aborted) return [];
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const project = join(root, entry.name);
    const directory = gemini ? await projectDirectory(project) : "";
    if (target && directory && (await normalizeCwdKey(directory)) !== target) continue;
    const dir = gemini ? join(project, "chats") : project;
    if (gemini && !(await lstat(dir).catch(() => null))?.isDirectory()) continue;
    for (const f of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (signal?.aborted) return [];
      if (!f.isFile() || !(gemini ? /^session-.*\.jsonl?$/.test(f.name) : /^[a-z0-9_-]+\.jsonl$/i.test(f.name)))
        continue;
      const path = join(dir, f.name);
      const info = await stat(path).catch(() => null);
      if (info?.size) files.push({ path, time: Math.trunc(info.mtimeMs), size: info.size, directory });
    }
  }
  files.sort((a, b) => b.time - a.time);
  const seen = new Set<string>();
  const result: NativeSessionSummary[] = [];
  for (const file of files.slice(0, Math.min(400, Math.max(50, limit * 4)))) {
    if (signal?.aborted) return [];
    try {
      const json = file.path.endsWith(".json");
      if (json && file.size > 2 * 1024 * 1024) continue;
      const head = await readJsonlHead(file.path, json ? file.size : headBytes, {
        maxLineBytes: 2 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      });
      const lines = json ? [head.lines.join("\n")] : head.lines;
      if (!head.eof && !json)
        lines.push(...(await readJsonlTail(file.path, headBytes, { ...(signal ? { signal } : {}) })).lines);
      const candidate = summarize(
        executor,
        lines.map((line) => parseLine(line)).filter((row) => row !== null),
        file,
        cwd,
      );
      if (!candidate || seen.has(candidate.nativeId)) continue;
      if (target && (!candidate.cwd || (await normalizeCwdKey(candidate.cwd)) !== target)) continue;
      seen.add(candidate.nativeId);
      result.push(candidate);
      if (result.length >= limit) break;
    } catch {
      /* A concurrent CLI may be compacting or deleting this session. */
    }
  }
  return result;
}
