import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComposioToolkitItem, MarketMcpItem, MarketMcpPage, McpMarketView, Routes } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import type { CommandStore } from "../ports.ts";
import { COMPOSIO_POPULAR_TOOLKITS } from "./composio.ts";
import { FEATURED_MCP_SERVERS, McpMarketService, parseCustomMcpQueries } from "./mcp-market.ts";
import { CURATED_MCP_SERVERS } from "./mcp-market-catalog.ts";

function makeStubRepo(installedNames: string[] = []): CommandStore {
  return {
    library: () =>
      installedNames.map((name, idx) => ({
        id: `lib_${idx + 1}`,
        resource: {
          kind: "mcp" as const,
          name,
          server: { transport: "http" as const, url: `https://example.com/${name}`, bearerTokenEnv: null },
        },
      })),
  } as unknown as CommandStore;
}

function makeIsolatedHost(prefix: string) {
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
      hostName: "MCP Market Test Host",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: home },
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
  return { host, app, headers, cleanup };
}

describe("Curated MCP catalog & Composio catalog integrity", () => {
  it("validates every curated MCP server against MarketMcpItem with unique IDs, names, and valid Composio links", () => {
    expect(CURATED_MCP_SERVERS.length).toBeGreaterThanOrEqual(60);
    const ids = new Set<string>();
    const names = new Set<string>();
    const composioSlugs = new Set(COMPOSIO_POPULAR_TOOLKITS.map((t) => t.slug));
    const validCategories = new Set(["docs", "search", "database", "dev", "design", "productivity", "cloud"]);

    for (const item of FEATURED_MCP_SERVERS) {
      expect(ids.has(item.id), `duplicate id ${item.id}`).toBe(false);
      expect(names.has(item.name), `duplicate name ${item.name}`).toBe(false);
      ids.add(item.id);
      names.add(item.name);

      expect(validCategories.has(item.category ?? ""), `invalid category on ${item.id}: ${item.category}`).toBe(true);
      if (item.composioToolkit) {
        expect(
          composioSlugs.has(item.composioToolkit),
          `unknown composioToolkit "${item.composioToolkit}" on ${item.id}`,
        ).toBe(true);
      }
      const parsed = MarketMcpItem.safeParse({ ...item, installedEntryId: null });
      expect(parsed.success, `schema error on ${item.id}: ${parsed.success ? "" : parsed.error.message}`).toBe(true);
    }

    // Spot-check newly added high-demand servers across categories
    for (const expectedId of [
      "featured:playwright",
      "featured:chrome-devtools",
      "featured:shadcn",
      "featured:webflow",
      "featured:cloudflare",
      "featured:aws-docs",
      "featured:docker",
      "featured:kubernetes",
      "featured:terraform",
      "featured:datadog",
      "featured:grafana",
      "featured:netlify",
      "featured:render",
      "featured:railway",
      "featured:upstash",
      "featured:resend",
      "featured:mongodb",
      "featured:mysql",
      "featured:prisma",
      "featured:duckdb",
      "featured:pinecone",
      "featured:qdrant",
      "featured:snowflake",
      "featured:slack",
      "featured:obsidian",
      "featured:airtable",
      "featured:hubspot",
      "featured:intercom",
      "featured:paypal",
      "featured:square",
      "featured:shopify-dev",
      "featured:discord",
      "featured:jina",
      "featured:youtube-transcript",
      "featured:arxiv",
      "featured:semgrep",
      "featured:expo",
      "featured:lark-feishu",
      "featured:amap",
    ]) {
      expect(ids.has(expectedId), `missing curated server ${expectedId}`).toBe(true);
    }

    // Verify Composio cross-links on existing & new curated items
    const byId = new Map(CURATED_MCP_SERVERS.map((s) => [s.id, s]));
    expect(byId.get("featured:sentry")?.composioToolkit).toBe("sentry");
    expect(byId.get("featured:vercel")?.composioToolkit).toBe("vercel");
    expect(byId.get("featured:supabase")?.composioToolkit).toBe("supabase");
    expect(byId.get("featured:posthog")?.composioToolkit).toBe("posthog");
    expect(byId.get("featured:stripe")?.composioToolkit).toBe("stripe");
    expect(byId.get("featured:gitlab")?.composioToolkit).toBe("gitlab");
    expect(byId.get("featured:slack")?.composioToolkit).toBe("slack");
    expect(byId.get("featured:shopify-dev")?.composioToolkit).toBe("shopify");
  });

  it("expands COMPOSIO_POPULAR_TOOLKITS cleanly with unique slugs and valid schemas", () => {
    expect(COMPOSIO_POPULAR_TOOLKITS.length).toBeGreaterThanOrEqual(36);
    const slugs = new Set<string>();
    for (const app of COMPOSIO_POPULAR_TOOLKITS) {
      expect(slugs.has(app.slug), `duplicate toolkit slug ${app.slug}`).toBe(false);
      slugs.add(app.slug);
      const parsed = ComposioToolkitItem.safeParse({ ...app, status: "disconnected" });
      expect(parsed.success, `invalid toolkit ${app.slug}: ${parsed.success ? "" : parsed.error.message}`).toBe(true);
    }
    expect(McpMarketView.options).toEqual(["popular", "registry", "community", "remote", "local"]);
  });
});

describe("Supercharged Smart Paste (parseCustomMcpQueries)", () => {
  it("preserves Windows paths and recognizes launcher extensions when pasting commands", () => {
    const [cli] = parseCustomMcpQueries(
      '"C:\\Program Files\\Codex\\codex.exe" mcp add files -- "C:\\Program Files\\nodejs\\NPX.CMD" -y @org/files D:\\资料 "\\\\nas\\team share"',
    );
    expect(cli).toMatchObject({
      runtime: "npx",
      packageName: "@org/files",
      server: {
        command: "C:\\Program Files\\nodejs\\NPX.CMD",
        args: ["-y", "@org/files", "D:\\资料", "\\\\nas\\team share"],
      },
    });
    expect(parseCustomMcpQueries('npx.cmd files "C:\\" D:\\ --verbose')[0]?.server).toMatchObject({
      args: ["files", "C:\\", "D:\\", "--verbose"],
    });
    expect(parseCustomMcpQueries('uvx.exe files ".\\my folder"')[0]).toMatchObject({
      runtime: "uvx",
      server: { command: "uvx.exe", args: ["files", ".\\my folder"] },
    });
    expect(parseCustomMcpQueries('node ./some\\ file.js "a\\"b"')[0]?.server).toMatchObject({
      args: ["./some file.js", 'a"b'],
    });
  });

  it("parses multi-server mcpServers, mcp, and VS Code servers JSON snippets into ALL servers", () => {
    const claudeJson = JSON.stringify({
      mcpServers: {
        postgres: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-postgres"],
          env: { POSTGRES_URL: `$${"{DATABASE_URL}"}` },
        },
        notion: {
          url: "https://mcp.notion.com/mcp",
          headers: { Authorization: "Bearer tok_123" },
        },
      },
    });
    const claudeItems = parseCustomMcpQueries(claudeJson);
    expect(claudeItems).toHaveLength(2);
    expect(claudeItems[0]?.name).toBe("postgres");
    expect(claudeItems[0]?.server).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres"],
      env: [{ name: "POSTGRES_URL", variable: "DATABASE_URL" }],
    });
    expect(claudeItems[1]?.name).toBe("notion");
    expect(claudeItems[1]?.server).toEqual({
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      bearerTokenEnv: null,
      headers: [{ name: "Authorization", value: "Bearer tok_123" }],
    });

    const vscodeJson = JSON.stringify({
      servers: {
        playwright: { type: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
        webflow: { type: "sse", url: "https://mcp.webflow.com/sse" },
        linear: { type: "http", url: "https://mcp.linear.app/mcp" },
      },
    });
    const vscodeItems = parseCustomMcpQueries(vscodeJson);
    expect(vscodeItems.map((i) => i.name)).toEqual(["playwright", "webflow", "linear"]);
    expect(vscodeItems[1]?.server.transport).toBe("sse");
    expect(vscodeItems[2]?.server.transport).toBe("http");
  });

  it("parses claude mcp add and codex mcp add commands for remote HTTP/SSE and stdio with env & headers", () => {
    const httpItems = parseCustomMcpQueries(
      'claude mcp add --transport http --scope user -H "Authorization: Bearer tok_abc" -H "X-Workspace: acme" notion https://mcp.notion.com/mcp',
    );
    expect(httpItems).toHaveLength(1);
    expect(httpItems[0]?.name).toBe("notion");
    expect(httpItems[0]?.server).toEqual({
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      bearerTokenEnv: null,
      headers: [
        { name: "Authorization", value: "Bearer tok_abc" },
        { name: "X-Workspace", value: "acme" },
      ],
    });

    const sseItems = parseCustomMcpQueries("claude mcp add -t sse stream-api https://example.com/events");
    expect(sseItems).toHaveLength(1);
    expect(sseItems[0]?.server.transport).toBe("sse");

    const stdioItems = parseCustomMcpQueries(
      `claude mcp add --scope project --transport stdio -e API_KEY=secret -e REGION=$${"{MY_REGION}"} my-tool -- npx -y @acme/tool-mcp`,
    );
    expect(stdioItems).toHaveLength(1);
    expect(stdioItems[0]?.name).toBe("my-tool");
    expect(stdioItems[0]?.requiredEnv).toEqual(["API_KEY", "REGION"]);
    expect(stdioItems[0]?.packageName).toBe("@acme/tool-mcp");
    expect(stdioItems[0]?.server).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/tool-mcp"],
      env: [
        { name: "API_KEY", variable: "API_KEY" },
        { name: "REGION", variable: "MY_REGION" },
      ],
    });

    const codexItems = parseCustomMcpQueries(
      "codex mcp add --env BRAVE_API_KEY=bsa_123 brave -- npx -y @modelcontextprotocol/server-brave-search",
    );
    expect(codexItems).toHaveLength(1);
    expect(codexItems[0]?.name).toBe("brave");
    expect(codexItems[0]?.requiredEnv).toEqual(["BRAVE_API_KEY"]);

    const noDashItems = parseCustomMcpQueries("claude mcp add playwright npx -y @playwright/mcp@latest");
    expect(noDashItems).toHaveLength(1);
    expect(noDashItems[0]?.server).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      env: [],
    });
  });

  it("recognizes bare npm packages and GitHub owner/repo shorthands without false-positiving normal search terms", () => {
    const scoped = parseCustomMcpQueries("@playwright/mcp");
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.name).toBe("playwright");
    expect(scoped[0]?.packageName).toBe("@playwright/mcp");
    expect(scoped[0]?.server).toEqual({ transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp"], env: [] });

    const unscoped = parseCustomMcpQueries("chrome-devtools-mcp");
    expect(unscoped).toHaveLength(1);
    expect(unscoped[0]?.name).toBe("chrome-devtools");
    expect(unscoped[0]?.packageName).toBe("chrome-devtools-mcp");

    const gh = parseCustomMcpQueries("upstash/context7");
    expect(gh).toHaveLength(1);
    expect(gh[0]?.id).toBe("custom:github:upstash/context7");
    expect(gh[0]?.repository).toBe("https://github.com/upstash/context7");

    // Normal search queries must NOT be treated as custom paste
    expect(parseCustomMcpQueries("playwright")).toEqual([]);
    expect(parseCustomMcpQueries("mcp")).toEqual([]);
    expect(parseCustomMcpQueries("mcp-server")).toEqual([]);
    expect(parseCustomMcpQueries("postgres database")).toEqual([]);
  });
});

describe("McpMarketService live multi-source aggregation & enrichment", () => {
  it("checks Windows runtime availability on the Host's managed Path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "MCP path "));
    try {
      writeFileSync(join(dir, "uv.exe"), "");
      writeFileSync(
        join(dir, "uvx.cmd"),
        `@echo off\r\nREM ramulus-managed-runtime-shim\r\n"${join(dir, "uv.exe")}" tool run %*\r\n`,
      );
      writeFileSync(join(dir, "npx"), "#!/bin/sh\n");
      if (process.platform !== "win32")
        vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
      const market = new McpMarketService(makeStubRepo(), { getEnv: () => ({ Path: dir }) });
      expect(await market.detectRuntimes()).toEqual({ npx: false, uvx: true, docker: false });
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enriches bare npm package paste via npm registry and falls back to PyPI on 404 for unscoped Python packages", async () => {
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "https://registry.npmjs.org/@acme/super-mcp/latest") {
        return new Response(
          JSON.stringify({
            name: "@acme/super-mcp",
            version: "2.3.4",
            description: "Super MCP server for Acme workflows",
            homepage: "https://acme.dev/mcp",
            repository: { type: "git", url: "git+https://github.com/acme/super-mcp.git" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://registry.npmjs.org/mcp-server-weather/latest") {
        return new Response("not found", { status: 404 });
      }
      if (url === "https://pypi.org/pypi/mcp-server-weather/json") {
        return new Response(
          JSON.stringify({
            info: {
              name: "mcp-server-weather",
              version: "0.4.1",
              summary: "Weather forecast MCP server in Python",
              home_page: "https://example.org/weather-mcp",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const svc = new McpMarketService(makeStubRepo(), { fetchImpl: mockFetch });

    const npmPage = await svc.searchPage("@acme/super-mcp");
    expect(npmPage.items).toHaveLength(1);
    expect(npmPage.items[0]).toMatchObject({
      source: "npm",
      name: "super",
      packageName: "@acme/super-mcp",
      version: "2.3.4",
      description: "Super MCP server for Acme workflows",
      homepage: "https://acme.dev/mcp",
      repository: "https://github.com/acme/super-mcp",
    });

    const pyPage = await svc.searchPage("mcp-server-weather");
    expect(pyPage.items).toHaveLength(1);
    expect(pyPage.items[0]).toMatchObject({
      source: "pypi",
      name: "weather",
      packageName: "mcp-server-weather",
      version: "0.4.1",
      server: { transport: "stdio", command: "uvx", args: ["mcp-server-weather"], env: [] },
    });
  });

  it("enriches GitHub owner/repo shorthand from raw package.json / pyproject.toml and README env hints", async () => {
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "https://raw.githubusercontent.com/acme/cool-mcp/main/package.json") {
        return new Response(
          JSON.stringify({ name: "@acme/cool-mcp", version: "1.0.0", description: "Cool MCP from GitHub" }),
          { status: 200 },
        );
      }
      if (url === "https://raw.githubusercontent.com/acme/cool-mcp/main/README.md") {
        return new Response("Set ACME_API_KEY before starting the server.", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const svc = new McpMarketService(makeStubRepo(), { fetchImpl: mockFetch });
    const page = await svc.searchPage("acme/cool-mcp");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      name: "acme-cool",
      title: "@acme/cool-mcp",
      packageName: "@acme/cool-mcp",
      requiredEnv: ["ACME_API_KEY"],
      server: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@acme/cool-mcp"],
        env: [{ name: "ACME_API_KEY", variable: "ACME_API_KEY" }],
      },
    });
  });

  it("aggregates npm + GitHub + PyPI in community view and stays resilient under GitHub 403 rate limits", async () => {
    let githubRateLimited = false;
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://registry.npmjs.org/-/v1/search")) {
        return new Response(
          JSON.stringify({
            objects: [
              {
                package: {
                  name: "@community/vector-mcp",
                  version: "1.5.0",
                  description: "Vector search MCP server for agents",
                  keywords: ["mcp", "vector"],
                  links: {
                    homepage: "https://vector.example.dev",
                    repository: "https://github.com/community/vector-mcp",
                  },
                },
                downloads: { weekly: 4200 },
              },
              {
                package: {
                  name: "unrelated-date-helper",
                  version: "3.0.0",
                  description: "Formats dates nicely",
                  keywords: ["date"],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://api.github.com/search/repositories")) {
        if (githubRateLimited) {
          return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 });
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: "open-labs/mcp-server-graph",
                name: "mcp-server-graph",
                description: "Graph analytics MCP server in Python",
                html_url: "https://github.com/open-labs/mcp-server-graph",
                homepage: "https://graph.open-labs.dev",
                stargazers_count: 1450,
                language: "Python",
                topics: ["mcp-server", "graph"],
              },
              {
                full_name: "community/vector-mcp",
                name: "vector-mcp",
                description: "Duplicate of npm package that should dedup cleanly",
                html_url: "https://github.com/community/vector-mcp",
                stargazers_count: 300,
                language: "TypeScript",
                topics: ["mcp-server"],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://pypi.org/pypi/vector/json") {
        return new Response("not found", { status: 404 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const svc = new McpMarketService(makeStubRepo(["vector"]), { fetchImpl: mockFetch });
    const communityPage = await svc.searchPage("", undefined, { view: "community" });
    expect(MarketMcpPage.safeParse(communityPage).success).toBe(true);
    // Unrelated npm package filtered out; duplicate vector-mcp deduped
    expect(communityPage.items.map((i) => i.name).sort()).toEqual(["graph", "vector"]);
    const npmItem = communityPage.items.find((i) => i.source === "npm");
    const ghItem = communityPage.items.find((i) => i.source === "github");
    expect(npmItem).toMatchObject({
      packageName: "@community/vector-mcp",
      downloads: 4200,
      installedEntryId: "lib_1",
    });
    expect(ghItem).toMatchObject({
      stars: 1450,
      server: { transport: "stdio", command: "uvx", args: ["mcp-server-graph"], env: [] },
    });

    // Simulate GitHub 403 rate limit on fresh service instance -> npm results still succeed
    githubRateLimited = true;
    const rateLimitedSvc = new McpMarketService(makeStubRepo(), { fetchImpl: mockFetch });
    const resilientPage = await rateLimitedSvc.searchPage("vector", undefined, { view: "community" });
    expect(resilientPage.items.some((i) => i.source === "npm" && i.packageName === "@community/vector-mcp")).toBe(true);
    expect(resilientPage.items.some((i) => i.source === "github")).toBe(false);
  });

  it("merges Curated + Official Registry + live npm on popular search and deduplicates overlapping packages", async () => {
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://registry.modelcontextprotocol.io/")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "io.example/playwright-cloud",
                  title: "Playwright Cloud",
                  description: "Hosted Playwright browser farm over Streamable HTTP",
                  version: "1.0.0",
                  remotes: [{ type: "streamable-http", url: "https://playwright-cloud.example.dev/mcp" }],
                },
              },
            ],
            metadata: { nextCursor: null },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://registry.npmjs.org/-/v1/search")) {
        return new Response(
          JSON.stringify({
            objects: [
              {
                package: {
                  name: "@playwright/mcp",
                  version: "0.0.20",
                  description: "Duplicate of featured:playwright",
                  keywords: ["mcp", "playwright"],
                },
              },
              {
                package: {
                  name: "playwright-extra-mcp",
                  version: "0.2.0",
                  description: "Extra stealth Playwright MCP server",
                  keywords: ["mcp", "playwright"],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const svc = new McpMarketService(makeStubRepo(), { fetchImpl: mockFetch });
    const page = await svc.searchPage("playwright", undefined, { view: "popular" });
    const playwrightEntries = page.items.filter((i) => i.name === "playwright");
    // Curated featured:playwright wins and @playwright/mcp from npm is deduped
    expect(playwrightEntries).toHaveLength(1);
    expect(playwrightEntries[0]?.id).toBe("featured:playwright");
    // Registry and unique npm results are seamlessly merged
    expect(page.items.some((i) => i.source === "registry" && i.name === "playwright-cloud")).toBe(true);
    expect(page.items.some((i) => i.source === "npm" && i.packageName === "playwright-extra-mcp")).toBe(true);
  });

  it("filters remote and local views strictly by transport", async () => {
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://registry.modelcontextprotocol.io/")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "io.example/remote-only",
                  title: "Remote Only",
                  description: "Remote Streamable HTTP server",
                  remotes: [{ type: "streamable-http", url: "https://remote-only.example.dev/mcp" }],
                },
              },
              {
                server: {
                  name: "io.example/local-only",
                  title: "Local Only",
                  description: "Local stdio npm server",
                  packages: [{ registryType: "npm", identifier: "local-only-mcp" }],
                },
              },
            ],
            metadata: { nextCursor: "next-remote-page" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://registry.npmjs.org/-/v1/search")) {
        return new Response(JSON.stringify({ objects: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const svc = new McpMarketService(makeStubRepo(), { fetchImpl: mockFetch });
    const remotePage = await svc.searchPage("", undefined, { view: "remote" });
    expect(remotePage.items.every((i) => i.server.transport !== "stdio")).toBe(true);
    expect(remotePage.items.some((i) => i.name === "remote-only")).toBe(true);
    expect(remotePage.items.some((i) => i.name === "local-only")).toBe(false);
    expect(remotePage.nextCursor).toBe("next-remote-page");

    const localPage = await svc.searchPage("local", undefined, { view: "local" });
    expect(localPage.items.every((i) => i.server.transport === "stdio")).toBe(true);
    expect(localPage.items.some((i) => i.name === "local-only")).toBe(true);
    expect(localPage.items.some((i) => i.name === "remote-only")).toBe(false);
  });

  it("accepts view=community on Host HTTP routes", async () => {
    const { app, headers, cleanup } = makeIsolatedHost("ramulus-mcp-community-");
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.startsWith("https://registry.npmjs.org/-/v1/search")) {
          return new Response(
            JSON.stringify({
              objects: [
                {
                  package: {
                    name: "@demo/community-mcp",
                    version: "1.0.0",
                    description: "Community MCP demo package",
                    keywords: ["mcp"],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("https://api.github.com/search/repositories")) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const pageRes = await app.request(`${Routes.libraryMcpMarketPage}?view=community`, { headers });
      expect(pageRes.status).toBe(200);
      const page = MarketMcpPage.parse(await pageRes.json());
      expect(page.items.some((i) => i.source === "npm" && i.packageName === "@demo/community-mcp")).toBe(true);

      const listRes = await app.request(`${Routes.libraryMcpMarket}?view=community`, { headers });
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as Array<{ packageName?: string }>;
      expect(list.some((i) => i.packageName === "@demo/community-mcp")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      await cleanup();
    }
  });
});
