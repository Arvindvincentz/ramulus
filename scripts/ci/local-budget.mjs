// A short SQLite transaction serializes admission only. Never hold a DB lock while testing.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

function budgetDir() {
  if (process.env.RAMULUS_VERIFY_DIR) return resolve(process.env.RAMULUS_VERIFY_DIR);
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return join(common, "ramulus-verify", encodeURIComponent(`${hostname()}-${userInfo().username}`));
}
function startTime(pid) {
  if (process.platform === "win32") return "";
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
  } catch {
    return "";
  }
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function active(row) {
  if (alive(row.pid)) {
    const current = row.started && startTime(row.pid);
    if (!current || current === row.started) return true;
  }
  if (!row.state) return false;
  try {
    const state = JSON.parse(readFileSync(row.state, "utf8"));
    return state.budgetId === row.id && [...Object.values(state.pids), ...state.peers.map((p) => p.pid)].some(alive);
  } catch (error) {
    // A concurrent restart may be writing the state. Do not reclaim a live environment on a partial read.
    return error.code !== "ENOENT";
  }
}
function update(fn) {
  const dir = budgetDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "slots.sqlite"), { timeout: 3000 });
  try {
    db.exec(
      "BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS slots(id TEXT PRIMARY KEY, label TEXT, pid INTEGER, started TEXT, state TEXT, created INTEGER)",
    );
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
function occupants(db) {
  const rows = db.prepare("SELECT * FROM slots ORDER BY created").all();
  for (const row of rows) if (!active(row)) db.prepare("DELETE FROM slots WHERE id=?").run(row.id);
  return db.prepare("SELECT id,label,pid,state,created FROM slots ORDER BY created").all();
}
export function budgetStatus() {
  return update(occupants).map(({ label, pid, state, created }) => ({
    label,
    pid,
    environment: Boolean(state),
    created,
  }));
}
export function releaseBudget(id) {
  if (id) update((db) => db.prepare("DELETE FROM slots WHERE id=?").run(id));
}
export async function reserve(
  label,
  { state = null, waitMs = Number(process.env.RAMULUS_VERIFY_WAIT_MS ?? 30000) } = {},
) {
  if (process.env.GITHUB_ACTIONS === "true" && !process.env.RAMULUS_VERIFY_DIR) return;
  const slots = Number(process.env.RAMULUS_VERIFY_SLOTS ?? 1);
  if (!Number.isInteger(slots) || slots < 1 || !Number.isFinite(waitMs) || waitMs < 0)
    throw new Error("Invalid verification budget");
  const deadline = Date.now() + waitMs;
  const id = randomUUID();
  const started = startTime(process.pid);
  let waiting = false;
  for (;;) {
    const busy = update((db) => {
      const rows = occupants(db);
      if (rows.some((row) => row.id === process.env.RAMULUS_VERIFY_PARENT)) return "nested";
      if (rows.length >= slots) return rows[0].label;
      db.prepare("INSERT INTO slots VALUES(?,?,?,?,?,?)").run(id, label, process.pid, started, state, Date.now());
      return null;
    });
    if (busy === "nested") return;
    if (!busy) break;
    if (Date.now() >= deadline)
      throw new Error(`Verification budget occupied by ${busy}. See pnpm verify:budget or use remote verification.`);
    if (!waiting) console.error(`[verify] waiting for ${busy}`);
    waiting = true;
    await sleep(350);
  }
  process.env.RAMULUS_VERIFY_PARENT = id;
  process.env.VITEST_MAX_WORKERS ??= "2";
  process.env.CARGO_BUILD_JOBS ??= "2";
  process.env.NEXTEST_TEST_THREADS ??= "2";
  if (!state) process.once("exit", () => releaseBudget(id));
  return id;
}
if (import.meta.main) console.log(JSON.stringify(budgetStatus(), null, 2));
