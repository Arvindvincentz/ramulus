import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const resources = resolve(process.argv[2]);
const windows = process.platform === "win32";
const driver = join(resources, "bin", windows ? "ramulus-computer.exe" : "ramulus-computer");
execFileSync(driver, ["--version"], { stdio: "inherit", timeout: 30_000 });

// Resolve from the actual bundle. A fallback to the checkout would hide a missing addon.
const host = createRequire(join(resources, "host/package.json"));
const Database = host("./node_modules/better-sqlite3");
const db = new Database(":memory:");
assert.equal(db.prepare("SELECT 1 AS value").get().value, 1);
db.close();
console.log(`Verified the native driver and SQLite on ${process.platform}-${process.arch} in ${process.execPath}`);

// Windows loads the ConPTY binding only when a terminal starts.
const pty = host("./node_modules/node-pty");
const terminal = windows
  ? pty.spawn("cmd.exe", ["/d", "/c", "echo ramulus-pty"])
  : pty.spawn("/usr/bin/printf", ["ramulus-pty"]);
let output = "";
terminal.onData((data) => {
  output += data;
});
const exit = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    terminal.kill();
    reject(new Error("Timed out waiting for the packaged terminal"));
  }, 30_000);
  terminal.onExit((event) => {
    clearTimeout(timer);
    resolve(event);
  });
});
assert.equal(exit.exitCode, 0);
assert.match(output, /ramulus-pty/);
// node-pty 1.1 leaves its ConPTY output worker listening after cmd.exe exits
// normally. End this one-shot probe only after both assertions and the final write.
process.stdout.write("Verified PTY output and exit code\n", () => {
  if (windows) process.exit();
});
