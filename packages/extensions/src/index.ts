import type {
  AgentAdapter,
  ExtensionManifest,
  ExtensionReadiness,
  HostAuditRecord,
  HostAuditSink,
  HostExternalAuthHook,
  HostExternalAuthResult,
  HostIdleObservation,
  HostPolicyBaseline,
  HostPolicyProvider,
} from "@ramulus/core";

export type {
  HostAuditRecord,
  HostAuditSink,
  HostExternalAuthHook,
  HostExternalAuthResult,
  HostIdleObservation,
  HostPolicyBaseline,
  HostPolicyProvider,
};

export const EXTENSION_CONTRACT_VERSION = 1 as const;
export const COMPUTER_EXTENSION_ID = "computer" as const;

export interface AgentExtension {
  manifest: ExtensionManifest & { kind: "agent" };
  adapter: AgentAdapter;
  close?(): Promise<void>;
}

export interface ComputerEndpointInfo {
  controlSocket: string | null;
  mediaSocket: string | null;
  binaryPath: string | null;
  platform: NodeJS.Platform;
  encoders: readonly string[];
}

export interface ComputerExtension {
  manifest: ExtensionManifest & { kind: "computer" };
  probe(signal: AbortSignal): Promise<ExtensionReadiness>;
  endpointInfo?(): ComputerEndpointInfo;
  close?(): Promise<void>;
}

type ComputerBackendFailure = "unavailable" | "target_lost" | "stale_frame" | "refused" | "input_unknown";

export class ComputerBackendError extends Error {
  readonly code: ComputerBackendFailure;

  constructor(code: ComputerBackendFailure, message: string) {
    super(message);
    this.name = "ComputerBackendError";
    this.code = code;
  }
}

/** In-process registrations provided by the trusted Host composition root. */
export type HostExtension = AgentExtension | ComputerExtension;

export function agentExtension(adapter: AgentAdapter, version: string): AgentExtension {
  return {
    manifest: {
      id: adapter.id,
      kind: "agent",
      name: adapter.name,
      version,
      contractVersion: EXTENSION_CONTRACT_VERSION,
    },
    adapter,
  };
}
