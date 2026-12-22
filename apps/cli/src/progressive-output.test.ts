import { describe, expect, it, vi } from "vitest";
import { createCliRegistry, runCli } from "./cli.ts";
import { parseArgv } from "./framework/args.ts";
import { listing, preview } from "./framework/output.ts";

describe("CLI discovery and compatible output", () => {
  it("keeps the whole offline catalog exportable including GenUI CLI inputs", async () => {
    const r = await runCli(["commands", "--schema", "--json"], {});
    expect(r.exitCode, r.stderr).toBe(0);
    const commands = JSON.parse(r.stdout).data;
    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fullCommand: "genui publish",
          inputSchema: expect.objectContaining({
            properties: expect.objectContaining({ file: expect.anything(), stdin: expect.anything() }),
          }),
        }),
        expect.objectContaining({ fullCommand: "agent list", summaryVersion: 2 }),
        expect.objectContaining({ fullCommand: "worktree ps" }),
      ]),
    );
    const reg = createCliRegistry();
    await reg.exportCatalog();
    for (const command of reg.listCommands()) {
      const path = [command.family, ...command.subcommand.split(" ").filter(Boolean)];
      const args = [...path, "--nonesuch"];
      const handler = vi.fn(async () => ({ data: null }));
      command.handler = handler;
      await expect(reg.dispatch(parseArgv(args), {}, args), path.join(" ")).rejects.toMatchObject({
        code: "unknown_flag",
      });
      expect(handler).not.toHaveBeenCalled();
    }
  });
  it("keeps short help, explicit complete help and safe typo recovery", async () => {
    expect((await runCli(["--help"], {})).stdout.trim().split("\n").length).toBeLessThanOrEqual(24);
    expect((await runCli(["--help", "--full"], {})).stdout).toContain("--command-id");
    const short = await runCli(["agent", "delegate", "--help"], {});
    expect(short.stdout).toContain("--wait");
    expect(short.stdout).not.toContain("--fallback-executor");
    expect((await runCli(["agent", "delegate", "--help", "--full"], {})).stdout).toContain("--fallback-executor");
    expect((await runCli(["worktree", "move", "--help"], {})).stderr).not.toContain("remove");
    expect((await runCli(["worktree", "remov", "--help"], {})).stderr).toContain("remove");
    expect((await runCli(["worktree", "ps", "--limit", "5x"], {})).exitCode).toBe(2);
    expect((await runCli(["version", "--output-version", "3", "--json"], {})).exitCode).toBe(2);
    expect((await runCli(["--help"], { RAMULUS_LOCALE: "zh-CN" })).stdout).toContain("工作区");
  });
  it("rejects missing and conflicting targets without contacting a Host", async () => {
    for (const argv of [
      ["agent", "list", "--workspace"],
      ["library", "target", "entry", "--executor", "codex"],
      ["library", "target", "entry", "--executor", "codex", "--workspace", "w-demo", "--global"],
      ["agent", "reports", "a-one", "a-two"],
    ]) {
      expect((await runCli(argv, {})).exitCode).toBe(2);
    }
  });
  it("offers the small family index, full original catalog and family-specific machine summaries", async () => {
    const index = await runCli(["commands", "--json", "--output-version", "2"], {});
    expect(JSON.parse(index.stdout).data.families.length).toBeGreaterThan(30);
    expect(index.stdout.length).toBeLessThan(4096);
    const slim = await runCli(["commands", "agent", "--json", "--output-version", "2"], {});
    expect(JSON.parse(slim.stdout).data.commands).toContainEqual(
      expect.objectContaining({ command: "agent delegate", flags: expect.arrayContaining(["wait"]) }),
    );
    const expanded = await runCli(["commands", "agent", "--full", "--json"], { RAMULUS_CLI_OUTPUT_VERSION: "2" });
    expect(Array.isArray(JSON.parse(expanded.stdout).data)).toBe(true);
  });

  it.each([
    [{}, 4317],
    [{ RAMULUS_DISTRIBUTION: "beta" }, 4317],
    [{ RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4" }, 24784],
    [{ RAMULUS_DISTRIBUTION: "nightly", RAMULUS_HOST_PORT: "12345" }, 12345],
    [{ RAMULUS_HOST_PORT: "12345", RAMULUS_HOST_URL: "http://127.0.0.1:23456" }, 23456],
  ] as const)("reports the environment's Host in offline context for %o", async (env, port) => {
    const result = await runCli(["context", "--offline", "--json"], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data.hostUrl).toBe(`http://127.0.0.1:${port}`);
  });

  it("uses the selected distribution in short and expanded help, follow-ups and completion", async () => {
    const env = { RAMULUS_DISTRIBUTION: "nightly", RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4" };
    for (const path of [[], ["agent"], ["agent", "delegate"]]) {
      for (const extra of [[], ["--full"]]) {
        const result = await runCli([...path, "--help", ...extra], env);
        expect(result.stdout).toContain("ramulus-nightly");
        expect(result.stdout).not.toContain("ramulus-nightly.dev");
      }
    }
    for (const shell of ["bash", "zsh", "fish"]) {
      expect((await runCli(["completion", shell], env)).stdout).toContain("ramulus-nightly");
    }
  });
  it("generates offline completion candidates from nested paths and flags", async () => {
    for (const shell of ["zsh", "bash", "fish"]) {
      const result = await runCli(["completion", shell], {});
      expect(result.stdout).toContain("agent send --mode");
      expect(result.stdout).toContain("queue steer");
      expect(result.stdout).toContain("computer record start");
      expect(result.stdout).toContain("--fps");
    }
  });
  it("keeps the root version switch distinct from the Spec write precondition", () => {
    expect(parseArgv(["--version"]).flags.get("version")).toEqual([true]);
    expect(parseArgv(["spec", "save", "s-1", "tasks.md", "--version", "42"]).flags.get("version")).toEqual(["42"]);
  });

  it("preserves IDs and whole graphemes in narrow columns", () => {
    const title = "开发".repeat(30);
    const view = listing([{ id: "a-0123456789", title }], parseArgv([]), { COLUMNS: "40" }, "scope", (r) => r);
    expect(view.summary?.().text).toContain("a-0123456789  开发");
    expect(view.summary?.().text).toMatch(/…$/);
    expect(preview("a👩‍💻👩‍💻", 5)).toBe("a…");
  });

  it("keeps compact list metadata accurate across page boundaries", () => {
    for (const n of [0, 1, 10, 11, 107]) {
      const rows = Array.from({ length: n }, (_, i) => ({ id: `a-${i}`, title: "a\nb", attention: "approval" }));
      const view = listing(rows, parseArgv([]), {}, "test", (r) => ({ ...r, title: preview(r.title) }), {
        priority: () => 0,
      });
      const summary = view.summary?.();
      expect(summary?.data).toMatchObject({ total: n, truncated: n > 10, omittedAttention: Math.max(0, n - 10) });
      expect(summary?.text?.split("\n")).toHaveLength(Math.min(n, 10) + 1);
      expect(view.data).toEqual(rows);
    }
  });
});
