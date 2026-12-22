// Custom ACP Agent adapter factory, manifest builder, and bounded ACP initialize handshake tester.
import { Readable, Writable } from "node:stream";
import type * as acp from "@agentclientprotocol/sdk";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type {
  AccountSummary,
  AgentAdapter,
  AgentCapabilities,
  AuthMethodDescriptor,
  CustomAcpAgent,
  CustomAcpProbeResult,
  CustomAcpTestRequest,
  PermissionMode,
} from "@ramulus/core";
import {
  type AcpAgentConfig,
  type AcpPermissionLaunchSpec,
  acpCapabilities,
  buildDefaultAcpAuthMethods,
  createAcpAdapter,
} from "./acp.ts";
import { errorMessage } from "./internal/errors.ts";
import { redact } from "./internal/json.ts";
import type { ProbeLoginReport } from "./internal/probe.ts";
import { AgentProcess, resolveAgentLaunch, withTimeout } from "./internal/process.ts";
import type { AgentManifestEntry } from "./registry.ts";
import type { AdapterOptions } from "./types.ts";

const DEFAULT_CUSTOM_MODES: Record<PermissionMode, readonly string[]> = {
  "read-only": ["plan", "read-only", "readonly", "default", "ask"],
  ask: ["default", "ask", "manual", "approve"],
  auto: ["auto", "acceptEdits", "accept_edits", "smart", "smart_approve"],
  full: ["yolo", "bypassPermissions", "bypass_permissions", "bypass", "full", "trust-all", "auto_approve"],
};

function mergeModeCandidates(explicit: string | undefined, defaults: readonly string[]): readonly string[] {
  if (!explicit?.trim()) return defaults;
  const trimmed = explicit.trim();
  return [trimmed, ...defaults.filter((v) => v !== trimmed)];
}

function getCustomBaseUrlEnvVar(def: CustomAcpAgent): string | null {
  const raw = (def as CustomAcpAgent & { baseUrlEnvVar?: string | null }).baseUrlEnvVar;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function buildCustomAuthMethods(def: CustomAcpAgent): AuthMethodDescriptor[] {
  const loginCmd = def.loginArgs && def.loginArgs.length > 0 ? [def.command, ...def.loginArgs].join(" ") : null;
  if (def.apiKeyEnvVar) {
    return buildDefaultAcpAuthMethods(def.id, def.name, loginCmd, {
      provider: def.id,
      label: `${def.name} API Key (${def.apiKeyEnvVar})`,
      baseUrl: Boolean(getCustomBaseUrlEnvVar(def)),
    });
  }
  if (loginCmd) {
    return buildDefaultAcpAuthMethods(def.id, def.name, loginCmd);
  }
  return [];
}

/** Converts a persisted `CustomAcpAgent` definition into a full `AcpAgentConfig` for `createAcpAdapter`. */
export function buildCustomAcpConfig(def: CustomAcpAgent): AcpAgentConfig {
  const perms = def.permissions;
  const hasExplicitModes = Boolean(
    perms?.modes &&
      (perms.modes["read-only"]?.trim() ||
        perms.modes.ask?.trim() ||
        perms.modes.auto?.trim() ||
        perms.modes.full?.trim()),
  );
  const hasExplicitLaunchArgs = Boolean(
    perms?.launchArgs &&
      (perms.launchArgs["read-only"]?.length ||
        perms.launchArgs.ask?.length ||
        perms.launchArgs.auto?.length ||
        perms.launchArgs.full?.length),
  );
  const hasExplicitNativeModes = Boolean(perms?.nativeModes?.length);
  const hasAnyExplicitPerms = hasExplicitModes || hasExplicitLaunchArgs || hasExplicitNativeModes;

  const modes: AcpAgentConfig["modes"] = {};
  if (!hasAnyExplicitPerms) {
    modes["read-only"] = DEFAULT_CUSTOM_MODES["read-only"];
    modes.ask = DEFAULT_CUSTOM_MODES.ask;
    modes.auto = DEFAULT_CUSTOM_MODES.auto;
    modes.full = DEFAULT_CUSTOM_MODES.full;
  } else {
    for (const mode of ["read-only", "ask", "auto", "full"] as const) {
      const explicitMode = perms?.modes?.[mode]?.trim();
      if (explicitMode) {
        modes[mode] = mergeModeCandidates(explicitMode, DEFAULT_CUSTOM_MODES[mode]);
      } else if (perms?.nativeModes?.includes(mode)) {
        modes[mode] = DEFAULT_CUSTOM_MODES[mode];
      }
    }
  }

  const launchModes: Partial<Record<PermissionMode, AcpPermissionLaunchSpec>> = {};
  if (perms?.launchArgs?.["read-only"]?.length) launchModes["read-only"] = { args: perms.launchArgs["read-only"] };
  if (perms?.launchArgs?.ask?.length) launchModes.ask = { args: perms.launchArgs.ask };
  if (perms?.launchArgs?.auto?.length) launchModes.auto = { args: perms.launchArgs.auto };
  if (perms?.launchArgs?.full?.length) launchModes.full = { args: perms.launchArgs.full };

  const hasStandardInteractiveMode = Boolean(modes.ask || modes.auto || launchModes.ask || launchModes.auto);
  const nativeModes: readonly PermissionMode[] = perms?.nativeModes?.length
    ? perms.nativeModes
    : !hasAnyExplicitPerms || !hasStandardInteractiveMode
      ? ["auto"]
      : [];
  const authMethods = buildCustomAuthMethods(def);
  const loginCommand = def.loginArgs && def.loginArgs.length > 0 ? [def.command, ...def.loginArgs].join(" ") : null;

  const apiKeyEnvVar = def.apiKeyEnvVar;
  const baseUrlEnvVar = getCustomBaseUrlEnvVar(def);
  const probeLogin = apiKeyEnvVar
    ? async (_binary: string, env: NodeJS.ProcessEnv): Promise<ProbeLoginReport> => {
        const keyVar = apiKeyEnvVar;
        if (env[keyVar]?.trim()) {
          const endpoint = baseUrlEnvVar ? env[baseUrlEnvVar]?.trim() || null : null;
          const account: AccountSummary = {
            id: `${def.id}:api-key`,
            provider: def.id,
            source: "host_env",
            authKind: "api_key",
            status: "active",
            email: null,
            displayName: `${def.name} (${keyVar})`,
            orgOrWorkspace: null,
            plan: null,
            endpoint,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          };
          return {
            state: "ready",
            auth: {
              topology: def.authTopology,
              state: "authenticated",
              accounts: [account],
              activeAccountId: account.id,
              canSwitchAccount: false,
              canLogout: false,
              supportsIsolatedProfiles: def.isolateHome === true,
              methods: authMethods,
              manualCommand: loginCommand,
              lastCheckedAt: Date.now(),
            },
          };
        }
        return { state: "unknown" };
      }
    : undefined;

  const isWrapperRunner = def.distribution.kind === "npx" || def.distribution.kind === "uvx";

  return {
    id: def.id,
    name: def.name,
    custom: true,
    command: def.command,
    args: [...def.args],
    ...(isWrapperRunner ? { staticVersion: def.registryVersion ?? null } : {}),
    ...(Object.keys(def.env).length > 0 ? { defaultEnv: { ...def.env } } : {}),
    loginCommand,
    authTopology: def.authTopology,
    authMethods,
    supportsIsolatedProfiles: def.isolateHome === true,
    modelCatalog: def.modelCatalog,
    dynamicModelEffortOptions: def.modelCatalog,
    requireSafeCommandDiscovery: true,
    catalogTimeoutMs: 14_000,
    modes,
    ...(Object.keys(launchModes).length > 0 ? { launchModes } : {}),
    nativeModes,
    ...(probeLogin ? { probeLogin } : {}),
  };
}

/** Builds a declarative `AgentManifestEntry` for a persisted `CustomAcpAgent`. */
export function buildCustomAgentManifest(def: CustomAcpAgent): AgentManifestEntry {
  const loginCommand = def.loginArgs && def.loginArgs.length > 0 ? [def.command, ...def.loginArgs].join(" ") : null;
  const distTag =
    def.distribution.kind === "binary"
      ? "ACP Registry"
      : def.distribution.kind === "npx"
        ? "npx"
        : def.distribution.kind === "uvx"
          ? "uvx"
          : "Custom";
  const tags = [...new Set([...(def.tags.length > 0 ? def.tags : ["ACP", "Custom"]), distTag])];

  return {
    id: def.id,
    name: def.name,
    tagline:
      def.tagline.trim() ||
      (def.registryId
        ? `Installed from the official ACP Registry (${def.registryId})`
        : `Custom ACP Agent (${[def.command, ...def.args].join(" ")})`),
    category: "custom",
    tier: "custom",
    homepage: def.homepage,
    docsUrl: def.docsUrl,
    command: def.command,
    authTopology: def.authTopology,
    manualLoginCommand: loginCommand,
    tags,
    icon: def.icon ?? def.registryId ?? null,
    registryId: def.registryId,
    registryVersion: def.registryVersion,
    distributionKind: def.distribution.kind,
    installer: null,
    profile: {
      supported: def.isolateHome === true,
      ...(def.isolateHome ? { envVar: "HOME", usesXdg: true } : {}),
      defaultHomeRelPaths: [],
      cloneInclude: [],
      cloneExclude: [],
    },
    nativeEnv: {
      configFiles: [],
      apiKeyEnvVars: def.apiKeyEnvVar ? [def.apiKeyEnvVar] : [],
      gatewayEnvVars: getCustomBaseUrlEnvVar(def) ? [getCustomBaseUrlEnvVar(def) as string] : [],
      cloudAuthEnvVars: [],
    },
  };
}

/** Creates a live `AgentAdapter` for a persisted `CustomAcpAgent`. */
export function createCustomAcpAdapter(def: CustomAcpAgent, options: Partial<AdapterOptions> = {}): AgentAdapter {
  const resolved = { ...options, env: options.env ?? process.env };
  return createAcpAdapter(buildCustomAcpConfig(def), resolved);
}

/**
 * Runs a bounded, prompt-free ACP `initialize` handshake against an arbitrary command + args + env
 * so the user can verify connectivity before saving a Custom ACP Agent.
 */
export async function testCustomAcpConnection(
  req: CustomAcpTestRequest,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CustomAcpProbeResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const mergedEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env), ...req.env };

  const launch = await resolveAgentLaunch("custom-acp-test", req.command, { env: mergedEnv }).catch(() => null);
  if (!launch) {
    return {
      ok: false,
      resolvedBinary: null,
      agentName: null,
      agentTitle: null,
      version: null,
      protocolVersion: null,
      capabilities: null,
      authMethods: [],
      error: `Command not found on PATH: ${req.command}`,
      stderrTail: null,
      durationMs: Date.now() - startedAt,
    };
  }

  let proc: AgentProcess | undefined;
  const onParentAbort = () => {
    void proc?.terminate();
  };
  let conn: ReturnType<ReturnType<typeof client>["connect"]> | null = null;
  try {
    options.signal?.throwIfAborted();
    proc = new AgentProcess(launch.binary, [...req.args], {
      cwd: req.cwd?.trim() || process.cwd(),
      env: launch.env,
    });
    options.signal?.addEventListener("abort", onParentAbort, { once: true });
    const stream = ndJsonStream(
      Writable.toWeb(proc.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.child.stdout) as ReadableStream<Uint8Array>,
    );

    conn = client({ name: "ramulus" })
      .onRequest("session/request_permission", async () => ({ outcome: { outcome: "cancelled" as const } }))
      .onNotification("session/update", () => {})
      .connect(stream);

    void proc.exited.then((info) => conn?.close(new Error(info.error ?? `exit ${info.code ?? info.signal}`)));

    const init = await withTimeout(
      conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          auth: { terminal: true },
          elicitation: { form: {}, url: {} },
          plan: { items: true, markdown: true },
          session: {
            notices: {},
            compaction: {},
            configOptions: { boolean: {} },
          },
          subagents: {},
        } as unknown as acp.ClientCapabilities,
        clientInfo: { name: "ramulus", title: "Ramulus", version: "0.0.1" },
      }),
      timeoutMs,
      "ACP initialize handshake",
    );

    const acpCaps = init.agentCapabilities;
    const baseCaps = acpCapabilities({
      id: "custom-acp-test",
      name: init.agentInfo?.title || init.agentInfo?.name || req.command,
      command: req.command,
      args: req.args,
      loginCommand: null,
      modelCatalog: true,
      modes: DEFAULT_CUSTOM_MODES,
      nativeModes: ["auto"],
    });
    const acpCapsObj = (acpCaps ?? {}) as Record<string, unknown>;
    const acpCapsMeta = (acpCapsObj._meta ?? {}) as Record<string, unknown>;
    const sessionCapsObj = (acpCaps?.sessionCapabilities ?? {}) as Record<string, unknown>;
    const hasResumeSignal = acpCaps?.loadSession !== undefined || acpCaps?.sessionCapabilities !== undefined;
    const supportsImages = Boolean(acpCaps?.promptCapabilities?.image);
    const supportsEmbeddedContext = Boolean(acpCaps?.promptCapabilities?.embeddedContext);
    const supportsSystemPrompt = Boolean(sessionCapsObj.systemPrompt);
    const mcpCaps = acpCaps?.mcpCapabilities;
    const mergedCaps: AgentCapabilities = {
      ...baseCaps,
      resume: hasResumeSignal ? Boolean(acpCaps?.loadSession || acpCaps?.sessionCapabilities?.resume) : baseCaps.resume,
      fork: Boolean(sessionCapsObj.fork),
      nativeSessions: Boolean(acpCaps?.sessionCapabilities?.list),
      nativeTitles: Boolean(acpCaps?.sessionCapabilities?.list) || Boolean(baseCaps.nativeTitles),
      imageInput: supportsImages,
      attachments: {
        images: supportsImages,
        files: supportsEmbeddedContext,
      },
      mcpCapabilities: {
        http: Boolean(mcpCaps?.http),
        sse: Boolean(mcpCaps?.sse),
      },
      ...(supportsSystemPrompt && baseCaps.skillInjectionMode === "prompt-fallback"
        ? { skillInjectionMode: "acp-meta" as const }
        : {}),
      questions: Boolean(
        baseCaps.questions || acpCapsObj.elicitation || acpCapsMeta.elicitation || sessionCapsObj.elicitation,
      ),
    };

    const authMethods: AuthMethodDescriptor[] = (init.authMethods ?? []).map((method) => {
      const raw = method as Record<string, unknown>;
      const isTerminal = raw.type === "terminal";
      const terminalArgs =
        isTerminal && Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : undefined;
      return {
        id: method.id,
        channel: isTerminal ? ("auth_pty" as const) : ("acp_authenticate" as const),
        label: method.name || method.id,
        description: method.description ?? "",
        provider: "custom",
        remoteCompatible: true,
        recommendedForLocal: true,
        recommendedForRemote: !isTerminal,
        fields: [],
        ...(terminalArgs ? { terminalArgs } : {}),
      };
    });

    return {
      ok: true,
      resolvedBinary: launch.binary,
      agentName: init.agentInfo?.name ?? null,
      agentTitle: init.agentInfo?.title ?? null,
      version: init.agentInfo?.version ?? null,
      protocolVersion: typeof init.protocolVersion === "number" ? init.protocolVersion : null,
      capabilities: mergedCaps,
      authMethods,
      error: null,
      stderrTail: proc.stderrTail() ? redact(proc.stderrTail()) : null,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const stderr = proc?.stderrTail() ? redact(proc.stderrTail()) : null;
    return {
      ok: false,
      resolvedBinary: launch.binary,
      agentName: null,
      agentTitle: null,
      version: null,
      protocolVersion: null,
      capabilities: null,
      authMethods: [],
      error: redact(errorMessage(err)),
      stderrTail: stderr,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    options.signal?.removeEventListener("abort", onParentAbort);
    try {
      conn?.close();
    } catch {
      // ignore close errors
    }
    await proc?.terminate(200);
  }
}
