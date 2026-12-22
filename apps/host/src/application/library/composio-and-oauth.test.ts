import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Routes } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { COMPOSIO_POPULAR_TOOLKITS, ComposioService } from "./composio.ts";
import { McpMarketService } from "./mcp-market.ts";
import { CURATED_MCP_SERVERS } from "./mcp-market-catalog.ts";
import {
  buildAuthServerMetadataCandidates,
  extractIdentityFromTokenResponse,
  McpOAuthService,
  parseWwwAuthenticateHeader,
} from "./mcp-oauth.ts";

function makeIsolatedHost(prefix: string, env?: NodeJS.ProcessEnv) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Composio Test Host",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: home, ...(env ? { env } : {}) },
  );
  const app = createApp(host);
  const headers = {
    authorization: `Bearer ${host.token}`,
    "content-type": "application/json",
  };
  const cleanup = async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, host, app, headers, cleanup };
}

describe("MCP OAuth 2.1 RFC 9728 / RFC 8414 / OIDC helpers", () => {
  it("reports discovery failures without disclosing URLs, response bodies or raw network errors", async () => {
    const { host, cleanup } = makeIsolatedHost("ramulus-oauth-errors-");
    try {
      const oauth = new McpOAuthService(host.repo, host.vault, undefined, undefined, undefined, async (url) => {
        if (String(url).endsWith("/openid-configuration")) return new Response("private details", { status: 503 });
        throw new TypeError("private proxy URL", { cause: { code: "ECONNRESET" } });
      });
      await expect(oauth.discoverMetadata("https://connect.composio.dev/mcp?secret=private")).rejects.toThrow(
        /^Unable to discover OAuth metadata for https:\/\/connect\.composio\.dev \(ECONNRESET, HTTP 503\)$/,
      );
    } finally {
      await cleanup();
    }
  });

  it("uses the Host proxy for Composio discovery and never replays registration after a tunnel breaks", async () => {
    const destinations: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (req, socket) => {
      destinations.push(req.url ?? "");
      // Refuse discovery tunnels before dispatch, then drop the registration tunnel after CONNECT.
      if (req.url === "login.composio.dev:443") {
        socket.once("data", () => socket.destroy());
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
      } else {
        socket.resume();
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const addr = proxy.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP proxy");
    const directRequests: string[] = [];
    const direct = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname.endsWith(".composio.dev")) directRequests.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      if (url.pathname.includes("oauth-protected-resource")) {
        return Response.json({ resource: request.url, authorization_servers: [url.origin] });
      }
      return Response.json({
        authorization_endpoint: "https://connect.composio.dev/oauth/authorize",
        token_endpoint: "https://login.composio.dev/oauth2/token",
        registration_endpoint: "https://login.composio.dev/oauth2/register",
      });
    });
    const { host, cleanup } = makeIsolatedHost("ramulus-composio-proxy-", {
      HTTPS_PROXY: `http://127.0.0.1:${addr.port}`,
      NO_PROXY: "backend.composio.dev",
    });
    try {
      await expect(host.composio.connectOAuth({ targets: [], companionTarget: "none" })).rejects.toThrow();
      expect(destinations).toEqual([
        "connect.composio.dev:443",
        "connect.composio.dev:443",
        "connect.composio.dev:443",
        "login.composio.dev:443",
      ]);
      expect(directRequests).toEqual([
        "GET /mcp",
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
      ]);
      await host.mcpOAuth.discoverMetadata("https://other.example.org/mcp");
      await host.mcpOAuth.discoverMetadata("https://backend.composio.dev/mcp");
      expect(destinations).toHaveLength(4);
    } finally {
      direct.mockRestore();
      await cleanup();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("parses WWW-Authenticate resource_metadata and scope attributes", () => {
    const parsed = parseWwwAuthenticateHeader(
      'Bearer realm="composio", resource_metadata="https://connect.composio.dev/.well-known/oauth-protected-resource", scope="openid email"',
    );
    expect(parsed.resourceMetadata).toBe("https://connect.composio.dev/.well-known/oauth-protected-resource");
    expect(parsed.scope).toBe("openid email");
    expect(parseWwwAuthenticateHeader(null)).toEqual({});
  });

  it("prioritizes RFC 8414 path insertion before suffixing for issuer paths like GitHub /login/oauth", () => {
    const candidates = buildAuthServerMetadataCandidates("https://github.com/login/oauth");
    expect(candidates[0]).toBe("https://github.com/.well-known/oauth-authorization-server/login/oauth");
    expect(candidates).toContain("https://github.com/.well-known/openid-configuration/login/oauth");
    expect(candidates).toContain("https://github.com/login/oauth/.well-known/oauth-authorization-server");
  });

  it("extracts email and display name from OIDC id_token JWT payload", () => {
    const payload = Buffer.from(JSON.stringify({ email: "alex@ramulus.dev", name: "Alex Chen" })).toString("base64url");
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`;
    expect(extractIdentityFromTokenResponse({ id_token: fakeJwt })).toEqual({
      email: "alex@ramulus.dev",
      name: "Alex Chen",
    });
    expect(extractIdentityFromTokenResponse({})).toEqual({ email: null, name: null });
  });
});

describe("Curated MCP Market & paginated searchPage", () => {
  it("includes featured:composio, removes dead mcp.googleapis.com URLs, and fixes Asana v2 endpoint", () => {
    const composio = CURATED_MCP_SERVERS.find((x) => x.id === "featured:composio");
    expect(composio).toBeDefined();
    expect(composio?.server.transport).toBe("http");
    if (composio?.server.transport === "http") {
      expect(composio.server.oauth?.mode).toBe("auto");
    }

    const deadGoogle = CURATED_MCP_SERVERS.filter(
      (x) => x.server.transport !== "stdio" && x.server.url.includes("mcp.googleapis.com"),
    );
    expect(deadGoogle).toEqual([]);

    const asana = CURATED_MCP_SERVERS.find((x) => x.id === "featured:asana");
    expect(asana?.server.transport === "http" && asana.server.url).toBe("https://mcp.asana.com/v2/mcp");

    const github = CURATED_MCP_SERVERS.find((x) => x.id === "featured:github");
    expect(github?.composioToolkit).toBe("github");
    expect(github?.envSpecs?.[0]?.docsUrl).toContain("github.com");
  });

  it("returns MarketMcpPage over HTTP route with runtimes metadata", async () => {
    const { app, headers, cleanup } = makeIsolatedHost("ramulus-mcp-page-");
    try {
      const res = await app.request(`${Routes.libraryMcpMarketPage}?view=popular`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: Array<{ id: string }>; nextCursor: string | null };
      expect(body.items.some((i) => i.id === "featured:composio")).toBe(true);
      expect(body.nextCursor).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("preserves nextCursor pagination from Official MCP Registry in McpMarketService.searchPage", async () => {
    const { host, cleanup } = makeIsolatedHost("ramulus-mcp-cursor-");
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "io.example/demo-remote",
                  title: "Demo Remote",
                  description: "Example remote MCP server from registry",
                  version: "1.2.0",
                  remotes: [{ type: "streamable-http", url: "https://mcp.example.dev/mcp" }],
                },
              },
            ],
            metadata: { nextCursor: "cursor-page-2" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch;

      const market = new McpMarketService(host.repo);
      const page = await market.searchPage("", undefined, { view: "registry" });
      expect(page.nextCursor).toBe("cursor-page-2");
      expect(page.items.some((i) => i.name === "demo-remote")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      await cleanup();
    }
  });
});

describe("ComposioService lifecycle, SecretVault encryption, Connect Links, and Companion binding", () => {
  it("supports API key validation, Vault storage without plaintext, app Connect Link, refresh, Companion binding, and disconnect", async () => {
    const { host, app, headers, cleanup } = makeIsolatedHost("ramulus-composio-");
    try {
      const primaryCompanionId = host.snapshot().primaryCompanionId!;
      const connectedApps = new Set<string>(["gmail"]);

      const mockFetch = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const key = (init?.headers as Record<string, string> | undefined)?.["x-api-key"];
        if (key === "bad_key") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        if (url.endsWith("/api/v3.1/tool_router/session") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              session_id: "sess_test_1",
              mcp: { url: "https://connect.composio.dev/tool-router/sess_test_1/mcp" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/v3.1/tool_router/session/sess_test_1/link")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { toolkit?: string };
          return new Response(
            JSON.stringify({
              redirect_url: `https://connect.composio.dev/link/lk_${payload.toolkit ?? "app"}`,
              status: "INITIATED",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/v3/connected_accounts")) {
          const parsedUrl = new URL(url);
          const filterSlug = parsedUrl.searchParams.get("toolkit_slugs")?.toLowerCase();
          const slugs = [...connectedApps].filter((s) => !filterSlug || s === filterSlug);
          const items = slugs.map((slug) => ({
            id: `ca_${slug}`,
            status: "ACTIVE",
            toolkit: { slug },
          }));
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const svc = new ComposioService({
        repo: host.repo,
        vault: host.vault,
        mcpOAuth: host.mcpOAuth,
        mcpHealth: host.mcpHealth,
        hostId: host.hostId,
        defaultTargets: () => [{ workspaceId: null, executor: "claude", mode: "enable" }],
        bindToCompanion: (entryId, companionId, target) =>
          host.companion.registry.bindLibraryEntry(entryId, companionId, target),
        fetchImpl: mockFetch,
      });

      // 1. Initially disconnected with all popular toolkits
      const initial = await svc.status();
      expect(initial.connected).toBe(false);
      expect(initial.toolkits.length).toBe(COMPOSIO_POPULAR_TOOLKITS.length);

      // 2. Rejects invalid API key cleanly
      await expect(svc.connectApiKey({ apiKey: "bad_key" })).rejects.toThrow(/Invalid Composio API key/i);

      // 3. Connects with valid API key -> stored in SecretVault (never plaintext in LibraryEntry),
      //    auto-applies default Workbench targets AND binds to Companion cleanly
      const connected = await svc.connectApiKey({
        apiKey: "ak_live_super_secret_12345",
        companionId: primaryCompanionId,
        companionTarget: "companion_scoped",
      });
      expect(connected.connected).toBe(true);
      expect(connected.mode).toBe("api_key");
      expect(connected.connectedCount).toBe(1);
      expect(connected.toolkits.find((t) => t.slug === "gmail")?.status).toBe("connected");

      const entry = svc.findEntry()!;
      expect(entry).toBeTruthy();
      expect(JSON.stringify(entry)).not.toContain("ak_live_super_secret_12345");
      expect(entry.targets.some((t) => t.executor === "claude" && t.mode === "enable")).toBe(true);
      expect(entry.resource.kind === "mcp" && entry.resource.server.transport === "http").toBe(true);
      if (entry.resource.kind === "mcp" && entry.resource.server.transport === "http") {
        expect(entry.resource.server.headers?.[0]?.credentialId).toBeTruthy();
      }
      expect(
        host.companion
          .getCompanion(primaryCompanionId)!
          .libraryBindings.some((b) => b.entryId === entry.id && b.mode === "enable"),
      ).toBe(true);

      // 4. Connect Slack -> generates Connect Link URL
      const slackRes = await svc.connectApp("slack");
      expect(slackRes.status).toBe("pending");
      expect(slackRes.redirectUrl).toBe("https://connect.composio.dev/link/lk_slack");

      // 5. Simulate user completing Slack OAuth -> refreshApps reflects active status
      connectedApps.add("slack");
      const refreshed = await svc.refreshApps(["slack"]);
      expect(refreshed.connectedCount).toBe(2);
      expect(refreshed.toolkits.find((t) => t.slug === "slack")?.status).toBe("connected");

      // 5b. Restart resilience: a fresh ComposioService hydrated from the same SecretVault remembers connected apps!
      const restartedSvc = new ComposioService({
        repo: host.repo,
        vault: host.vault,
        mcpOAuth: host.mcpOAuth,
        mcpHealth: host.mcpHealth,
        hostId: host.hostId,
        fetchImpl: mockFetch,
      });
      const afterRestart = await restartedSvc.status();
      expect(afterRestart.connected).toBe(true);
      expect(afterRestart.connectedCount).toBe(2);
      expect(afterRestart.toolkits.find((t) => t.slug === "gmail")?.status).toBe("connected");
      expect(afterRestart.toolkits.find((t) => t.slug === "slack")?.status).toBe("connected");

      // 6. Verify HTTP status route returns current state
      const httpRes = await app.request(Routes.libraryComposioStatus, { headers });
      expect(httpRes.status).toBe(200);
      const httpStatus = (await httpRes.json()) as { connected: boolean; mode: string | null };
      expect(httpStatus.connected).toBe(true);
      expect(httpStatus.mode).toBe("api_key");

      // 7. Disconnect clears session and persisted toolkit cache
      const disconnected = await svc.disconnect();
      expect(disconnected.connected).toBe(false);
      expect(disconnected.connectedCount).toBe(0);
      const afterDisconnectRestart = await new ComposioService({
        repo: host.repo,
        vault: host.vault,
        mcpOAuth: host.mcpOAuth,
        mcpHealth: host.mcpHealth,
        hostId: host.hostId,
        fetchImpl: mockFetch,
      }).status();
      expect(afterDisconnectRestart.connectedCount).toBe(0);

      // 8. Connecting from Library (no companionTarget specified) auto-binds host_shared so all Companions get Composio immediately
      await svc.connectApiKey({ apiKey: "ak_live_super_secret_12345" });
      await svc.connectApiKey({
        apiKey: "ak_live_super_secret_12345",
        targets: [{ executor: "codex", workspaceId: null }],
        replaceGlobalTargets: true,
      });
      expect(
        svc
          .findEntry()
          ?.targets.filter((t) => t.workspaceId === null)
          .map((t) => t.executor),
      ).toEqual(["codex"]);
      await svc.connectApiKey({ apiKey: "ak_live_super_secret_12345", targets: [], replaceGlobalTargets: true });
      expect(svc.findEntry()?.targets.filter((t) => t.workspaceId === null)).toEqual([]);
      const defaults = host.snapshot().companionDefaults;
      expect(defaults?.libraryBindings.some((b) => b.entryId === entry.id && b.mode === "enable")).toBe(true);
    } finally {
      await cleanup();
    }
  });
});
