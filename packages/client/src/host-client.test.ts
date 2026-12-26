import {
  type InviteRequest,
  type Receipt,
  VOICE_CATALOG_ACCEPT,
  VOICE_KOKORO_ACCEPT,
  VOICE_VOCABULARY_ACCEPT,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandOutcomeUnknownError, createHostClient, HostRequestError } from "./host-client.ts";
import { createHostStore } from "./store.ts";

const receipt: Receipt = { commandId: "c-original", status: "accepted", result: null, error: null, at: 1 };
const input = { name: "Example" };
const clientFor = (fetch: typeof globalThis.fetch) => createHostClient({ baseUrl: "http://host", fetch });

afterEach(() => vi.unstubAllGlobals());

it("reuses the displayed native frame only for the same target and never retries input", async () => {
  const digest = "a".repeat(64);
  const frame = () =>
    new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png", etag: `"${digest}"` } });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(frame())
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(frame())
    .mockRejectedValueOnce(new Error("lost"));
  const devices = clientFor(fetch).nativeDevices!;
  const first = await devices.screen("a");
  expect(await devices.screen("a", undefined, first)).toBe(first);
  expect(await devices.screen("b", undefined, first)).not.toBe(first);
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ kind: "screen", id: "a", previous: digest });
  expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ kind: "screen", id: "b" });
  await expect(
    devices.perform({
      instance: crypto.randomUUID(),
      commandId: `c-${crypto.randomUUID()}`,
      action: { kind: "key", id: "a", key: "home" },
    }),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("negotiates the high-rate Studio timeline on project and camera responses", async () => {
  const capabilities = {
    fps120: true,
    recording: true,
    camera: true,
    microphone: false,
    systemAudio: false,
    region: false,
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ projects: [], capabilities }));
  const client = clientFor(fetch);
  expect((await client.studio("ws", { action: "list" })).capabilities.fps120).toBe(true);
  await client.studioCamera("ws", "p", "take", new Blob(["video"]), 10);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [path] of fetch.mock.calls) {
    const url = new URL(String(path));
    expect(url.searchParams.get("cursorEffects")).toBe("1");
    expect(url.searchParams.get("fps120")).toBe("1");
  }
});

it("requests only the first playback part before a seek and pins the file version and consent", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ size: 300_000_000, duration: 123, partSeconds: 3.2, etag: "v/1", hasAudio: true }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([7]), {
        headers: { "content-type": "application/octet-stream", "content-length": "1" },
      }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([8]), {
        headers: { "content-type": "application/octet-stream", "content-length": "2" },
      }),
    );
  const signal = new AbortController().signal;
  const playback = await clientFor(fetch).openFilePlayback!("ws", "video & 1.mov", {
    signal,
    largeOnly: true,
    allowLarge: true,
  });
  expect(new Uint8Array(await playback!.readPart(0, signal))).toEqual(new Uint8Array([7]));
  expect(fetch).toHaveBeenCalledTimes(2);
  await expect(playback!.readPart(25, signal)).rejects.toMatchObject({ code: "invalid_preview" });
  await expect(playback!.readPart(55, signal)).rejects.toThrow(RangeError);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(String(fetch.mock.calls[2]?.[0])).toContain("path=video%20%26%201.mov&allowLarge=1&part=25&etag=v%2F1");
});

it("downloads archived media by its owner, using the original ranges on Relay", async () => {
  const assetKey = `${"a".repeat(64)}.webm`;
  const headers = { "content-type": "video/webm", "content-length": "3", etag: "asset-v1" };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { headers }))
    .mockResolvedValueOnce(
      new Response(new Uint8Array([5, 6, 7]), { status: 206, headers: { ...headers, "content-range": "bytes 0-2/3" } }),
    );
  const relay = createHostClient({ baseUrl: "http://host", fetch, getRouteKind: () => "relay" });
  const opts = { agentId: "fork-2" };
  expect(await relay.createGenuiAssetDownloadTicket!("gen-1", assetKey, "Movie.webm", opts)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  const original = await relay.openGenuiAssetDownload!("gen-1", assetKey, opts);
  expect(new Uint8Array(await new Response(original.body).arrayBuffer())).toEqual(new Uint8Array([5, 6, 7]));
  expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual(
    Array(2).fill(`http://host/api/genui/gen-1/assets/${assetKey}?agentId=fork-2`),
  );
  expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("range")).toBe("bytes=0-2");
});

it("opens segmented playback for an archived GenUI video asset", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ size: 300_000_000, duration: 123, partSeconds: 3.2, etag: "asset-v1", hasAudio: false }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([7, 8]), {
        headers: { "content-type": "application/octet-stream", "content-length": "2" },
      }),
    );
  const signal = new AbortController().signal;
  const playback = await clientFor(fetch).openGenuiAssetPlayback!("gen-1", `${"a".repeat(64)}.mp4`, {
    signal,
    largeOnly: false,
    allowLarge: true,
    companionId: "comp-1",
  });
  expect(new Uint8Array(await playback!.readPart(0, signal))).toEqual(new Uint8Array([7, 8]));
  expect(String(fetch.mock.calls[0]?.[0])).toContain("playback=1");
  expect(String(fetch.mock.calls[0]?.[0])).toContain("companionId=comp-1");
  expect(String(fetch.mock.calls[1]?.[0])).toContain("part=0&etag=asset-v1");
});

it.each([204, 404, 405, 403, 413])("only falls back for unavailable playback (%i)", async (status) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status }));
  const result = clientFor(fetch).openFilePlayback!("ws", "video.mov", {
    signal: new AbortController().signal,
    largeOnly: true,
    allowLarge: false,
  });
  if (status === 403 || status === 413) await expect(result).rejects.toMatchObject({ status });
  else expect(await result).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([401, 403])("honors an early same-origin %i without repeating the anonymous request", async (status) => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("__ramulusEarlySnapshot", {
    path: "/api/snapshot?compact=1&archivedLimit=200",
    promise: Promise.resolve(
      Response.json({ error: { code: "unavailable", message: "Host requires access" } }, { status }),
    ),
  });
  const client = createHostClient({ baseUrl: "", fetch });
  await expect(client.snapshot(undefined, { compact: true, archivedLimit: 200 })).rejects.toMatchObject({ status });
  expect(fetch).not.toHaveBeenCalled();
});

it("never replays a maintenance write and recovers only by the original ID on the selected Host", async () => {
  const id = "292e9a4a-0347-48ac-9a77-b9639f1f22e4";
  const fetch = vi.fn<typeof globalThis.fetch>();
  const baseUrl = "http://127.0.0.1:13517";
  const client = createHostClient({ baseUrl, token: "local", fetch, retryDelaysMs: [0, 0] });
  expect(createHostClient({ baseUrl, agentToken: "agent", fetch }).maintenance).toBeUndefined();
  fetch.mockRejectedValueOnce(new TypeError("lost reply"));
  await expect(client.maintenance?.({ type: "apply", id })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    redirect: "error",
    body: JSON.stringify({ type: "apply", id }),
  });
  fetch.mockResolvedValueOnce(
    Response.json({
      protocol: 1,
      version: "1.0.0",
      source: "npm",
      state: "running",
      activity: null,
      issue: null,
      checkedAt: null,
      update: null,
      previousVersion: null,
      operation: null,
      privateHome: "/private",
    }),
  );
  const recovered = await client.maintenance?.({ type: "status", id });
  expect(recovered).not.toHaveProperty("privateHome");
  expect(fetch.mock.calls[1]?.[0]).toBe(`${baseUrl}/api/host/maintenance?id=${id}`);
  expect(fetch).toHaveBeenCalledTimes(2);
});

describe("command receipts", () => {
  it("does not replay POST on operator token rotation or accelerate a server cooldown", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: "unauthorized", message: "Expired" } }, { status: 401 }),
    );
    const client = createHostClient({
      baseUrl: "http://host",
      fetch,
      getToken: vi.fn().mockResolvedValueOnce("old").mockResolvedValue("new"),
    });
    await expect(client.command("project.create", input, receipt.commandId)).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValue(new Response(null, { status: 503, headers: { "Retry-After": "20" } }));
    await expect(client.getReceipt?.(receipt.commandId)).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe("Bearer new");
  });
  it("retains the generated ID after a lost response and supports an explicit same-ID request", async () => {
    const sent: unknown[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      if (sent.length === 1) throw new TypeError("response lost");
      return Response.json({ ...receipt, commandId: body.commandId });
    });
    const store = createHostStore(clientFor(fetch));

    const outcome = await store.command("project.create", input).catch((err: unknown) => err);
    expect(outcome).toBeInstanceOf(CommandOutcomeUnknownError);
    if (!(outcome instanceof CommandOutcomeUnknownError)) throw new Error("Expected an unknown command outcome");
    expect(outcome.cause).toEqual(new TypeError("response lost"));
    expect(sent).toEqual([{ commandId: outcome.commandId, type: "project.create", ...input }]);

    const retry = await store.command("project.create", input, outcome.commandId);
    expect(sent).toEqual([sent[0], sent[0]]);
    expect(retry.commandId).toBe(outcome.commandId);
  });

  it.each([
    ["wrong receipt ID", () => Response.json({ ...receipt, commandId: "c-unrelated" })],
    ["unreadable receipt", () => new Response("{")],
    ["HTTP 500", () => new Response(null, { status: 500 })],
  ])("reports an unknown outcome after %s", async (_, response) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
    await expect(clientFor(fetch).command("project.create", input, receipt.commandId)).rejects.toMatchObject({
      name: "CommandOutcomeUnknownError",
      commandId: receipt.commandId,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [400, "invalid_command", "Invalid command"],
    [409, "conflict", "Conflict"],
    [413, "body_too_large", "请求内容过大"],
    [422, "unprocessable", "Invalid state"],
    [429, "rate_limited", "Too many requests"],
  ])("preserves an HTTP %s error from before command execution", async (status, code, message) => {
    const client = clientFor(async () => Response.json({ error: { code, message } }, { status }));
    await expect(client.command("project.create", input, receipt.commandId)).rejects.toMatchObject(
      new HostRequestError(status, code, message),
    );
  });

  it.each(["forbidden", "outcome_unknown"])("returns a matched rejected receipt with code %s", async (code) => {
    const rejected: Receipt = { ...receipt, status: "rejected", error: { code, message: "Command status" } };
    const client = clientFor(async () => Response.json(rejected));
    await expect(client.command("project.create", input, receipt.commandId)).resolves.toEqual(rejected);
  });

  it("can send commands when LAN HTTP exposes getRandomValues without randomUUID", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues(bytes: Uint8Array) {
        return bytes.fill(0x2f);
      },
    });
    const fetch: typeof globalThis.fetch = async (_, init) =>
      Response.json({ ...receipt, commandId: JSON.parse(String(init?.body)).commandId });
    await expect(clientFor(fetch).command("project.create", input)).resolves.toMatchObject({
      commandId: `c-${"2f".repeat(16)}`,
    });
  });
});

describe("typed reads", () => {
  it("rejects a conversation for a different Agent", async () => {
    const client = clientFor(async () => Response.json({ agentId: "other", turns: [], items: [] }));
    await expect(client.conversation("a1")).rejects.toThrow("agentId does not match");
  });

  it("marks speculative conversation reads so interactive requests can pass them on weak links", async () => {
    const seen = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).get("x-ramulus-prefetch")).toBe("1");
      return Response.json({ agentId: "a1", turns: [], items: [] });
    });
    const client = clientFor(seen);
    await client.conversation("a1", { compact: true, prefetch: true });
    expect(seen).toHaveBeenCalledOnce();
  });

  it("rejects a successful non-SSE response when opening an event stream", async () => {
    const client = clientFor(async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }));
    const events = client.observe(0, new AbortController().signal);
    await expect(events.next()).rejects.toMatchObject({ code: "invalid_stream" });
  });

  it("validates terminal event payloads before yielding them", async () => {
    const client = clientFor(
      async () =>
        new Response('event: data\ndata: "output"\n\nevent: exit\ndata: "0"\n\n', {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
    );
    let opened = 0;
    const events = client.streamTerminal("term", new AbortController().signal, { onOpen: () => opened++ });
    expect(opened).toBe(0);
    await expect(events.next()).resolves.toEqual({ done: false, value: { type: "data", data: "output" } });
    expect(opened).toBe(1);
    await expect(events.next()).rejects.toThrow();
  });

  it("reads CarriedContextBundle from /api/agents/:id/context-bundle with optional query parameters", async () => {
    const requestedUrls: string[] = [];
    const sampleBundle = {
      sourceAgentId: "a/1",
      sourceTitle: "Debug session",
      sourceExecutor: "codex",
      sourceModel: "gpt-5",
      sourceWorkspaceId: "w-1",
      sourceWorkspaceName: "Repo",
      sourceBranch: "main",
      upToTurnId: "t-2",
      upToTurnIndex: 2,
      turnCount: 2,
      preset: "compact" as const,
      estimatedTokens: 320,
      truncated: false,
      omittedChars: 0,
      modifiedFiles: ["src/a.ts"],
      referencedFiles: ["src/b.ts"],
      previewLines: ["Fixed race condition"],
      markdown: "# Carried Context\n\nFixed race condition",
      createdAt: 1000,
    };
    const client = clientFor(async (input) => {
      requestedUrls.push(String(input));
      return Response.json(sampleBundle);
    });

    const plain = await client.readAgentContextBundle!("a/1");
    expect(plain).toEqual(sampleBundle);
    expect(requestedUrls[0]).toBe("http://host/api/agents/a%2F1/context-bundle");

    const filtered = await client.readAgentContextBundle!("a/1", {
      upToTurnId: "t-2",
      preset: "compact",
      targetExecutor: "claude",
      targetModel: "claude-sonnet-4-5",
    });
    expect(filtered.markdown).toBe(sampleBundle.markdown);
    const parsedUrl = new URL(requestedUrls[1]!);
    expect(parsedUrl.pathname).toBe("/api/agents/a%2F1/context-bundle");
    expect(parsedUrl.searchParams.get("upToTurnId")).toBe("t-2");
    expect(parsedUrl.searchParams.get("preset")).toBe("compact");
    expect(parsedUrl.searchParams.get("targetExecutor")).toBe("claude");
    expect(parsedUrl.searchParams.get("targetModel")).toBe("claude-sonnet-4-5");

    // Null optional query fields are omitted cleanly.
    await client.readAgentContextBundle!("a/1", { upToTurnId: null, targetModel: null });
    expect(requestedUrls[2]).toBe("http://host/api/agents/a%2F1/context-bundle");
  });
});

it("sends a JSON mutation when prewarming an Agent from a paired browser", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: "warming" }, { status: 202 }));
  await clientFor(fetcher).warmAgent?.("a/1");
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "http://host/api/agents/a%2F1/warm",
    expect.objectContaining({ method: "POST", body: "{}", credentials: "same-origin" }),
  );
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("content-type")).toBe("application/json");
});

describe("Computer V2 client", () => {
  it("exposes client.computer across loopback, remote, and agent-token clients", () => {
    expect(createHostClient({ baseUrl: "" }).computer).toBeDefined();
    expect(createHostClient({ baseUrl: "https://somewhere.example", token: "fixture" }).computer).toBeDefined();
    expect(createHostClient({ baseUrl: "http://127.0.0.1:4317", agentToken: "a".repeat(32) }).computer).toBeDefined();
  });

  it("forwards Authorization headers for computer status requests", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_path, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
      return Response.json({
        ready: true,
        status: "ready",
        version: "0.2.0",
        message: null,
        connected: true,
        platform: "darwin",
        arch: "arm64",
        encoders: ["videotoolbox"],
        capabilities: { pointerShape: true, backgroundInput: true },
        activeSessions: 0,
      });
    });
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", token: "fixture", fetch: fetcher });
    const status = await client.computer.status();
    expect(status.ready).toBe(true);
    expect(status.encoders).toEqual(["videotoolbox"]);
  });
});

describe("getToken caching, 401 refresh retry, and workspaceTree ETag", () => {
  it("caches getToken() with single-flight dedupe, retries once on 401, and invalidates on instance change", async () => {
    let tokenSeq = 0;
    const getToken = vi.fn(async () => `tok-${++tokenSeq}`);
    let validToken = "tok-1";
    let instanceId = "inst-1";
    const seenAuth: (string | null)[] = [];

    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      seenAuth.push(auth);
      if (auth !== `Bearer ${validToken}`) {
        return Response.json(
          { error: { code: "unauthorized", message: "expired" } },
          { status: 401, headers: { "x-ramulus-instance-id": instanceId } },
        );
      }
      return Response.json([], { headers: { "x-ramulus-instance-id": instanceId } });
    });

    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", getToken, fetch: fetcher });

    // Concurrent calls share a single getToken() flight.
    await Promise.all([client.listFiles("w1", ""), client.listFiles("w1", "src")]);
    expect(getToken).toHaveBeenCalledTimes(1);

    // Subsequent call reuses cached token.
    await client.listFiles("w1", "docs");
    expect(getToken).toHaveBeenCalledTimes(1);

    // Token rotates on Host -> 401 invalidates cache, refreshes token once, and retries transparently!
    validToken = "tok-2";
    await client.listFiles("w1", "app");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(seenAuth.slice(-2)).toEqual(["Bearer tok-1", "Bearer tok-2"]);

    // x-ramulus-instance-id change invalidates cached token for subsequent calls.
    instanceId = "inst-2";
    await client.listFiles("w1", "after-restart");
    validToken = "tok-3";
    await client.listFiles("w1", "post-invalidation");
    expect(getToken).toHaveBeenCalledTimes(3);
    expect(seenAuth.at(-1)).toBe("Bearer tok-3");
  });

  it("refreshes the operator token once on an SSE handshake without losing the cursor", async () => {
    const getToken = vi.fn().mockResolvedValueOnce("old").mockResolvedValue("new");
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") !== "Bearer new") return new Response(null, { status: 401 });
      return new Response(": connected\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", getToken, fetch });
    const onOpen = vi.fn();
    const stream = client.observe(42, new AbortController().signal, onOpen, { lastEventId: "42" });
    await expect(stream.next()).resolves.toMatchObject({ done: true });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(String(url)).searchParams.get("since")).toBe("42");
      expect(new Headers(init?.headers).get("last-event-id")).toBe("42");
    }
  });

  it("does not permanently cache null/empty getToken() results", async () => {
    let call = 0;
    const getToken = vi.fn(async () => (++call === 1 ? null : "tok-ready"));
    const auths: (string | null)[] = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      getToken,
      fetch: async (_input, init) => {
        auths.push(new Headers(init?.headers).get("authorization"));
        return Response.json([]);
      },
    });
    await client.listFiles("w1", "");
    await client.listFiles("w1", "");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(auths).toEqual([null, "Bearer tok-ready"]);
  });

  it("caches workspaceTree() by ETag and handles 304 Not Modified", async () => {
    const etagsSeen: (string | null)[] = [];
    let calls = 0;
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (_input, init) => {
        etagsSeen.push(new Headers(init?.headers).get("if-none-match"));
        calls++;
        if (calls === 1) {
          return Response.json(
            { files: ["src/index.ts"], truncated: false, scannedAt: 123 },
            { headers: { etag: '"tree-v1"' } },
          );
        }
        return new Response(null, { status: 304, headers: { etag: '"tree-v1"' } });
      },
    });
    const first = await client.workspaceTree!("w1");
    const second = await client.workspaceTree!("w1");
    expect(first).toEqual({ files: ["src/index.ts"], truncated: false, scannedAt: 123 });
    expect(second).toEqual(first);
    expect(etagsSeen).toEqual([null, '"tree-v1"']);
  });

  it("caches ETag/304 across snapshot, readFile, workspaceChanges, and workspaceDiff, and evicts on writeFile", async () => {
    const ifNoneMatches = new Map<string, (string | null)[]>();
    const counts = new Map<string, number>();
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const key = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        const list = ifNoneMatches.get(key) ?? [];
        list.push(new Headers(init?.headers).get("if-none-match"));
        ifNoneMatches.set(key, list);

        if ((init?.method ?? "GET") === "PUT" && url.pathname === "/api/workspaces/w1/file") {
          return Response.json({ path: "a.ts", size: 2, text: "v2", truncated: false, version: "v2" });
        }
        if (url.pathname === "/api/snapshot") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"snap-1"' } });
          return Response.json(
            {
              seq: 1,
              host: { id: "h1", name: "H", kind: "local", status: "online", version: "1" },
              executors: [],
              projects: [],
              workspaces: [],
              agents: [],
              library: [],
            },
            { headers: { etag: '"snap-1"' } },
          );
        }
        if (url.pathname === "/api/workspaces/w1/file") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"file-1"' } });
          return Response.json(
            { path: "a.ts", size: 2, text: n === 1 ? "v1" : "v2", truncated: false, version: `v${n}` },
            { headers: { etag: `"file-${n}"` } },
          );
        }
        if (url.pathname === "/api/workspaces/w1/changes") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"chg-1"' } });
          return Response.json({ branch: "main", files: [] }, { headers: { etag: '"chg-1"' } });
        }
        if (url.pathname === "/api/workspaces/w1/diff") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"diff-1"' } });
          return Response.json({ patch: "@@ -1 +1 @@" }, { headers: { etag: '"diff-1"' } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const snap1 = await client.snapshot();
    const snap2 = await client.snapshot();
    expect(snap2).toEqual(snap1);
    expect(ifNoneMatches.get("GET /api/snapshot")).toEqual([null, '"snap-1"']);

    const f1 = await client.readFile("w1", "a.ts");
    const f2 = await client.readFile("w1", "a.ts");
    expect(f2).toEqual(f1);
    expect(ifNoneMatches.get("GET /api/workspaces/w1/file?path=a.ts")).toEqual([null, '"file-1"']);

    // Local write evicts cached file ETag so next read fetches fresh without stale If-None-Match.
    await client.writeFile("w1", "a.ts", "v2");
    const f3 = await client.readFile("w1", "a.ts");
    expect(f3.text).toBe("v2");
    expect(ifNoneMatches.get("GET /api/workspaces/w1/file?path=a.ts")).toEqual([null, '"file-1"', null]);

    const c1 = await client.workspaceChanges("w1");
    const c2 = await client.workspaceChanges("w1");
    expect(c2).toEqual(c1);
    expect(ifNoneMatches.get("GET /api/workspaces/w1/changes")).toEqual([null, '"chg-1"']);

    const d1 = await client.workspaceDiff("w1", "a.ts", "unstaged");
    const d2 = await client.workspaceDiff("w1", "a.ts", "unstaged");
    expect(d2).toEqual(d1);
    expect(ifNoneMatches.get("GET /api/workspaces/w1/diff?path=a.ts&area=unstaged")).toEqual([null, '"diff-1"']);
    expect(client.observedRttMs?.()).toBeGreaterThanOrEqual(0);
  });

  it("resumes bounded chunks at the requested byte of the original revision", async () => {
    const chunk = 1024 * 1024;
    const size = chunk + 3;
    const meta = { "content-type": "application/octet-stream", "content-length": String(size), etag: "v1" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { headers: meta }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array(chunk), {
          status: 206,
          headers: { ...meta, "content-length": String(chunk), "content-range": `bytes 0-${chunk - 1}/${size}` },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 206,
          headers: { ...meta, "content-length": "3", "content-range": `bytes ${chunk}-${size - 1}/${size}` },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([4, 5, 6]), {
          status: 206,
          headers: {
            ...meta,
            etag: "v2",
            "content-length": "3",
            "content-range": `bytes ${chunk}-${size - 1}/${size}`,
          },
        }),
      );
    const download = await clientFor(fetch).openFileDownload!("ws", "demo.mp4");
    const signal = new AbortController().signal;
    await expect(download.readChunk!(-1, signal)).rejects.toThrow(RangeError);
    expect((await download.readChunk!(0, signal)).byteLength).toBe(chunk);
    expect(await download.readChunk!(chunk, signal)).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get("range")).toBe(`bytes=${chunk}-${size - 1}`);
    await expect(download.readChunk!(chunk, signal)).rejects.toMatchObject({ code: "file_changed" });
  });

  it("pulls large downloads one bounded range at a time and refuses to combine file versions", async () => {
    const block = 4 * 1024 * 1024;
    const size = block * 250;
    const headers = { "content-type": "application/octet-stream", "content-length": String(size), etag: "v1" };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      if (init?.method === "HEAD") return new Response(null, { headers });
      const range = new Headers(init?.headers).get("range");
      const first = range === `bytes=0-${block - 1}`;
      return new Response(new Uint8Array(block), {
        status: 206,
        headers: {
          ...headers,
          "content-length": String(block),
          "content-range": `bytes ${range?.slice(6)}/${size}`,
          etag: first ? "v1" : "v2",
        },
      });
    });
    const download = await clientFor(fetch).openFileDownload!("ws", "project.zip");
    expect(download.size).toBe(size);
    expect(fetch).toHaveBeenCalledTimes(1);
    const reader = download.body.getReader();
    expect((await reader.read()).value?.byteLength).toBe(block);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(reader.read()).rejects.toMatchObject({ code: "file_changed" });
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get("range")).toBe(`bytes=${block}-${2 * block - 1}`);
  });

  it("requests original archive bytes only for explicit downloads and rejects partial results", async () => {
    const bytes = new Uint8Array([80, 75, 0, 255]);
    const headers = { "content-type": "application/octet-stream", "content-length": "4" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(bytes, { headers }))
      .mockResolvedValueOnce(new Response(bytes, { headers, status: 206 }))
      .mockResolvedValueOnce(new Response(bytes.slice(0, 3), { headers }));
    const client = clientFor(fetch);
    await expect(client.readFilePreview("w1", "a&b.zip")).rejects.toMatchObject({ code: "invalid_preview" });
    expect(fetch).not.toHaveBeenCalled();
    const download = () =>
      client.readFilePreview("w1", "a&b.zip", undefined, undefined, { download: true, allowLarge: true });
    expect(new Uint8Array(await (await download()).arrayBuffer())).toEqual(bytes);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("file-preview?path=a%26b.zip&download=1&allowLarge=1");
    await expect(download()).rejects.toMatchObject({ code: "invalid_preview" });
    await expect(download()).rejects.toMatchObject({ code: "invalid_preview" });
  });

  it("reuses a validated file preview on 304 and replaces it when the file changes", async () => {
    let contents = "one";
    let etag = '"v1"';
    const validators: (string | null)[] = [];
    const client = clientFor(async (_, init) => {
      const validator = new Headers(init?.headers).get("if-none-match");
      validators.push(validator);
      if (validator === etag) return new Response(null, { status: 304, headers: { etag } });
      return new Response(contents, {
        headers: { etag, "content-type": "application/octet-stream", "content-length": String(contents.length) },
      });
    });

    const first = await client.readFilePreview("w1", "clip.mp4");
    expect(first.type).toBe("video/mp4");
    expect(await client.readFilePreview("w1", "clip.mp4", undefined, first)).toBe(first);
    expect(await client.readFilePreview("w1", "other.mp4", undefined, first)).not.toBe(first);
    contents = "two";
    etag = '"v2"';
    const changed = await client.readFilePreview("w1", "clip.mp4", undefined, first);
    expect(changed).not.toBe(first);
    expect(await changed.text()).toBe("two");
    expect(await client.readFilePreview("w1", "clip.mp4", undefined, changed)).toBe(changed);
    expect(validators).toEqual([null, '"v1"', null, '"v1"', '"v2"']);
  });

  it("retries idempotent GET requests (including getReceipt) up to 2 times on transient errors and respects AbortSignal", async () => {
    let attempts = 0;
    const client = createHostClient({
      baseUrl: "http://host",
      retryDelaysMs: [5, 10],
      fetch: async () => {
        attempts++;
        if (attempts === 1) return new Response(null, { status: 503 });
        if (attempts === 2) throw new Error("Relay channel disconnected");
        return Response.json({ ...receipt, commandId: "c-12345678" });
      },
    });
    const got = await client.getReceipt!("c-12345678");
    expect(got?.commandId).toBe("c-12345678");
    expect(attempts).toBe(3);

    // Exhausted retries (3 total attempts) reject cleanly.
    let failAttempts = 0;
    const failing = createHostClient({
      baseUrl: "http://host",
      retryDelaysMs: [1, 1],
      fetch: async () => {
        failAttempts++;
        return new Response(null, { status: 502 });
      },
    });
    await expect(failing.listFiles("w1", "")).rejects.toMatchObject({ status: 502 });
    expect(failAttempts).toBe(3);

    // Aborting during retry backoff rejects immediately without extra attempts.
    let abortAttempts = 0;
    const ac = new AbortController();
    const slowRetry = createHostClient({
      baseUrl: "http://host",
      retryDelaysMs: [500, 500],
      fetch: async () => {
        abortAttempts++;
        setTimeout(() => ac.abort(new DOMException("Cancelled", "AbortError")), 10);
        return new Response(null, { status: 504 });
      },
    });
    await expect(slowRetry.listFiles("w1", "", ac.signal)).rejects.toThrow();
    expect(abortAttempts).toBe(1);
  });

  it.each([
    [30_000, 5_000],
    [800, 800],
  ])(
    "bounds the focus acknowledgement with a %i ms request budget and releases its body",
    async (requestTimeoutMs, expectedMs) => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const response = Response.json({ ok: true });
      const client = createHostClient({ baseUrl: "http://host", fetch: async () => response, requestTimeoutMs });
      try {
        await client.updateEventFocus?.("s", ["a"], "lan");
        expect(timeout).toHaveBeenCalledExactlyOnceWith(expectedMs);
        expect(response.bodyUsed).toBe(true);
      } finally {
        timeout.mockRestore();
      }
    },
  );

  it("sends initial ?focus=<csv> on observe() and forwards SSE : ping comments to onHeartbeat", async () => {
    let observedUrl = "";
    const onHeartbeat = vi.fn();
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input) => {
        observedUrl = String(input);
        return new Response(': connected\n\n: ping\n\nevent: host\ndata: {"seq":1,"type":"host.cursor"}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const ac = new AbortController();
    const received = [];
    for await (const ev of client.observe(0, ac.signal, undefined, {
      streamId: "s-1",
      focus: ["a1", "a2"],
      onHeartbeat,
    })) {
      received.push(ev);
    }
    expect(new URL(observedUrl).searchParams.get("focus")).toBe("a1,a2");
    expect(onHeartbeat).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ seq: 1, type: "host.cursor" }]);
  });
});

describe("System Environment Doctor client", () => {
  const sampleReport = {
    checkedAt: 1_700_000_000_000,
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v22.14.0",
    electronAsNode: true,
    vaultSecurityLevel: "os_keychain" as const,
    managedBinDir: "/Users/test/.ramulus/runtimes/bin",
    bundledRuntimesDir: "/Applications/Ramulus.app/Contents/Resources/runtimes",
    diskFreeBytes: 85_899_345_920,
    runtimes: [
      {
        id: "bun" as const,
        command: "bun",
        aliases: ["bunx", "npx"],
        required: true,
        status: "ready" as const,
        source: "bundled" as const,
        path: "/Users/test/.ramulus/runtimes/bin/bun",
        version: "1.2.4",
        bundledAvailable: true,
        installable: true,
        sizeHintMb: 36,
        error: null,
      },
      {
        id: "ffmpeg" as const,
        command: "ffmpeg",
        aliases: ["ffprobe"],
        required: false,
        status: "missing" as const,
        source: "missing" as const,
        path: null,
        version: null,
        bundledAvailable: false,
        installable: true,
        sizeHintMb: 38,
        error: null,
      },
    ],
    checks: [
      {
        id: "runtime:bun",
        category: "runtime" as const,
        status: "ok" as const,
        code: "runtime_ready",
        detail: "1.2.4",
        action: null,
        runtimeId: "bun" as const,
      },
      {
        id: "runtime:ffmpeg",
        category: "runtime" as const,
        status: "warn" as const,
        code: "runtime_missing",
        detail: null,
        action: "install_runtime" as const,
        runtimeId: "ffmpeg" as const,
      },
    ],
  };

  it("fetches and parses SystemDoctorReport using operator authorization on loopback", async () => {
    let seenUrl = "";
    let seenMethod = "";
    let seenAuth = "";
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "GET";
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json(sampleReport);
      },
    });

    const report = await client.getSystemDoctor();
    expect(seenUrl).toBe("http://127.0.0.1:4317/api/system/doctor");
    expect(seenMethod).toBe("GET");
    expect(seenAuth).toBe("Ramulus-Host op-secret");
    expect(report).toEqual(sampleReport);

    await client.getSystemDoctor({ fresh: true });
    expect(seenUrl).toBe("http://127.0.0.1:4317/api/system/doctor?fresh=1");
  });

  it("posts RuntimeInstallInput and validates RuntimeInstallResult", async () => {
    let seenUrl = "";
    let seenMethod = "";
    let seenAuth = "";
    let seenBody: unknown = null;
    const ffmpegEntry = sampleReport.runtimes[1];
    if (!ffmpegEntry) throw new Error("Expected ffmpeg fixture entry");
    const installResponse = {
      ok: true,
      runtime: {
        ...ffmpegEntry,
        status: "ready" as const,
        source: "managed" as const,
        path: "/Users/test/.ramulus/runtimes/bin/ffmpeg",
        version: "7.1",
      },
      message: "Installed ffmpeg 7.1",
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "GET";
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        seenBody = JSON.parse(String(init?.body));
        return Response.json(installResponse);
      },
    });

    const res = await client.installManagedRuntime({ runtimeId: "ffmpeg", mirror: "cn", force: true });
    expect(seenUrl).toBe("http://127.0.0.1:4317/api/system/runtime/install");
    expect(seenMethod).toBe("POST");
    expect(seenAuth).toBe("Ramulus-Host op-secret");
    expect(seenBody).toEqual({ runtimeId: "ffmpeg", mirror: "cn", force: true });
    expect(res).toEqual(installResponse);
  });

  it("propagates HTTP 403 as HostRequestError and rejects malformed doctor payloads", async () => {
    const forbiddenClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () =>
        Response.json({ error: { code: "operator_required", message: "Operator required" } }, { status: 403 }),
    });
    await expect(forbiddenClient.getSystemDoctor()).rejects.toMatchObject({
      name: "HostRequestError",
      status: 403,
      code: "operator_required",
    });

    const malformedClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ invalid: true }),
    });
    await expect(malformedClient.getSystemDoctor()).rejects.toThrow();
  });
});

describe("Wave 4 connectivity, push, continuity, and step-up methods", () => {
  const sampleRemoteStatus = {
    config: {
      lanEnabled: true,
      lanOrigin: "https://192.168.1.42:4317",
      tailscaleOrigin: "https://mac.tail.ts.net:4317",
      relayMode: "official" as const,
      relayUrl: null,
      relayConfigured: true,
      pushGatewayUrl: "https://push.ramulus.app",
      pushEnabled: true,
    },
    envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
    tailscale: {
      installed: true,
      running: true,
      dnsName: "mac.tail.ts.net",
      suggestedOrigin: "https://mac.tail.ts.net:4317",
      httpsServeActive: true,
    },
    lan: {
      listenHost: "0.0.0.0",
      port: 4317,
      lanIps: ["192.168.1.42"],
      suggestedHttpUrls: ["http://192.168.1.42:4317"],
    },
  };

  it("reads and updates remote access config with operator auth on loopback", async () => {
    const calls: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-tok",
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: new Headers(init?.headers).get("authorization") ?? "",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return Response.json(sampleRemoteStatus);
      },
    });

    const got = await client.getRemoteAccess!();
    expect(got).toEqual(sampleRemoteStatus);
    const updated = await client.updateRemoteAccess!({ lanEnabled: false, relayMode: "official" });
    expect(updated).toEqual(sampleRemoteStatus);
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/host/remote-access",
        method: "GET",
        auth: "Ramulus-Host op-tok",
        body: null,
      },
      {
        url: "http://127.0.0.1:4317/api/host/remote-access",
        method: "PUT",
        auth: "Ramulus-Host op-tok",
        body: { lanEnabled: false, relayMode: "official" },
      },
    ]);
  });

  it("registers and unregisters push tokens", async () => {
    const seen: Array<{ url: string; method: string; body: unknown }> = [];
    const client = clientFor(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      seen.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json({ ok: true });
    });

    await expect(
      client.registerPushToken!({
        platform: "ios",
        token: "apns-token-12345678",
        deviceLabel: "iPhone 16",
        mutedEvents: ["completed"],
      }),
    ).resolves.toEqual({ ok: true });
    await expect(client.unregisterPushToken!("apns-token-12345678")).resolves.toEqual({ ok: true });

    expect(seen[0]).toMatchObject({
      url: "http://host/api/devices/push-token",
      method: "POST",
      body: {
        platform: "ios",
        token: "apns-token-12345678",
        deviceLabel: "iPhone 16",
        mutedEvents: ["completed"],
      },
    });
    expect(seen[1]).toMatchObject({
      url: "http://host/api/devices/push-token?token=apns-token-12345678",
      method: "DELETE",
      body: { token: "apns-token-12345678" },
    });
  });

  it("reads and writes read anchors and recent tabs", async () => {
    let anchorStatus = 404;
    const savedAnchor = { agentId: "a/1", lastReadTurnId: "t-9", updatedAt: 5678 };
    const sampleTabs = [
      {
        key: "agent:a/1",
        kind: "agent" as const,
        title: "Refactor auth",
        workspaceId: "ws-1",
        updatedAt: 9999,
        deviceName: "MacBook Pro",
      },
    ];

    const client = clientFor(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/continuity/read-anchor/")) {
        if (method === "GET") {
          return anchorStatus === 404
            ? Response.json({ error: { code: "not_found", message: "No anchor" } }, { status: 404 })
            : Response.json(savedAnchor);
        }
        return Response.json(savedAnchor);
      }
      if (url.endsWith("/api/continuity/recent-tabs")) {
        return Response.json(sampleTabs);
      }
      return new Response(null, { status: 404 });
    });

    await expect(client.getReadAnchor!("a/1")).resolves.toBeNull();
    anchorStatus = 200;
    await expect(client.getReadAnchor!("a/1")).resolves.toEqual(savedAnchor);
    await expect(client.saveReadAnchor!("a/1", "t-9")).resolves.toEqual(savedAnchor);

    await expect(client.getRecentTabs!()).resolves.toEqual(sampleTabs);
    await expect(client.saveRecentTabs!(sampleTabs)).resolves.toEqual(sampleTabs);
  });

  it("handles Web/H5 step-up status, start, and verify endpoints", async () => {
    const client = clientFor(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/auth/step-up/status")) {
        return Response.json({ elevated: false, expiresAt: null, loopback: false });
      }
      if (url.endsWith("/api/auth/step-up/start")) {
        expect(init?.method).toBe("POST");
        return Response.json({ challengeId: "ch-1", expiresAt: 1_700_000_300_000, code: "482910" });
      }
      if (url.endsWith("/api/auth/step-up/verify")) {
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ code: "482910" });
        return Response.json({ elevated: true, expiresAt: 1_700_000_900_000, loopback: false });
      }
      return new Response(null, { status: 404 });
    });

    await expect(client.getStepUpStatus!()).resolves.toEqual({
      elevated: false,
      expiresAt: null,
      loopback: false,
    });
    await expect(client.startStepUp!()).resolves.toEqual({
      challengeId: "ch-1",
      expiresAt: 1_700_000_300_000,
      code: "482910",
    });
    await expect(client.verifyStepUp!({ code: "482910" })).resolves.toEqual({
      elevated: true,
      expiresAt: 1_700_000_900_000,
      loopback: false,
    });
  });

  it("issues device invitations from a browser session using the Host cookie", async () => {
    const request: InviteRequest = { scope: "all_workspaces", capabilities: ["read"], relay: true };
    const invitation = {
      id: "invite-1",
      code: "a".repeat(43),
      hostId: "host-1",
      dataEpoch: "epoch-1",
      publicKey: "test-key",
      routes: [{ kind: "lan", origin: "http://192.168.1.42:4317" }],
      expiresAt: 1_700_000_900_000,
    };
    const client = createHostClient({
      baseUrl: "",
      fetch: async (url, init) => {
        expect(url).toBe("/api/host/invitations");
        expect(init).toMatchObject({ method: "POST", credentials: "same-origin", redirect: "error" });
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(JSON.parse(String(init?.body))).toEqual(request);
        return Response.json(invitation);
      },
    });

    await expect(client.deviceAccess!.invite(request)).resolves.toEqual(invitation);
  });
});

describe("Wave 5 Voice, MCP Bundles, Usage, and Data Portability methods", () => {
  const sampleVoiceModel = {
    id: "sensevoice-small-int8" as const,
    engine: "sherpa_onnx" as const,
    modelKind: "sense_voice" as const,
    tier: "zh_en" as const,
    fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    sizeMb: 158,
    languages: ["zh", "en", "yue", "ja", "ko"],
    officialUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    cnMirrorUrl:
      "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    sha256: null,
    recommended: true,
    installed: true,
    active: true,
    downloading: false,
    progressPercent: 100,
    downloadedBytes: 165_675_008,
    totalBytes: 165_675_008,
    localPath: "/Users/test/.ramulus/models/stt/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    error: null,
  };

  const sampleTtsModel = {
    id: "kokoro-int8-multi-lang-v1_1" as const,
    kind: "kokoro" as const,
    tier: "bilingual" as const,
    fileName: "kokoro-int8-multi-lang-v1_1.tar.bz2",
    dirName: "kokoro-int8-multi-lang-v1_1",
    sizeMb: 140,
    languages: ["zh", "en"],
    speakerCount: 103,
    defaultSpeakerId: 3,
    officialUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2",
    cnMirrorUrl:
      "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2",
    sha256: null,
    recommended: true,
    installed: true,
    active: true,
    downloading: false,
    progressPercent: 100,
    downloadedBytes: 146_800_640,
    totalBytes: 146_800_640,
    localPath: "/Users/test/.ramulus/models/stt/tts/kokoro-int8-multi-lang-v1_1",
    error: null,
  };

  const sampleSherpaRuntime = {
    installed: true,
    installing: false,
    managed: true,
    version: "2.0.3",
    asrPath: "/Users/test/.ramulus/models/stt/_runtime/sherpa-onnx/bin/sherpa-onnx-offline",
    ttsPath: "/Users/test/.ramulus/models/stt/_runtime/sherpa-onnx/bin/sherpa-onnx-offline-tts",
    progressPercent: 100,
    error: null,
  };

  const sampleVoiceConfig = {
    sttProvider: "auto" as const,
    activeModelId: "sensevoice-small-int8" as const,
    language: "auto",
    mirror: "official" as const,
    ttsEnabled: true,
    ttsProvider: "edge_neural" as const,
    ttsRate: 1.0,
    ttsEdgeVoice: "auto",
    ttsLocalModelId: "kokoro-int8-multi-lang-v1_1" as const,
    ttsLocalSpeakerId: 3,
    ttsVoice: null,
  };

  const sampleVoiceStatus = {
    config: sampleVoiceConfig,
    models: [sampleVoiceModel],
    ttsModels: [sampleTtsModel],
    sherpaRuntime: sampleSherpaRuntime,
    whisperCliAvailable: false,
    whisperCliPath: null,
    sherpaAvailable: true,
    sherpaTtsAvailable: true,
    modelsDir: "/Users/test/.ramulus/models/stt",
  };

  it("negotiates streaming dictation and compact Relay speech using the operator client", async () => {
    const calls: RequestInit[] = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op",
      getRouteKind: () => "relay",
      fetch: async (input, init) => {
        calls.push(init ?? {});
        if (String(input).endsWith("/preview")) return Response.json({ text: "preview" });
        return new Response("audio", { headers: { "content-type": "audio/mpeg" } });
      },
    });
    const session = crypto.randomUUID();
    expect(
      await client.previewVoiceDictation!(
        { session, index: 0, pcm: new Uint8Array([1, 2]), final: false },
        new AbortController().signal,
      ),
    ).toBe("preview");
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ session, index: 0, pcm: "AQI=", final: false });
    expect(new Headers(calls[0]?.headers).get("authorization")).toBe("Ramulus-Host op");
    await client.synthesizeVoiceSpeech!({ text: "Hello", provider: "local_neural" }, undefined, {
      preferCompact: true,
    });
    expect(new Headers(calls[1]?.headers).get("accept")).toContain("audio/mpeg");
    await client.synthesizeVoiceSpeech!({ text: "Hello", provider: "local_neural" });
    expect(new Headers(calls[2]?.headers).get("accept")).not.toBe("audio/mpeg, audio/wav;q=0.8");
  });

  it("avoids lossy vocabulary writes to older Hosts and reuses advertised support", async () => {
    const terms = [{ term: "issue", aliases: ["衣袖"] }];
    const calls: string[] = [];
    let upgraded = false;
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op",
      fetch: async (_, init) => {
        expect(new Headers(init?.headers).get("accept")).toContain(VOICE_VOCABULARY_ACCEPT);
        calls.push(init?.method ?? "GET");
        if (init?.method === "PUT") return Response.json({ ...sampleVoiceConfig, terms });
        return Response.json(upgraded ? { ...sampleVoiceStatus, extendedVocabulary: true } : sampleVoiceStatus);
      },
    });
    await expect(client.updateVoiceConfig!({ terms })).rejects.toMatchObject({
      code: "voice_vocabulary_upgrade_required",
    });
    expect(calls).toEqual(["GET"]);
    upgraded = true;
    await client.getVoiceStatus!();
    await expect(client.updateVoiceConfig!({ terms })).resolves.toMatchObject({ terms });
    expect(calls).toEqual(["GET", "GET", "PUT"]);
  });

  it("calls VoiceRoutes with operator headers and parses voice schemas", async () => {
    const calls: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, auth, body });

        if (url.endsWith("/api/voice/status")) {
          const accept = new Headers(init?.headers).get("accept");
          expect(new TextEncoder().encode(accept ?? "").byteLength).toBeLessThanOrEqual(128);
          expect(accept).toContain(VOICE_VOCABULARY_ACCEPT);
          expect(accept).toContain(VOICE_CATALOG_ACCEPT);
          expect(accept).toContain(VOICE_KOKORO_ACCEPT);
          return Response.json(sampleVoiceStatus);
        }
        if (url.endsWith("/api/voice/prepare")) return Response.json({ ok: true });
        if (url.endsWith("/api/voice/config")) {
          return Response.json({ ...sampleVoiceConfig, mirror: "cn_mirror", ttsRate: 1.25 });
        }
        if (url.endsWith("/api/voice/runtime/install")) {
          return Response.json(sampleSherpaRuntime);
        }
        if (url.endsWith("/api/voice/models/sensevoice-small-int8/download")) {
          return Response.json({ model: sampleVoiceModel });
        }
        if (url.endsWith("/api/voice/models/sensevoice-small-int8") && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/api/voice/tts-models/kokoro-int8-multi-lang-v1_1/download")) {
          return Response.json(sampleTtsModel);
        }
        if (url.endsWith("/api/voice/tts-models/kokoro-int8-multi-lang-v1_1") && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/api/voice/transcribe")) {
          return Response.json({
            text: "Hello Ramulus",
            language: "en",
            durationMs: 420,
            engine: "sherpa_onnx",
            modelId: "sensevoice-small-int8",
          });
        }
        if (url.endsWith("/api/voice/synthesize")) {
          return new Response(new Uint8Array([0xff, 0xf3, 0x64, 0xc4]), {
            status: 200,
            headers: {
              "content-type": "audio/mpeg",
              "x-ramulus-tts-provider": "edge_neural",
              "x-ramulus-tts-voice": "zh-CN-XiaoxiaoNeural",
            },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    await expect(client.getVoiceStatus!()).resolves.toEqual(sampleVoiceStatus);
    await expect(client.prepareVoiceDictation!()).resolves.toBe(true);
    await expect(client.updateVoiceConfig!({ mirror: "cn_mirror", ttsRate: 1.25 })).resolves.toEqual({
      ...sampleVoiceConfig,
      mirror: "cn_mirror",
      ttsRate: 1.25,
    });
    await expect(client.installVoiceRuntime!("cn_mirror")).resolves.toEqual(sampleSherpaRuntime);
    await expect(client.downloadVoiceModel!("sensevoice-small-int8", "cn_mirror")).resolves.toEqual(sampleVoiceModel);
    await expect(client.deleteVoiceModel!("sensevoice-small-int8")).resolves.toEqual({ ok: true });
    await expect(client.downloadTtsModel!("kokoro-int8-multi-lang-v1_1", "cn_mirror")).resolves.toEqual(sampleTtsModel);
    await expect(client.deleteTtsModel!("kokoro-int8-multi-lang-v1_1")).resolves.toEqual({ ok: true });
    await expect(
      client.transcribeVoiceAudio!({
        audioBase64: "UklGRg==",
        mime: "audio/wav",
        fileName: "clip.wav",
        language: "en",
      }),
    ).resolves.toEqual({
      text: "Hello Ramulus",
      language: "en",
      durationMs: 420,
      engine: "sherpa_onnx",
      modelId: "sensevoice-small-int8",
    });
    const synth = await client.synthesizeVoiceSpeech!({ text: "你好 Ramulus", provider: "edge_neural" });
    expect(synth.mime).toBe("audio/mpeg");
    expect(synth.provider).toBe("edge_neural");
    expect(synth.voice).toBe("zh-CN-XiaoxiaoNeural");
    expect(synth.blob.size).toBe(4);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:4317/api/voice/status",
      "POST http://127.0.0.1:4317/api/voice/prepare",
      "PUT http://127.0.0.1:4317/api/voice/config",
      "POST http://127.0.0.1:4317/api/voice/runtime/install",
      "POST http://127.0.0.1:4317/api/voice/models/sensevoice-small-int8/download",
      "DELETE http://127.0.0.1:4317/api/voice/models/sensevoice-small-int8",
      "POST http://127.0.0.1:4317/api/voice/tts-models/kokoro-int8-multi-lang-v1_1/download",
      "DELETE http://127.0.0.1:4317/api/voice/tts-models/kokoro-int8-multi-lang-v1_1",
      "POST http://127.0.0.1:4317/api/voice/transcribe",
      "POST http://127.0.0.1:4317/api/voice/synthesize",
    ]);
  });

  it("uploads binary multipart audioBlob in transcribeVoiceAudio and forwards background download flag", async () => {
    let sawFormData = false;
    let sawLanguage: string | null = null;
    let sawFileName: string | null = null;
    let sawBackgroundPayload: Record<string, unknown> | null = null;

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "tok",
      fetch: async (url, init) => {
        const href = String(url);
        if (href.endsWith("/api/voice/transcribe")) {
          if (init?.body instanceof FormData) {
            sawFormData = true;
            const file = init.body.get("file");
            sawFileName = file instanceof File ? file.name : null;
            sawLanguage = typeof init.body.get("language") === "string" ? String(init.body.get("language")) : null;
          }
          return new Response(
            JSON.stringify({
              text: "Multipart hello",
              language: "zh",
              durationMs: 95,
              engine: "sherpa_onnx",
              modelId: "sensevoice-small-int8",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/api/voice/models/sensevoice-small-int8/download")) {
          sawBackgroundPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "sensevoice-small-int8",
              engine: "sherpa_onnx",
              modelKind: "sense_voice",
              tier: "zh_en",
              fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
              dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
              sizeMb: 158,
              languages: ["zh", "en"],
              officialUrl: "https://example.com/sensevoice.tar.bz2",
              cnMirrorUrl: "https://example.com/cn/sensevoice.tar.bz2",
              sha256: null,
              recommended: true,
              installed: false,
              active: false,
              downloading: true,
              progressPercent: 5,
              downloadedBytes: 1024,
              totalBytes: 158 * 1024 * 1024,
              localPath: null,
              error: null,
            }),
            { status: 202, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 404 });
      },
    });

    const result = await client.transcribeVoiceAudio!({
      audioBlob: new Blob([new Uint8Array(64)], { type: "audio/wav" }),
      mime: "audio/wav",
      fileName: "remote-clip.wav",
      language: "zh",
    });
    expect(sawFormData).toBe(true);
    expect(sawFileName).toBe("remote-clip.wav");
    expect(sawLanguage).toBe("zh");
    expect(result.text).toBe("Multipart hello");

    const dl = await client.downloadVoiceModel!("sensevoice-small-int8", "cn_mirror", undefined, {
      background: true,
    });
    expect(sawBackgroundPayload).toEqual({ mirror: "cn_mirror", background: true });
    expect(dl.downloading).toBe(true);
  });

  it("calls UsageRoutes and DataPortabilityRoutes with operator auth and strict schema validation", async () => {
    const calls: Array<{ url: string; method: string; auth: string }> = [];
    const sampleUsage = {
      range: "30d" as const,
      source: "all" as const,
      generatedAt: 1_700_000_000_000,
      totals: {
        turns: 42,
        sessions: 6,
        inputTokens: 120_000,
        outputTokens: 35_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 12_000,
        reasoningTokens: 0,
        reportedCostUsd: 2.0,
        estimatedCostUsd: 4.82,
        estimatedCacheSavingsUsd: 1.15,
        costSource: "mixed" as const,
      },
      currentMonthCostUsd: 12.4,
      currentMonthTokens: 155_000,
      currentMonthProjectedUsd: 24.8,
      activeDays: 1,
      avgDailyCostUsd: 4.82,
      avgDailyTokens: 155_000,
      cacheHitRate: 0.6667,
      budget: { monthlyLimitUsd: 50, warnAtPercent: 80 },
      budgetAlert: "none" as const,
      sources: [],
      quotas: [],
      byDay: [
        {
          day: "2026-12-02",
          turns: 10,
          sessions: 2,
          inputTokens: 30_000,
          outputTokens: 8_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 3_000,
          reasoningTokens: 0,
          reportedCostUsd: 0.5,
          estimatedCostUsd: 1.2,
          estimatedCacheSavingsUsd: 0.3,
          costSource: "mixed" as const,
        },
      ],
      byExecutor: [
        {
          key: "codex",
          label: "Codex",
          sublabel: null,
          executor: "codex",
          origin: "mixed" as const,
          turns: 42,
          sessions: 6,
          inputTokens: 120_000,
          outputTokens: 35_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 12_000,
          reasoningTokens: 0,
          reportedCostUsd: 2.0,
          estimatedCostUsd: 4.82,
          estimatedCacheSavingsUsd: 1.15,
          costSource: "mixed" as const,
        },
      ],
      byModel: [],
      byProject: [],
      byWorkspace: [],
      topSessions: [],
    };
    const sampleImport = {
      source: "chatgpt" as const,
      importedCount: 3,
      skippedCount: 1,
      agentIds: ["a-1", "a-2", "a-3"],
      warnings: ["Skipped 1 empty thread"],
    };
    const sampleMeta = {
      formatVersion: 2 as const,
      createdAt: 1_700_000_000_000,
      hostId: "h-1",
      hostName: "Mac Studio",
      encrypted: true as const,
      counts: { agents: 10, preferences: 1 },
    };
    const sampleExport = {
      fileName: "ramulus-backup-2026-12-03.ramulus-backup",
      meta: sampleMeta,
      archiveBase64: "ZW5jcnlwdGVk",
      bytes: 9,
    };
    const sampleRestore = {
      restoredAt: 1_700_000_050_000,
      meta: sampleMeta,
      restored: { preferencesRestored: true, budgetRestored: true },
    };
    const sampleSchedule = {
      target: "local_dir" as const,
      interval: "daily" as const,
      localDir: "/Volumes/Backups/ramulus",
      webdavUrl: null,
      webdavUsername: null,
      webdavPasswordConfigured: false,
      passphraseConfigured: true,
      keepLast: 7,
      lastRunAt: 1_700_000_080_000,
      lastStatus: "ok" as const,
      lastError: null,
    };
    const sampleScheduleRun = {
      ok: true,
      ranAt: 1_700_000_090_000,
      target: "local_dir" as const,
      destination: "/Volumes/Backups/ramulus/ramulus-backup-2026-12-03.ramulus-backup",
      bytes: 4096,
      prunedCount: 1,
      error: null,
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        calls.push({ url, method, auth });

        if (url.endsWith("/api/usage/summary?range=30d")) return Response.json(sampleUsage);
        if (url.endsWith("/api/usage/summary?range=7d&includeQuotas=0")) return Response.json(sampleUsage);
        if (url.endsWith("/api/usage/budget") && method === "PUT") {
          return Response.json({ monthlyLimitUsd: 75, warnAtPercent: 85 });
        }
        if (url.endsWith("/api/data/import")) return Response.json(sampleImport);
        if (url.endsWith("/api/data/backup/export")) return Response.json(sampleExport);
        if (url.endsWith("/api/data/backup/restore")) return Response.json(sampleRestore);
        if (url.endsWith("/api/data/backup/schedule") && method === "GET") return Response.json(sampleSchedule);
        if (url.endsWith("/api/data/backup/schedule") && method === "PUT") return Response.json(sampleSchedule);
        if (url.endsWith("/api/data/backup/schedule/run") && method === "POST") {
          return Response.json(sampleScheduleRun);
        }
        return new Response(null, { status: 404 });
      },
    });

    await expect(client.getUsageSummary!("30d")).resolves.toEqual(sampleUsage);
    await expect(client.getUsageSummary!({ range: "7d", includeQuotas: false })).resolves.toEqual(sampleUsage);
    await expect(client.updateUsageBudget!({ monthlyLimitUsd: 75, warnAtPercent: 85 })).resolves.toEqual({
      monthlyLimitUsd: 75,
      warnAtPercent: 85,
    });
    await expect(client.importChats!({ source: "chatgpt", jsonText: "[]" })).resolves.toEqual(sampleImport);
    await expect(client.exportBackup!({ passphrase: "long-secret-passphrase" })).resolves.toEqual(sampleExport);
    await expect(
      client.restoreBackup!({ passphrase: "long-secret-passphrase", archiveBase64: "ZW5jcnlwdGVk" }),
    ).resolves.toEqual(sampleRestore);
    await expect(client.getBackupSchedule!()).resolves.toEqual(sampleSchedule);
    await expect(
      client.updateBackupSchedule!({
        target: "local_dir",
        interval: "daily",
        localDir: "/Volumes/Backups/ramulus",
        passphrase: "long-secret-passphrase",
        keepLast: 7,
      }),
    ).resolves.toEqual(sampleSchedule);
    await expect(client.runBackupSchedule!()).resolves.toEqual(sampleScheduleRun);

    expect(calls.every((c) => c.auth === "Ramulus-Host op-secret")).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:4317/api/usage/summary?range=30d",
      "GET http://127.0.0.1:4317/api/usage/summary?range=7d&includeQuotas=0",
      "PUT http://127.0.0.1:4317/api/usage/budget",
      "POST http://127.0.0.1:4317/api/data/import",
      "POST http://127.0.0.1:4317/api/data/backup/export",
      "POST http://127.0.0.1:4317/api/data/backup/restore",
      "GET http://127.0.0.1:4317/api/data/backup/schedule",
      "PUT http://127.0.0.1:4317/api/data/backup/schedule",
      "POST http://127.0.0.1:4317/api/data/backup/schedule/run",
    ]);

    const malformed = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ invalid: true }),
    });
    await expect(malformed.getVoiceStatus!()).rejects.toThrow();
    await expect(malformed.getUsageSummary!()).rejects.toThrow();
    await expect(malformed.runBackupSchedule!()).rejects.toThrow();
  });

  it("hot-swaps baseUrl dynamically and invalidates cached token and ETag entries", async () => {
    const requestedUrls: string[] = [];
    let tokenCalls = 0;
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      getToken: async () => {
        tokenCalls += 1;
        return `tok-${tokenCalls}`;
      },
      fetch: async (input) => {
        requestedUrls.push(String(input));
        return Response.json([]);
      },
    });

    expect(client.baseUrl).toBe("http://127.0.0.1:4317");
    await client.listFiles("w1", "");
    expect(requestedUrls[0]).toBe("http://127.0.0.1:4317/api/workspaces/w1/files?path=");
    expect(tokenCalls).toBe(1);

    // Calling setBaseUrl with a new port updates client.baseUrl and clears cachedToken.
    client.setBaseUrl?.("http://127.0.0.1:4318/");
    expect(client.baseUrl).toBe("http://127.0.0.1:4318");
    await client.listFiles("w1", "");
    expect(requestedUrls[1]).toBe("http://127.0.0.1:4318/api/workspaces/w1/files?path=");
    expect(tokenCalls).toBe(2);
  });

  it("calls previewSuite with encoded suite name, optional query params, and validates SuitePreview", async () => {
    const requests: Array<{ url: string; method: string; signalAborted: boolean }> = [];
    const samplePreview = {
      suite: "coding",
      category: "delivery" as const,
      mode: "worktree-fanout" as const,
      entryProfile: "coordinator",
      workspaceId: "w-1",
      parentExecutor: "claude",
      readyExecutorCount: 2,
      roles: [
        {
          role: "coordinator",
          description: "Lead coordinator",
          access: "workspace" as const,
          archetype: "planner" as const,
          isEntry: true,
          resolvedExecutor: "claude",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "inherited" as const,
          routingReason: "Inherited from parent (claude)",
          heterogeneousWith: null,
          degradedReason: null,
          ready: true,
          requiredHostTags: [],
        },
        {
          role: "reviewer",
          description: "Independent reviewer",
          access: "read-only" as const,
          archetype: "critic" as const,
          isEntry: false,
          resolvedExecutor: "codex",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "heterogeneous-review" as const,
          routingReason: "Heterogeneous review avoiding worker (claude)",
          heterogeneousWith: "worker",
          degradedReason: null,
          ready: true,
          requiredHostTags: [],
        },
      ],
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        requests.push({
          url: String(input),
          method: init?.method ?? "GET",
          signalAborted: init?.signal?.aborted ?? false,
        });
        return Response.json(samplePreview);
      },
    });

    const ac = new AbortController();
    const plain = await client.previewSuite!("my suite", undefined, ac.signal);
    expect(plain).toEqual(samplePreview);
    expect(requests[0]).toEqual({
      url: "http://127.0.0.1:4317/api/suites/my%20suite/preview",
      method: "GET",
      signalAborted: false,
    });

    const filtered = await client.previewSuite!("coding", {
      workspaceId: "w-1",
      parentExecutor: "claude",
    });
    expect(filtered.roles).toHaveLength(2);
    const parsedUrl = new URL(requests[1]!.url);
    expect(parsedUrl.pathname).toBe("/api/suites/coding/preview");
    expect(parsedUrl.searchParams.get("workspaceId")).toBe("w-1");
    expect(parsedUrl.searchParams.get("parentExecutor")).toBe("claude");

    const malformed = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ invalid: true }),
    });
    await expect(malformed.previewSuite!("coding")).rejects.toThrow();
  });

  it("posts recommendCapabilityRouting with overwriteExisting flag and validates response", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const sampleRecommend = {
      readyExecutors: ["claude", "codex"],
      recommended: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {
          builder: { executor: "codex", model: null, effort: null, fallback: "inherit" as const },
          critic: { executor: "claude", model: null, effort: null, fallback: "inherit" as const },
        },
        suiteOverrides: {},
      },
      rationale: {
        builder: "Codex ready for implementation",
        critic: "Claude paired for heterogeneous review",
      },
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return Response.json(sampleRecommend);
      },
    });

    const defaultRec = await client.recommendCapabilityRouting!();
    expect(defaultRec).toEqual(sampleRecommend);
    const overwriteRec = await client.recommendCapabilityRouting!({ overwriteExisting: true });
    expect(overwriteRec.readyExecutors).toEqual(["claude", "codex"]);

    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/library/routing/recommend",
        method: "POST",
        body: { overwriteExisting: false },
      },
      {
        url: "http://127.0.0.1:4317/api/library/routing/recommend",
        method: "POST",
        body: { overwriteExisting: true },
      },
    ]);

    const malformed = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ readyExecutors: "bad" }),
    });
    await expect(malformed.recommendCapabilityRouting!()).rejects.toThrow();
  });
});

describe("media streaming tickets, range previews, and image thumbnails", () => {
  it("resolves direct media stream tickets, skips Relay/non-HTTP transports, and falls back on 404/405", async () => {
    const calls: { url: string; method: string; contentType: string | null; body: string | null }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        contentType: headers.get("content-type"),
        body: init?.body ? String(init.body) : null,
      });
      const pathname = new URL(String(input)).pathname;
      if (pathname === "/api/workspaces/w1/file-preview/ticket") {
        return Response.json({
          ticket: "tkt-file-12345",
          path: "/media-stream/tkt-file-12345",
          size: 1024 * 1024,
          mime: "video/mp4",
          etag: 'W/"preview-1"',
          expiresAt: 1_900_000_000_000,
        });
      }
      if (pathname === "/api/attachments/att1/stream-ticket") {
        return Response.json({
          ticket: "tkt-att-67890",
          path: "/media-stream/tkt-att-67890",
          size: 4096,
          mime: "audio/mpeg",
          etag: '"sha-full"',
          expiresAt: 1_900_000_000_000,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const direct = createHostClient({ baseUrl: "http://127.0.0.1:4317", fetch: mockFetch });
    const fileTicket = await direct.createFileStreamTicket!("w1", "videos/demo.mp4");
    expect(fileTicket).toEqual({
      url: "http://127.0.0.1:4317/media-stream/tkt-file-12345",
      size: 1024 * 1024,
      mime: "video/mp4",
      etag: 'W/"preview-1"',
      expiresAt: 1_900_000_000_000,
    });

    const attTicket = await direct.createAttachmentStreamTicket!("att1");
    expect(attTicket).toEqual({
      url: "http://127.0.0.1:4317/media-stream/tkt-att-67890",
      size: 4096,
      mime: "audio/mpeg",
      etag: '"sha-full"',
      expiresAt: 1_900_000_000_000,
    });
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/workspaces/w1/file-preview/ticket",
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ path: "videos/demo.mp4" }),
      },
      {
        url: "http://127.0.0.1:4317/api/attachments/att1/stream-ticket",
        method: "POST",
        contentType: "application/json",
        body: "{}",
      },
    ]);

    // Relay route or non-HTTP baseUrl returns null immediately without calling fetch.
    const relayFetch = vi.fn<typeof fetch>();
    const relayByRoute = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      getRouteKind: () => "relay",
      fetch: relayFetch,
    });
    expect(await relayByRoute.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await relayByRoute.createAttachmentStreamTicket!("att1")).toBeNull();

    const relayByUrl = createHostClient({ baseUrl: "relay://remote-host", fetch: relayFetch });
    expect(await relayByUrl.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await relayByUrl.createAttachmentStreamTicket!("att1")).toBeNull();

    // Virtual host origin (remote transport before routeKind settles) must never mint invalid ticket URLs.
    const virtualRemote = createHostClient({
      baseUrl: "https://ramulus-host.invalid",
      getRouteKind: () => null,
      fetch: relayFetch,
    });
    expect(await virtualRemote.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await virtualRemote.createAttachmentStreamTicket!("att1")).toBeNull();
    expect(relayFetch).not.toHaveBeenCalled();

    // Older Host returning 404 or 405 resolves to null cleanly.
    const legacy404 = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () =>
        Response.json({ error: { code: "not_found", message: "Endpoint not found" } }, { status: 404 }),
    });
    expect(await legacy404.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await legacy404.createAttachmentStreamTicket!("att1")).toBeNull();

    const legacy405 = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => new Response(null, { status: 405 }),
    });
    expect(await legacy405.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await legacy405.createAttachmentStreamTicket!("att1")).toBeNull();
  });

  it("reads byte ranges via readFilePreviewRange (206 and 200 fallback) and image thumbnails via readFileThumbnail", async () => {
    const requestedHeaders: Record<string, string | null>[] = [];
    const requestedUrls: string[] = [];
    const fullPayload = new TextEncoder().encode("0123456789ABCDEF");

    const rangeClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        requestedUrls.push(`${url.pathname}${url.search}`);
        const headers = new Headers(init?.headers);
        requestedHeaders.push({ range: headers.get("range") });
        if (url.searchParams.get("variant") === "thumb") {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-ramulus-mime": "image/jpeg",
              "x-ramulus-variant": "thumb",
              "content-length": "4",
              etag: 'W/"thumb-1"',
            },
          });
        }
        return new Response(fullPayload.slice(4, 10), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": "bytes 4-9/16",
            "content-length": "6",
            etag: 'W/"preview-pdf"',
          },
        });
      },
    });

    const chunk = await rangeClient.readFilePreviewRange!("w1", "docs/manual.pdf", { start: 4, end: 9 });
    expect(new TextDecoder().decode(chunk.bytes)).toBe("456789");
    expect(chunk.totalSize).toBe(16);
    expect(chunk.etag).toBe('W/"preview-pdf"');
    expect(requestedHeaders[0]?.range).toBe("bytes=4-9");

    const thumb = await rangeClient.readFileThumbnail!("w1", "images/photo.png", { maxEdge: 480 });
    expect(thumb.type).toBe("image/jpeg");
    expect(new Uint8Array(await thumb.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(requestedUrls[1]).toBe("/api/workspaces/w1/file-preview?path=images%2Fphoto.png&variant=thumb&maxEdge=480");

    // 200 fallback slices requested range cleanly and preserves totalSize.
    const fallbackClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () =>
        new Response(fullPayload, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(fullPayload.byteLength),
            etag: 'W/"full-fallback"',
          },
        }),
    });
    const fallbackChunk = await fallbackClient.readFilePreviewRange!("w1", "docs/manual.pdf", { start: 2, end: 5 });
    expect(new TextDecoder().decode(fallbackChunk.bytes)).toBe("2345");
    expect(fallbackChunk.totalSize).toBe(16);
    expect(fallbackChunk.etag).toBe('W/"full-fallback"');

    // Thumbnail falls back to binaryFilePreview MIME when x-ramulus-mime header is absent.
    const fallbackThumb = await fallbackClient.readFileThumbnail!("w1", "images/photo.png");
    expect(fallbackThumb.type).toBe("image/png");
  });

  it("supports HEAD media probes, attachment Range 206 reads, and thumbnail ETag 304 + content-length validation", async () => {
    const seen: Array<{ method: string; url: string; ifNoneMatch: string | null; range: string | null }> = [];
    const pdfBytes = new TextEncoder().encode("%PDF-1.7\nBODYDATA");
    const thumbBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    let truncatedThumb = false;

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        seen.push({
          method,
          url: `${url.pathname}${url.search}`,
          ifNoneMatch: headers.get("if-none-match"),
          range: headers.get("range"),
        });

        if (method === "HEAD" && url.pathname === "/api/workspaces/w1/file-preview") {
          return new Response(null, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-ramulus-mime": "application/pdf",
              "content-length": String(pdfBytes.byteLength),
              "accept-ranges": "bytes",
              etag: 'W/"pdf-1"',
            },
          });
        }
        if (method === "HEAD" && url.pathname === "/api/attachments/att-pdf") {
          return new Response(null, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(pdfBytes.byteLength),
              "accept-ranges": "bytes",
              etag: '"att-pdf-full"',
            },
          });
        }
        if (url.pathname === "/api/attachments/att-pdf" && headers.get("range") === "bytes=0-7") {
          return new Response(pdfBytes.slice(0, 8), {
            status: 206,
            headers: {
              "content-type": "application/octet-stream",
              "content-range": `bytes 0-7/${pdfBytes.byteLength}`,
              "content-length": "8",
              etag: '"att-pdf-full"',
            },
          });
        }
        if (url.searchParams.get("variant") === "thumb") {
          if (headers.get("if-none-match") === 'W/"thumb-etag-1"') {
            return new Response(null, { status: 304, headers: { etag: 'W/"thumb-etag-1"' } });
          }
          return new Response(truncatedThumb ? thumbBytes.slice(0, 2) : thumbBytes, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-ramulus-mime": "image/png",
              "content-length": String(thumbBytes.byteLength),
              etag: 'W/"thumb-etag-1"',
            },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const probedFile = await client.probeFilePreview!("w1", "docs/manual.pdf");
    expect(probedFile).toEqual({
      size: pdfBytes.byteLength,
      mime: "application/pdf",
      etag: 'W/"pdf-1"',
      acceptRanges: true,
    });

    const probedAtt = await client.probeAttachment!("att-pdf");
    expect(probedAtt).toEqual({
      size: pdfBytes.byteLength,
      mime: "application/octet-stream",
      etag: '"att-pdf-full"',
      acceptRanges: true,
    });

    const attRange = await client.readAttachmentRange!("att-pdf", { start: 0, end: 7 });
    expect(new TextDecoder().decode(attRange.bytes)).toBe("%PDF-1.7");
    expect(attRange.totalSize).toBe(pdfBytes.byteLength);

    // Thumbnail ETag 304 returns the exact previous Blob reference.
    const firstThumb = await client.readFileThumbnail!("w1", "shot.png", { maxEdge: 640, allowLarge: true });
    expect(seen.at(-1)?.url).toBe(
      "/api/workspaces/w1/file-preview?path=shot.png&variant=thumb&maxEdge=640&allowLarge=1",
    );
    const reusedThumb = await client.readFileThumbnail!("w1", "shot.png", {
      maxEdge: 640,
      allowLarge: true,
      previous: firstThumb,
    });
    expect(reusedThumb).toBe(firstThumb);
    expect(seen.at(-1)?.ifNoneMatch).toBe('W/"thumb-etag-1"');

    // Truncated thumbnail response (size !== content-length) fails cleanly instead of returning corrupt image bytes.
    truncatedThumb = true;
    await expect(client.readFileThumbnail!("w1", "shot.png", { maxEdge: 320 })).rejects.toThrow(
      /Incomplete thumbnail received/,
    );
  });

  it("extends timeout budgets and sets x-ramulus-long-op for clone commands and library Git routes, and decodes git_clone SSE", async () => {
    const abortTimeouts: number[] = [];
    const cmdTimeouts: number[] = [];
    const seenHeaders: Array<{ url: string; longOp: string | null; body?: string }> = [];
    const abortTimeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      abortTimeouts.push(ms);
      return new AbortController().signal;
    });
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number) => {
      if (typeof ms === "number" && ms >= 10_000) cmdTimeouts.push(ms);
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout);
    try {
      const client = createHostClient({
        baseUrl: "http://host",
        requestTimeoutMs: 30_000,
        fetch: async (input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          seenHeaders.push({
            url,
            longOp: headers.get("x-ramulus-long-op"),
            ...(typeof init?.body === "string" ? { body: init.body } : {}),
          });
          if (url.endsWith("/api/commands")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { commandId?: string };
            return Response.json({ ...receipt, commandId: parsed.commandId ?? receipt.commandId });
          }
          if (url.includes("/api/library/skills/probe")) {
            return Response.json({
              sourceKind: "github",
              label: "acme/skills",
              repo: "acme/skills",
              ref: "main",
              commit: null,
              candidates: [],
            });
          }
          if (url.includes("/api/git/clone/status")) {
            return Response.json({ operations: [] });
          }
          if (url.includes("/api/git/clone/cancel")) {
            return Response.json({ cancelled: true });
          }
          if (url.includes("/api/events")) {
            const payload = JSON.stringify({
              type: "git.clone.progress",
              operationId: "op-clone-1",
              commandId: "cmd-clone-1",
              scope: "workspace",
              label: "acme/web",
              targetPath: "/tmp/web",
              phase: "receiving",
              percent: 58,
              stagePercent: 50,
              current: 500,
              total: 1000,
              transferred: "12.40 MiB",
              speed: "4.20 MiB/s",
              detail: "Receiving objects",
              startedAt: 1000,
              updatedAt: 2000,
            });
            return new Response(`event: git_clone\ndata: ${payload}\n\n`, {
              headers: { "content-type": "text/event-stream" },
            });
          }
          return new Response(null, { status: 404 });
        },
      });

      // Normal command uses default 30s timeout and no x-ramulus-long-op header.
      await client.command("workspace.add", { projectId: null, path: "/tmp/a", name: "a" });
      expect(cmdTimeouts.at(-1)).toBe(30_000);
      expect(seenHeaders.at(-1)?.longOp).toBeNull();

      // workspace.create in clone mode uses 15-minute budget + x-ramulus-long-op: 1.
      await client.command("workspace.create", {
        projectId: null,
        path: "/tmp/web",
        name: "web",
        mode: { kind: "clone", url: "https://github.com/acme/web.git" },
      });
      expect(cmdTimeouts.at(-1)).toBe(15 * 60_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      // agent.delegate and assignment.apply use 180s budget + x-ramulus-long-op: 1; agent.fork uses 60s (or 180s when worktree-backed).
      await client.command("agent.delegate", {
        targetWorkspaceId: "w1",
        title: "Subtask",
        model: null,
        effort: null,
        permissionMode: "auto",
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "Do work",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        mentions: [],
      });
      expect(cmdTimeouts.at(-1)).toBe(180_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      await client.command("assignment.apply", {
        nodes: [
          {
            key: "n1",
            title: "Node 1",
            targetWorkspaceId: "w1",
            model: null,
            effort: null,
            permissionMode: "auto",
            dependsOnKeys: [],
            gate: "auto",
            context: {
              objective: "Do node",
              background: "",
              decisions: [],
              constraints: [],
              acceptanceCriteria: [],
              refs: [],
            },
            mentions: [],
          },
        ],
      });
      expect(cmdTimeouts.at(-1)).toBe(180_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      await client.command("agent.fork", { agentId: "a1" });
      expect(cmdTimeouts.at(-1)).toBe(60_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      await client.command("agent.fork", { agentId: "a1", targetWorkspaceId: "w2" });
      expect(cmdTimeouts.at(-1)).toBe(180_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      // Library Git probe uses 5-minute budget + x-ramulus-long-op: 1 + operationId in body.
      await client.librarySkillsProbe?.("acme/skills", { operationId: "op-skill-1" });
      expect(abortTimeouts.at(-1)).toBe(5 * 60_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");
      expect(JSON.parse(seenHeaders.at(-1)?.body ?? "{}")).toMatchObject({
        source: "acme/skills",
        operationId: "op-skill-1",
      });

      // Status and cancel endpoints round-trip cleanly.
      expect(await client.gitCloneStatus?.()).toEqual({ operations: [] });
      expect(await client.cancelGitClone?.({ operationId: "op-clone-1" })).toEqual({ cancelled: true });

      // SSE event: git_clone decodes into GitCloneProgressEvent.
      const events = [];
      for await (const ev of client.observe(0, new AbortController().signal)) {
        events.push(ev);
      }
      expect(events).toEqual([
        expect.objectContaining({
          type: "git.clone.progress",
          operationId: "op-clone-1",
          commandId: "cmd-clone-1",
          phase: "receiving",
          percent: 58,
          transferred: "12.40 MiB",
          speed: "4.20 MiB/s",
        }),
      ]);
    } finally {
      abortTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });
});
