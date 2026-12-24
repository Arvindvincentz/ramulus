import { releaseSettings, type VerifiedReleasePolicy } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { watchReleaseSettings } from "./release-settings.ts";

const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("spki", pair.publicKey));
  async function issue(revision: number) {
    const payload = JSON.stringify({
      schema: 1,
      ttlHours: 1,
      issuedAt: Date.now() - 1000,
      revision,
      disabled: ["mobileSwipeBack"],
      rules: [],
    });
    const bytes = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(payload),
    );
    return { payload, signature: b64(bytes) };
  }
  return { key, issue };
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("keeps authenticated settings across restart, rejects replay, and discards a stopped request", async () => {
  const { key, issue } = await signer();
  const current = await issue(4);
  const earlier = await issue(3);
  const receive = vi.fn<(entry: VerifiedReleasePolicy) => void>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(Response.json(earlier));
  vi.stubGlobal("fetch", fetcher);
  const stop = watchReleaseSettings(key, receive);
  try {
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1));
    const entry = receive.mock.calls[0]![0];
    expect(
      releaseSettings(entry.policy, { platform: "web", channel: "stable", version: "1", bucket: 50 }).mobileSwipeBack,
    ).toBe(false);
    expect(fetcher).toHaveBeenCalledWith(
      "https://releases.ramulus.dev/policy-v1.json",
      expect.objectContaining({ credentials: "omit", redirect: "error" }),
    );
  } finally {
    stop();
  }
  receive.mockClear();
  const end = watchReleaseSettings(key, receive);
  try {
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(receive.mock.calls.map(([c]) => c.policy.revision)).toEqual([4]);
  } finally {
    end();
  }
  fetcher.mockReturnValueOnce(new Promise<Response>(() => {}));
  const close = watchReleaseSettings(key, receive);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  close();
  expect(fetcher.mock.calls[2]?.[1].signal.aborted).toBe(true);
  expect(receive.mock.calls.map(([c]) => c.policy.revision)).toEqual([4, 4]);
});
