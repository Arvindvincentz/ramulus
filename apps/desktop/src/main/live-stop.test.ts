import type { DesktopLocalHostClient } from "@ramulus/client/desktop-main";
import type { RemoteHostBinding } from "@ramulus/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeLiveCapsuleAction, sanitizeLiveCapsuleStatePatch } from "./live-capsule.ts";
import { invokeDesktopStop, liveTarget } from "./live-stop.ts";

const transport = vi.hoisted(() => ({ send: vi.fn(), stop: vi.fn(), open: vi.fn() }));
vi.mock("@ramulus/client/remote-host", () => ({
  defaultRouteFetch: vi.fn(),
  createRemoteHostConnection: (binding: RemoteHostBinding) => {
    transport.open(binding.hostId);
    return { client: { computer: { emergencyStop: transport.send } }, stop: transport.stop };
  },
}));
vi.mock("electron", () => ({ BrowserWindow: vi.fn(), ipcMain: {}, nativeTheme: {}, screen: {} }));
const hostId = "8396208b-3e1d-43d9-b3d9-5eeb544220f7";
const dataEpoch = "c5132387-2cec-42c4-8198-7573424c97dc";
const grantId = "1c514d8c-6f26-4261-8ea0-00c49d4dc35a";
const scoped = (grant: string | null, id: string) =>
  `${encodeURIComponent(JSON.stringify([hostId, dataEpoch, grant]))}~${id}`;
const signal = new AbortController().signal;
function connection(enabled = true, id = grantId) {
  const emergencyStop = vi.fn(async (sessionId: string) => ({
    sessionId,
    requestId: "nonce",
    stoppedCount: 1,
    state: "stopped" as const,
  }));
  const readHostIdentity = vi.fn(async () => ({ hostId, dataEpoch }));
  const readHostConnections = vi.fn(async () => ({
    hosts: [
      {
        enabled,
        binding: {
          hostId,
          dataEpoch,
          grant: { id, capabilities: ["computer"], revokedAt: null, expiresAt: Date.now() + 10_000 },
        },
      },
    ],
  }));
  const client = {
    readHostIdentity,
    readHostConnections,
    computer: { emergencyStop },
  } as unknown as DesktopLocalHostClient;
  return { emergencyStop, client, readHostIdentity, readHostConnections };
}
beforeEach(() => {
  vi.clearAllMocks();
});
describe("bound Computer session stops", () => {
  it("keeps full paired IDs and never confuses two windows with a common prefix", () => {
    const a = scoped(grantId, "cs-a"),
      b = scoped(grantId, "cs-b");
    expect(a.slice(0, 128)).toBe(b.slice(0, 128));
    expect(a.length).toBeGreaterThan(128);
    expect(sanitizeLiveCapsuleStatePatch({ sessionId: a })).toEqual({ sessionId: a });
    expect(sanitizeLiveCapsuleAction({ kind: "emergency-stop", sessionId: b })).toEqual({
      kind: "emergency-stop",
      sessionId: b,
    });
    expect(liveTarget(b)).toEqual({ hostId, dataEpoch, grantId, rawId: "cs-b", sessionId: b });
  });
  it.each([
    "",
    "all",
    "%61ll",
    "garbage~all",
    "bad~cs-a",
    scoped(grantId, "all"),
    scoped(null, "%61ll"),
    scoped(null, "../all"),
    "x".repeat(4097),
  ])("rejects ambiguous capsule identities", (id) => {
    expect(liveTarget(id)).toBeNull();
    expect(sanitizeLiveCapsuleAction({ kind: "emergency-stop", sessionId: id })).toBeNull();
  });
  it("sends exactly one local session after an identity check, or all immediately without looking up peers", async () => {
    const local = connection();
    const a = scoped(null, "cs-a");
    expect(await invokeDesktopStop(local.client, a, "stop", signal, "nonce")).toMatchObject({
      state: "stopped",
      sessionId: a,
    });
    expect(local.emergencyStop).toHaveBeenCalledExactlyOnceWith("cs-a", "stop", signal, "nonce");
    await invokeDesktopStop(local.client, "all", "shortcut", signal, "nonce-2");
    expect(local.emergencyStop).toHaveBeenLastCalledWith("all", "shortcut", signal, "nonce-2");
    expect(local.readHostIdentity).toHaveBeenCalledOnce();
    expect(local.readHostConnections).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  });
  it("does not use a reinstalled Host or replaced device grant", async () => {
    const local = connection(true, "replacement");
    local.readHostIdentity.mockResolvedValue({ hostId, dataEpoch: "other" });
    for (const id of [scoped(null, "cs-a"), scoped(grantId, "cs-a")]) {
      await expect(invokeDesktopStop(local.client, id, "stop", signal, "nonce")).rejects.toThrow();
    }
    expect(local.emergencyStop).not.toHaveBeenCalled();
    expect(transport.open).not.toHaveBeenCalled();
  });
  it("closes the paired transport on both success and failure, never falling back to a local stop", async () => {
    const local = connection();
    const target = scoped(grantId, "cs-a");
    transport.send.mockResolvedValueOnce({ sessionId: "cs-a", requestId: "nonce", state: "stopped", stoppedCount: 1 });
    const ack = await invokeDesktopStop(local.client, target, "stop", signal, "nonce");
    expect(ack).toEqual({ sessionId: target, requestId: "nonce", state: "stopped", stoppedCount: 1 });
    expect(transport.send).toHaveBeenCalledExactlyOnceWith("cs-a", "stop", signal, "nonce");
    transport.send.mockRejectedValueOnce(new Error("offline"));
    await expect(invokeDesktopStop(local.client, target, "stop", signal, "retry")).rejects.toThrow("offline");
    expect(transport.stop).toHaveBeenCalledTimes(2);
    expect(local.emergencyStop).not.toHaveBeenCalled();
  });
});
