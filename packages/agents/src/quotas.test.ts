import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpAdapter, geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents, parseAgyUsageOutput } from "./acp-agents.ts";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { createPiAdapter } from "./pi.ts";

const cleanups: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

function writeFakeCli(dir: string, name: string, source: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

afterEach(() => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("native Agent quota and account probing", () => {
  it("parses agy usage --json into grouped windows and strips epoch-zero reset_time", () => {
    const fixedNow = Date.UTC(2026, 11, 4, 10, 56, 0);
    const parsed = parseAgyUsageOutput(
      {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.185,
                    reset_time: "2026-12-08T17:44:04Z",
                  },
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.726,
                    reset_time: "2026-12-04T11:34:41Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.9987,
                    reset_time: "2026-12-09T01:26:23Z",
                  },
                  {
                    id: "3p-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      },
      fixedNow,
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.ordinaryUsageAllowed).toBe(true);
    expect(parsed?.windows).toHaveLength(4);
    expect(parsed?.windows[0]).toMatchObject({
      id: "gemini-weekly",
      group: "Gemini Models",
      label: "7-day window",
      usedPercent: 81.5,
      resetsAt: Date.parse("2026-12-08T17:44:04Z"),
    });
    expect(parsed?.windows[1]).toMatchObject({
      id: "gemini-5h",
      group: "Gemini Models",
      label: "5-hour window",
      usedPercent: 27.4,
    });
    // Untouched bucket with 1970-01-01T00:00:00Z MUST normalize resetsAt to null (never "Resets soon").
    expect(parsed?.windows[3]).toMatchObject({
      id: "3p-5h",
      group: "Claude and GPT models",
      label: "5-hour window",
      usedPercent: 0,
      resetsAt: null,
    });
  });

  it("marks agy ordinaryUsageAllowed false only when every model group is exhausted", () => {
    const partial = parseAgyUsageOutput({
      groups: [
        { name: "Gemini Models", buckets: [{ id: "g-5h", window: "5h", remaining_fraction: 0 }] },
        { name: "Claude and GPT models", buckets: [{ id: "c-5h", window: "5h", remaining_fraction: 0.9 }] },
      ],
    });
    expect(partial?.ordinaryUsageAllowed).toBe(true);

    const allLimited = parseAgyUsageOutput({
      groups: [
        { name: "Gemini Models", buckets: [{ id: "g-5h", window: "5h", remaining_fraction: 0 }] },
        { name: "Claude and GPT models", buckets: [{ id: "c-5h", window: "5h", remaining_fraction: 0 }] },
      ],
    });
    expect(allLimited?.ordinaryUsageAllowed).toBe(false);
  });

  it("exposes agy auth.readRateLimits calling `agy usage --json`", async () => {
    const dir = makeTempDir("ramulus-agy-rl-");
    const fakeAgy = writeFakeCli(
      dir,
      "agy",
      `
      if (process.argv.includes("usage")) {
        process.stdout.write(JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{
                name: "Gemini Models",
                buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.6, reset_time: "2026-12-04T12:00:00Z" }]
              }]
            }
          }
        }));
        process.exit(0);
      }
      process.exit(0);
      `,
    );
    const agyConfig = additionalAcpAgents.find((c) => c.id === "agy")!;
    const adapter = createAcpAdapter(agyConfig, { env: { ...process.env, RAMULUS_AGENT_AGY_BIN: fakeAgy } });
    const rl = await adapter.auth?.readRateLimits?.({ HOME: dir });
    expect(rl?.windows).toHaveLength(1);
    expect(rl?.windows[0]).toMatchObject({ group: "Gemini Models", label: "5-hour window", usedPercent: 40 });
  });

  it("aligns agy readRateLimits with `agy usage --json` (tolerates leading banners and returns null for isolated profiles)", async () => {
    const dir = makeTempDir("ramulus-agy-rl-iso-");
    const fakeAgy = writeFakeCli(
      dir,
      "agy",
      `
      const args = process.argv.slice(2);
      if (args.length !== 2 || args[0] !== "usage" || args[1] !== "--json") {
        console.error("Error: flags provided but not defined:", args.join(" "));
        process.exit(2);
      }
      if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") {
        console.error("missing AGY_CLI_DISABLE_AUTO_UPDATE");
        process.exit(3);
      }
      process.stdout.write("Notice: checking account quota...\\n");
      process.stdout.write(JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [{
              name: "Gemini Models",
              buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-04T12:00:00Z" }]
            }]
          }
        }
      }));
      process.exit(0);
      `,
    );
    const agyConfig = additionalAcpAgents.find((c) => c.id === "agy")!;
    const adapter = createAcpAdapter(agyConfig, { env: { ...process.env, RAMULUS_AGENT_AGY_BIN: fakeAgy } });

    // Default home invokes strictly `agy usage --json` and tolerates leading non-JSON banner lines.
    const defaultRl = await adapter.auth?.readRateLimits?.({ HOME: dir });
    expect(defaultRl?.windows[0]).toMatchObject({ group: "Gemini Models", label: "5-hour window", usedPercent: 75 });

    // Empty isolated profile returns null without invoking CLI or leaking host quota.
    const isoDir = join(dir, "isolated-agy");
    mkdirSync(isoDir, { recursive: true });
    const isoRl = await adapter.auth?.readRateLimits?.({ HOME: dir }, [
      "--gemini-dir",
      isoDir,
      "--app-data-dir",
      "antigravity-cli",
    ]);
    expect(isoRl).toBeNull();

    // Populated isolated profile invokes `agy usage --json` strictly under an isolated shim HOME linked to isoDir.
    const isoAppData = join(isoDir, "antigravity-cli");
    mkdirSync(isoAppData, { recursive: true });
    writeFileSync(join(isoAppData, "antigravity-oauth-token"), JSON.stringify({ refresh_token: "1//0g_isolated" }));
    const fakeIsoAgy = writeFakeCli(
      dir,
      "agy-iso",
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const home = process.env.HOME || "";
      const tokenPath = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      if (!fs.existsSync(tokenPath) || !fs.readFileSync(tokenPath, "utf8").includes("1//0g_isolated")) {
        console.error("wrong HOME:", home);
        process.exit(4);
      }
      process.stdout.write(JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [{
              name: "Gemini Models",
              buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.6, reset_time: "2026-12-04T15:00:00Z" }]
            }]
          }
        }
      }));
      process.exit(0);
      `,
    );
    const isoAdapter = createAcpAdapter(agyConfig, { env: { ...process.env, RAMULUS_AGENT_AGY_BIN: fakeIsoAgy } });
    const populatedIsoRl = await isoAdapter.auth?.readRateLimits?.({ HOME: dir }, [
      "--gemini-dir",
      isoDir,
      "--app-data-dir",
      "antigravity-cli",
    ]);
    expect(populatedIsoRl?.windows[0]).toMatchObject({
      group: "Gemini Models",
      label: "5-hour window",
      usedPercent: 40,
    });
  });

  it("parses Devin auth status Tier, Plan, Name, and Email (including --config extraArgs before auth status)", async () => {
    const dir = makeTempDir("ramulus-devin-probe-");
    const fakeDevin = writeFakeCli(
      dir,
      "devin",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("devin 3000.15.14"); process.exit(0); }
      const authIdx = args.indexOf("auth");
      const configIdx = args.indexOf("--config");
      if (configIdx >= 0 && authIdx >= 0 && configIdx > authIdx) {
        console.error("error: unexpected argument '--config' found");
        process.exit(2);
      }
      if (authIdx >= 0 && args[authIdx + 1] === "status") {
        console.log([
          "Logged in (via Devin).",
          "User:",
          "  Name:              Acme",
          "  Email:             acme@example.com",
          "Account:",
          "  Tier:              Devin Pro",
          "  Plan:              Pro",
        ].join("\\n"));
        process.exit(0);
      }
      process.exit(1);
      `,
    );
    const devinConfig = additionalAcpAgents.find((c) => c.id === "devin")!;
    const report = await devinConfig.probeLogin!(fakeDevin, { HOME: dir, PATH: process.env.PATH });
    expect(report.state).toBe("ready");
    expect(report.auth?.accounts[0]).toMatchObject({
      email: "acme@example.com",
      plan: "Devin Pro",
      authKind: "subscription_oauth",
    });

    const isolatedReport = await devinConfig.probeLogin!(fakeDevin, { HOME: dir, PATH: process.env.PATH }, undefined, [
      "--config",
      join(dir, "isolated-config.json"),
    ]);
    expect(isolatedReport.state).toBe("ready");
    expect(isolatedReport.auth?.accounts[0]?.email).toBe("acme@example.com");
  });

  it("parses OpenCode v2 connections[] OAuth vs API key credentials", async () => {
    const dir = makeTempDir("ramulus-opencode-probe-");
    const fakeOc = writeFakeCli(
      dir,
      "opencode",
      `
      if (process.argv.includes("list")) {
        process.stdout.write(JSON.stringify([
          { id: "anthropic", name: "Anthropic", connections: [{ type: "credential", id: "c1", label: "OAuth", method: "oauth" }] },
          { id: "openrouter", name: "OpenRouter", connections: [{ type: "credential", id: "c2", label: "API key", method: "key" }] }
        ]));
        process.exit(0);
      }
      process.exit(0);
      `,
    );
    const report = await opencodeConfig.probeLogin!(fakeOc, { HOME: dir, PATH: process.env.PATH });
    expect(report.state).toBe("ready");
    expect(report.auth?.accounts).toHaveLength(2);
    expect(report.auth?.accounts[0]).toMatchObject({ provider: "anthropic", authKind: "subscription_oauth" });
    expect(report.auth?.accounts[1]).toMatchObject({ provider: "openrouter", authKind: "api_key" });
  });

  it("reads Gemini CLI active email from ~/.gemini/google_accounts.json", async () => {
    const dir = makeTempDir("ramulus-gemini-probe-");
    mkdirSync(join(dir, ".gemini"), { recursive: true });
    writeFileSync(join(dir, ".gemini", "oauth_creds.json"), "{}", "utf8");
    writeFileSync(join(dir, ".gemini", "google_accounts.json"), JSON.stringify({ active: "dev@gmail.com" }), "utf8");

    const report = await geminiConfig.probeLogin!("/bin/true", { HOME: dir });
    expect(report.state).toBe("ready");
    expect(report.auth?.accounts[0]).toMatchObject({
      email: "dev@gmail.com",
      displayName: "dev@gmail.com",
      authKind: "subscription_oauth",
    });
  });

  it("enriches Claude Code login from non-secret ~/.claude.json oauthAccount when CLI omits email/plan", async () => {
    const dir = makeTempDir("ramulus-claude-probe-");
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          emailAddress: "builder@example.com",
          displayName: "Builder",
          organizationName: "Builder Org",
          organizationType: "claude_pro",
        },
      }),
      "utf8",
    );
    const fakeClaude = writeFakeCli(
      dir,
      "claude",
      `
      if (process.argv.includes("--version")) { console.log("2.1.334 (Claude Code)"); process.exit(0); }
      if (process.argv.includes("status")) {
        process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" }));
        process.exit(0);
      }
      process.exit(0);
      `,
    );
    const adapter = createClaudeAdapter({
      env: { HOME: dir, PATH: process.env.PATH, RAMULUS_AGENT_CLAUDE_BIN: fakeClaude },
    });
    const prof = await adapter.auth?.probeProfile?.({ HOME: dir });
    expect(prof?.state).toBe("authenticated");
    expect(prof?.account).toMatchObject({
      email: "builder@example.com",
      orgOrWorkspace: "Builder Org",
      plan: "Pro",
      authKind: "subscription_oauth",
    });
  });

  it("detects Pi OAuth vs API key via `pi auth check --json`", async () => {
    const dir = makeTempDir("ramulus-pi-probe-");
    mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "agent", "auth.json"),
      JSON.stringify({ openai: { configured: true }, anthropic: { configured: true } }),
      "utf8",
    );
    const fakePi = writeFakeCli(
      dir,
      "pi",
      `
      if (process.argv.includes("--version")) { console.log("1.6.0"); process.exit(0); }
      if (process.argv.includes("check")) {
        const idx = process.argv.indexOf("--provider");
        const prov = idx >= 0 ? process.argv[idx + 1] : "openai";
        process.stdout.write(JSON.stringify({ status: "ready", provider: prov, authType: prov === "openai" ? "oauth" : "api_key" }));
        process.exit(0);
      }
      if (process.argv.includes("--mode")) {
        let buf = "";
        process.stdin.on("data", (chunk) => {
          buf += chunk.toString();
          for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.type === "get_state") {
              process.stdout.write(JSON.stringify({ type: "response", id: msg.id, success: true, data: { model: { id: "gpt-5", provider: "openai" } } }) + "\\n");
            } else if (msg.type === "get_available_models") {
              process.stdout.write(JSON.stringify({ type: "response", id: msg.id, success: true, data: { models: [{ id: "gpt-5", provider: "openai" }, { id: "claude-4", provider: "anthropic" }] } }) + "\\n");
            }
          }
        });
      }
      `,
    );
    const adapter = createPiAdapter({ env: { HOME: dir, PATH: process.env.PATH, RAMULUS_AGENT_PI_BIN: fakePi } });
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.auth?.accounts.find((a) => a.provider === "openai")?.authKind).toBe("subscription_oauth");
    expect(readiness.auth?.accounts.find((a) => a.provider === "anthropic")?.authKind).toBe("api_key");
  });

  it("reads Codex outer ordinaryUsageAllowed, resetCreditsAvailable, and multi-lane rateLimitsByLimitId", async () => {
    const dir = makeTempDir("ramulus-codex-rl-");
    const fakeCodex = writeFakeCli(
      dir,
      "codex",
      `
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString();
        for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-fake" } }) + "\\n");
          } else if (msg.method === "account/rateLimits/read") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                ordinaryUsageAllowed: true,
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796931420 },
                  secondary: null,
                  credits: { hasCredits: true, unlimited: false, balance: "14.5" },
                  spendControlReached: false,
                  planType: "pro"
                },
                rateLimitsByLimitId: {
                  codex: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796931420 } },
                  spark: { limitId: "spark", limitName: "Spark Fast", primary: { usedPercent: 45, windowDurationMins: 300, resetsAt: 0 } }
                },
                rateLimitResetCredits: { availableCount: 2 }
              }
            }) + "\\n");
          }
        }
      });
      `,
    );
    const adapter = createCodexAdapter({
      env: { HOME: dir, PATH: process.env.PATH, RAMULUS_AGENT_CODEX_BIN: fakeCodex },
    });
    const rl = await adapter.auth?.readRateLimits?.({ HOME: dir });
    expect(rl).not.toBeNull();
    expect(rl?.ordinaryUsageAllowed).toBe(true);
    expect(rl?.resetCreditsAvailable).toBe(2);
    expect(rl?.balanceDisplay).toBe("$14.50");
    expect(rl?.windows).toHaveLength(2);
    expect(rl?.windows[0]).toMatchObject({
      id: "primary",
      label: "7-day window",
      usedPercent: 12,
      resetsAt: 1796931420 * 1000,
    });
    expect(rl?.windows[1]).toMatchObject({
      id: "spark:primary",
      group: "Spark Fast",
      label: "5-hour window",
      usedPercent: 45,
      resetsAt: null,
    });
  });
});
