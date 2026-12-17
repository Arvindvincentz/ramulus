// Host pairing, capacity, scheduling recommendation, Peer Hosts, and local service control CLI commands.
import { networkInterfaces } from "node:os";
import { encodeHostInvitation, encodeHostInvitationWebLink } from "@ramulus/client/remote-host";
import {
  formatHostPublicKeyFingerprint,
  InviteRequest,
  type RemoteAccessStatus,
  UpdateDeviceGrant,
} from "@ramulus/core";
import { flagBool, flagList, flagStr, readPayloadText } from "../framework/args.ts";
import { isAgentMode, localBaseUrl, openLocalClient, ramulusHome, resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { runHostAccessCommand } from "../host-access.ts";
import { createHostBindings } from "../host-bindings.ts";
import { runLocalHostCommand } from "../host-service.ts";
import { cliText } from "../i18n.ts";

function lanAddresses(port: string): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => `http://${i?.address}:${port}`);
}

export function registerHostCommands(registry: CommandRegistry): void {
  // ── host (+ capacity, recommend, peer *, plus existing host-access & host-service) ──
  registry.register({
    family: "host",
    subcommand: "capacity",
    summary: "Show Host slot utilization, executor capacity, and platform tags",
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.capacity) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Host capacity is not supported by this Host",
          });
        }
        const cap = await target.client.capacity();
        return {
          data: cap,
          hostId: cap.hostId,
          renderText: () => {
            const slots =
              cap.slots.hostLimit !== null
                ? `slots ${cap.slots.hostUsed}/${cap.slots.hostLimit}`
                : `active ${cap.slots.hostUsed}`;
            const queue =
              cap.slots.queueLimit !== null
                ? ` · queue ${cap.slots.queueUsed}/${cap.slots.queueLimit}`
                : cap.slots.queueUsed > 0
                  ? ` · queue ${cap.slots.queueUsed}`
                  : "";
            return `Host ${cap.hostId} (${cap.platform.os}/${cap.platform.arch}) · ${slots}${queue}`;
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "recommend",
    flags: [
      { name: "executor", type: "string", description: "Executor ID" },
      { name: "preferred-host", type: "string", description: "Preferred Host ID" },
    ],
    summary: "Get scheduling recommendation across local Host and enabled Peer Hosts",
    usage: "ramulus host recommend [--executor <id>] [--preferred-host <id>] [--json]",
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const exec = flagStr(parsed, "executor");
        const pref = flagStr(parsed, "preferred-host");
        if (!target.client.schedulingRecommend) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Scheduling recommendation is not supported by this Host",
          });
        }
        const rec = await target.client.schedulingRecommend({
          ...(exec ? { executor: exec } : {}),
          ...(pref ? { preferredHostId: pref } : {}),
        });
        return {
          data: rec,
          renderText: () =>
            `Recommended: ${rec.hostName} (${rec.hostId}) score=${rec.score}${rec.availableHostSlots !== null ? ` slots=${rec.availableHostSlots}` : ""} reasons=[${rec.reasons.join("; ")}]`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "peer list",
    summary: "List configured Peer Hosts (local operator only)",
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.peerHosts)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Peer management requires local operator mode.",
          });
        const peers = await target.client.peerHosts.list();
        return {
          data: peers,
          renderText: () =>
            peers
              .map((p) => `${p.hostId}  ${p.alias.padEnd(18)} ${p.connection.padEnd(12)} enabled=${p.enabled}`)
              .join("\n") || "No peer hosts configured.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "peer add",
    flags: [
      { name: "invitation", type: "string", description: "Invitation or - for stdin" },
      { name: "stdin", type: "boolean", description: "Read from stdin" },
      { name: "alias", type: "string", description: "Local alias" },
    ],
    summary: "Redeem a Peer Host invitation and bind the remote Host (local operator only)",
    usage: "ramulus host peer add --invitation <code|-> [--alias <name>]",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const rawInv = flagStr(parsed, "invitation") ?? args[0];
      const invitation = rawInv === "-" || flagBool(parsed, "stdin") ? readPayloadText("-").trim() : rawInv;
      if (!invitation)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_invitation",
          message: "Provide --invitation <inviteCode>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.peerHosts)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Peer management requires local operator mode.",
          });
        const alias = flagStr(parsed, "alias");
        const peer = await target.client.peerHosts.add({ invitation, ...(alias ? { alias } : {}) });
        return { data: peer, renderText: () => `Added peer ${peer.alias} (${peer.hostId}) · ${peer.connection}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "peer enable",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Enable a Peer Host binding (local operator only)",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const hostId = args[0] ?? flagStr(parsed, "id");
      if (!hostId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus host peer enable <hostId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.peerHosts)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Peer management requires local operator mode.",
          });
        const peer = await target.client.peerHosts.setEnabled(hostId, true);
        return { data: peer };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "peer disable",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Disable a Peer Host binding (local operator only)",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const hostId = args[0] ?? flagStr(parsed, "id");
      if (!hostId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus host peer disable <hostId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.peerHosts)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Peer management requires local operator mode.",
          });
        const peer = await target.client.peerHosts.setEnabled(hostId, false);
        return { data: peer };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "peer remove",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Remove a Peer Host binding (local operator only)",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const hostId = args[0] ?? flagStr(parsed, "id");
      if (!hostId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus host peer remove <hostId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.peerHosts)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Peer management requires local operator mode.",
          });
        await target.client.peerHosts.remove(hostId);
        return { data: { hostId, removed: true }, renderText: () => `Removed peer ${hostId}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "peer test",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Test connectivity and latency to a Peer Host (local operator only)",
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const hostId = args[0] ?? flagStr(parsed, "id");
      if (!hostId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus host peer test <hostId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.peerHosts)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Peer management requires local operator mode.",
          });
        const res = await target.client.peerHosts.test(hostId);
        return {
          data: res,
          renderText: () => `${res.ok ? "✓" : "✗"} ${hostId} (${res.latencyMs}ms)${res.error ? ` ${res.error}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "pair",
    summary: "Generate a one-time browser pairing code (local operator only)",
    operatorOnly: true,
    handler: async ({ env }) => {
      const conn = await openLocalClient(env);
      try {
        const pair = await conn.client.createPairCode();
        const remote = await conn.client.getRemoteAccess?.().catch(() => null);
        const origin = localBaseUrl(env);
        const port = new URL(origin).port || "4317";
        const extraOrigins: string[] = [];
        if (remote?.config.tailscaleOrigin) {
          extraOrigins.push(remote.config.tailscaleOrigin);
        }
        const uniqueOrigins = [...new Set([...extraOrigins, origin, ...lanAddresses(port)])];
        const urls = uniqueOrigins.map((u) => `${u.replace(/\/+$/, "")}/pair#${pair.code}`);
        return { data: { ...pair, urls }, renderText: () => urls.join("\n") };
      } finally {
        conn.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "relay",
    summary: "Inspect or auto-provision encrypted Relay connectivity (local operator only)",
    usage:
      "ramulus host relay [--provision] [--mode official|self_hosted|off] [--url <wss://...>] [--enrollment-key <key>] [--json]",
    flags: [
      { name: "provision", type: "boolean", description: "Auto-provision Relay credentials via POST /v1/provision" },
      { name: "mode", type: "string", description: "Relay mode: official, self_hosted, or off" },
      { name: "url", type: "string", description: "Self-hosted Relay URL (wss://... or loopback ws://...)" },
      { name: "enrollment-key", type: "string", description: "Optional Relay enrollment key" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ env, parsed }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Relay configuration requires local operator mode.",
        });
      }
      const conn = await openLocalClient(env);
      try {
        const doProvision = flagBool(parsed, "provision");
        const mode = flagStr(parsed, "mode");
        const url = flagStr(parsed, "url");
        const enrollmentKey = flagStr(parsed, "enrollment-key");
        let status: RemoteAccessStatus;
        if (doProvision) {
          const relayMode = mode === "official" ? "official" : url ? "self_hosted" : "official";
          if (!conn.client.provisionRelay) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "relay_provision_unavailable",
              message: "This Host does not support Relay auto-provisioning.",
            });
          }
          status = await conn.client.provisionRelay({
            relayMode,
            ...(url ? { relayUrl: url } : {}),
            ...(enrollmentKey ? { enrollmentKey } : {}),
          });
        } else if (mode === "off") {
          if (!conn.client.updateRemoteAccess) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "remote_access_unavailable",
              message: "Remote access configuration is unavailable on this Host.",
            });
          }
          status = await conn.client.updateRemoteAccess({ relayMode: "off" });
        } else {
          if (!conn.client.getRemoteAccess) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "remote_access_unavailable",
              message: "Remote access status is unavailable on this Host.",
            });
          }
          status = await conn.client.getRemoteAccess();
        }
        return {
          data: {
            relayMode: status.config.relayMode,
            relayUrl: status.config.relayUrl,
            relayConfigured: status.config.relayConfigured,
            relay: status.relay ?? null,
          },
          renderText: () => {
            const r = status.relay;
            const lines = [
              `mode: ${status.config.relayMode}`,
              `url: ${status.config.relayUrl ?? "—"}`,
              `state: ${r?.state ?? "off"}${r?.error ? ` (${r.error})` : ""}`,
              ...(r?.webAppUrl ? [`webAppUrl: ${r.webAppUrl}`] : []),
            ];
            return lines.join("\n");
          },
        };
      } finally {
        conn.close();
      }
    },
  });

  registry.register({
    family: "host",
    subcommand: "invite",
    summary: "Issue a signed Host device/peer invitation (local operator only)",
    usage:
      "ramulus host invite (--quick | --full-access | --all-workspaces | --workspace <wsId>) [--capability <cap>] [--relay] [--json]",
    flags: [
      {
        name: "quick",
        type: "boolean",
        description: "Quick desktop/peer invite (full access, operate + dispatch, plus Relay if connected)",
      },
      { name: "full-access", type: "boolean", description: "Grant full access across all workspaces and Host folders" },
      { name: "all-workspaces", type: "boolean", description: "Grant access to all current and future workspaces" },
      { name: "workspace", type: "string[]", description: "Workspace ID to authorize (repeatable)" },
      {
        name: "capability",
        type: "string[]",
        description: "Device capability to grant: read, operate, computer, admin, dispatch (repeatable, default read)",
      },
      {
        name: "dispatch-workspace",
        type: "string[]",
        description: "Workspace ID to accept delegated tasks in (repeatable)",
      },
      { name: "relay", type: "boolean", description: "Include configured Relay route in invitation" },
    ],
    mutating: true,
    operatorOnly: true,
    handler: async ({ env, parsed }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Host invitation requires local operator mode.",
        });
      }
      const selector = flagStr(parsed, "host");
      if (selector && selector !== "local") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "local_host_required",
          message: "Host invitations must be issued on the local Host (`--host local`).",
        });
      }
      const quick = flagBool(parsed, "quick");
      const fullAccess = flagBool(parsed, "full-access");
      const allWorkspaces = flagBool(parsed, "all-workspaces");
      const workspaceIds = flagList(parsed, "workspace");
      const explicitScopeFlags = Number(fullAccess) + Number(allWorkspaces) + Number(workspaceIds.length > 0);
      if (quick && explicitScopeFlags > 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_invite_request",
          message: "Do not combine --quick with --full-access, --all-workspaces, or --workspace.",
        });
      }
      if (!quick && explicitScopeFlags !== 1) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_invite_request",
          message: "Specify --quick, or exactly one of --full-access, --all-workspaces, or --workspace <wsId>.",
        });
      }
      const scope = quick || fullAccess ? "full" : allWorkspaces ? "all_workspaces" : "selected_workspaces";
      const explicitCaps = flagList(parsed, "capability");
      const capabilities = explicitCaps.length ? explicitCaps : quick ? ["read", "operate", "dispatch"] : ["read"];
      const conn = await openLocalClient(env);
      try {
        const remote = await conn.client.getRemoteAccess?.().catch(() => null);
        const includeRelay = flagBool(parsed, "relay") || (quick && Boolean(remote?.relay?.connected));
        const req = InviteRequest.safeParse({
          scope,
          workspaceIds: scope === "selected_workspaces" ? workspaceIds : [],
          capabilities,
          agentDispatchWorkspaceIds: flagList(parsed, "dispatch-workspace"),
          relay: includeRelay,
        });
        if (!req.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_invite_request",
            message: "Provide a valid access scope and --capability values.",
          });
        }
        if (req.data.scope !== "full" && req.data.capabilities.includes("admin")) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_invite_request",
            message: "The `admin` capability requires `--full-access`.",
          });
        }
        const access = conn.client.deviceAccess;
        if (!access) {
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Device invitation requires the local Host operator token.",
          });
        }
        const inv = await access.invite(req.data);
        const encoded = encodeHostInvitation(inv);
        const fingerprint = formatHostPublicKeyFingerprint(inv.publicKey);
        const addresses = inv.routes.filter((r) => r.kind !== "relay").map((r) => r.origin);
        const webInviteUrl =
          remote?.relay?.webAppUrl && inv.routes.some((r) => r.kind === "relay")
            ? encodeHostInvitationWebLink(inv, remote.relay.webAppUrl)
            : null;
        return {
          data: {
            invitation: encoded,
            ...(inv.shortCode ? { shortCode: inv.shortCode } : {}),
            fingerprint,
            addresses,
            ...(webInviteUrl ? { webInviteUrl } : {}),
            id: inv.id,
            hostId: inv.hostId,
            dataEpoch: inv.dataEpoch,
            routes: inv.routes,
            expiresAt: inv.expiresAt,
          },
          hostId: inv.hostId,
          dataEpoch: inv.dataEpoch,
          renderText: () => {
            if (!process.stdout.isTTY) return encoded;
            const lines = [
              "Ramulus Host Invitation (expires in 10 min)",
              ...(addresses.length ? [`  Address:      ${addresses.join("  |  ")}`] : []),
              ...(inv.shortCode ? [`  Short code:   ${inv.shortCode}`] : []),
              `  Fingerprint:  ${fingerprint}`,
              ...(webInviteUrl ? [`  Browser URL:  ${webInviteUrl}`] : []),
              `  Invite code:  ${encoded}`,
            ];
            return lines.join("\n");
          },
        };
      } finally {
        conn.close();
      }
    },
  });

  const GLOBAL_CLI_FLAGS = new Set([
    "help",
    "full",
    "output-version",
    "quiet",
    "host",
    "hosts",
    "all-hosts",
    "command-id",
    "timeout",
  ]);
  registry.register({
    family: "host",
    subcommand: "device-permissions",
    summary: "Edit an existing device grant on its Host",
    usage:
      "ramulus host device-permissions <grant-id> [--capability <cap>] [--dispatch-workspace <id> | --clear-dispatch] [--host-maintenance on|off] [--json]",
    flags: [
      {
        name: "capability",
        type: "string[]",
        description: "Capability to retain or allow: read, operate, computer, admin, dispatch (repeatable)",
      },
      { name: "dispatch-workspace", type: "string[]", description: "Workspace for delegated tasks (repeatable)" },
      {
        name: "host-maintenance",
        type: "string",
        description: cliText(
          "Host maintenance for a full administrator (on|off)",
          "允许完整管理员设备维护 Host（on|off）",
        ),
      },
      { name: "clear-dispatch", type: "boolean", description: "Remove all Agent dispatch permissions" },
    ],
    operatorOnly: true,
    mutating: true,
    handler: async ({ args, parsed, env }) => {
      const id = args[0];
      const requested = flagStr(parsed, "host");
      if (!id || args.length !== 1 || (requested && requested !== "local")) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_device",
          message: "Provide a local device grant ID",
        });
      }
      const access = (await openLocalClient(env)).client.deviceAccess;
      if (!access?.update) throw new Error("Local device grant updates are unavailable");
      const current = (await access.list()).find((grant) => grant.id === id);
      if (!current)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: "Device grant not found" });
      const capabilities = flagList(parsed, "capability");
      const dispatch = flagList(parsed, "dispatch-workspace");
      const clear = flagBool(parsed, "clear-dispatch");
      const maintenance = flagStr(parsed, "host-maintenance");
      if (
        maintenance !== undefined &&
        (current.hostMaintenance === undefined || !["on", "off"].includes(maintenance))
      ) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_host_maintenance",
          message:
            current.hostMaintenance === undefined
              ? cliText("Update the local Host first", "请先在本机更新 Host", env)
              : "--host-maintenance on|off",
        });
      }
      const input = UpdateDeviceGrant.parse({
        ...(maintenance !== undefined ? { hostMaintenance: maintenance === "on" } : {}),
        capabilities: capabilities.length ? capabilities : current.capabilities,
        ...(clear || dispatch.length ? { agentDispatchWorkspaceIds: clear ? [] : dispatch } : {}),
      });
      return { data: await access.update(id, input) };
    },
  });
  for (const accessSub of ["add", "list", "use", "forget", "devices", "revoke"] as const) {
    registry.register({
      family: "host",
      subcommand: accessSub,
      mutating: !["list", "devices"].includes(accessSub),
      flags:
        accessSub === "add"
          ? [
              { name: "invite-stdin", type: "boolean", description: "Read the invitation from stdin" },
              { name: "name", type: "string", description: "Device name" },
              { name: "confirm", type: "string", description: "Confirm a reviewed pairing by ID" },
            ]
          : accessSub === "use"
            ? [{ name: "route", type: "string", description: "auto | lan | tailscale | relay" }]
            : [],
      summary: `Host device access management: ${accessSub}`,
      operatorOnly: true,
      handler: async ({ args, env, parsed }) => {
        if (isAgentMode(env)) {
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Host device management requires operator mode.",
          });
        }
        const supportsJsonFlag = accessSub === "list" || accessSub === "devices";
        const rawRest = [...args];
        for (const [k, vals] of parsed.flags) {
          if (GLOBAL_CLI_FLAGS.has(k)) continue;
          if (k === "json" && !supportsJsonFlag) continue;
          for (const v of vals) {
            if (typeof v === "boolean" && v) rawRest.push(`--${k}`);
            else if (typeof v === "string") rawRest.push(`--${k}`, v);
          }
        }
        const local = await openLocalClient(env);
        const hostConnections = local.client.hostConnections;
        if (!hostConnections) throw new Error("Local Host connections are unavailable");
        await runHostAccessCommand(
          [accessSub, ...rawRest],
          createHostBindings(hostConnections),
          () => local.client,
          flagStr(parsed, "host"),
          ramulusHome(env),
        );
      },
    });
  }

  for (const svcSub of [
    "status",
    "doctor",
    "recover",
    "review",
    "apply",
    "original",
    "restart",
    "compact-db",
  ] as const) {
    const usage =
      svcSub === "doctor"
        ? "ramulus host doctor [--json]"
        : svcSub === "recover"
          ? "ramulus host recover <switch-port|takeover-port|reset> [--port <port>] [--pid <pid>] [--json]"
          : svcSub === "restart"
            ? "ramulus host restart [--when-idle | --cancel-deferred] [--json]"
            : svcSub === "compact-db"
              ? "ramulus host compact-db [--dry-run] [--prune-backups] [--data-dir <dir>] [--db <path>] [--json]"
              : undefined;
    const flags =
      svcSub === "recover"
        ? ([
            { name: "port", type: "integer", description: "Target loopback port (1024-65535) for switch-port" },
            { name: "pid", type: "integer", description: "Expected competing Ramulus PID for takeover-port" },
          ] as const)
        : svcSub === "restart"
          ? ([
              {
                name: "when-idle",
                type: "boolean",
                description: "Wait until active Agents finish, then restart automatically",
              },
              {
                name: "cancel-deferred",
                type: "boolean",
                description: "Cancel a previously scheduled wait-for-idle restart",
              },
            ] as const)
          : svcSub === "compact-db"
            ? ([
                {
                  name: "dry-run",
                  type: "boolean",
                  description: "Inspect host.db bloat read-only without stopping Host or mutating the database",
                },
                {
                  name: "prune-backups",
                  type: "boolean",
                  description: "Remove obsolete host.db.pre-v*.bak pre-migration backups",
                },
                {
                  name: "data-dir",
                  type: "string",
                  description: "Target Host data directory containing host.db",
                },
                {
                  name: "db",
                  type: "string",
                  description: "Target SQLite database file path",
                },
                {
                  name: "skip-lease",
                  type: "boolean",
                  description: "Skip instance.lease check (for isolated snapshot copies only)",
                },
              ] as const)
            : undefined;
    registry.register({
      family: "host",
      subcommand: svcSub,
      mutating: ["recover", "review", "apply", "restart", "compact-db"].includes(svcSub),
      summary:
        svcSub === "doctor"
          ? "Diagnose local Host port conflicts, stale locks, and recent logs"
          : svcSub === "recover"
            ? "Recover local Host via free port switch, same-user Ramulus takeover, or local lock reset"
            : svcSub === "restart"
              ? "Safely restart local Host after active Agents finish (or cancel a scheduled idle restart)"
              : svcSub === "compact-db"
                ? "Compact legacy tool_call diffs, enable incremental auto_vacuum, and VACUUM host.db offline"
                : `Local Host managed service control: ${svcSub}`,
      ...(usage ? { usage } : {}),
      ...(flags ? { flags } : {}),
      operatorOnly: true,
      handler: async ({ parsed, args, json, env }) => {
        if (isAgentMode(env)) {
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Local Host service control requires operator mode.",
          });
        }
        const forwarded = [svcSub, ...args];
        const portFlag = flagStr(parsed, "port");
        if (portFlag !== undefined) forwarded.push("--port", portFlag);
        const pidFlag = flagStr(parsed, "pid");
        if (pidFlag !== undefined) forwarded.push("--pid", pidFlag);
        if (flagBool(parsed, "when-idle")) forwarded.push("--when-idle");
        if (flagBool(parsed, "cancel-deferred")) forwarded.push("--cancel-deferred");
        if (flagBool(parsed, "dry-run")) forwarded.push("--dry-run");
        if (flagBool(parsed, "prune-backups")) forwarded.push("--prune-backups");
        if (flagBool(parsed, "skip-lease")) forwarded.push("--skip-lease");
        const dataDirFlag = flagStr(parsed, "data-dir");
        if (dataDirFlag !== undefined) forwarded.push("--data-dir", dataDirFlag);
        const dbFlag = flagStr(parsed, "db");
        if (dbFlag !== undefined) forwarded.push("--db", dbFlag);
        if (json) forwarded.push("--json");
        await runLocalHostCommand(forwarded);
      },
    });
  }

  registry.register({
    family: "host",
    subcommand: "cli",
    summary: "Inspect, install, repair, or remove global Ramulus and channel-specific Computer CLI shims in PATH",
    usage: "ramulus host cli [status|install|uninstall] [--force] [--no-computer]",
    operatorOnly: true,
    flags: [
      { name: "force", type: "boolean", description: "Replace an existing conflicting file during install" },
      {
        name: "no-computer",
        type: "boolean",
        description: "Install only the Ramulus CLI without its Computer command",
      },
    ],
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Global CLI PATH installation requires operator mode.",
        });
      }
      const action = args[0] ?? "status";
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (action === "install") {
          if (!target.client.installCliToPath) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "CLI PATH installation is not supported by this Host",
            });
          }
          const res = await target.client.installCliToPath({
            ...(flagBool(parsed, "force") ? { force: true } : {}),
            ...(flagBool(parsed, "no-computer") ? { includeComputer: false } : {}),
          });
          return {
            data: res,
            renderText: () =>
              [res.message, res.status.pathHint ? `PATH hint: ${res.status.pathHint}` : null]
                .filter(Boolean)
                .join("\n"),
          };
        }
        if (action === "uninstall") {
          if (!target.client.uninstallCliFromPath) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "CLI PATH uninstallation is not supported by this Host",
            });
          }
          const res = await target.client.uninstallCliFromPath();
          return { data: res, renderText: () => res.message };
        }
        if (!target.client.getCliInstallStatus) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "CLI PATH status is not supported by this Host",
          });
        }
        const st = await target.client.getCliInstallStatus();
        return {
          data: st,
          renderText: () =>
            [
              `installDir:       ${st.installDir} (${st.installDirOnPath ? "on PATH" : "not on PATH"})`,
              `ramulus:          ${st.ramulus.status} (${st.ramulus.targetPath})`,
              `${st.computer.command}: ${st.computer.status}${st.computer.sourcePath ? ` (${st.computer.targetPath})` : ""}`,
              `builtins:         ${st.builtins.skills} skills · ${st.builtins.profiles} profiles · ${st.builtins.suites} suites · ${st.builtins.topics} topics`,
              st.pathHint ? `PATH hint:        ${st.pathHint}` : null,
            ]
              .filter(Boolean)
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
}
