import { createHostStore } from "@ramulus/client";
import type { LibraryEntry } from "@ramulus/core";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { purgeSiteIcons } from "../../model/site-icon.ts";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { inferServiceBrand, normalizeServiceBrand, ServiceBrandIcon } from "../../ui/ServiceBrandIcon.tsx";
import {
  extractGitHubOwner,
  extractSiteDomain,
  extractSkillEmoji,
  inferLibrarySemanticIcon,
  LibraryItemIcon,
  libraryEntryIconProps,
} from "./LibraryItemIcon.tsx";

afterEach(() => {
  cleanup();
});

describe("ServiceBrandIcon brand inference & false-positive guards", () => {
  it("resolves curated brands across AI, infra/data, frontend/lang, and file-format signals", () => {
    expect(inferServiceBrand({ name: "ramulus-worktree" })).toBe("ramulus");
    expect(inferServiceBrand({ name: "claude-code-helper" })).toBe("anthropic");
    expect(inferServiceBrand({ name: "codex-cli-tips" })).toBe("openai");
    expect(inferServiceBrand({ name: "gemini-prompting" })).toBe("google");
    expect(inferServiceBrand({ name: "mcp-builder", repo: "anthropics/skills" })).toBe("mcp");
    expect(inferServiceBrand({ name: "pdf", repo: "anthropics/skills" })).toBe("pdf");
    expect(inferServiceBrand({ name: "docx", repo: "anthropics/skills" })).toBe("docx");
    expect(inferServiceBrand({ name: "xlsx", repo: "anthropics/skills" })).toBe("xlsx");
    expect(inferServiceBrand({ name: "pptx", repo: "anthropics/skills" })).toBe("pptx");
    expect(inferServiceBrand({ name: "markdown-linter" })).toBe("markdown");
    expect(inferServiceBrand({ name: "react-native-best-practices" })).toBe("react");
    expect(inferServiceBrand({ name: "nextjs-app-router", repo: "vercel/next.js" })).toBe("nextjs");
    expect(inferServiceBrand({ name: "vue-composables" })).toBe("vue");
    expect(inferServiceBrand({ name: "svelte-runes" })).toBe("svelte");
    expect(inferServiceBrand({ name: "tailwind-v4" })).toBe("tailwind");
    expect(inferServiceBrand({ name: "typescript-strict" })).toBe("typescript");
    expect(inferServiceBrand({ name: "python-packaging" })).toBe("python");
    expect(inferServiceBrand({ name: "rust-async" })).toBe("rust");
    expect(inferServiceBrand({ name: "swift-concurrency" })).toBe("swift");
    expect(inferServiceBrand({ name: "go-best-practices" })).toBe("go");
    expect(inferServiceBrand({ name: "golang-testing" })).toBe("go");
    expect(inferServiceBrand({ name: "expo-module" })).toBe("expo");
    expect(inferServiceBrand({ name: "aws-cdk" })).toBe("aws");
    expect(inferServiceBrand({ name: "docker-compose-helper" })).toBe("docker");
    expect(inferServiceBrand({ name: "k8s-debug" })).toBe("kubernetes");
    expect(inferServiceBrand({ name: "terraform-modules" })).toBe("terraform");
    expect(inferServiceBrand({ name: "mongodb-atlas" })).toBe("mongodb");
    expect(inferServiceBrand({ name: "mysql-tuning" })).toBe("mysql");
    expect(inferServiceBrand({ name: "prisma-schema" })).toBe("prisma");
    expect(inferServiceBrand({ name: "drizzle-orm" })).toBe("drizzle");
    expect(inferServiceBrand({ name: "snowflake-warehouse" })).toBe("snowflake");
    expect(inferServiceBrand({ name: "bigquery-analytics" })).toBe("bigquery");
    expect(inferServiceBrand({ name: "sql-query-helper" })).toBe("postgres");
    expect(inferServiceBrand({ name: "git-release-notes" })).toBe("git");
    expect(inferServiceBrand({ name: "npm-publish" })).toBe("npm");
    expect(inferServiceBrand({ name: "pypi-release" })).toBe("pypi");
    expect(inferServiceBrand({ name: "obsidian-vault" })).toBe("obsidian");
    expect(inferServiceBrand({ name: "x-api" })).toBe("twitter");

    // Endpoint & stdio arg resolution (ignoring generic runners like npx/uvx/docker)
    expect(
      inferServiceBrand({
        name: "my-db",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-postgres"],
      }),
    ).toBe("postgres");
    expect(
      inferServiceBrand({
        name: "my-docs",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
      }),
    ).toBe("context7");
    expect(
      inferServiceBrand({
        name: "my-gh",
        command: "docker",
        args: ["run", "-i", "ghcr.io/github/github-mcp-server"],
      }),
    ).toBe("github");
    expect(inferServiceBrand({ name: "issue-tracker", url: "https://mcp.linear.app/sse" })).toBe("linear");
    expect(normalizeServiceBrand("google-calendar")).toBe("google-calendar");
  });

  it("avoids short-slug and platform-host false positives", () => {
    // `go` must not match inside google/mongo/algolia/logo/go-to-line
    expect(inferServiceBrand({ name: "google-cloud" })).toBe("google");
    expect(inferServiceBrand({ name: "mongo-helper" })).toBe("mongodb");
    expect(inferServiceBrand({ name: "algolia-instant" })).toBe("algolia");
    expect(inferServiceBrand({ name: "logo-maker" })).toBeNull();
    expect(inferServiceBrand({ name: "go-to-line" })).toBeNull();

    // `vue`, `expo`, `exa`, `rust`, `aws`, `git`, `sql`, `x`, `linear`, `zoom` boundaries
    expect(inferServiceBrand({ name: "code-review" })).toBeNull();
    expect(inferServiceBrand({ name: "export-csv" })).toBeNull();
    expect(inferServiceBrand({ name: "example-workflow" })).toBeNull();
    expect(inferServiceBrand({ name: "trust-boundary" })).toBeNull();
    expect(inferServiceBrand({ name: "laws-of-ux" })).toBeNull();
    expect(inferServiceBrand({ name: "digital-garden" })).toBeNull();
    expect(inferServiceBrand({ name: "nosql-modeling" })).toBeNull();
    expect(inferServiceBrand({ name: "mx-records" })).toBeNull();
    expect(inferServiceBrand({ name: "linear-algebra" })).toBeNull();
    expect(inferServiceBrand({ name: "viewport-zoom-pan" })).toBeNull();

    // Arbitrary MCP server on custom domain must NOT be hijacked by `mcp` brand or `npx`/`python` runner
    expect(
      inferServiceBrand({
        name: "acme-internal-mcp",
        url: "https://mcp.acme.io/v1",
      }),
    ).toBeNull();
    expect(
      inferServiceBrand({
        name: "custom-tool",
        command: "npx",
        args: ["-y", "acme-tool"],
      }),
    ).toBeNull();

    // GitHub-hosted custom repo must NOT match `github` brand from URL host
    expect(
      inferServiceBrand({
        name: "custom-formatter",
        repo: "https://github.com/acme-corp/custom-formatter",
      }),
    ).toBeNull();
  });
});

describe("LibraryItemIcon extractors", () => {
  it("extracts valid GitHub owners and rejects non-GitHub or local paths", () => {
    expect(extractGitHubOwner("anthropics/skills")).toBe("anthropics");
    expect(extractGitHubOwner("anthropics/skills@main")).toBe("anthropics");
    expect(extractGitHubOwner("anthropics/skills/pdf")).toBe("anthropics");
    expect(extractGitHubOwner("https://github.com/vercel/next.js/tree/main/packages/next")).toBe("vercel");
    expect(extractGitHubOwner("https://raw.githubusercontent.com/modelcontextprotocol/servers/main/README.md")).toBe(
      "modelcontextprotocol",
    );
    expect(extractGitHubOwner("git@github.com:ramulus-ai/ramulus.git")).toBe("ramulus-ai");
    expect(extractGitHubOwner("github:supabase/mcp")).toBe("supabase");

    expect(extractGitHubOwner("frontend")).toBeNull();
    expect(extractGitHubOwner("https://gitlab.com/acme/repo")).toBeNull();
    expect(extractGitHubOwner("https://linear.app/team/eng")).toBeNull();
    expect(extractGitHubOwner("https://github.com/settings/tokens")).toBeNull();
    expect(extractGitHubOwner("/Users/dev/skills/my-skill")).toBeNull();
    expect(extractGitHubOwner("./local/skill")).toBeNull();
    expect(extractGitHubOwner("~/skills/custom")).toBeNull();
  });

  it("extracts public site domains while ignoring code hosts, localhost, and private/IP hosts", () => {
    expect(extractSiteDomain("https://linear.app")).toBe("linear.app");
    expect(extractSiteDomain("https://mcp.linear.app/sse")).toBe("linear.app");
    expect(extractSiteDomain("https://api.acme.io/v1/mcp")).toBe("acme.io");
    expect(extractSiteDomain("https://www.notion.so/docs")).toBe("notion.so");
    expect(extractSiteDomain("https://ui.shadcn.com/docs")).toBe("ui.shadcn.com");
    expect(extractSiteDomain("https://mcp.so")).toBe("mcp.so");
    expect(extractSiteDomain("https://app.co.uk/home")).toBe("app.co.uk");
    expect(extractSiteDomain("docs.stripe.com")).toBe("stripe.com");

    expect(extractSiteDomain("https://github.com/anthropics/skills")).toBeNull();
    expect(extractSiteDomain("https://raw.githubusercontent.com/a/b/main/c.png")).toBeNull();
    expect(extractSiteDomain("https://www.npmjs.com/package/foo")).toBeNull();
    expect(extractSiteDomain("https://pypi.org/project/bar")).toBeNull();
    expect(extractSiteDomain("https://skills.sh/anthropics/skills/pdf")).toBeNull();
    expect(extractSiteDomain("http://localhost:3000/mcp")).toBeNull();
    expect(extractSiteDomain("https://127.0.0.1/mcp")).toBeNull();
    expect(extractSiteDomain("https://[::1]/mcp")).toBeNull();
    expect(extractSiteDomain("https://printer.local/mcp")).toBeNull();
    expect(extractSiteDomain("worktree")).toBeNull();
  });

  it("extracts single-grapheme emoji from SKILL.md YAML frontmatter and rejects plain text/multi-emoji", () => {
    expect(extractSkillEmoji("---\nname: ship\nemoji: 🚀\n---\n# Body")).toBe("🚀");
    expect(extractSkillEmoji('---\nname: design\nicon: "🎨"\n---\n# Body')).toBe("🎨");
    expect(extractSkillEmoji("---\nname: dev\nmetadata:\n  emoji: '🧑‍💻'\n---\n# Body")).toBe("🧑‍💻");
    expect(extractSkillEmoji("---\nname: tools\nemoji: 🛠️ # wrench\n---\n# Body")).toBe("🛠️");

    expect(extractSkillEmoji("---\nname: plain\nicon: sparkles\n---\n# Body")).toBeNull();
    expect(extractSkillEmoji("---\nname: url\nicon: https://example.com/a.png\n---\n# Body")).toBeNull();
    expect(extractSkillEmoji("---\nname: num\nemoji: 1\n---\n# Body")).toBeNull();
    expect(extractSkillEmoji("---\nname: multi\nemoji: 🚀🎉\n---\n# Body")).toBeNull();
    expect(extractSkillEmoji("# No frontmatter here")).toBeNull();
  });

  it("extracts full icon signals from LibraryEntry records", () => {
    const skillEntry: LibraryEntry = {
      id: "lib-1",
      revision: 1,
      createdAt: 1000,
      origin: { kind: "github", repo: "anthropics/skills", ref: "main" },
      resource: {
        kind: "skill",
        name: "release-wizard",
        description: "Cut releases cleanly",
        text: "---\nname: release-wizard\nemoji: 🚀\n---\nRelease steps",
        domain: "worktree",
      },
      targets: [],
    };
    expect(libraryEntryIconProps(skillEntry)).toEqual({
      kind: "skill",
      name: "release-wizard",
      description: "Cut releases cleanly",
      repo: "anthropics/skills",
      domain: "worktree",
      emoji: "🚀",
    });

    const mcpEntry: LibraryEntry = {
      id: "lib-2",
      revision: 1,
      createdAt: 1000,
      origin: { kind: "market", registry: "official", packageId: "acme/mcp", url: "https://acme.io" },
      resource: {
        kind: "mcp",
        name: "acme-mcp",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "acme-mcp"],
          env: [],
          localOverride: { command: "bunx", args: ["acme-mcp@latest"] },
        },
      },
      targets: [],
    };
    expect(libraryEntryIconProps(mcpEntry)).toEqual({
      kind: "mcp",
      name: "acme-mcp",
      command: "bunx",
      args: ["acme-mcp@latest"],
      homepage: "https://acme.io",
    });
  });

  it("assigns semantic icons and OKLCH tones across domain categories", () => {
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "security-audit" })).toEqual({
      icon: "shield",
      tone: "rose",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "property-based-testing" })).toEqual({
      icon: "checks",
      tone: "jade",
    });
    expect(inferLibrarySemanticIcon({ kind: "mcp", name: "warehouse-schema-query" })).toEqual({
      icon: "server",
      tone: "indigo",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "frontend-design-system" })).toEqual({
      icon: "palette",
      tone: "violet",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "release-changelog" })).toEqual({
      icon: "branch",
      tone: "amber",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "web-scraper" })).toEqual({
      icon: "globe",
      tone: "sky",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "shell-ops" })).toEqual({
      icon: "term",
      tone: "jade",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "perf-benchmark" })).toEqual({
      icon: "bolt",
      tone: "amber",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "metrics-dashboard" })).toEqual({
      icon: "diagram",
      tone: "indigo",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "voice-transcriber" })).toEqual({
      icon: "volume",
      tone: "rose",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "spec-writer" })).toEqual({
      icon: "article",
      tone: "sky",
    });
    expect(inferLibrarySemanticIcon({ kind: "skill", name: "helper", domain: "worktree" })).toEqual({
      icon: "branch",
      tone: "jade",
    });
  });
});

describe("LibraryItemIcon & ServiceBrandIcon rendering cascade", () => {
  it("renders emoji, curated brand SVG, Ramulus BrandMark, and semantic fallback tiles", () => {
    const { container, rerender } = render(<LibraryItemIcon kind="skill" name="pdf" emoji="🚀" />);
    expect(container.querySelector(".lib-item-icon")?.getAttribute("data-source")).toBe("emoji");
    expect(container.querySelector(".lib-item-icon-emoji")?.textContent).toBe("🚀");

    rerender(<LibraryItemIcon kind="skill" name="ramulus-worktree" />);
    expect(container.querySelector(".lib-item-icon")?.getAttribute("data-source")).toBe("brand");
    expect(container.querySelector(".lib-item-icon")?.getAttribute("data-brand")).toBe("ramulus");
    expect(container.querySelector("svg.brand-mark")).not.toBeNull();

    rerender(<LibraryItemIcon kind="skill" name="pdf" repo="anthropics/skills" />);
    expect(container.querySelector(".lib-item-icon")?.getAttribute("data-brand")).toBe("pdf");

    rerender(<LibraryItemIcon kind="skill" name="security-audit" />);
    const sem = container.querySelector(".lib-item-icon.is-semantic.tone-rose");
    expect(sem).not.toBeNull();
    expect(sem?.querySelector('svg[data-ic="shield"]')).not.toBeNull();
  });

  it("loads Host-proxied site icons via useSiteIcon (including SVG) and falls back to GitHub avatar when unavailable", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const svgBlob = new Blob(
      ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>'],
      { type: "image/svg+xml" },
    );
    const fetchSiteIcon = vi.fn(async (params: { url?: string | null; domain?: string | null }) => {
      if (params.domain === "acme.io" || params.url === "https://acme.io/logo.svg") return svgBlob;
      return null;
    });
    client.fetchSiteIcon = fetchSiteIcon;

    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const api = { host: store } as ShellApi;
    store.start();
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Site icon resolves SVG cleanly via useSiteIcon
      const { container, rerender } = render(
        <ShellContext.Provider value={api}>
          <LibraryItemIcon kind="mcp" name="acme-custom" url="https://mcp.acme.io/sse" />
        </ShellContext.Provider>,
      );

      await waitFor(() => {
        const img = container.querySelector<HTMLImageElement>('.lib-item-icon[data-source="site"] img');
        expect(img).not.toBeNull();
        expect(img?.src.startsWith("data:image/svg+xml")).toBe(true);
      });
      expect(fetchSiteIcon).toHaveBeenCalledWith(expect.objectContaining({ domain: "acme.io" }));

      // ServiceBrandIcon also uses useSiteIcon when connected to a Host with fetchSiteIcon
      rerender(
        <ShellContext.Provider value={api}>
          <ServiceBrandIcon name="acme-service" iconUrl="https://acme.io/logo.svg" />
        </ShellContext.Provider>,
      );
      await waitFor(() => {
        const img = container.querySelector<HTMLImageElement>(".svc-brand-tile img.svc-brand-img");
        expect(img).not.toBeNull();
        expect(img?.src.startsWith("data:image/svg+xml")).toBe(true);
      });

      // When no brand and no site domain, falls back to Host-proxied GitHub org avatar
      rerender(
        <ShellContext.Provider value={api}>
          <LibraryItemIcon kind="skill" name="custom-toolkit" repo="ramulus/skills" />
        </ShellContext.Provider>,
      );
      await waitFor(() => {
        const img = container.querySelector<HTMLImageElement>(
          '.lib-item-icon[data-source="github"] img.lib-item-icon-gh',
        );
        expect(img).not.toBeNull();
        expect(img?.src.startsWith("data:image/")).toBe(true);
      });

      purgeSiteIcons(store, "*");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("falls back to direct HTTPS iconUrl in ServiceBrandIcon and LibraryItemIcon when Host lacks fetchSiteIcon", () => {
    const { container: c1 } = render(<ServiceBrandIcon name="acme-widget" iconUrl="https://cdn.acme.io/widget.png" />);
    expect(c1.querySelector<HTMLImageElement>("img.svc-brand-img")?.getAttribute("src")).toBe(
      "https://cdn.acme.io/widget.png",
    );

    const { container: c2 } = render(
      <LibraryItemIcon kind="mcp" name="acme-widget" iconUrl="https://cdn.acme.io/widget.png" />,
    );
    expect(c2.querySelector<HTMLImageElement>('.lib-item-icon[data-source="site"] img')?.getAttribute("src")).toBe(
      "https://cdn.acme.io/widget.png",
    );
  });

  it("does not hijack community MCP icons via packaging tags, github: arg prefix, or partial-word phrase matches", () => {
    // Packaging channel tags ("npm", "github") must NOT override real site/GitHub icons
    expect(
      inferServiceBrand({
        name: "browserstack",
        title: "@browserstack/mcp-server",
        command: "npx",
        args: ["-y", "@browserstack/mcp-server"],
        tags: ["npm", "stdio"],
        homepage: "https://github.com/browserstack/mcp-server#readme",
      }),
    ).toBeNull();

    // `github:owner/repo` arg prefix must NOT falsely match the GitHub brand
    expect(
      inferServiceBrand({
        name: "apify",
        title: "apify/apify-mcp-server",
        command: "npx",
        args: ["-y", "github:apify/apify-mcp-server"],
        tags: ["github", "stdio"],
        homepage: "https://apify.com",
      }),
    ).toBeNull();

    // Partial-word phrase boundary: "library-matrix-mcp" must NOT match "x mcp" (twitter)
    expect(
      inferServiceBrand({
        name: "library-matrix-mcp",
        command: "/usr/bin/env",
      }),
    ).toBeNull();

    // Genuine X/Twitter MCP still matches on whole-token phrase
    expect(inferServiceBrand({ name: "x-mcp" })).toBe("twitter");
  });
});
