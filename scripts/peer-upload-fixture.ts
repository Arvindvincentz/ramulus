// Application-level WebSocket test for Node and browsers. Only run on the
// isolated bench Host. The PTY echoes numbered lines without executing them.
import type { HostClient } from "../packages/client/src/host-client.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function samples(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  if (!sorted.length) throw new Error("No samples");
  return {
    p50: sorted[Math.ceil(sorted.length / 2) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  };
}

export async function measureUploads(
  client: HostClient,
  workspaceId: string,
  projectId: string,
  seq: number,
  parallel: number,
  read: () => Promise<number>,
  round = 1,
  duplex = false,
  previews: readonly { name: string; hash: string }[] = [],
  armDip?: () => void | Promise<void>,
) {
  const deadline = AbortSignal.timeout(90_000);
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, deadline]);
  const batch = await Promise.all(
    Array.from({ length: parallel }, async (_, index) => {
      const data = new Uint8Array(4 * 1024 * 1024);
      for (let off = 0; off < data.length; off += 65536) crypto.getRandomValues(data.subarray(off, off + 65536));
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      const expected = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
      return { data, expected, name: `upload-${round}-${index}.bin` };
    }),
  );
  const term = await client.createTerminal(
    workspaceId,
    { cols: 80, rows: 24, lifecycle: "task", command: "stty -echo && printf 'upload-%s\\n' ready && exec cat" },
    signal,
  );
  let out = "";
  const sent: number[] = [];
  const echoes: number[] = [];
  let ready = false;
  let opened = false;
  const name = `Upload test ${round}`;
  const events: number[] = [];
  const watch = (async () => {
    for await (const event of client.observe(seq, signal, () => {
      opened = true;
    })) {
      if (event.type === "project.upserted" && event.project.id === projectId && event.project.name === name)
        events.push(performance.now());
    }
  })();
  const output = (data: string) => {
    out += data;
    if (out.includes("upload-ready")) ready = true;
    const lines = out.split("\n");
    out = lines.pop() ?? "";
    for (const line of lines) {
      const index = line.match(/^trial-(\d+)\r?$/)?.[1];
      if (index === undefined) continue;
      const start = sent[Number(index)];
      if (start === undefined || Number(index) !== echoes.length) throw new Error("Unexpected terminal order");
      echoes.push(Math.round(performance.now() - start));
    }
  };
  let channel: ReturnType<NonNullable<HostClient["connectTerminal"]>> | undefined;
  const echo = duplex
    ? new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        channel = client.connectTerminal?.(
          term.id,
          {
            onOpen: (mode) => {
              if (mode !== "duplex") reject(new Error("Terminal duplex unavailable"));
            },
            onData: (data) => {
              try {
                output(data);
                channel?.ack(data.length);
              } catch (error) {
                reject(error);
              }
            },
            onExit: () => reject(new Error("Early terminal exit")),
            onClose: () => {
              if (!signal.aborted) reject(new Error("Early terminal close"));
            },
          },
          { signal },
        );
        if (!channel) reject(new Error("Missing terminal implementation"));
      })
    : (async () => {
        for await (const item of client.streamTerminal(term.id, signal)) {
          if (item.type === "data") output(item.data);
        }
      })();
  const failure = Promise.race([watch, echo]).then(() => {
    throw new Error("Unexpected stream end");
  });
  void failure.catch(() => {});
  async function until(check: () => boolean) {
    const start = performance.now();
    while (!check()) {
      if (performance.now() - start > 15000) throw new Error("Missing terminal or event response");
      await Promise.race([sleep(20), failure]);
    }
  }
  try {
    await until(() => ready && opened);
    const armStart = performance.now();
    if (armDip) await armDip();
    const started = performance.now();
    const armMs = Math.ceil(started - armStart);
    let busy = true;
    const ended: number[] = [];
    const downloaded: number[] = [];
    const downloads = Promise.all(
      previews.map(async ({ name, hash }) => {
        const file = await client.readFilePreview(workspaceId, name, signal);
        downloaded.push(Math.round(performance.now() - started));
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
        if (hash !== Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(""))
          throw new Error("Concurrent preview mismatch");
        return file.size;
      }),
    );
    const uploads = Promise.all(
      batch.map(async ({ data, name, expected }) => {
        const ref = await client.uploadAttachment?.(
          workspaceId,
          { kind: "file", mime: "application/octet-stream", data, name },
          signal,
        );
        ended.push(Math.round(performance.now() - started));
        if (!ref || ref.size !== data.length || ref.sha256 !== expected || ref.name !== name)
          throw new Error("Upload mismatch");
        return { id: ref.id, expected };
      }),
    );
    const files = Promise.all([uploads, downloads]).finally(() => {
      busy = false;
    });
    void files.catch(() => {});
    const reads: Promise<number>[] = [];
    const writes: Promise<void>[] = [];
    let issued = 0;
    let receipt: Promise<number> | undefined;
    while (busy) {
      // Schedule against a monotonic clock to avoid accumulating drift.
      await sleep(Math.max(1, started + (sent.length + 1) * 250 - performance.now()));
      if (!busy) break;
      const probe = read();
      reads.push(probe);
      void probe.catch(() => {});
      const n = sent.length;
      sent.push(performance.now());
      if (duplex && channel?.mode !== "duplex") throw new Error("Unexpected terminal fallback");
      const data = `trial-${n}\r`;
      const input = channel ? channel.sendInput(data) : client.terminalInput(term.id, data);
      writes.push(input);
      void input.catch(() => {});
      if (!receipt) {
        issued = performance.now();
        receipt = client.command("project.rename", { projectId, name }, `upload-rename-${round}`).then((r) => {
          if (r.status !== "accepted") throw new Error("Rename failed");
          return Math.round(performance.now() - issued);
        });
        void receipt.catch(() => {});
      }
    }
    const [stored, received] = await files;
    await Promise.all(writes);
    const delays = await Promise.all(reads);
    if (!receipt) throw new Error("Transfer ended before first sample");
    const commandMs = await receipt;
    await until(() => echoes.length === sent.length && events.length > 0);
    if (events.length !== 1 || events[0] === undefined) throw new Error("Unexpected project events");
    const totalMs = Math.max(ended.at(-1) ?? 0, downloaded.at(-1) ?? 0);
    if (sent.length < Math.floor(totalMs / 250) * 0.9) throw new Error("Insufficient upload samples");
    return {
      stored,
      duplex,
      round,
      totalMs,
      ...(previews.length ? { downloaded, downloadBytes: received.reduce((n, x) => n + x, 0) } : {}),
      ended,
      verifiedBytes: batch.reduce((sum, item) => sum + item.data.length, 0),
      reads: delays.length,
      grants: samples(delays),
      echoes: echoes.length,
      terminal: samples(echoes),
      ...(armDip ? { armMs } : {}),
      ...(previews.length
        ? { maxCadenceSlipMs: Math.max(0, ...sent.map((at, i) => Math.round(at - started - 250 * (i + 1)))) }
        : {}),
      // Keep the send offsets as well as the delays. A delayed response
      // can arrive well after the network recovers.
      ...(previews.length ? { probes: sent.map((at, i) => [Math.round(at - started), echoes[i], delays[i]]) } : {}),
      commandMs,
      eventMs: Math.round(events[0] - issued),
    };
  } finally {
    stop.abort();
    channel?.close();
    await Promise.allSettled([watch, echo]);
    await client.closeTerminal(term.id);
  }
}
