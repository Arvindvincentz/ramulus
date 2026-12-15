// Thin OSS docking helpers for managed Hosts (e.g. Cloud Sandbox Hosts):
//  1. `exportManagedIdentity`: opens/initializes the Host's single canonical Ed25519 identity
//     (`host_identity` in `host.db`) and Relay key (`<dataDir>/relay-key`) so external supervisors
//     never invent a second conflicting identity.
//  2. `loadManagedBootstrapFile`: reads `RAMULUS_MANAGED_BOOTSTRAP_FILE` written by a supervisor
//     after exchanging a single-use bootstrap token for a single-Host scoped `hostToken`.
//  3. `createStaticPolicyProvider`: wraps a `HostPolicyBaseline` payload in the OSS `HostPolicyProvider` SPI.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type CloudEntitlements, type CloudUser, HostPolicyBaseline, type HostPolicyProvider } from "@ramulus/core";
import { relayPublicKey } from "@ramulus/relay-transport";
import type { BootstrapManagedHostInput } from "../connections/cloud-account.ts";
import { createHostIdentity } from "../connections/identity.ts";
import { loadOrCreateRelayKey } from "../connections/relay-key.ts";
import { openDb } from "../storage/db.ts";

export interface ExportedManagedIdentity {
  hostId: string;
  dataEpoch: string;
  hostPublicKey: string;
  relayPublicKey: string;
  sandboxId?: string;
  proof?: string;
}

/**
 * Ensures the Host's canonical SQLite identity and Relay key exist and optionally signs
 * the canonical bootstrap proof (`ramulus-sandbox-bootstrap-v1:<sandboxId>:<hostId>:<dataEpoch>`).
 */
export async function exportManagedIdentity(dataDir: string, sandboxId?: string): Promise<ExportedManagedIdentity> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = openDb(join(dataDir, "host.db"));
  try {
    const id = createHostIdentity(db);
    const relayPrivateKey = await loadOrCreateRelayKey(dataDir);
    const rPub = relayPublicKey(relayPrivateKey);
    const trimmedSandboxId = sandboxId?.trim();
    const out: ExportedManagedIdentity = {
      hostId: id.identity.hostId,
      dataEpoch: id.identity.dataEpoch,
      hostPublicKey: id.identity.publicKey,
      relayPublicKey: rPub,
    };
    if (trimmedSandboxId) {
      const payload = new TextEncoder().encode(
        `ramulus-sandbox-bootstrap-v1:${trimmedSandboxId}:${id.identity.hostId}:${id.identity.dataEpoch}`,
      );
      out.sandboxId = trimmedSandboxId;
      out.proof = id.signRaw(payload);
    }
    return out;
  } finally {
    db.close();
  }
}

export interface LoadedManagedBootstrap {
  binding: BootstrapManagedHostInput;
  relayUrl?: string;
  relayRegistrationToken?: string;
  relayAccessToken?: string;
  gatewayUrl?: string;
  gatewayToken?: string;
  policy?: HostPolicyBaseline;
}

/**
 * Reads and validates a managed bootstrap JSON file written by an external Host supervisor.
 * Returns `null` when the file is absent or malformed so local OSS Host startup never crashes.
 */
export function loadManagedBootstrapFile(filePath: string): LoadedManagedBootstrap | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const controlPlaneOrigin =
    typeof obj.controlPlaneOrigin === "string" && obj.controlPlaneOrigin.trim()
      ? obj.controlPlaneOrigin.trim()
      : typeof obj.cloudApiUrl === "string" && obj.cloudApiUrl.trim()
        ? obj.cloudApiUrl.trim()
        : "";
  const accountId = typeof obj.accountId === "string" ? obj.accountId.trim() : "";
  const hostToken = typeof obj.hostToken === "string" ? obj.hostToken.trim() : "";
  const jwksJson =
    typeof obj.jwksJson === "string"
      ? obj.jwksJson
      : obj.jwks && typeof obj.jwks === "object"
        ? JSON.stringify(obj.jwks)
        : "";

  if (!controlPlaneOrigin || !accountId || !hostToken || !jwksJson) {
    return null;
  }

  const binding: BootstrapManagedHostInput = {
    controlPlaneOrigin,
    accountId,
    hostToken,
    jwksJson,
    ...(typeof obj.plan === "string" ? { plan: obj.plan as CloudUser["plan"] } : {}),
    ...(typeof obj.displayName === "string" ? { displayName: obj.displayName } : {}),
    ...(typeof obj.email === "string" || obj.email === null ? { email: obj.email as string | null } : {}),
    ...(obj.entitlements && typeof obj.entitlements === "object"
      ? { entitlements: obj.entitlements as CloudEntitlements }
      : {}),
    ...(typeof obj.entitlementsJwt === "string" ? { entitlementsJwt: obj.entitlementsJwt } : {}),
  };

  const policyParsed = obj.policy ? HostPolicyBaseline.safeParse(obj.policy) : null;

  return {
    binding,
    ...(typeof obj.relayUrl === "string" && obj.relayUrl.trim() ? { relayUrl: obj.relayUrl.trim() } : {}),
    ...(typeof obj.relayRegistrationToken === "string" && obj.relayRegistrationToken.trim()
      ? { relayRegistrationToken: obj.relayRegistrationToken.trim() }
      : {}),
    ...(typeof obj.relayAccessToken === "string" && obj.relayAccessToken.trim()
      ? { relayAccessToken: obj.relayAccessToken.trim() }
      : {}),
    ...(typeof obj.gatewayUrl === "string" && obj.gatewayUrl.trim() ? { gatewayUrl: obj.gatewayUrl.trim() } : {}),
    ...(typeof obj.gatewayToken === "string" && obj.gatewayToken.trim()
      ? { gatewayToken: obj.gatewayToken.trim() }
      : {}),
    ...(policyParsed?.success ? { policy: policyParsed.data } : {}),
  };
}

/** Wraps a static `HostPolicyBaseline` in the OSS `HostPolicyProvider` SPI interface. */
export function createStaticPolicyProvider(policy?: HostPolicyBaseline | null): HostPolicyProvider | undefined {
  if (!policy) return undefined;
  return {
    getBaseline: () => policy,
  };
}
