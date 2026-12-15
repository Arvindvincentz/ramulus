import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createHostClient } from "@ramulus/client";
import { AccountVaultRoutes, type AgentAdapter, type ProfileProbeResult } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { ProfileDiscoveryService } from "./agents/profile-discovery.ts";
import { ProfileImportService } from "./agents/profile-import.ts";
import { PROFILE_OAUTH_VAULT_NAMESPACE } from "./agents/profiles.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeAdapterWithProbe(
  id: "codex" | "claude" | "agy",
  probeFn: (env: NodeJS.ProcessEnv, extraArgs?: string[]) => Promise<ProfileProbeResult>,
): AgentAdapter {
  const base = createControlledAdapter(id);
  return {
    ...base,
    auth: {
      probeProfile: (env, extraArgs) => probeFn(env, extraArgs),
    },
  };
}

async function startMultiAccountFixture(
  opts: {
    home?: string;
    probes?: Partial<
      Record<"codex" | "claude" | "agy", (env: NodeJS.ProcessEnv, extraArgs?: string[]) => Promise<ProfileProbeResult>>
    >;
  } = {},
) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "ramulus-multi-acct-"));
  if (!opts.home) cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    PATH: "",
    HOME: home,
    RAMULUS_VAULT_FILE_ONLY: "1",
  };
  const makeDefaultProbe =
    (exec: "codex" | "claude" | "agy") =>
    async (pEnv: NodeJS.ProcessEnv): Promise<ProfileProbeResult> => ({
      state: "authenticated",
      account: {
        id: `${exec}-verified`,
        provider: exec === "codex" ? "openai" : exec === "claude" ? "anthropic" : "google",
        source: "isolated_profile",
        authKind: "subscription_oauth",
        status: "active",
        email: pEnv.CLAUDE_CODE_OAUTH_TOKEN ? "setup@example.com" : `${exec}@example.com`,
        displayName: `${exec} verified`,
        orgOrWorkspace: null,
        plan: "Pro",
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      },
    });

  const adapters = (["codex", "claude", "agy"] as const).map((id) =>
    makeAdapterWithProbe(id, opts.probes?.[id] ?? makeDefaultProbe(id)),
  );

  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Multi-Account Fixture",
    },
    {
      adapters,
      probeOnStart: false,
      env,
    },
  );
  cleanup.push(() => host.close());
  await host.executors.refresh();

  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  cleanup.push(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const origin = `http://127.0.0.1:${addr.port}`;
  const client = createHostClient({ baseUrl: origin, token: host.token });
  return { home, host, origin, client, env };
}

describe("PR 1: Multi-account auto-discovery & safe RT/credential import", () => {
  it("discovers allowlisted Codex, Claude, CodexBar, cswap, and agy accounts without leaking secrets or escaping $HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-discover-"));
    const outside = mkdtempSync(join(tmpdir(), "ramulus-outside-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    cleanup.push(() => rmSync(outside, { recursive: true, force: true }));

    const secretCodexRt = "rt_super_secret_codex_refresh_token_123456";
    const secretClaudeRt = "claude_super_secret_refresh_token_abcdef";
    const secretAgyRt = "1//0g_super_secret_google_refresh_token_999";
    const secretCodexbarRt = "rt_super_secret_codexbar_token_777888";

    // 1. ~/.codex-work
    mkdirSync(join(home, ".codex-work"), { recursive: true });
    const idToken = makeFakeJwt({
      email: "work@openai.test",
      name: "Work User",
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "acct_work_1" },
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    writeFileSync(
      join(home, ".codex-work", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: idToken,
          access_token: "at_work_short",
          refresh_token: secretCodexRt,
          account_id: "acct_work_1",
        },
        last_refresh: new Date().toISOString(),
      }),
    );

    // 2. ~/.codex-profiles/personal
    mkdirSync(join(home, ".codex-profiles", "personal"), { recursive: true });
    writeFileSync(
      join(home, ".codex-profiles", "personal", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { refresh_token: "rt_personal_refresh_token_12345678" },
      }),
    );

    // 3. ~/.claude-team
    mkdirSync(join(home, ".claude-team"), { recursive: true });
    writeFileSync(
      join(home, ".claude-team", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "at_claude_team",
          refreshToken: secretClaudeRt,
          expiresAt: Date.now() + 3600_000,
          subscriptionType: "claude_max",
        },
      }),
    );
    writeFileSync(
      join(home, ".claude-team", ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          emailAddress: "team@anthropic.test",
          organizationName: "Team Org",
          subscriptionType: "claude_max",
        },
      }),
    );

    // 4. ~/.codexbar/config.json
    mkdirSync(join(home, ".codexbar"), { recursive: true });
    writeFileSync(
      join(home, ".codexbar", "config.json"),
      JSON.stringify({
        accounts: [
          {
            provider: "codex",
            label: "CodexBar Backup",
            auth: {
              tokens: {
                refresh_token: secretCodexbarRt,
                id_token: makeFakeJwt({ email: "backup@codexbar.test" }),
              },
            },
          },
        ],
      }),
    );

    // 5. ~/.cswap/alt.json
    mkdirSync(join(home, ".cswap"), { recursive: true });
    writeFileSync(
      join(home, ".cswap", "alt.json"),
      JSON.stringify({
        claudeAiOauth: {
          refreshToken: "claude_cswap_refresh_token_12345678",
          expiresAt: Date.now() + 7200_000,
          subscriptionType: "claude_pro",
        },
        oauthAccount: { emailAddress: "alt@cswap.test" },
      }),
    );

    // 6. ~/.gemini/antigravity-cli/antigravity-oauth-token
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({
        refresh_token: secretAgyRt,
        email: "dev@google.test",
        expiry_date: Date.now() + 3600_000,
      }),
    );

    // 7. Symlink escaping $HOME MUST be ignored
    writeFileSync(
      join(outside, "auth.json"),
      JSON.stringify({ tokens: { refresh_token: "rt_escaped_outside_home_999999" } }),
    );
    symlinkSync(outside, join(home, ".codex-escape"));

    // 8. Oversized file (> 1 MiB) MUST be ignored
    mkdirSync(join(home, ".codex-huge"), { recursive: true });
    writeFileSync(join(home, ".codex-huge", "auth.json"), " ".repeat(1_100_000));

    const { client } = await startMultiAccountFixture({ home });
    const discovered = await client.profiles!.discover();
    const serialized = JSON.stringify(discovered);

    // Security invariant: zero raw tokens in discovery payload!
    expect(serialized).not.toContain(secretCodexRt);
    expect(serialized).not.toContain(secretClaudeRt);
    expect(serialized).not.toContain(secretAgyRt);
    expect(serialized).not.toContain(secretCodexbarRt);
    expect(serialized).not.toContain("rt_escaped_outside_home");

    expect(
      discovered.candidates.some(
        (c) =>
          c.executor === "codex" &&
          c.pathHint === "~/.codex-work" &&
          c.recommendedMode === "external" &&
          c.email === "work@openai.test" &&
          c.plan === "Plus",
      ),
    ).toBe(true);
    expect(
      discovered.candidates.some(
        (c) =>
          c.executor === "codex" && c.pathHint === "~/.codex-profiles/personal" && c.recommendedMode === "external",
      ),
    ).toBe(true);
    expect(
      discovered.candidates.some(
        (c) =>
          c.executor === "claude" &&
          c.pathHint === "~/.claude-team" &&
          c.email === "team@anthropic.test" &&
          c.plan === "Max",
      ),
    ).toBe(true);
    expect(
      discovered.candidates.some(
        (c) =>
          c.sourceKind === "codexbar_export" &&
          c.recommendedMode === "managed" &&
          c.warnings.includes("single_use_rt_shared"),
      ),
    ).toBe(true);
    expect(discovered.candidates.some((c) => c.sourceKind === "cswap_export" && c.email === "alt@cswap.test")).toBe(
      true,
    );
    expect(
      discovered.candidates.some(
        (c) => c.executor === "agy" && c.sourceKind === "agy_current_file" && c.email === "dev@google.test",
      ),
    ).toBe(true);
    expect(discovered.candidates.some((c) => c.pathHint.includes("escape") || c.pathHint.includes("huge"))).toBe(false);

    // Adopt ~/.codex-work in external mode (zero copy; delete must NOT touch disk)
    const workCand = discovered.candidates.find((c) => c.pathHint === "~/.codex-work")!;
    const adopted = await client.profiles!.import({
      kind: "discovered",
      candidateId: workCand.id,
      mode: "external",
      forceOverwrite: false,
      allowKeychainRead: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(adopted.profile.mode).toBe("external");
    expect(adopted.profile.origin).toBe("discovered");
    expect(adopted.probe.state).toBe("authenticated");

    // Re-running discovery now marks ~/.codex-work as alreadyManagedProfileId
    const discoveredAgain = await client.profiles!.discover();
    expect(discoveredAgain.candidates.find((c) => c.pathHint === "~/.codex-work")?.alreadyManagedProfileId).toBe(
      adopted.profile.id,
    );

    // Removing the external profile never deletes files on disk
    await client.profiles!.remove(adopted.profile.id);
    expect(existsSync(join(home, ".codex-work", "auth.json"))).toBe(true);
  });

  it("encrypts Claude sk-ant-oat… setup-token in Host SecretVault, injects CLAUDE_CODE_OAUTH_TOKEN via AuthResolver, and rejects AT-only OAuth", async () => {
    let seenProbeToken: string | undefined;
    const { host, client } = await startMultiAccountFixture({
      probes: {
        claude: async (pEnv) => {
          seenProbeToken = pEnv.CLAUDE_CODE_OAUTH_TOKEN;
          return {
            state: seenProbeToken ? "authenticated" : "unauthenticated",
            account: seenProbeToken
              ? {
                  id: "claude-setup",
                  provider: "anthropic",
                  source: "isolated_profile",
                  authKind: "subscription_oauth",
                  status: "active",
                  email: "setup-user@anthropic.test",
                  displayName: "Setup User",
                  orgOrWorkspace: null,
                  plan: "Max",
                  endpoint: null,
                  expiresAt: null,
                  rateLimits: null,
                  isActive: true,
                }
              : null,
          };
        },
      },
    });

    // 1. Reject pure short-lived AT without refreshToken
    const badPreview = await client.profiles!.previewImport({
      kind: "payload",
      executor: "claude",
      format: "auto",
      rawPayload: JSON.stringify({
        claudeAiOauth: { accessToken: "at_only_short_lived", expiresAt: Date.now() + 3600_000 },
      }),
    });
    expect(badPreview.ok).toBe(false);
    expect(badPreview.errorCode).toBe("missing_refresh_token");

    await expect(
      client.profiles!.import({
        kind: "payload",
        executor: "claude",
        format: "auto",
        rawPayload: JSON.stringify({ claudeAiOauth: { accessToken: "at_only_short_lived" } }),
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 422, code: "missing_refresh_token" });

    // 2. Accept bare sk-ant-oat... setup-token into encrypted SecretVault
    const setupToken = "sk-ant-oat01-secretSetupTokenValue1234567890abcd";
    const preview = await client.profiles!.previewImport({
      kind: "payload",
      executor: "claude",
      format: "auto",
      rawPayload: setupToken,
    });
    expect(preview.ok).toBe(true);
    expect(preview.isSetupToken).toBe(true);
    expect(preview.detectedFormat).toBe("claude_setup_token");
    expect(JSON.stringify(preview)).not.toContain(setupToken);

    const imported = await client.profiles!.import({
      kind: "payload",
      executor: "claude",
      format: "auto",
      rawPayload: setupToken,
      name: "Claude Setup Pro",
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(imported.profile.vaultSecretBacked).toBe(true);
    expect(imported.profile.envOverrides).toEqual({});
    expect(seenProbeToken).toBe(setupToken);

    // Verify ZERO plaintext token in SQLite snapshot or returned profile
    const snapJson = JSON.stringify(host.snapshot());
    expect(snapJson).not.toContain(setupToken);
    expect(host.vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, imported.profile.id)).toBe(setupToken);

    // Verify AuthResolver injects CLAUDE_CODE_OAUTH_TOKEN
    const resolved = host.authResolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "claude",
        authBindingOverride: { kind: "isolated_profile", profileId: imported.profile.id },
      },
      null,
    );
    expect(resolved.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(setupToken);

    // Deleting profile wipes encrypted Vault secret
    await client.profiles!.remove(imported.profile.id);
    expect(host.vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, imported.profile.id)).toBeNull();
  });

  it("enforces anti-rollback on older expiresAt, rolls back atomically on failed verification, and retains unverified on timeout", async () => {
    let probeMode: "ok" | "unauthenticated" | "timeout" = "ok";
    const { host, client } = await startMultiAccountFixture({
      probes: {
        codex: async () => {
          if (probeMode === "unauthenticated") return { state: "unauthenticated", account: null };
          if (probeMode === "timeout") throw new Error("ETIMEDOUT network unreachable");
          return {
            state: "authenticated",
            account: {
              id: "codex-acct",
              provider: "openai",
              source: "isolated_profile",
              authKind: "subscription_oauth",
              status: "active",
              email: "user@openai.test",
              displayName: "Codex User",
              orgOrWorkspace: null,
              plan: "Plus",
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
          };
        },
      },
    });

    const newerTs = Date.now() + 7200_000;
    const olderTs = Date.now() + 1800_000;
    const makeCodexJson = (ts: number, rt: string) =>
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: makeFakeJwt({ email: "user@openai.test", exp: Math.floor(ts / 1000) }),
          refresh_token: rt,
        },
        last_refresh: new Date(ts).toISOString(),
      });

    // Import newer credential first
    const created = await client.profiles!.import({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(newerTs, "rt_newer_token_1234567890"),
      name: "Codex Main",
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(created.updatedExisting).toBe(false);

    // Preview older credential targeting same profile -> warns older_than_existing
    const olderPreview = await client.profiles!.previewImport({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(olderTs, "rt_older_token_1234567890"),
      targetProfileId: created.profile.id,
    });
    expect(olderPreview.isOlderThanExisting).toBe(true);
    expect(olderPreview.warnings).toContain("older_than_existing");

    // Import older credential without forceOverwrite -> 409 older_credential
    await expect(
      client.profiles!.import({
        kind: "payload",
        executor: "codex",
        format: "codex_auth_json",
        rawPayload: makeCodexJson(olderTs, "rt_older_token_1234567890"),
        targetProfileId: created.profile.id,
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "older_credential" });

    // Import older credential WITH forceOverwrite: true -> succeeds
    const overwritten = await client.profiles!.import({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(olderTs, "rt_older_forced_1234567890"),
      targetProfileId: created.profile.id,
      forceOverwrite: true,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(overwritten.updatedExisting).toBe(true);
    expect(readFileSync(join(created.profile.directory, "auth.json"), "utf8")).toContain("rt_older_forced_1234567890");

    // Definite 401/unauthenticated -> atomic rollback (no profile left in DB, no dir on disk)
    probeMode = "unauthenticated";
    const beforeCount = host.profiles.list("codex").length;
    await expect(
      client.profiles!.import({
        kind: "payload",
        executor: "codex",
        format: "codex_auth_json",
        rawPayload: makeCodexJson(newerTs, "rt_revoked_token_1234567890"),
        name: "Codex Revoked",
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 422, code: "credential_invalid" });
    expect(host.profiles.list("codex").length).toBe(beforeCount);

    // Network timeout -> retains profile with verify_deferred warning
    probeMode = "timeout";
    const deferred = await client.profiles!.import({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(newerTs, "rt_timeout_token_1234567890"),
      name: "Codex Offline",
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(deferred.warnings).toContain("verify_deferred");
    expect(deferred.probe.state).toBe("unknown");
    expect(host.profiles.get(deferred.profile.id)).not.toBeNull();
  });

  it("requires explicit consent for macOS Keychain-only agy login and blocks Ramulus-Agent tokens on all discovery/import routes", async () => {
    const { host, origin, client } = await startMultiAccountFixture();

    // Unit test Keychain-only agy candidate gating
    const discovery = new ProfileDiscoveryService({
      repo: host.repo,
      baseEnv: { HOME: host.repo.workspaces()[0]?.path ?? tmpdir() },
      probeAgyKeychainPresence: async () => true,
    });
    const importer = new ProfileImportService({
      repo: host.repo,
      profiles: host.profiles,
      vault: host.vault,
      discovery,
      readAgyKeychainSecret: async () =>
        JSON.stringify({ refresh_token: "1//0g_keychain_secret_1234567890", email: "kc@google.test" }),
    });

    const scan = await discovery.discover();
    const kcCand = scan.candidates.find((c) => c.sourceKind === "agy_current_keychain");
    expect(kcCand).toBeDefined();
    expect(kcCand?.warnings).toContain("keychain_requires_consent");

    // Without allowKeychainRead -> rejected 400
    await expect(
      importer.import({
        kind: "discovered",
        candidateId: kcCand!.id,
        allowKeychainRead: false,
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 400, code: "keychain_consent_required" });

    // With allowKeychainRead: true -> succeeds
    const importedKc = await importer.import({
      kind: "discovered",
      candidateId: kcCand!.id,
      allowKeychainRead: true,
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(importedKc.profile.executor).toBe("agy");
    expect(importedKc.probe.state).toBe("authenticated");

    // Security redline: Ramulus-Agent token MUST receive 403 on all discovery/import endpoints
    const ws = host.repo.workspaces()[0]!;
    const receipt = await client.command("agent.create", {
      workspaceId: ws.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "full",
      parentId: null,
      text: "hello",
      mentions: [],
    });
    expect(receipt.status).toBe("accepted");
    const agentId = receipt.result?.agentId;
    expect(agentId).toBeTruthy();
    const agentToken = host.agentAccess.issueSessionToken(agentId!)!;
    expect(agentToken).toBeTruthy();
    for (const path of [
      AccountVaultRoutes.profileDiscover,
      AccountVaultRoutes.profileImportPreview,
      AccountVaultRoutes.profileImport,
    ]) {
      const res = await fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Ramulus-Agent ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status).toBe(403);
    }
  });
});
