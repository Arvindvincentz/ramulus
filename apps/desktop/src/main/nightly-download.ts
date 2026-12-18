import { setTimeout as delay } from "node:timers/promises";
import type { Session } from "electron";
import type { NightlyPartial } from "./nightly-partial.ts";
import type { NightlyManifestAsset } from "./nightly-updates.ts";

const RETRY_DELAYS = [1_000, 3_000, 7_000];
const STALL_TIMEOUT = 30_000;
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

type Asset = Pick<NightlyManifestAsset, "url" | "size" | "sha256">;
type OnRetry = (retrying: boolean, received: number) => void;

export class NightlyDownloadError extends Error {
  readonly kind: "verification" | "network" | "unavailable";

  constructor(kind: NightlyDownloadError["kind"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

async function* readPackage(
  session: Session,
  asset: Asset,
  signal: AbortSignal,
  onRetry: OnRetry,
  partial?: NightlyPartial,
) {
  const etag = `"${asset.sha256}"`;
  let received = 0;
  let retries = 0;
  if (partial?.bytes) {
    for await (const data of partial.restore()) {
      signal.throwIfAborted();
      received += data.length;
      yield data;
    }
    onRetry(false, received);
  }
  while (received < asset.size) {
    signal.throwIfAborted();
    const attempt = new AbortController();
    const timeout = setTimeout(() => attempt.abort(), STALL_TIMEOUT);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let retryDelay = RETRY_DELAYS[retries];
    try {
      const response = await session.fetch(asset.url, {
        bypassCustomProtocolHandlers: true,
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([signal, attempt.signal]),
        headers: received ? { Range: `bytes=${received}-`, "If-Range": etag } : {},
      });
      reader = response.body?.getReader();
      if (!response.ok) {
        const message = `Nightly download HTTP ${response.status}`;
        if (!TRANSIENT_STATUS.has(response.status)) {
          const unavailable = response.status === 404 || response.status === 410;
          throw new NightlyDownloadError(unavailable ? "unavailable" : "network", message);
        }
        const seconds = Number(response.headers.get("retry-after"));
        if (Number.isSafeInteger(seconds) && seconds > 60) throw new NightlyDownloadError("network", message);
        if (retryDelay && Number.isSafeInteger(seconds)) retryDelay = Math.max(retryDelay, seconds * 1000);
        throw new Error(message);
      }
      if (
        !reader ||
        response.status !== (received ? 206 : 200) ||
        response.headers.get("etag") !== etag ||
        response.headers.get("content-length") !== String(asset.size - received) ||
        (received && response.headers.get("content-range") !== `bytes ${received}-${asset.size - 1}/${asset.size}`)
      ) {
        throw new NightlyDownloadError("verification", "Unexpected Nightly package response");
      }
      let reconnecting = retries > 0;
      while (received < asset.size) {
        timeout.refresh();
        const { done, value } = await reader.read();
        if (done) throw new Error("Nightly package ended early");
        if (received + value.length > asset.size)
          throw new NightlyDownloadError("verification", "Nightly package is too large");
        if (reconnecting) {
          onRetry(false, received);
          reconnecting = false;
        }
        received += value.length;
        if (received < asset.size) await partial?.append(value);
        yield value;
      }
      return;
    } catch (error) {
      await partial?.flush();
      if (signal.aborted || error instanceof NightlyDownloadError) throw error;
      if (retryDelay === undefined) {
        throw new NightlyDownloadError("network", "Nightly download interrupted", { cause: error });
      }
    } finally {
      clearTimeout(timeout);
      await reader?.cancel().catch(() => {});
    }
    onRetry(true, received);
    retries++;
    await delay(retryDelay, undefined, { signal });
  }
}

export async function downloadNightlyPackage(
  session: Session,
  asset: Asset,
  download: () => Promise<unknown>,
  onRetry: OnRetry,
  partial?: NightlyPartial,
): Promise<unknown> {
  const { protocol } = session;
  if (protocol.isProtocolHandled("https")) return download();
  const lifetime = new AbortController();
  let streamError: unknown;
  protocol.handle("https", (request) => {
    if (request.url !== asset.url || request.method !== "GET" || request.headers.has("range")) {
      return session.fetch(request, { bypassCustomProtocolHandlers: true });
    }
    const signal = AbortSignal.any([request.signal, lifetime.signal]);
    const chunks = readPackage(session, asset, signal, onRetry, partial);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await chunks.next();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        } catch (error) {
          streamError = error;
          controller.error(error);
        }
      },
      async cancel() {
        lifetime.abort();
        await chunks.return();
      },
    });
    return new Response(body, { headers: { "Content-Length": String(asset.size) } });
  });
  try {
    const downloaded = await download();
    await partial?.clear();
    return downloaded;
  } catch (error) {
    if (!(streamError instanceof NightlyDownloadError && streamError.kind === "network")) await partial?.clear();
    throw streamError ?? error;
  } finally {
    lifetime.abort();
    protocol.unhandle("https");
  }
}
