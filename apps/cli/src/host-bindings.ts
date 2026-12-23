import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostClient } from "@ramulus/client/host-client";
import {
  type ConnectionReview,
  formatHostPublicKeyFingerprint,
  type HostConnections,
  type RemoteHostBinding,
} from "@ramulus/core";
import { cliText } from "./i18n.ts";

type RouteMode = RemoteHostBinding["mode"];
type ConnectionRegistry = NonNullable<HostClient["hostConnections"]>;

export function readCliDefaultHost(home: string): string | null {
  try {
    return readFileSync(join(home, "cli", "default-host"), "utf8").trim() || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function writeCliDefaultHost(home: string, hostId: string | null): void {
  const dir = join(home, "cli");
  const path = join(dir, "default-host");
  if (hostId === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.default-host-${randomUUID()}`);
  try {
    writeFileSync(temp, hostId, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function pendingReview({ invitation, preview }: ConnectionReview) {
  return {
    preview,
    displayFingerprint: formatHostPublicKeyFingerprint(invitation.publicKey),
    fingerprint: createHash("sha256").update(Buffer.from(invitation.publicKey, "base64url")).digest("hex"),
    routes: invitation.routes.map(({ kind, origin }) => ({ kind, origin })),
  };
}

export function hostAlias(value: string | undefined): string {
  if (!value || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) {
    throw new Error(
      cliText(
        "Use letters, digits, hyphens, or underscores for the Host alias (max 64 characters)",
        "请使用字母、数字、连字符或下划线作为 Host 名称（最多 64 个字符）",
      ),
    );
  }
  return value.toLowerCase();
}

export function bindingAlias(binding: RemoteHostBinding): string {
  return (
    binding.alias ||
    binding.name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") ||
    binding.hostId
  );
}

export function findHost(state: HostConnections, selector: string) {
  const exact = state.hosts.find(({ binding }) => binding.hostId === selector);
  if (exact) return exact;
  const matches = state.hosts.filter(({ binding }) => bindingAlias(binding).toLowerCase() === selector.toLowerCase());
  if (matches.length > 1) {
    throw new Error(
      cliText(
        "Multiple Hosts share this alias; specify the Host ID instead.",
        "多个 Host 使用相同名称，请使用 Host ID。",
      ),
    );
  }
  return matches[0];
}

export function createHostBindings(registry: ConnectionRegistry) {
  return {
    async list(defaultHostId?: string | null) {
      const current = await registry.read();
      const active = current.hosts.find(({ binding }) => binding.hostId === defaultHostId);
      return {
        active: active ? bindingAlias(active.binding) : "local",
        hosts: current.hosts.map(({ binding, enabled }) => ({
          alias: bindingAlias(binding),
          hostId: binding.hostId,
          name: binding.name,
          grantId: binding.grant.id,
          paths: binding.routes.map(({ kind }) => kind),
          mode: binding.mode,
          expiresAt: binding.grant.expiresAt,
          enabled,
        })),
        pending: current.reviews.map((review) => ({
          alias: review.alias ?? review.preview.name,
          attemptId: review.invitation.id,
          ...pendingReview(review),
        })),
      };
    },
    async stage(alias: string, pending: ConnectionReview) {
      if (alias === "local")
        throw new Error(cliText("'local' is reserved for the local Host", "local 已保留给本机 Host"));
      await registry.update((current) => {
        if (current.reviews.some(({ invitation }) => invitation.id === pending.invitation.id)) return current;
        const existing = findHost(current, alias);
        if (existing && existing.binding.hostId !== pending.invitation.hostId) {
          throw new Error(
            cliText(
              "A paired Host already uses this alias. Run 'ramulus host list' to inspect.",
              "这个名称已有配对记录。请运行 ramulus host list。",
            ),
          );
        }
        return { ...current, reviews: [...current.reviews, { ...pending, alias }] };
      });
      return pending.invitation.id;
    },
    async attempt(id: string) {
      const current = await registry.read();
      const complete = current.hosts.find(({ reviewId }) => reviewId === id);
      if (complete) return { alias: bindingAlias(complete.binding), binding: complete.binding };
      const pending = current.reviews.find(({ invitation }) => invitation.id === id);
      if (!pending) {
        throw new Error(
          cliText(
            "Pending pairing review not found. Run 'ramulus host list' to inspect.",
            "找不到原配对审批。请运行 ramulus host list。",
          ),
        );
      }
      return { alias: pending.alias ?? pending.preview.name, pending };
    },
    async complete(id: string, binding: RemoteHostBinding) {
      const result = await registry.update((current) => {
        const complete = current.hosts.find(({ reviewId }) => reviewId === id);
        if (complete) {
          if (complete.binding.grant.id !== binding.grant.id) {
            throw new Error(cliText("The device grant for this pairing changed", "原配对的设备授权发生变化"));
          }
          return current;
        }
        const pending = current.reviews.find(({ invitation }) => invitation.id === id);
        if (!pending) {
          throw new Error(
            cliText(
              "Local pairing record was removed. Check device grants on the target Host.",
              "本机配对记录已移除。请前往原 Host 查看设备授权。",
            ),
          );
        }
        const previous = findHost(current, binding.hostId);
        const alias = pending.alias ?? previous?.binding.alias;
        const mode = previous?.binding.mode;
        return {
          ...current,
          hosts: [
            ...current.hosts.filter((row) => row !== previous),
            {
              binding: {
                ...binding,
                ...(alias && { alias }),
                ...(mode && binding.routes.some(({ kind }) => kind === mode) && { mode }),
              },
              enabled: previous?.enabled ?? true,
              reviewId: id,
            },
          ],
          reviews: current.reviews.filter((review) => review !== pending),
          ...(current.pendingRotation?.hostId === binding.hostId && { pendingRotation: undefined }),
        };
      });
      const completed = result.hosts.find(({ reviewId }) => reviewId === id);
      if (!completed) {
        throw new Error(
          cliText(
            "Local pairing record was removed. Check device grants on the target Host.",
            "本机配对记录已移除。请前往原 Host 查看设备授权。",
          ),
        );
      }
      return completed.binding;
    },
    async use(selector: string, mode?: RouteMode) {
      if (selector === "local") {
        if (mode !== undefined)
          throw new Error(cliText("The local Host uses local transport", "本机 Host 使用本机传输"));
        return null;
      }
      const saved = await registry.update((current) => {
        const row = findHost(current, selector);
        if (!row) {
          throw new Error(
            cliText(
              "Paired Host not found. Run 'ramulus host list'.",
              "未找到已配对的 Host。请运行 ramulus host list。",
            ),
          );
        }
        if (!mode) return current;
        if (mode !== "auto" && !row.binding.routes.some(({ kind }) => kind === mode)) {
          throw new Error(cliText("This device grant does not include that route", "该设备授权不含这条路径"));
        }
        return {
          ...current,
          hosts: current.hosts.map((entry) =>
            entry === row ? { ...entry, binding: { ...row.binding, mode } } : entry,
          ),
        };
      });
      const row = findHost(saved, selector);
      if (!row) {
        throw new Error(
          cliText("Paired Host not found. Run 'ramulus host list'.", "未找到已配对的 Host。请运行 ramulus host list。"),
        );
      }
      return row.binding.hostId;
    },
    async forget(selector: string) {
      if (selector === "local") throw new Error(cliText("The local Host is not paired remotely", "本机 Host 无需配对"));
      let removed: string | undefined;
      await registry.update((current) => {
        const row = findHost(current, selector);
        const reviews = current.reviews.filter(
          ({ alias, invitation }) =>
            alias !== selector && invitation.hostId !== selector && invitation.hostId !== row?.binding.hostId,
        );
        if (!row && reviews.length === current.reviews.length) {
          throw new Error(cliText("Host or pairing review not found", "未找到 Host 或配对审批"));
        }
        const hostId = row?.binding.hostId;
        removed = hostId;
        return {
          ...current,
          reviews,
          hosts: current.hosts.filter((entry) => entry !== row),
          ...(current.pendingRotation?.hostId === hostId && { pendingRotation: undefined }),
        };
      });
      return removed;
    },
  };
}

export type HostBindings = ReturnType<typeof createHostBindings>;
