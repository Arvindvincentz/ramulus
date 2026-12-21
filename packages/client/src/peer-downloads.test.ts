import { describe, expect, it, vi } from "vitest";
import { PeerDownloadHistory, readWithStandby } from "./peer-downloads.ts";

describe("Native Peer Relay file reads", () => {
  const size = 4 * 1024 * 1024;
  it("uses recent complete samples to choose the faster carrier for a known large download", () => {
    const history = new PeerDownloadHistory();
    history.record("file", "ws", size, 310, 1);
    history.record("file", "udp", size, 510, 2);
    history.record("file", "udp", size, 470, 3);
    expect(history.preferWebSocket("file", 3)).toBe(false);
    history.record("file", "udp", size, 240, 4);
    expect(history.preferWebSocket("file", 4)).toBe(true);
    expect(history.preferWebSocket("new", 4)).toBe(false);
    expect(history.preferWebSocket("file", 60_004)).toBe(false);
    history.record("file", "ws", size, 420, 5);
    expect(history.preferWebSocket("file", 5)).toBe(false);
  });
  it("requires three matching Direct completions and existing unmetered WebSocket evidence", () => {
    const h = new PeerDownloadHistory();
    const channel = vi.fn();
    const other = vi.fn();
    h.record("file", channel, size, 600, 10, "v1");
    h.record("file", channel, size, 580, 20, "v1");
    h.record("file", channel, size, 620, 30, "v1");
    expect(h.preferWebSocket("file", 40, channel)).toBe(false);
    h.record("file", "ws", size, 400, 50, "v1");
    expect(h.preferWebSocket("file", 60, channel)).toBe(true);
    expect(h.preferWebSocket("file", 60, other)).toBe(false);
    expect(h.preferWebSocket("file", 60)).toBe(false);
    expect(h.preferWebSocket("other", 60, channel)).toBe(false);
    expect(h.preferWebSocket("file", 0, channel)).toBe(false);
    expect(h.preferWebSocket("file", 60_010, channel)).toBe(false);
    h.record("file", "ws", size, 540, 70, "v1");
    expect(h.preferWebSocket("file", 80, channel)).toBe(false);
  });

  it.each([
    "fewer",
    "channel",
    "size",
    "file",
    "version",
    "untagged",
    "metered",
    "close",
    "faster",
    "stale",
    "small",
  ] as const)("does not divert a Direct read with incomparable evidence (%s)", (mode) => {
    const h = new PeerDownloadHistory();
    const send = vi.fn();
    const bytes = mode === "small" ? 524287 : size;
    h.record(
      "a",
      "ws",
      bytes,
      mode === "faster" ? 130 : mode === "close" ? 70 : 50,
      10,
      mode === "metered" ? undefined : "v1",
    );
    h.record("a", send, bytes, mode === "close" ? 85 : 100, 20, "v1");
    h.record("a", send, bytes, mode === "close" ? 85 : 110, 30, "v1");
    if (mode !== "fewer")
      h.record(
        mode === "file" ? "b" : "a",
        mode === "channel" ? vi.fn<typeof fetch>() : send,
        mode === "size" ? bytes - 1 : bytes,
        100,
        40,
        mode === "version" ? "v2" : mode === "untagged" ? undefined : "v1",
      );
    expect(h.preferWebSocket("a", mode === "stale" ? 60010 : 50, send)).toBe(false);
  });

  it("does not use a size learned on Direct to authorize an unmeasured Relay trial", () => {
    const h = new PeerDownloadHistory();
    const send = vi.fn<typeof fetch>();
    for (let i = 0; i < 3; i++) {
      h.record("other", "udp", size, 110, 10 + i);
      h.record("private", send, size, 250, 20 + i, "v1");
    }
    expect(h.preferWebSocket("private", 30)).toBe(false);
    expect(h.preferWebSocket("private", 30, send)).toBe(false);
    h.record("private", "ws", size, 40, 40, "v1");
    expect(h.preferWebSocket("private", 50, send)).toBe(true);
    h.record("private", send, 32, 5, 55, "v2");
    expect(h.preferWebSocket("private", 60, send)).toBe(false);
  });
  it("limits the post-recovery preference to this file, channel and 30 seconds", () => {
    const history = new PeerDownloadHistory();
    const channel = vi.fn();
    history.markRescued(channel, "a", 100);
    expect(history.recentlyRescued(channel, "a", 101)).toBe(true);
    expect(history.recentlyRescued(channel, "b", 101)).toBe(false);
    expect(history.recentlyRescued(vi.fn(), "a", 101)).toBe(false);
    expect(history.recentlyRescued(channel, "a", 30100)).toBe(false);
  });
  it("samples an unmeasured standby once and does not make small reads follow the bulk preference", () => {
    const history = new PeerDownloadHistory();
    for (let i = 0; i < 3; i++) history.record("file", "udp", size, 300, 1);
    expect(history.preferWebSocket("file", 2)).toBe(true);
    history.record("file", "ws", size, 305, 3);
    expect(history.preferWebSocket("file", 4)).toBe(false);
    history.record("file", "udp", 512, 3, 5);
    expect(history.preferWebSocket("file", 6)).toBe(false);
  });
});

describe("Verified binary suffix", () => {
  const total = 1024 * 1024;
  const offset = 64 * 1024;
  const content = new Uint8Array(total).fill(21);
  content.fill(37, 0, offset);
  const source = () =>
    new Headers({
      "content-length": String(total),
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
      etag: 'W/"preview-version"',
      "x-ramulus-host-id": "host",
      "x-ramulus-data-epoch": "epoch",
      "x-ramulus-relay-metered": "0",
    });
  function history() {
    const h = new PeerDownloadHistory();
    h.record("image", "ws", total, 200, 100, 'W/"preview-version"', new Blob([content]));
    return h;
  }
  it.each(["fresh", "metered", "host", "epoch", "encoded", "range", "stale", "small", "large", "different", "new"])(
    "requires matching unmetered measurements (%s)",
    (mode) => {
      const headers = source();
      if (mode === "metered") headers.set("x-ramulus-relay-metered", "1");
      if (mode === "host") headers.delete("x-ramulus-host-id");
      if (mode === "epoch") headers.delete("x-ramulus-data-epoch");
      if (mode === "encoded") headers.set("content-encoding", "gzip");
      if (mode === "range") headers.set("content-range", "bytes 0-4/10");
      if (mode === "different") headers.set("etag", '"changed"');
      if (mode === "small" || mode === "large")
        headers.set("content-length", String(mode === "small" ? 100 : 7 * total));
      const plan = history().resumePlan(mode === "new" ? "unknown" : "image", headers, mode === "stale" ? 60100 : 101);
      expect(plan?.delayMs).toBe(mode === "fresh" ? 1000 : undefined);
    },
  );
  it.each(["disconnected", "cancelled", "identity", "during-range"] as const)(
    "distinguishes mid-body transport failure from cancellation (%s)",
    async (scenario) => {
      const headers = source();
      const plan = history().resumePlan("image", headers, 101);
      if (!plan) throw new Error("Missing measured plan");
      await plan.digest;
      let fail!: () => void;
      const controller = new AbortController();
      const original = new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(content.subarray(0, offset));
            fail = () =>
              c.error(new Error(scenario === "identity" ? "invalid identity" : "Relay channel disconnected"));
          },
        }),
        { headers },
      );
      const open = vi.fn(async (start: number) => {
        if (scenario === "during-range") fail();
        const out = source();
        out.set("content-range", `bytes ${start}-${total - 1}/${total}`);
        out.set("content-length", String(total - start));
        return new Response(content.subarray(start), { status: 206, headers: out });
      });
      const result = readWithStandby(
        original,
        scenario === "during-range" ? plan : { ...plan, delayMs: 60_000 },
        controller.signal,
        open,
        undefined,
        (error) => error instanceof Error && error.message === "Relay channel disconnected",
      );
      if (scenario !== "during-range")
        setTimeout(() => {
          if (scenario === "cancelled") controller.abort();
          else fail();
        }, 10);
      if (scenario === "identity" || scenario === "cancelled") {
        await expect(result).rejects.toBeDefined();
        expect(open).not.toHaveBeenCalled();
        return;
      }
      const data = await result;
      expect(data.size).toBe(total);
      expect(open).toHaveBeenCalledOnce();
      expect(open.mock.calls[0]?.[0]).toBe(offset);
    },
  );
  it("negotiates first reads only with a matching unmetered Host instance and current RTT", () => {
    const h = new PeerDownloadHistory();
    const headers = source();
    const capability = { instanceId: "i1", relayMs: 50 };
    expect(h.resumePlan("file", headers, 0, capability)).toBeUndefined();
    headers.set("x-ramulus-instance-id", "i1");
    expect(h.resumePlan("file", headers, 0)).toBeUndefined();
    expect(h.resumePlan("file", headers, 0, { ...capability, relayMs: NaN })).toBeUndefined();
    expect(h.resumePlan("file", headers, 0, { ...capability, instanceId: "i2" })).toBeUndefined();
    expect(h.resumePlan("file", headers, 0, capability)).toMatchObject({ digest: "host", delayMs: 1200 });
    expect(h.resumePlan("file", headers, 0, { ...capability, relayMs: 350 })).toMatchObject({
      digest: "host",
      delayMs: 2100,
    });
    headers.set("x-ramulus-relay-metered", "1");
    expect(h.resumePlan("file", headers, 0, capability)).toBeUndefined();
  });
  it.each([
    "ok",
    "partial-digest",
    "changed-suffix",
    "missing",
    "wrong-instance",
    "invalid",
    "changed-version",
  ] as const)("validates first-read representation integrity before discarding a live body (%s)", async (scenario) => {
    const headers = source();
    headers.set("x-ramulus-instance-id", "i1");
    const h = new PeerDownloadHistory();
    const plan = h.resumePlan("new", headers, 0, { instanceId: "i1", relayMs: 55 });
    if (!plan) throw new Error("Missing Host resume plan");
    const digestBytes = await crypto.subtle.digest(
      "SHA-256",
      scenario === "partial-digest" ? content.subarray(offset) : content,
    );
    const digest = `sha-256=:${btoa(String.fromCharCode(...new Uint8Array(digestBytes)))}:`;
    let finish!: () => void;
    const cancel = vi.fn();
    const original = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(content.subarray(0, offset));
          finish = () => {
            c.enqueue(content.subarray(offset));
            c.close();
          };
        },
        cancel,
      }),
      { headers },
    );
    const recovered = vi.fn();
    const send = vi.fn(async (start: number) => {
      if (scenario !== "ok") setTimeout(finish, 25);
      const reply = new Headers(headers);
      reply.set("content-length", String(total - start));
      reply.set("content-range", `bytes ${start}-${total - 1}/${total}`);
      if (scenario !== "missing") reply.set("repr-digest", scenario === "invalid" ? "sha-256=:invalid:" : digest);
      if (scenario === "wrong-instance") reply.set("x-ramulus-instance-id", "i2");
      if (scenario === "changed-version") reply.set("etag", 'W/"new-version"');
      const suffix = content.slice(start);
      if (scenario === "changed-suffix") suffix[0] = 1;
      return new Response(suffix, { headers: reply, status: 206 });
    });
    const result = await readWithStandby(
      original,
      // The probe delay also sets the suffix deadline. A successful rescue
      // must have time to read and hash the full body on a busy runner.
      scenario === "ok" ? plan : { ...plan, delayMs: 5 },
      new AbortController().signal,
      send,
      recovered,
    );
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toBe(offset);
    expect(recovered).toHaveBeenCalledTimes(scenario === "ok" ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(scenario === "ok" ? 1 : 0);
    expect(result.size).toBe(total);
    expect(new Uint8Array(await result.arrayBuffer()).every((v, i) => v === content[i])).toBe(true);
  });
  it.each([
    "success",
    "corrupt",
    "stale",
    "host",
    "metered",
    "wrong-range",
    "short",
    "oversize",
    "full",
    "failed",
    "abort",
    "fast",
  ] as const)("never mixes inconsistent content (%s)", async (scenario) => {
    const plan = history().resumePlan("image", source(), 101);
    if (!plan) throw new Error("Missing measured plan");
    await plan.digest;
    const stop = new AbortController();
    let deliver!: () => void;
    const cancel = vi.fn();
    const primary = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(content.subarray(0, offset));
          deliver = () => {
            controller.enqueue(content.subarray(offset));
            controller.close();
          };
        },
        cancel,
      }),
      { headers: source() },
    );
    if (scenario === "fast") deliver();
    let requested: number | undefined;
    const recovered = vi.fn();
    const result = readWithStandby(
      primary,
      scenario === "success" ? plan : { ...plan, delayMs: 5 },
      stop.signal,
      async (start) => {
        requested = start;
        if (scenario === "abort") {
          stop.abort();
          return;
        }
        if (scenario !== "success") setTimeout(deliver, 20);
        if (scenario === "failed") throw new TypeError("unavailable");
        const headers = source();
        headers.set("content-length", String(total - start));
        headers.set("content-range", `bytes ${start}-${total - 1}/${total}`);
        if (scenario === "wrong-range") headers.set("content-range", "bytes 0-9/10");
        if (scenario === "stale") headers.set("etag", '"replacement"');
        if (scenario === "host") headers.set("x-ramulus-host-id", "other");
        if (scenario === "metered") headers.set("x-ramulus-relay-metered", "1");
        const length = total - start + (scenario === "short" ? -1 : scenario === "oversize" ? 1 : 0);
        const bytes = new Uint8Array(length).fill(scenario === "corrupt" ? 9 : 21);
        return new Response(bytes, { status: scenario === "full" ? 200 : 206, headers });
      },
      recovered,
    );
    if (scenario === "abort") {
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      return;
    }
    const blob = await result;
    expect(requested).toBe(scenario === "fast" ? undefined : offset);
    expect(blob.size).toBe(total);
    expect(new Uint8Array(await blob.arrayBuffer()).every((v, i) => v === content[i])).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(scenario === "success" ? 1 : 0);
    expect(recovered).toHaveBeenCalledTimes(scenario === "success" ? 1 : 0);
  });
});
