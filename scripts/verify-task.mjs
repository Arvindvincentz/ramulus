// Keep the public root commands and forward their existing options without shell evaluation.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { reserve } from "./ci/local-budget.mjs";

const [task, ...args] = process.argv.slice(2);
if (!["test", "build", "typecheck", "computer:build"].includes(task)) throw new Error("Unknown local task");
const native = task === "computer:build";
if (!args.some((a) => ["-h", "--help", "--dry", "--dry-run", "--dry=json", "--dry-run=json"].includes(a))) {
  await reserve(task);
  if (!native && process.env.GITHUB_ACTIONS !== "true" && !args.some((a) => a.startsWith("--concurrency"))) {
    args.unshift(`--concurrency=${process.env.RAMULUS_VERIFY_TURBO ?? "1"}`);
  }
}
const command = native
  ? ["cargo", "build", "--manifest-path", "native/computer/Cargo.toml", "--bin", "ramulus-computer"]
  : [process.execPath, createRequire(import.meta.url).resolve("turbo/bin/turbo"), "run", task];
const result = spawnSync(command[0], [...command.slice(1), ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
