import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { downloadUpdatePackage } from "./update-download.ts";
import { UpdatePartial } from "./update-partial.ts";

vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));

const asset = {
  url: "https://releases.ramulus.dev/nightly/builds/1/package.zip",
  size: 6,
  sha256: "a".repeat(64),
  sha512: "b".repeat(88),
};
const etag = `"${asset.sha256}"`;

function part(text: string, offset = 0, headers: Record<string, string> = {}, status = offset ? 206 : 200) {
  return new Response(text, {
    status,
    headers: {
      etag,
      "content-length": String(asset.size - offset),
      ...(offset ? { "content-range": `bytes ${offset}-5/6` } : {}),
      ...headers,
    },
  });
}

function setup(partial?: UpdatePartial, source = asset) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const retry = vi.fn();
  let handle: (request: Request) => Response | Promise<Response>;
  const protocol = {
    isProtocolHandled: vi.fn(() => false),
    handle: vi.fn((_scheme: string, handler: typeof handle) => {
      handle = handler;
    }),
    unhandle: vi.fn(),
  };
  const session = { protocol, fetch } as unknown as Electron.Session;
  const request = async (url = source.url) => handle(new Request(url));
  const run = (download = async () => (await request()).text()) =>
    downloadUpdatePackage(session, source, download, retry, partial);
  return { fetch, retry, run, protocol, request };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function cacheDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "nightly-partial-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

it("restores a failed transfer in a new session, fetches just the suffix and removes the blocks", async () => {
  const directory = await cacheDirectory();
  const first = setup(await UpdatePartial.open(directory, asset));
  first.fetch
    .mockResolvedValueOnce(part("ab"))
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "120" } }));
  const failed = expect(first.run()).rejects.toMatchObject({ kind: "network" });
  await vi.waitFor(() => expect(first.retry).toHaveBeenCalledWith(true, 2));
  await vi.advanceTimersByTimeAsync(1000);
  await failed;
  const restored = await UpdatePartial.open(directory, asset);
  expect(restored?.bytes).toBe(2);
  const second = setup(restored);
  second.fetch.mockResolvedValueOnce(part("cdef", 2));
  expect(await second.run()).toBe("abcdef");
  expect(second.fetch.mock.calls[0]?.[1]?.headers).toEqual({ Range: "bytes=2-", "If-Range": etag });
  expect(await readdir(directory)).toEqual([]);
});

it("keeps the valid prefix and refetches a damaged block and everything after it", async () => {
  const directory = await cacheDirectory();
  const partial = await UpdatePartial.open(directory, asset);
  for (const text of ["ab", "cd", "e"]) {
    await partial?.append(Buffer.from(text));
    await partial?.flush();
  }
  const damaged = (await readdir(directory)).find((name) => name.includes("-2-"));
  if (!damaged) throw new Error("Missing saved block");
  await writeFile(join(directory, damaged), "xx");
  const { fetch, run } = setup(await UpdatePartial.open(directory, asset));
  fetch.mockResolvedValueOnce(part("cdef", 2));
  expect(await run()).toBe("abcdef");
  expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({ Range: "bytes=2-", "If-Range": etag });
  expect(await readdir(directory)).toEqual([]);
});

it.each([{ url: `${asset.url}.new` }, { size: 7 }, { sha256: "f".repeat(64) }, { sha512: "different" }])(
  "clears only stale Nightly blocks on identity change %#",
  async (change) => {
    const directory = await cacheDirectory();
    const partial = await UpdatePartial.open(directory, asset);
    await partial?.append(Buffer.from("ab"));
    await partial?.flush();
    await writeFile(join(directory, "other.part"), "unrelated");
    expect((await UpdatePartial.open(directory, { ...asset, ...change }))?.bytes).toBe(0);
    expect(await readdir(directory)).toEqual(["other.part"]);
    expect(await readFile(join(directory, "other.part"), "utf8")).toBe("unrelated");
  },
);

it("saves bounded checkpoints before exit and expires them on the next check", async () => {
  const directory = await cacheDirectory();
  const large = { ...asset, size: 10 * 1024 * 1024 };
  const partial = await UpdatePartial.open(directory, large);
  await partial?.append(Buffer.alloc(5 * 1024 * 1024));
  expect((await UpdatePartial.open(directory, large))?.bytes).toBe(4 * 1024 * 1024);
  for (const name of await readdir(directory)) await utimes(join(directory, name), 1, 1);
  expect((await UpdatePartial.open(directory, large))?.bytes).toBe(0);
  expect(await readdir(directory)).toEqual([]);
});

it("discards a previously saved prefix on a mismatched server response", async () => {
  const directory = await cacheDirectory();
  const partial = await UpdatePartial.open(directory, asset);
  await partial?.append(Buffer.from("ab"));
  await partial?.flush();
  const { fetch, run } = setup(partial);
  fetch.mockResolvedValueOnce(part("cdef", 2, { etag: '"new"' }));
  await expect(run()).rejects.toMatchObject({ kind: "verification" });
  expect(await readdir(directory)).toEqual([]);
});

it("resumes multiple interruptions at exact byte offsets and delivers one contiguous package", async () => {
  const { fetch, retry, run, protocol } = setup();
  fetch.mockResolvedValueOnce(part("ab")).mockResolvedValueOnce(part("c", 2)).mockResolvedValueOnce(part("def", 3));
  const result = run();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await result).toBe("abcdef");
  expect(fetch.mock.calls.map(([, init]) => init?.headers)).toEqual([
    {},
    { Range: "bytes=2-", "If-Range": etag },
    { Range: "bytes=3-", "If-Range": etag },
  ]);
  expect(retry.mock.calls).toEqual([
    [true, 2],
    [false, 2],
    [true, 3],
    [false, 3],
  ]);
  expect(protocol.unhandle).toHaveBeenCalledWith("https");
});

it.each([
  part("abcdef", 0),
  part("cdef", 2, { etag: '"other"' }),
  part("cdef", 2, { "content-range": "bytes 1-4/6" }),
  part("cdef", 2, { "content-length": "5" }),
  part("cdefg", 2),
])("rejects unsafe resume response %# without appending or retrying it", async (response) => {
  const { fetch, run, protocol } = setup();
  fetch.mockResolvedValueOnce(part("ab")).mockResolvedValueOnce(response);
  const rejected = expect(run()).rejects.toMatchObject({ kind: "verification" });
  await vi.advanceTimersByTimeAsync(1_000);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(protocol.unhandle).toHaveBeenCalledOnce();
});

it("bounds retries for network errors, temporary outages and timeouts", async () => {
  const { fetch, run, retry } = setup();
  fetch
    .mockImplementationOnce(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
        }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValue(new Error("offline"));
  const rejected = expect(run()).rejects.toMatchObject({ kind: "network", cause: new Error("offline") });
  await vi.advanceTimersByTimeAsync(41_000);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(retry.mock.calls).toEqual([
    [true, 0],
    [true, 0],
    [true, 0],
  ]);
});

it("reports a network failure even if the last retry received more bytes", async () => {
  const { fetch, run, retry } = setup();
  for (const [offset, text] of Array.from("abcd").entries()) fetch.mockResolvedValueOnce(part(text, offset));
  const rejected = expect(run()).rejects.toMatchObject({ kind: "network" });
  await vi.advanceTimersByTimeAsync(11_000);
  await rejected;
  expect(retry).toHaveBeenLastCalledWith(false, 3);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("respects the release service's retry delay without restarting the package", async () => {
  const { fetch, run } = setup();
  fetch
    .mockResolvedValueOnce(part("ab"))
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "60" } }))
    .mockResolvedValueOnce(part("cdef", 2));
  const result = run();
  await vi.advanceTimersByTimeAsync(60_999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe("abcdef");
  expect(fetch.mock.calls[2]?.[1]?.headers).toEqual({ Range: "bytes=2-", "If-Range": etag });
});

it.each([404, 410])("does not retry a withdrawn package (HTTP %i)", async (status) => {
  const { fetch, run, retry } = setup();
  fetch.mockResolvedValueOnce(new Response(null, { status }));
  await expect(run()).rejects.toMatchObject({ kind: "unavailable" });
  expect(retry).not.toHaveBeenCalled();
});

it("stops fetching when the updater cancels the response", async () => {
  const { fetch, run, request, protocol } = setup();
  fetch.mockResolvedValueOnce(part("ab"));
  await run(async () => {
    const reader = (await request()).body?.getReader();
    await reader?.read();
    await reader?.cancel();
    return "cancelled";
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledOnce();
  expect(protocol.unhandle).toHaveBeenCalledOnce();
});

it("leaves existing protocol handlers alone and forwards unrelated requests", async () => {
  const { fetch, run, protocol, request } = setup();
  protocol.isProtocolHandled.mockReturnValueOnce(true);
  expect(await run(async () => "cached")).toBe("cached");
  expect(protocol.handle).not.toHaveBeenCalled();
  expect(protocol.unhandle).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response("other"));
  expect(await run(async () => (await request(`${asset.url}.other`)).text())).toBe("other");
  expect(fetch).toHaveBeenCalledWith(expect.any(Request), { bypassCustomProtocolHandlers: true });
});

const githubAsset = {
  ...asset,
  url: "https://github.com/ramulus-ai/ramulus/releases/download/v1.0.0/Ramulus-1.0.0-mac-arm64.zip",
};
it("resumes a GitHub download across restarts using a fresh CDN URL and opaque ETag", async () => {
  const directory = await cacheDirectory();
  const partial = await UpdatePartial.open(directory, githubAsset);
  await partial?.append(Buffer.from("ab"));
  await partial?.flush();
  const { run, fetch: sessionFetch } = setup(await UpdatePartial.open(directory, githubAsset), githubAsset);
  const location = "https://release-assets.githubusercontent.com/file?temporary=1";
  const network = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.redirect(location, 302))
    .mockResolvedValueOnce(part("cdef", 2, { etag: '"opaque"' }));
  vi.stubGlobal("fetch", network);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  expect(await run()).toBe("abcdef");
  expect(sessionFetch).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledWith(
    location,
    expect.objectContaining({ redirect: "error", credentials: "omit", headers: { Range: "bytes=2-" } }),
  );
});
it.each([
  "http://release-assets.githubusercontent.com/file",
  "https://release-assets.githubusercontent.com.example.com/file",
  "https://user@objects.githubusercontent.com/file",
  "https://objects.githubusercontent.com:8080/file",
])("rejects an untrusted GitHub CDN redirect %s", async (location) => {
  const network = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.redirect(location, 302));
  vi.stubGlobal("fetch", network);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await expect(setup(undefined, githubAsset).run()).rejects.toMatchObject({ kind: "verification" });
  expect(network).toHaveBeenCalledOnce();
});
