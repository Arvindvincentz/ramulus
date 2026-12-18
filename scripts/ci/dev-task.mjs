import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { join } from "node:path";
import { shaPattern } from "./dev-plan.mjs";

export function commands(task, p, temp) {
  if (!p.tasks.includes(task) || !shaPattern.test(p.base)) throw new Error("Unexpected task or comparison base");
  if (task === "policy")
    return [
      ["pnpm", "check:ci"],
      [
        "node",
        "--test",
        ...globSync([
          "scripts/ci/*.test.mjs",
          "scripts/release*.test.mjs",
          "scripts/distribution-notices.test.mjs",
          "scripts/npm/*/*.test.mjs",
        ]),
      ],
      ["pnpm", "--filter", "@ramulus/i18n", "test", "src/docs-i18n.test.ts"],
    ];
  if (task === "types" || task === "types-host" || task === "types-ui") {
    const filters =
      task === "types"
        ? p.full
          ? []
          : [`--filter=...[${p.base}]`]
        : [`--filter=@ramulus/${task === "types-ui" ? "workbench-ui" : "host"}`];
    const turbo = ["pnpm", "exec", "turbo", "run"];
    return [
      [...turbo, "typecheck", ...filters],
      ...(task === "types"
        ? [[...turbo, "test", "--filter=!@ramulus/host", "--filter=!@ramulus/workbench-ui", ...filters]]
        : []),
    ];
  }
  const shard = /^(host|workbench-ui)-(\d+)-(\d+)$/.exec(task);
  if (shard)
    return [
      [
        "pnpm",
        "--filter",
        `@ramulus/${shard[1]}`,
        "test",
        `--shard=${shard[2]}/${shard[3]}`,
        "--reporter=github-actions",
        "--reporter=default",
        "--reporter=junit",
        `--outputFile.junit=${join(temp, "junit.xml")}`,
      ],
    ];
  const build = /^build-(web|desktop|mobile)$/.exec(task);
  if (build) {
    const client = build[1];
    const dir = `apps/${client}${client === "desktop" ? "/out" : "/dist"}`;
    return [
      ["pnpm", "--filter", `@ramulus/${client}`, "build"],
      ["node", "scripts/ci/bundle-sizes.mjs", client, dir, "--enforce-budget"],
      ...(client === "desktop"
        ? [["xvfb-run", "-a", "node", "scripts/ci/smoke-electron.mjs", "--root", join(temp, "electron"), "--json"]]
        : []),
    ];
  }
  if (task === "visual") return [["node", "scripts/accept-visual.mjs", join(temp, "evidence"), p.scenario]];
  if (task === "acceptance")
    return [
      [
        "node",
        "scripts/ci/acceptance-report.mjs",
        "--root",
        join(temp, "accept"),
        "--browser-smoke",
        "--tablet-cdp",
        "--skip-screenshots",
        "--json",
        ...(p.prodH5 ? ["--prod-h5", "--build"] : []),
        ...(p.multiHost ? ["--multi-host"] : []),
      ],
    ];
  throw new Error("Unknown development task");
}
if (import.meta.main) {
  const p = JSON.parse(process.env.PLAN);
  if (execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== p.head)
    throw new Error("Checkout mismatch");
  for (const [cmd, ...args] of commands(process.env.TASK, p, process.env.RUNNER_TEMP)) {
    execFileSync(cmd, args, { stdio: "inherit" });
  }
}
