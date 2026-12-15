import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createWorkspaceMetadataCache, readWorkspaceDetails } from "./directory.ts";
import { detectSafeImageMime, GitHubAvatarService } from "./github-avatar.ts";
import { parseMacScutilProxyOutput, resolveOutboundProxyForHost, shouldBypassProxy } from "./proxy-fetch.ts";

// Valid minimal 1x1 PNG bytes
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

// Distinct valid minimal PNG payload for verifying avatar change propagation
const SAMPLE_PNG_V2 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73,
]);

const cleanupDirs: string[] = [];
const cleanupHosts: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupHosts.length) {
    await cleanupHosts.pop()?.();
  }
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitHubAvatarService & workspace GitHub detection", () => {
  it("validates image magic bytes and rejects non-raster content", () => {
    expect(detectSafeImageMime(SAMPLE_PNG)).toBe("image/png");
    expect(detectSafeImageMime(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(detectSafeImageMime(new TextEncoder().encode("<html>404</html>"))).toBeNull();
  });

  it("follows allowlisted GitHub redirects, caches on disk, blocks SSRF redirects, and supports refresh", async () => {
    const dataDir = makeTempDir("ramulus-gh-av-");
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls += 1;
      if (url === "https://github.com/vercel.png?size=160") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://avatars.githubusercontent.com/u/14985020?s=160&v=4" },
        });
      }
      if (url === "https://avatars.githubusercontent.com/u/14985020?s=160&v=4") {
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === "https://github.com/evil-redirect.png?size=160") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/secret.png" },
        });
      }
      if (url === "https://github.com/svg-spoof.png?size=160") {
        return new Response("<svg></svg>", { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response("Not Found", { status: 404 });
    };

    const svc = new GitHubAvatarService({ dataDir, fetch: mockFetch });

    // First fetch hits GitHub + avatars CDN (2 calls), second hits disk cache (0 calls).
    const first = await svc.get("vercel");
    expect(first).not.toBeNull();
    expect(first?.mime).toBe("image/png");
    expect(calls).toBe(2);

    const second = await svc.get("vercel");
    expect(second?.etag).toBe(first?.etag);
    expect(calls).toBe(2);

    // Refresh bypasses disk cache.
    const refreshed = await svc.get("vercel", { refresh: true });
    expect(refreshed?.mime).toBe("image/png");
    expect(calls).toBe(4);

    // SSRF redirect to non-GitHub host is blocked.
    expect(await svc.get("evil-redirect")).toBeNull();
    // Spoofed SVG/HTML payload is rejected.
    expect(await svc.get("svg-spoof")).toBeNull();
    // Invalid owner rejected without network call.
    const callsBeforeInvalid = calls;
    expect(await svc.get("../etc/passwd")).toBeNull();
    expect(calls).toBe(callsBeforeInvalid);
  });

  it("revalidates stale disk avatars via upstream If-None-Match (304), swaps on 200, and keeps stale disk fallback offline", async () => {
    const dataDir = makeTempDir("ramulus-gh-swr-");
    let clock = 1_700_000_000_000;
    let upstreamMode: "v1" | "v2" | "offline" = "v1";
    const cdnSeenIfNoneMatch: Array<string | null> = [];
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      fetchCalls += 1;
      if (url === "https://github.com/ramulus-ai.png?size=160") {
        if (upstreamMode === "offline") return new Response("Unavailable", { status: 503 });
        return new Response(null, {
          status: 302,
          headers: { location: "https://avatars.githubusercontent.com/u/367538150?s=160&v=4" },
        });
      }
      if (url === "https://avatars.githubusercontent.com/u/367538150?s=160&v=4") {
        const hdrs = new Headers(init?.headers);
        const inm = hdrs.get("if-none-match");
        cdnSeenIfNoneMatch.push(inm);
        if (upstreamMode === "offline") return new Response("Unavailable", { status: 503 });
        const currentEtag = upstreamMode === "v1" ? '"up-v1"' : '"up-v2"';
        if (inm === currentEtag) {
          return new Response(null, { status: 304, headers: { etag: currentEtag } });
        }
        return new Response(upstreamMode === "v1" ? SAMPLE_PNG : SAMPLE_PNG_V2, {
          status: 200,
          headers: { "content-type": "image/png", etag: currentEtag },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const svc = new GitHubAvatarService({ dataDir, fetch: mockFetch, now: () => clock });

    // Initial fetch populates disk + upstream ETag.
    const first = await svc.get("ramulus-ai");
    expect(first).not.toBeNull();
    expect(fetchCalls).toBe(2);
    expect(cdnSeenIfNoneMatch).toEqual([null]);

    // Within 15-minute fresh window -> zero upstream requests.
    clock += 10 * 60_000;
    const warm = await svc.get("ramulus-ai");
    expect(warm?.etag).toBe(first?.etag);
    expect(fetchCalls).toBe(2);

    // Past 15-minute fresh window -> sends If-None-Match to CDN and handles 304 without changing ETag.
    clock += 6 * 60_000;
    const revalidated = await svc.get("ramulus-ai");
    expect(revalidated?.etag).toBe(first?.etag);
    expect(revalidated?.fetchedAt).toBe(clock);
    expect(cdnSeenIfNoneMatch).toEqual([null, '"up-v1"']);
    expect(fetchCalls).toBe(4);

    // Next read within 15 minutes of the 304 refresh hits disk directly.
    clock += 5 * 60_000;
    expect((await svc.get("ramulus-ai"))?.etag).toBe(first?.etag);
    expect(fetchCalls).toBe(4);

    // Upstream avatar changes to v2 -> past 15m window, Host downloads v2 and updates content ETag.
    upstreamMode = "v2";
    clock += 12 * 60_000;
    const updated = await svc.get("ramulus-ai");
    expect(updated).not.toBeNull();
    expect(updated?.etag).not.toBe(first?.etag);
    expect(updated?.bytes).toEqual(SAMPLE_PNG_V2);
    expect(cdnSeenIfNoneMatch).toEqual([null, '"up-v1"', '"up-v1"']);

    // Offline upstream -> keeps stale disk v2 and applies negative backoff instead of hammering upstream.
    upstreamMode = "offline";
    clock += 16 * 60_000;
    const callsBeforeOffline = fetchCalls;
    const offlineFallback = await svc.get("ramulus-ai");
    expect(offlineFallback?.etag).toBe(updated?.etag);
    expect(fetchCalls).toBe(callsBeforeOffline + 1);

    clock += 2 * 60_000;
    const backedOff = await svc.get("ramulus-ai");
    expect(backedOff?.etag).toBe(updated?.etag);
    expect(fetchCalls).toBe(callsBeforeOffline + 1);
  });

  it("extracts git.github from .git/config and refreshes metadata cache when remotes change", () => {
    const repoDir = makeTempDir("ramulus-git-gh-");
    const dotGit = join(repoDir, ".git");
    mkdirSync(dotGit, { recursive: true });
    writeFileSync(join(dotGit, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dotGit, "config"), '[remote "origin"]\n\turl = git@github.com:ramulus-ai/ramulus.git\n');

    const details = readWorkspaceDetails(repoDir);
    expect(details.git?.github).toEqual({ owner: "ramulus-ai", repo: "ramulus", host: "github.com" });

    // Linked worktree inherits shared gitCommonDir/config automatically.
    const wtDir = makeTempDir("ramulus-git-wt-");
    const wtMeta = join(dotGit, "worktrees", "feat-avatar");
    mkdirSync(wtMeta, { recursive: true });
    writeFileSync(join(wtMeta, "HEAD"), "ref: refs/heads/feat/avatar\n");
    writeFileSync(join(wtMeta, "commondir"), "../..\n");
    writeFileSync(join(wtDir, ".git"), `gitdir: ${wtMeta}\n`);

    const wtDetails = readWorkspaceDetails(wtDir);
    expect(wtDetails.worktree).toBe(true);
    expect(wtDetails.git?.github).toEqual({ owner: "ramulus-ai", repo: "ramulus", host: "github.com" });

    // Metadata cache invalidates automatically when .git/config changes.
    let now = 1_000;
    const cache = createWorkspaceMetadataCache(60_000, () => now);
    expect(cache.read(repoDir).git?.github?.owner).toBe("ramulus-ai");
    writeFileSync(join(dotGit, "config"), '[remote "origin"]\n\turl = https://github.com/vercel/next.js.git\n');
    now += 100;
    expect(cache.read(repoDir).git?.github).toEqual({ owner: "vercel", repo: "next.js", host: "github.com" });
  });

  it("persists project/workspace avatars via commands and serves /api/avatars/github/:owner", async () => {
    const root = makeTempDir("ramulus-host-av-");
    const dataDir = join(root, "data");
    const personalDir = join(root, "personal");
    const wsDir = join(root, "repo");
    mkdirSync(join(wsDir, ".git"), { recursive: true });
    writeFileSync(join(wsDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(wsDir, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/vercel/ai.git\n');

    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: root,
        dataDir,
        personalDir,
        hostName: "test-host",
        webDist: null,
      },
      {
        adapters: [],
        probeOnStart: false,
        githubAvatarFetch: async (input) => {
          const url = String(input);
          if (url === "https://github.com/vercel.png?size=160") {
            return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
          }
          return new Response("Not Found", { status: 404 });
        },
      },
    );
    cleanupHosts.push(() => host.close());
    const app = createApp(host);
    const authHeader = { authorization: `Bearer ${host.token}` };

    const cmd = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/commands", {
        method: "POST",
        headers: { ...authHeader, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.json() as Promise<{ status: string; result: Record<string, string> | null }>;
    };

    const createdProj = await cmd({
      type: "project.create",
      commandId: "cmd-av-p1",
      name: "Vercel AI",
      avatar: { kind: "icon", icon: "sparkles", tone: "jade" },
    });
    expect(createdProj.status).toBe("accepted");
    const projectId = createdProj.result?.projectId ?? "";
    expect(projectId).toBeTruthy();
    expect(host.repo.project(projectId)?.avatar).toEqual({ kind: "icon", icon: "sparkles", tone: "jade" });

    const createdWs = await cmd({
      type: "workspace.add",
      commandId: "cmd-av-w1",
      projectId,
      path: wsDir,
      name: "AI SDK",
    });
    expect(createdWs.status).toBe("accepted");
    const workspaceId = createdWs.result?.workspaceId ?? "";
    expect(workspaceId).toBeTruthy();
    expect(host.repo.workspace(workspaceId)?.git?.github).toEqual({ owner: "vercel", repo: "ai", host: "github.com" });

    const setProjAv = await cmd({
      type: "project.setAvatar",
      commandId: "cmd-av-p2",
      projectId,
      avatar: { kind: "monogram", text: "VA", tone: "iris" },
    });
    expect(setProjAv.status).toBe("accepted");
    expect(host.repo.project(projectId)?.avatar).toEqual({ kind: "monogram", text: "VA", tone: "iris" });

    const setWsAv = await cmd({
      type: "workspace.setAvatar",
      commandId: "cmd-av-w2",
      workspaceId,
      avatar: { kind: "emoji", emoji: "🚀", tone: "amber" },
    });
    expect(setWsAv.status).toBe("accepted");
    expect(host.repo.workspace(workspaceId)?.avatar).toEqual({ kind: "emoji", emoji: "🚀", tone: "amber" });

    // HTTP GitHub avatar route returns 200 with ETag + no-cache, 304 on match, and 404 on unknown owner.
    const avRes = await app.request("/api/avatars/github/vercel", { headers: authHeader });
    expect(avRes.status).toBe(200);
    expect(avRes.headers.get("content-type")).toBe("image/png");
    expect(avRes.headers.get("cache-control")).toBe("private, no-cache");
    const etag = avRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const avNotMod = await app.request("/api/avatars/github/vercel", {
      headers: { ...authHeader, "if-none-match": etag ?? "" },
    });
    expect(avNotMod.status).toBe(304);
    expect(avNotMod.headers.get("cache-control")).toBe("private, no-cache");

    const avMiss = await app.request("/api/avatars/github/does-not-exist-xyz", { headers: authHeader });
    expect(avMiss.status).toBe(404);
  });

  it("retries transient upstream errors, falls back to api.github.com, decouples single-flight caller aborts, and uses short 15s backoff", async () => {
    const dataDir = makeTempDir("ramulus-gh-resilience-");
    let clock = 1_700_000_000_000;
    let flakyAttempts = 0;
    let edgeDownAttempts = 0;
    let transientCalls = 0;
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((resolve) => {
      releaseShared = resolve;
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://github.com/flaky.png?size=160") {
        flakyAttempts += 1;
        if (flakyAttempts === 1) throw new Error("ECONNRESET");
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === "https://github.com/edge-down.png?size=160") {
        edgeDownAttempts += 1;
        return new Response("Bad Gateway", { status: 502 });
      }
      if (url === "https://api.github.com/users/edge-down") {
        return Response.json({ avatar_url: "https://avatars.githubusercontent.com/u/999?v=4" });
      }
      if (url === "https://avatars.githubusercontent.com/u/999?v=4&s=160") {
        return new Response(SAMPLE_PNG_V2, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === "https://github.com/gravatar-user.png?size=160") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://secure.gravatar.com/avatar/abc123?s=160" },
        });
      }
      if (url === "https://secure.gravatar.com/avatar/abc123?s=160") {
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === "https://github.com/shared-owner.png?size=160") {
        await sharedGate;
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === "https://github.com/transient-down.png?size=160") {
        transientCalls += 1;
        if (transientCalls <= 2) return new Response("Unavailable", { status: 503 });
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === "https://api.github.com/users/transient-down") {
        return new Response("Unavailable", { status: 503 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const svc = new GitHubAvatarService({ dataDir, fetch: mockFetch, now: () => clock, retryDelayMs: 0 });

    // 1. Transient ECONNRESET recovers automatically on retry.
    const flaky = await svc.resolve("flaky");
    expect(flaky.kind).toBe("ok");
    expect(flakyAttempts).toBe(2);

    // 2. When github.com web edge fails transiently, falls back to api.github.com/users/<owner>.
    const viaApi = await svc.resolve("edge-down");
    expect(viaApi.kind).toBe("ok");
    if (viaApi.kind === "ok") expect(viaApi.avatar.bytes).toEqual(SAMPLE_PNG_V2);
    expect(edgeDownAttempts).toBe(2);

    // 3. Legitimate Gravatar redirect hop from github.com succeeds.
    const grav = await svc.resolve("gravatar-user");
    expect(grav.kind).toBe("ok");

    // 4. Caller A aborting does NOT cancel the shared single-flight fetch for Caller B!
    const acA = new AbortController();
    const pA = svc.resolve("shared-owner", { signal: acA.signal });
    const pB = svc.resolve("shared-owner");
    acA.abort();
    const resA = await pA;
    expect(resA.kind).toBe("transient_error");
    releaseShared();
    const resB = await pB;
    expect(resB.kind).toBe("ok");

    // 5. Cold transient failure classifies as transient_error (503) with only 15s backoff, recovering after 16s.
    const down = await svc.resolve("transient-down");
    expect(down.kind).toBe("transient_error");
    clock += 5_000;
    const stillBackedOff = await svc.resolve("transient-down");
    expect(stillBackedOff.kind).toBe("transient_error");
    expect(transientCalls).toBe(2);
    clock += 12_000;
    const recovered = await svc.resolve("transient-down");
    expect(recovered.kind).toBe("ok");
    expect(transientCalls).toBe(3);
  });

  it("parses macOS scutil --proxy output, env proxy, and NO_PROXY bypass rules accurately", async () => {
    const scutilSample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : *.local
    2 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
`;
    expect(parseMacScutilProxyOutput(scutilSample)).toEqual({
      proxyUrl: "http://127.0.0.1:7897",
      noProxy: ["127.0.0.1", "*.local", "localhost"],
    });

    expect(shouldBypassProxy("foo.local", ["*.local", "localhost"])).toBe(true);
    expect(shouldBypassProxy("github.com", ["*.local", "localhost"])).toBe(false);
    expect(shouldBypassProxy("avatars.githubusercontent.com", [".githubusercontent.com"])).toBe(true);

    expect(
      await resolveOutboundProxyForHost("github.com", {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1",
      }),
    ).toBe("http://127.0.0.1:7890/");
    expect(
      await resolveOutboundProxyForHost("github.com", {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "github.com",
      }),
    ).toBeNull();
  });
});
