import type { ConnectionReview, HostConnections, RemoteHostBinding } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHostBindings } from "./host-bindings.ts";

const invitationCode = "a".repeat(43);
const deviceToken = "b".repeat(43);
const expiresAt = Date.now() + 60_000;
const pending: ConnectionReview = {
  invitation: {
    id: "invitation",
    code: invitationCode,
    expiresAt,
    hostId: "remote",
    dataEpoch: "epoch",
    publicKey: "host_key",
    routes: [{ kind: "lan", origin: "https://lan.example" }],
  },
  preview: {
    id: "invitation",
    name: "Studio",
    expiresAt,
    hostId: "remote",
    scope: "selected_workspaces",
    workspaceIds: ["workspace"],
    capabilities: ["read"],
    paths: ["lan"],
  },
  input: {
    id: "invitation",
    code: invitationCode,
    name: "Device",
    deviceToken,
    devicePublicKey: "device_key",
    proof: "device_proof",
  },
};
const binding: RemoteHostBinding = {
  hostId: pending.invitation.hostId,
  dataEpoch: pending.invitation.dataEpoch,
  publicKey: pending.invitation.publicKey,
  routes: pending.invitation.routes,
  name: pending.preview.name,
  grant: {
    id: "grant",
    name: pending.input.name,
    devicePublicKey: pending.input.devicePublicKey,
    expiresAt,
    scope: "selected_workspaces",
    workspaceIds: pending.preview.workspaceIds,
    capabilities: pending.preview.capabilities,
    paths: pending.preview.paths,
    revokedAt: null,
  },
  token: deviceToken,
  mode: "auto",
};

it("shares one review with Desktop, recovers it, and keeps secrets out of the CLI listing", async () => {
  let state: HostConnections = { hosts: [], reviews: [], revision: 0 };
  const registry = {
    read: async () => structuredClone(state),
    update: async (modify: (current: HostConnections) => HostConnections) => {
      state = modify(structuredClone(state));
      return structuredClone(state);
    },
  };
  state.reviews.push(pending);
  const cli = createHostBindings(registry);
  const id = pending.invitation.id;
  expect(await cli.attempt(id)).toEqual({ alias: "Studio", pending });
  const list = await cli.list();
  expect(list.pending).toMatchObject([
    { attemptId: id, displayFingerprint: "HOST · KEY", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
  ]);
  expect(JSON.stringify(list)).not.toContain(invitationCode);
  expect(JSON.stringify(list)).not.toContain(deviceToken);
  expect(await cli.complete(id, binding)).toEqual(binding);
  expect(await cli.complete(id, binding)).toEqual(binding);
  await expect(cli.complete(id, { ...binding, grant: { ...binding.grant, id: "other" } })).rejects.toThrow();
  expect((await cli.list()).pending).toHaveLength(0);
  await expect(cli.use("studio", "tailscale")).rejects.toThrow();
  const target = await cli.use("studio", "lan");
  expect((await cli.list(target)).active).toBe("studio");
  expect(state.hosts[0]?.binding.mode).toBe("lan");
  await cli.forget("studio");
  expect(await cli.list()).toEqual({ active: "local", hosts: [], pending: [] });
  await expect(cli.attempt(id)).rejects.toThrow();
});
