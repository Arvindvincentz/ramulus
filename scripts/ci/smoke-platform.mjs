#!/usr/bin/env node
// Cross-platform native runtime smoke for Host/Desktop SQLite (WAL + VACUUM INTO) and node-pty.
// Defaults to resolving native addons from apps/host/package.json; pass `--resources <dir>` to
// verify staged Desktop resources (`<dir>/host/package.json`) without falling back to the workspace.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

function resolvePackageAnchor(argv) {
  const idx = argv.indexOf("--resources");
  if (idx >= 0) {
    const dir = argv[idx + 1];
    if (!dir) throw new Error("Missing path after --resources");
    return {
      mode: "desktop-resources",
      anchor: join(resolve(dir), "host/package.json"),
      sqliteId: "./node_modules/better-sqlite3",
      ptyId: "./node_modules/node-pty",
    };
  }
  return {
    mode: "workspace-host",
    anchor: resolve("apps/host/package.json"),
    sqliteId: "better-sqlite3",
    ptyId: "node-pty",
  };
}

const target = resolvePackageAnchor(process.argv.slice(2));
const load = createRequire(target.anchor);
const windows = process.platform === "win32";

const tempDir = mkdtempSync(join(tmpdir(), "ramulus-platform-smoke-"));
try {
  const Database = load(target.sqliteId);
  const dbPath = join(tempDir, "host.db");
  const backupPath = join(tempDir, "host-backup.db");
  const db = new Database(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE smoke (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    db.prepare("INSERT INTO smoke (id, label) VALUES (?, ?)").run(1, `ok-${process.platform}`);
    const safeBackup = backupPath.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${safeBackup}'`);
  } finally {
    db.close();
  }
  assert.ok(existsSync(backupPath), "Expected WAL VACUUM INTO backup file");
  const backup = new Database(backupPath, { readonly: true });
  try {
    const row = backup.prepare("SELECT label FROM smoke WHERE id = 1").get();
    assert.equal(row?.label, `ok-${process.platform}`);
  } finally {
    backup.close();
  }
  console.log(
    `[smoke-platform] verified SQLite WAL + VACUUM INTO (${target.mode}) on ${process.platform}-${process.arch}`,
  );

  // node-pty 1.1.0 ships macOS `spawn-helper` without +x in pnpm workspace installs.
  // In workspace mode we mirror apps/host's runtime chmod; in `--resources` mode we keep
  // permissions untouched so a broken staged Desktop bundle fails loudly.
  if (target.mode === "workspace-host" && process.platform === "darwin") {
    const ptyRoot = dirname(load.resolve("node-pty/package.json"));
    const helper = join(ptyRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
    if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) {
      chmodSync(helper, 0o755);
    }
  }

  const pty = load(target.ptyId);
  const terminal = windows
    ? pty.spawn("cmd.exe", ["/d", "/c", "echo ramulus-pty-smoke"])
    : pty.spawn("/usr/bin/printf", ["ramulus-pty-smoke"]);
  let output = "";
  terminal.onData((chunk) => {
    output += chunk;
  });
  const exit = await new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      terminal.kill();
      rejectExit(new Error("Timed out waiting for PTY smoke process"));
    }, 30_000);
    terminal.onExit((event) => {
      clearTimeout(timer);
      resolveExit(event);
    });
  });
  assert.equal(exit.exitCode, 0, `Unexpected PTY exit code: ${exit.exitCode}`);
  assert.match(output, /ramulus-pty-smoke/);
  console.log(`[smoke-platform] verified node-pty (${target.mode}) on ${process.platform}-${process.arch}`);
} finally {
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
}

// node-pty on Windows leaves its ConPTY output worker listening after cmd.exe exits cleanly.
if (windows) {
  process.stdout.write("", () => process.exit(0));
}
