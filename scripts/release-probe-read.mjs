// Public GETs only. One budget covers the entire probe, including any pointer
// propagation checks. A failing CDN must not multiply retries by the asset count.
export class ProbeReadError extends Error {}

const transientCodes = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

export function probeReader(request, wait) {
  let remaining = 3;
  return async (url, options = {}, timeout = 20_000) => {
    for (let attempt = 0; ; attempt++) {
      let backoff = 0;
      let failure;
      try {
        const response = await request(url, { ...options, signal: AbortSignal.timeout(timeout) });
        const after = response.headers.get("retry-after");
        const transient = [502, 503, 504].includes(response.status);
        if (!transient && (response.status < 400 || after === null)) return response;
        await response.body?.cancel();
        failure = new ProbeReadError(`Unexpected HTTP ${response.status} for ${url}`);
        // Never shorten a server deadline or guess at an unsupported value.
        if (!transient || (after !== null && (!/^\d+$/.test(after) || Number(after) > 60))) throw failure;
        backoff = Number(after) * 1000;
      } catch (error) {
        if (error.name !== "TimeoutError" && !transientCodes.has(error.cause?.code)) throw error;
        failure = new ProbeReadError(`Public read failed for ${url}`, { cause: error });
      }
      if (!wait || !remaining || attempt >= 2) throw failure;
      remaining--;
      await wait(Math.max(backoff, (attempt + 1) * 1000));
    }
  };
}
