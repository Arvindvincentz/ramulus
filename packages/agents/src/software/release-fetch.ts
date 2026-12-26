import { setTimeout as delay } from "node:timers/promises";

// Only read-only requests may be replayed. Share the caller's deadline and
// let it cancel both the backoff and the second request.
export async function fetchRelease(
  url: string,
  options: {
    signal: AbortSignal;
    method?: "HEAD" | "GET";
    redirect?: "error" | "follow" | "manual";
    headers?: Record<string, string>;
  },
): Promise<Response> {
  const { signal } = options;
  signal.throwIfAborted();
  let wait = 400;
  try {
    const response = await fetch(url, options);
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter) {
      const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      if (!Number.isFinite(ms) || ms > 2500) return response;
      wait = Math.max(wait, ms);
    }
    await response.body?.cancel();
  } catch (error) {
    signal.throwIfAborted();
    const code = (error as { cause?: NodeJS.ErrnoException })?.cause?.code;
    if (
      !code ||
      ![
        "EAI_AGAIN",
        "ECONNRESET",
        "ETIMEDOUT",
        "ERR_SSL_UNEXPECTED_EOF_WHILE_READING",
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_SOCKET",
      ].includes(code)
    ) {
      throw error;
    }
  }
  await delay(wait, undefined, { signal });
  return fetch(url, options);
}
