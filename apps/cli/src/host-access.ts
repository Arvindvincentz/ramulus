import { hostname } from "node:os";
import { parseArgs } from "node:util";
import type { HostClient } from "@ramulus/client/host-client";
import {
  assertReviewedDeviceGrant,
  defaultRouteFetch,
  encodeHostInvitation,
  inspectHostInvitation,
  parseHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client/remote-host";
import { InviteRequest, RouteKind } from "@ramulus/core";
import {
  type HostBindings,
  hostAlias,
  pendingReview,
  readCliDefaultHost,
  writeCliDefaultHost,
} from "./host-bindings.ts";
import { cliList, cliText } from "./i18n.ts";
import { terminalText } from "./terminal-text.ts";

const jsonOption = { json: { type: "boolean" } } as const;
const pairingTimeout = () => AbortSignal.timeout(20_000);

function localAccess(local: () => HostClient, selector?: string) {
  if (selector !== undefined && selector !== "local") {
    throw new Error(
      cliText(
        "Device invitations and grants must be managed locally on the owning Host. Use --host local on that machine.",
        "设备邀请和授权管理属于原 Host 的本机操作。请在该机器上使用 --host local。",
      ),
    );
  }
  const access = local().deviceAccess;
  if (!access) {
    throw new Error(cliText("Device grant management requires a local Host token", "设备授权管理需要本机 Host 令牌"));
  }
  return access;
}

async function readInvitation() {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += part.length;
    if (bytes > 16_384) throw new Error(cliText("Host invitation is too large", "Host 邀请过长"));
    parts.push(part);
  }
  try {
    return parseHostInvitation(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new Error(cliText("Invalid Host invitation", "无效的 Host 邀请"));
  }
}

function printPreview(
  alias: string,
  { preview, displayFingerprint, fingerprint, routes }: ReturnType<typeof pendingReview>,
  attempt: string,
) {
  console.log(
    terminalText(`${cliText("Pending Host: ", "待确认 Host：")}${alias} · ${preview.name} · ${preview.hostId}`),
  );
  console.log(`${cliText("  Device pairing fingerprint: ", "  设备配对指纹：")}${displayFingerprint}`);
  console.log(`${cliText("  Public key fingerprint (SHA-256): ", "  公钥指纹（SHA-256）：")}${fingerprint}`);
  const scopeText =
    preview.scope === "full"
      ? cliText("All workspaces and Host files", "全部工作区及 Host 文件")
      : preview.scope === "all_workspaces"
        ? cliText("All workspaces", "所有工作区")
        : cliList(preview.workspaceIds) || "—";
  console.log(terminalText(`${cliText("  Scope: ", "  访问范围：")}${scopeText}`));
  console.log(`${cliText("  Capabilities: ", "  权限：")}${cliList(preview.capabilities)}`);
  for (const { kind, origin } of routes) {
    console.log(terminalText(`  ${kind}${cliText(": ", "：")}${origin}`));
  }
  console.log(`${cliText("  Invitation expires: ", "  邀请有效期：")}${new Date(preview.expiresAt).toISOString()}`);
  console.log(
    cliText(
      `After verifying, run: ramulus host add --confirm ${attempt}`,
      `核对后运行 ramulus host add --confirm ${attempt}`,
    ),
  );
}

async function addHost(bindings: HostBindings, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "invite-stdin": { type: "boolean" },
      name: { type: "string" },
      confirm: { type: "string" },
    },
  });
  if (values.confirm !== undefined) {
    if (positionals.length || values["invite-stdin"] || values.name !== undefined) {
      throw new Error(
        cliText("Usage: ramulus host add --confirm <review-id>", "用法：ramulus host add --confirm <审批编号>"),
      );
    }
    const attempt = await bindings.attempt(values.confirm);
    if (attempt.binding) {
      console.log(terminalText(`${cliText("Paired ", "已配对 ")}${attempt.alias} · ${attempt.binding.name}`));
      return;
    }
    const { invitation, input, preview } = attempt.pending;
    try {
      const binding = await redeemHostInvitation(
        invitation,
        input,
        defaultRouteFetch,
        pairingTimeout(),
        preview.name.slice(0, 120),
      );
      assertReviewedDeviceGrant(binding, preview);
      const saved = await bindings.complete(values.confirm, binding);
      console.log(terminalText(`${cliText("Paired ", "已配对 ")}${attempt.alias} · ${saved.name}`));
    } catch (error) {
      console.error(
        cliText(
          `Kept pending review ${values.confirm}. If the connection dropped, re-run with the same ID to check the pairing result.`,
          `已保留原审批 ${values.confirm}。若连接中断，可用同一编号再次确认并查询原配对结果。`,
        ),
      );
      throw error;
    }
    return;
  }
  if (!values["invite-stdin"] || positionals.length !== 1) {
    throw new Error(
      cliText(
        "Usage: ramulus host add <alias> --invite-stdin [--name <device-name>]",
        "用法：ramulus host add <名称> --invite-stdin [--name <设备名>]",
      ),
    );
  }
  const alias = hostAlias(positionals[0]);
  if (alias === "local") throw new Error(cliText("'local' is reserved for the local Host", "local 已保留给本机 Host"));
  const name = values.name ?? hostname().slice(0, 120);
  if (!name.trim() || name.trim().length > 120) {
    throw new Error(cliText("Device name must be between 1 and 120 characters", "请填写 1 至 120 个字符的设备名"));
  }
  const invitation = await readInvitation();
  const inspected = await inspectHostInvitation(invitation, defaultRouteFetch, pairingTimeout());
  const advertised = invitation.routes.map(({ kind }) => kind);
  if (
    advertised.length !== inspected.preview.paths.length ||
    new Set(advertised).size !== advertised.length ||
    !advertised.every((kind) => inspected.preview.paths.includes(kind))
  ) {
    throw new Error(
      cliText(
        "Invitation routes do not match the routes authorized by the Host",
        "邀请的连接路径与 Host 授权的路径不同",
      ),
    );
  }
  const input = await prepareDeviceRedemption(inspected, name);
  const pending = { ...inspected, input };
  const attempt = await bindings.stage(alias, pending);
  printPreview(alias, pendingReview(pending), attempt);
}

export async function runHostAccessCommand(
  args: string[],
  bindings: HostBindings,
  local: () => HostClient,
  selector: string | undefined,
  home: string,
): Promise<boolean> {
  const [command, ...rest] = args;
  switch (command) {
    case "invite": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "full-access": { type: "boolean" },
          "all-workspaces": { type: "boolean" },
          workspace: { type: "string", multiple: true },
          capability: { type: "string", multiple: true },
          relay: { type: "boolean" },
        },
      });
      const fullAccess = Boolean(values["full-access"]);
      const allWorkspaces = Boolean(values["all-workspaces"]);
      const workspaceIds = values.workspace ?? [];
      const scopeFlags = Number(fullAccess) + Number(allWorkspaces) + Number(workspaceIds.length > 0);
      if (scopeFlags !== 1) {
        throw new Error(
          cliText(
            "Specify exactly one of --full-access, --all-workspaces, or --workspace <workspace-id>",
            "请仅指定 --full-access、--all-workspaces 或 --workspace <工作区编号> 之一",
          ),
        );
      }
      const scope = fullAccess ? "full" : allWorkspaces ? "all_workspaces" : "selected_workspaces";
      const invitation = InviteRequest.safeParse({
        scope,
        workspaceIds: scope === "selected_workspaces" ? workspaceIds : [],
        capabilities: values.capability ?? ["read"],
        relay: values.relay ?? false,
      });
      if (!invitation.success) {
        throw new Error(cliText("Check scope and device capability names", "请检查访问范围与设备权限名称"));
      }
      if (invitation.data.scope !== "full" && invitation.data.capabilities.includes("admin")) {
        throw new Error(
          cliText("The 'admin' capability requires --full-access", "admin 权限仅支持在 --full-access 下授予"),
        );
      }
      console.log(encodeHostInvitation(await localAccess(local, selector).invite(invitation.data)));
      return true;
    }
    case "add":
      await addHost(bindings, rest);
      return true;
    case "list": {
      const { values } = parseArgs({ args: rest, options: jsonOption });
      const list = await bindings.list(readCliDefaultHost(home));
      if (values.json) console.log(JSON.stringify(list));
      else {
        console.log(`${list.active === "local" ? "*" : " "} local · ${cliText("Local Host", "本机 Host")}`);
        for (const host of list.hosts) {
          const expired = host.expiresAt <= Date.now() ? cliText(" · device grant expired", " · 设备授权已到期") : "";
          console.log(
            terminalText(
              `${list.active === host.alias ? "*" : " "} ${host.alias} · ${host.name} · ${host.hostId} · ${host.mode} [${host.paths.join(", ")}]${expired}`,
            ),
          );
        }
        for (const item of list.pending) {
          printPreview(item.alias, item, item.attemptId);
        }
      }
      return true;
    }
    case "use": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { route: { type: "string" } },
      });
      const [alias, ...extra] = positionals;
      if (alias === undefined || extra.length) {
        throw new Error(
          cliText(
            "Usage: ramulus host use <alias> [--route auto|lan|tailscale|relay]",
            "用法：ramulus host use <名称> [--route auto|lan|tailscale|relay]",
          ),
        );
      }
      const route = values.route;
      const mode = route === undefined || route === "auto" ? route : RouteKind.parse(route);
      writeCliDefaultHost(home, await bindings.use(alias, mode));
      console.log(`${cliText("Default Host: ", "默认 Host：")}${alias}`);
      return true;
    }
    case "forget": {
      const [alias, ...extra] = rest;
      if (alias === undefined || extra.length) {
        throw new Error(cliText("Usage: ramulus host forget <alias>", "用法：ramulus host forget <名称>"));
      }
      const removed = await bindings.forget(alias);
      if (removed && readCliDefaultHost(home) === removed) writeCliDefaultHost(home, null);
      console.log(
        cliText(
          `Removed local binding for ${alias}. Revoke the device grant on the owning Host if needed.`,
          `已移除此设备上的 ${alias} 记录。Host 端授权可在原 Host 上撤销。`,
        ),
      );
      return true;
    }
    case "devices": {
      const { values } = parseArgs({ args: rest, options: jsonOption });
      const devices = await localAccess(local, selector).list();
      if (values.json) console.log(JSON.stringify(devices));
      else
        for (const device of devices) {
          const state =
            device.revokedAt !== null
              ? cliText("revoked", "已撤权")
              : device.expiresAt <= Date.now()
                ? cliText("expired", "已到期")
                : cliText("active", "已授权");
          console.log(terminalText(`${device.id} · ${device.name} · ${state} · ${cliList(device.capabilities)}`));
        }
      return true;
    }
    case "revoke": {
      if (rest.length !== 1 || !rest[0]) {
        throw new Error(
          cliText("Usage: ramulus host revoke <device-grant-id>", "用法：ramulus host revoke <设备授权编号>"),
        );
      }
      await localAccess(local, selector).revoke(rest[0]);
      console.log(terminalText(`${cliText("Revoked device grant: ", "已撤销设备授权：")}${rest[0]}`));
      return true;
    }
    default:
      return false;
  }
}
