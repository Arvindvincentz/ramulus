import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, RateLimitSummary, Readiness } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Executors } from "../application/agents/executors.ts";
import { UsageAnalyticsService } from "../application/usage.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { normalizeMagpieProviderExecutor, parseMagpieQuotasPayload } from "./magpie-quotas.ts";

const cleanups: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop()!, { recursive: true, force: true });
  }
});

describe("Magpie quota parser and unified UsageAnalyticsService quotas", () => {
  it("parses multi-account Magpie subscriptions, text-only lanes, expired sign-ins, and API balances", () => {
    const fixedNow = Date.UTC(2026, 11, 4, 11, 0, 0);
    const items = parseMagpieQuotasPayload(
      {
        data: [
          {
            provider: "codex",
            name: "Codex",
            kind: "subscription",
            plan: "pro",
            user: "alice@example.com",
            windows: [
              { name: "7 days", used: 2, remaining: 98, resetsAt: "2026-12-11T03:37:00+08:00" },
              { name: "Image generation", used: 0, remaining: 100, display: "Unknown", text: true },
            ],
            resets: { count: 1 },
            readAt: "2026-12-04T10:55:00Z",
          },
          {
            provider: "codex",
            name: "Codex",
            kind: "subscription",
            plan: "prolite",
            user: "bob@proton.me",
            active: false,
            windows: [{ name: "7 days", used: 32, remaining: 68, resetsAt: "2026-12-10T15:57:57+08:00" }],
            readAt: "2026-12-04T10:55:00Z",
          },
          {
            provider: "codex",
            name: "Codex",
            kind: "subscription",
            plan: "free",
            user: "bob@proton.me",
            active: false,
            on: false,
            windows: [{ name: "30 days", used: 0, remaining: 100, resetsAt: "2027-01-03T10:55:00Z" }],
            readAt: "2026-12-04T10:55:00Z",
          },
          {
            provider: "cursor",
            name: "Cursor",
            kind: "subscription",
            plan: "Free",
            user: "alice@example.com",
            windows: [
              { name: "Weekly", used: 0.52, remaining: 99.48, resetsAt: "2026-12-06T17:52:38.773Z" },
              { name: "On-demand", used: 0, remaining: 100, display: "$0.00", text: true },
            ],
            readAt: "2026-12-04T10:56:00Z",
          },
          {
            provider: "devin",
            name: "Devin",
            kind: "subscription",
            user: "alice@example.com · Acme",
            windows: [
              { name: "1 day", used: 0, remaining: 100, resetsAt: "2026-12-05T08:00:00Z" },
              { name: "7 days", used: 100, remaining: 0, resetsAt: "2026-12-06T08:00:00Z" },
            ],
            readAt: "2026-12-04T10:56:00Z",
          },
          {
            provider: "agy-cli",
            name: "Antigravity (local agy CLI)",
            kind: "subscription",
            user: "expired@example.com",
            error: "Antigravity sign-in has expired — sign in again",
            windows: [],
          },
          {
            provider: "deepseek",
            name: "DeepSeek",
            kind: "api",
            balance: 18.75,
            currency: "USD",
            windows: [],
          },
        ],
      },
      { now: fixedNow },
    );

    expect(items).toHaveLength(7);
    // Distinct IDs even when bob@proton.me has two plans
    expect(new Set(items.map((x) => x.id)).size).toBe(7);

    const codexPro = items[0]!;
    expect(codexPro).toMatchObject({
      executor: "codex",
      plan: "Pro",
      email: "alice@example.com",
      status: "active",
      resetCreditsAvailable: 1,
      gatewayLabel: "Magpie",
      source: "gateway_live",
    });
    // Useless "Unknown" text placeholder lane is dropped; real 7-day window kept.
    expect(codexPro.windows).toHaveLength(1);
    expect(codexPro.windows[0]).toMatchObject({ label: "7-day window", usedPercent: 2, textOnly: false });

    const grok = items.find((x) => x.executor === "grok")!;
    expect(grok.windows).toHaveLength(2);
    expect(grok.windows[1]).toMatchObject({ label: "On-demand", displayValue: "$0.00", textOnly: true });

    const devin = items.find((x) => x.executor === "devin")!;
    expect(devin).toMatchObject({
      email: "alice@example.com",
      orgOrWorkspace: "Acme",
      status: "rate_limited",
      ordinaryUsageAllowed: false,
    });

    const agyExpired = items.find((x) => x.executor === "agy")!;
    expect(agyExpired).toMatchObject({ status: "expired", ordinaryUsageAllowed: false });

    const deepseek = items.find((x) => x.executor === "deepseek")!;
    expect(deepseek).toMatchObject({ authKind: "api_key", balanceDisplay: "$18.75" });
  });

  it("normalizes all supported Magpie provider aliases including newer built-in CLIs and qwen-code", () => {
    const cases: Array<[string, string]> = [
      ["claude", "claude"],
      ["claude-code", "claude"],
      ["codex", "codex"],
      ["openai-codex", "codex"],
      ["grok", "grok"],
      ["grok-build", "grok"],
      ["xai", "grok"],
      ["cursor", "grok"],
      ["cursor-agent", "grok"],
      ["kiro", "kiro"],
      ["kiro-cli", "kiro"],
      ["kimi", "kimi"],
      ["kimi-code", "kimi"],
      ["moonshot", "kimi"],
      ["codebuddy", "codebuddy"],
      ["codebuddy-code", "codebuddy"],
      ["hermes", "hermes"],
      ["nous", "hermes"],
      ["hermes-agent", "hermes"],
      ["omp", "omp"],
      ["oh-my-pi", "omp"],
      ["goose", "goose"],
      ["cline", "cline"],
      ["pi", "pi"],
      ["opencode", "opencode"],
      ["qwen", "qwen-code"],
      ["qwen-code", "qwen-code"],
      ["deepseek-harness", "deepseek-harness"],
      ["dsh", "deepseek-harness"],
      ["deepseek", "deepseek"],
    ];
    for (const [raw, expected] of cases) {
      expect(normalizeMagpieProviderExecutor(raw)).toBe(expected);
    }
  });

  it("unifies live adapter readRateLimits, multi-accounts, isolated profiles, SecretVault, Magpie dedup, and stale native logs", async () => {
    const dir = makeTempDir("ramulus-usage-quotas-");
    const db = openDb(join(dir, "host.sqlite"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    let nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);

    const agyReadLimits = vi.fn(
      async (): Promise<RateLimitSummary> => ({
        ordinaryUsageAllowed: true,
        spendControlReached: null,
        updatedAt: nowMs,
        windows: [
          {
            id: "gemini-weekly",
            group: "Gemini Models",
            label: "7-day window",
            usedPercent: 81.5,
            resetsAt: nowMs + 4 * 86_400_000,
          },
        ],
      }),
    );

    const makeStubAdapter = (
      id: AgentAdapter["id"],
      name: string,
      readiness: Readiness,
      readRateLimits?: NonNullable<AgentAdapter["auth"]>["readRateLimits"],
    ): AgentAdapter => ({
      id,
      name,
      protocol: "Test",
      capabilities: () => ({
        permissionRequests: false,
        permissionModes: [],
        questions: false,
        plans: false,
        cancel: false,
        steer: false,
        resume: false,
        fork: false,
        modelCatalog: false,
      }),
      probe: async () => readiness,
      ...(readRateLimits ? { auth: { readRateLimits } } : {}),
      start: async () => {
        throw new Error("unused");
      },
      resume: async () => {
        throw new Error("unused");
      },
    });

    const adapters: AgentAdapter[] = [
      makeStubAdapter(
        "agy",
        "Antigravity",
        {
          status: "ready",
          version: "1.5.22",
          binary: "/usr/local/bin/agy",
          message: null,
          loginCommand: "agy acp --login",
          models: [],
          auth: {
            topology: "single-account",
            state: "authenticated",
            accounts: [
              {
                id: "agy-standby",
                provider: "google",
                source: "native_store",
                authKind: "subscription_oauth",
                status: "available",
                email: "standby@example.org",
                displayName: null,
                orgOrWorkspace: null,
                plan: null,
                endpoint: null,
                expiresAt: null,
                rateLimits: null,
                isActive: false,
              },
              {
                id: "agy-account",
                provider: "google",
                source: "native_store",
                authKind: "subscription_oauth",
                status: "active",
                email: null,
                displayName: "Antigravity Account",
                orgOrWorkspace: null,
                plan: "Google AI Ultra",
                endpoint: null,
                expiresAt: null,
                rateLimits: null,
                isActive: true,
              },
            ],
            activeAccountId: "agy-account",
            canSwitchAccount: false,
            canLogout: false,
            supportsIsolatedProfiles: true,
            methods: [],
            manualCommand: "agy acp --login",
            lastCheckedAt: nowMs - 10_000,
          },
        },
        agyReadLimits,
      ),
      makeStubAdapter("claude", "Claude Code", {
        status: "ready",
        version: "2.1.334",
        binary: "/usr/local/bin/claude",
        message: null,
        loginCommand: "claude auth login",
        models: [],
        auth: {
          topology: "single-account",
          state: "authenticated",
          accounts: [
            {
              id: "zs@outlook.com",
              provider: "anthropic",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: "zs@outlook.com",
              displayName: "zs@outlook.com",
              orgOrWorkspace: "Personal Org",
              plan: "Pro",
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
          ],
          activeAccountId: "zs@outlook.com",
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: "claude auth login",
          lastCheckedAt: nowMs - 10_000,
        },
      }),
      makeStubAdapter("grok", "Grok Build", {
        status: "ready",
        version: "1.0.97",
        binary: "/usr/local/bin/grok",
        message: null,
        loginCommand: "grok login",
        models: [],
        auth: {
          topology: "multi-provider",
          state: "authenticated",
          accounts: [
            {
              id: "alice@example.com",
              provider: "xai",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: "alice@example.com",
              displayName: "alice@example.com",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
          ],
          activeAccountId: "alice@example.com",
          canSwitchAccount: false,
          canLogout: false,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: "grok login",
          lastCheckedAt: nowMs - 10_000,
        },
      }),
      makeStubAdapter("opencode", "OpenCode", {
        status: "ready",
        version: "2.3.2",
        binary: "/usr/local/bin/opencode",
        message: null,
        loginCommand: "opencode auth login",
        models: [],
        auth: {
          topology: "multi-provider",
          state: "authenticated",
          accounts: [
            {
              id: "oc-1",
              provider: "anthropic",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: null,
              displayName: "Anthropic (OAuth)",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
            {
              id: "oc-2",
              provider: "openrouter",
              source: "native_store",
              authKind: "api_key",
              status: "active",
              email: null,
              displayName: "OpenRouter (API key)",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: false,
            },
          ],
          activeAccountId: "oc-1",
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: "opencode auth login",
          lastCheckedAt: nowMs - 10_000,
        },
      }),
    ];

    const executors = new Executors(adapters, repo, { now: () => nowMs });
    await executors.refresh();

    // Seed isolated profile + SecretVault credentials (including one mcp_secret that must be skipped, and one Magpie gateway)
    const profileDir = join(dir, "profile-agy-work");
    mkdirSync(profileDir, { recursive: true });
    repo.write(() => {
      repo.saveAgentProfile({
        id: "prof_agy_work",
        executor: "agy",
        name: "Work Antigravity",
        mode: "managed",
        directory: profileDir,
        clonedFromDefault: false,
        envOverrides: {},
        lastAccountSummary: {
          id: "agy-work",
          provider: "google",
          source: "isolated_profile",
          authKind: "subscription_oauth",
          status: "active",
          email: "work@company.com",
          displayName: "work@company.com",
          orgOrWorkspace: "Company",
          plan: "Google AI Pro",
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        },
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
      });
      repo.saveVaultCredential({
        id: "cred_magpie",
        label: "Magpie Local Gateway",
        kind: "custom_gateway",
        provider: "magpie",
        hint: "local",
        baseUrl: "http://127.0.0.1:3425/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: nowMs,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      repo.saveVaultCredential({
        id: "cred_or",
        label: "OpenRouter Direct",
        kind: "api_key",
        provider: "openrouter",
        hint: "sk-or-...1234",
        baseUrl: "https://openrouter.ai/api/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: nowMs,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      repo.saveVaultCredential({
        id: "cred_mcp",
        label: "GitHub MCP Token",
        kind: "mcp_secret",
        provider: "github",
        hint: "ghp_...9999",
        baseUrl: null,
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: nowMs,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    });

    // Write a STALE Codex native log whose 7-day window ALREADY RESET 3 days ago at 100%!
    const codexSessions = join(dir, "codex-sessions");
    mkdirSync(codexSessions, { recursive: true });
    const expiredResetSec = Math.floor((nowMs - 3 * 86_400_000) / 1000);
    writeFileSync(
      join(codexSessions, "stale-session.jsonl"),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(nowMs - 4 * 86_400_000).toISOString(),
        payload: {
          type: "token_count",
          info: { total_token_usage: { total_tokens: 1000, input_tokens: 800, output_tokens: 200 } },
          rate_limits: {
            allowed: false,
            primary: { used_percent: 100, window_minutes: 10080, resets_at: expiredResetSec },
          },
        },
      }),
      "utf8",
    );

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1/magpie/quotas")) {
        return Response.json({
          data: [
            // Enriches native Cursor card (same email -> merged into 1 card!)
            {
              provider: "cursor",
              name: "Cursor",
              kind: "subscription",
              plan: "Free",
              user: "alice@example.com",
              windows: [
                { name: "Weekly", used: 0.5, remaining: 99.5, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
                { name: "On-demand", used: 0, remaining: 100, display: "$0.00", text: true },
              ],
              readAt: new Date(nowMs).toISOString(),
            },
            // Lapsed Magpie Claude must NOT overwrite healthy native Claude; both remain visible cleanly.
            {
              provider: "claude",
              name: "Claude Code",
              kind: "subscription",
              plan: "pro",
              user: "zs@outlook.com",
              error: "Claude Code is no longer signed in; sign in again in magpie",
              windows: [],
            },
            // Two distinct Devin team accounts from Magpie
            {
              provider: "devin",
              name: "Devin",
              kind: "subscription",
              user: "alice@example.com · Acme",
              windows: [
                { name: "7 days", used: 100, remaining: 0, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
              ],
              readAt: new Date(nowMs).toISOString(),
            },
            {
              provider: "devin",
              name: "Devin",
              kind: "subscription",
              user: "alice@example.com · Core",
              active: false,
              windows: [
                { name: "7 days", used: 15, remaining: 85, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
              ],
              readAt: new Date(nowMs).toISOString(),
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const usage = new UsageAnalyticsService({
      db,
      repo,
      executors,
      nativeRoots: [{ source: "codex", rootPath: codexSessions }],
      fetchFn: mockFetch as unknown as typeof fetch,
      now: () => nowMs,
    });

    const report = await usage.getSummary("30d");

    // 1. Antigravity live readRateLimits was ACTUALLY invoked (both native + isolated profile!)
    expect(agyReadLimits).toHaveBeenCalledTimes(2);
    expect(agyReadLimits).toHaveBeenCalledWith(expect.anything(), undefined, expect.anything(), { background: true });
    const agyNative = report.quotas.find((q) => q.id === "native:agy:agy-account");
    expect(agyNative).toMatchObject({ plan: "Google AI Ultra", source: "live_probe", status: "active" });
    expect(report.quotas.find((q) => q.id === "native:agy:agy-standby")).toMatchObject({
      windows: [],
      status: "available",
    });
    expect(agyNative?.windows[0]).toMatchObject({ group: "Gemini Models", usedPercent: 81.5 });

    // 2. Isolated profile appears with its own card and live quota windows
    const agyProfile = report.quotas.find((q) => q.profileId === "prof_agy_work");
    expect(agyProfile).toMatchObject({ profileName: "Work Antigravity", plan: "Google AI Pro", source: "live_probe" });

    // 3. Grok Build native + Magpie Cursor/Grok quota merged into ONE card with Free plan + Weekly + On-demand windows
    const grokCards = report.quotas.filter((q) => q.executor === "grok");
    expect(grokCards).toHaveLength(1);
    expect(grokCards[0]).toMatchObject({ plan: "Free", gatewayLabel: "Magpie", source: "gateway_live" });
    expect(grokCards[0]?.windows).toHaveLength(2);

    // 4. Native healthy Claude stays active while lapsed Magpie Claude surfaces separately as expired
    const claudeCards = report.quotas.filter((q) => q.executor === "claude");
    expect(claudeCards).toHaveLength(2);
    expect(claudeCards.some((c) => c.status === "active" && c.gatewayLabel === null)).toBe(true);
    expect(claudeCards.some((c) => c.status === "expired" && c.gatewayLabel === "Magpie")).toBe(true);

    // 5. Both OpenCode accounts surfaced (not just activeAccount[0]!)
    const ocCards = report.quotas.filter((q) => q.executor === "opencode");
    expect(ocCards).toHaveLength(2);
    expect(ocCards.map((c) => c.authKind).sort()).toEqual(["api_key", "subscription_oauth"]);

    // 6. Both Devin Magpie accounts surfaced with distinct IDs
    const devinCards = report.quotas.filter((q) => q.executor === "devin");
    expect(devinCards).toHaveLength(2);
    expect(new Set(devinCards.map((d) => d.id)).size).toBe(2);
    expect(devinCards.find((d) => d.orgOrWorkspace === "Acme")?.status).toBe("rate_limited");
    expect(devinCards.find((d) => d.orgOrWorkspace === "Core")?.status).toBe("available");

    // 7. SecretVault OpenRouter included; mcp_secret skipped; Magpie vault skipped because expanded
    expect(report.quotas.some((q) => q.id === "vault:cred_or" && q.authKind === "api_key")).toBe(true);
    expect(report.quotas.some((q) => q.id === "vault:cred_mcp")).toBe(false);
    expect(report.quotas.some((q) => q.id === "vault:cred_magpie")).toBe(false);

    // 8. Pure-Ramulus default: getQuotas() never crawls external CLI JSONL logs on disk
    const staleCodex = report.quotas.find((q) => q.executor === "codex" && q.source === "native_log");
    expect(staleCodex).toBeUndefined();

    // 9. Caching: second passive call within 60s reuses live cache; refresh=true re-probes live!
    expect(await usage.getQuotas()).toEqual(report.quotas);
    await usage.getSummary("30d");
    expect(agyReadLimits).toHaveBeenCalledTimes(2);
    await usage.getSummary("30d", { refresh: true });
    expect(agyReadLimits).toHaveBeenCalledTimes(4);
    expect(agyReadLimits).toHaveBeenCalledWith(expect.anything(), undefined, expect.anything(), { background: false });
    expect(mockFetch.mock.calls.some((c) => String(c[0]).includes("refresh=1"))).toBe(true);

    // 10. Aborting one caller mid-flight MUST NOT poison the shared live quota cache for concurrent/next callers!
    nowMs += 120_000; // expire 60s cache
    const slowFetch = vi.fn(async (input: RequestInfo | URL) => {
      await new Promise((res) => setTimeout(res, 40));
      return mockFetch(input);
    });
    const usage2 = new UsageAnalyticsService({
      db,
      repo,
      executors,
      enableNativeScan: false,
      fetchFn: slowFetch as unknown as typeof fetch,
      now: () => nowMs,
    });
    const ctrl1 = new AbortController();
    const first = usage2.getSummary("30d", { signal: ctrl1.signal });
    setTimeout(() => ctrl1.abort(), 5);
    await expect(first).rejects.toThrow();
    const second = await usage2.getSummary("30d");
    expect(second.quotas.some((q) => q.executor === "devin" && q.source === "gateway_live")).toBe(true);

    db.close();
  });
});
