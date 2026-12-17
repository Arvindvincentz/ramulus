import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotificationRoutes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRedactedCompanionPushPayload, buildRedactedPushPayload } from "../connections/push.ts";
import { createHost, type HostInstance } from "../host.ts";
import { createApp } from "../server.ts";

const cleanupDirs: string[] = [];
const hosts: HostInstance[] = [];

function createTempHost(options?: Partial<Parameters<typeof createHost>[1]>): {
  host: HostInstance;
  app: ReturnType<typeof createApp>;
  headers: Record<string, string>;
} {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-notif-host-"));
  cleanupDirs.push(dir);
  const host = createHost(
    {
      home: dir,
      dataDir: join(dir, "host"),
      personalDir: join(dir, "personal"),
      companionsDir: join(dir, "companions"),
      worktreesDir: join(dir, "worktrees"),
      hostName: "Test Host",
      host: "127.0.0.1",
      port: 0,
      webDist: null,
    },
    {
      adapters: [],
      probeOnStart: false,
      ...options,
    },
  );
  hosts.push(host);
  const app = createApp(host);
  return {
    host,
    app,
    headers: {
      authorization: `Bearer ${host.token}`,
      "content-type": "application/json",
    },
  };
}

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await host.close();
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Host NotificationService & PushNotificationService upgrades", () => {
  it("persists, coalesces by groupKey, marks read/dismissed, and serves HTTP routes", async () => {
    const { host, app, headers } = createTempHost();

    const first = host.notifications.record({
      kind: "agent.approval",
      title: "Build deploy",
      body: "Needs shell approval",
      agentId: "ag-1",
      groupKey: "agent.approval:ag-1",
      deepLink: `ramulus://agent/${host.hostId}/ag-1`,
    });
    const coalesced = host.notifications.record({
      kind: "agent.approval",
      title: "Build deploy (updated)",
      body: "Still waiting",
      agentId: "ag-1",
      groupKey: "agent.approval:ag-1",
    });
    expect(coalesced.id).toBe(first.id);
    expect(coalesced.title).toBe("Build deploy (updated)");

    const second = host.notifications.record({
      kind: "companion.message",
      title: "Ramulus",
      body: "Morning summary ready",
      companionId: "companion-1",
      deepLink: `ramulus://companion/${host.hostId}/companion-1`,
    });

    const listRes = await app.request(NotificationRoutes.notifications, { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      notifications: { id: string }[];
      unreadCount: number;
      urgentUnreadCount: number;
    };
    expect(listBody.notifications).toHaveLength(2);
    expect(listBody.unreadCount).toBe(2);
    expect(listBody.urgentUnreadCount).toBe(1);

    // Snapshot includes active notifications
    expect(host.snapshot().notifications?.map((n) => n.id)).toEqual([second.id, first.id]);

    // Mark single item read
    const readRes = await app.request(NotificationRoutes.notificationRead(first.id), {
      method: "POST",
      headers,
    });
    expect(readRes.status).toBe(200);
    expect(host.notifications.badgeCounts()).toEqual({ unreadCount: 1, urgentUnreadCount: 0 });

    // Clear read-only removes the read item and leaves unread intact
    const clearReadRes = await app.request(NotificationRoutes.notificationsClear, {
      method: "POST",
      headers,
      body: JSON.stringify({ readOnly: true }),
    });
    expect(clearReadRes.status).toBe(200);
    expect(host.notifications.list().notifications.map((n) => n.id)).toEqual([second.id]);

    // Dismiss removes item from default list
    const dismissRes = await app.request(NotificationRoutes.notificationDismiss(second.id), {
      method: "POST",
      headers,
    });
    expect(dismissRes.status).toBe(200);
    expect(host.notifications.list().notifications).toHaveLength(0);
    expect(host.notifications.list({ includeDismissed: true }).notifications).toHaveLength(1);
  });

  it("supports localized redacted push copy, DND/quiet-hours suppression, and stale token pruning", async () => {
    const sent: Array<{ platform: string; token: string; payload: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        platform: string;
        token: string;
        payload: Record<string, unknown>;
      };
      sent.push(parsed);
      if (parsed.token === "stale-token-410") {
        return new Response(JSON.stringify({ delivered: false, invalidToken: true, status: 410 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ delivered: true, mode: "live", status: 200 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const fixedNow = new Date(2026, 5, 15, 2, 0, 0, 0).getTime(); // 02:00 local time (inside 23:00-08:00 quiet hours)
    const { host } = createTempHost({
      pushFetch: fetchMock as unknown as typeof fetch,
      runtime: { now: () => fixedNow },
    });
    await host.remoteAccess.update({ pushEnabled: true, pushGatewayUrl: "https://push.example.test" });

    // Token 1: zh-CN with quiet hours allowing urgent
    host.push.registerToken("local-operator", {
      platform: "ios",
      token: "ios-live-token-1234",
      locale: "zh-CN",
      quietHours: { enabled: true, start: "23:00", end: "08:00", allowUrgent: true },
    });
    // Token 2: stale token that Push Gateway reports as invalid
    host.push.registerToken("local-operator", {
      platform: "android",
      token: "stale-token-410",
      locale: "en",
    });

    const ws = host.repo.workspaces()[0];
    expect(ws).toBeTruthy();

    // Non-urgent completion during quiet hours: suppressed for Token 1, sent & pruned for Token 2
    const compRes = await host.push.dispatchAgentEvent("completed", {
      hostId: host.hostId,
      agentId: "ag-quiet",
      workspaceId: ws?.id,
    });
    expect(compRes.skippedDnd).toBe(1);
    expect(compRes.prunedTokens).toBe(1);
    expect(host.push.listTokens().map((t) => t.token)).toEqual(["ios-live-token-1234"]);

    // Urgent approval breaks through quiet hours with zh-CN copy + category + badge
    host.notifications.record({ kind: "agent.approval", title: "Approve", agentId: "ag-urgent" });
    const urgentRes = await host.push.dispatchAgentEvent("needs_approval", {
      hostId: host.hostId,
      agentId: "ag-urgent",
      workspaceId: ws?.id,
    });
    expect(urgentRes.delivered).toBe(1);
    const lastSent = sent.at(-1);
    expect(lastSent?.payload.title).toContain("需要审批");
    expect(lastSent?.payload.category).toBe("approval");
    expect(lastSent?.payload.badge).toBe(1);
    expect(lastSent?.payload.target).toEqual({ kind: "agent", hostId: host.hostId, agentId: "ag-urgent" });

    // Companion localized payload includes a canonical compatibility link and a channel-neutral target.
    const companionPayload = buildRedactedCompanionPushPayload("completed", {
      hostId: "h1",
      companionId: "p1",
      locale: "zh-CN",
      badge: 3,
    });
    expect(companionPayload.deepLink).toBe("ramulus://companion/h1/p1");
    expect(companionPayload.category).toBe("companion");
    expect(companionPayload.target).toEqual({ kind: "companion", hostId: "h1", companionId: "p1" });
    expect(companionPayload.badge).toBe(3);

    const agentEn = buildRedactedPushPayload("needs_answer", { hostId: "h1", agentId: "a1", locale: "en" });
    expect(agentEn.category).toBe("question");
    expect(agentEn.target).toEqual({ kind: "agent", hostId: "h1", agentId: "a1" });
  });

  it("supports per-kind push muting, plan.failed redacted push, and scoped auto-resolution", async () => {
    const sent: Array<{ platform: string; token: string; payload: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ delivered: true, mode: "live", status: 200 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const { host } = createTempHost({ pushFetch: fetchMock as unknown as typeof fetch });
    await host.remoteAccess.update({ pushEnabled: true, pushGatewayUrl: "https://push.example.test" });

    host.push.registerToken("local-operator", {
      platform: "ios",
      token: "ios-kind-filter-1234",
      locale: "zh-CN",
      mutedKinds: ["companion.message"],
    });

    // Companion push is muted by mutedKinds while plan.failed still delivers with category: "plan"
    const companionNotif = host.notifications.record({
      kind: "companion.message",
      title: "Ramulus",
      body: "Hello",
      companionId: "companion-1",
    });
    const companionPushRes = await host.push.dispatchNotification(companionNotif);
    expect(companionPushRes.skippedMuted).toBe(1);
    expect(companionPushRes.delivered).toBe(0);

    const planNotif = host.notifications.record({
      kind: "plan.failed",
      title: "Nightly build",
      body: "Exited 1",
      scheduleId: "sched-1",
      groupKey: "plan.failed:sched-1",
      deepLink: "ramulus://plans/sched-1",
    });
    const planPushRes = await host.push.dispatchNotification(planNotif);
    expect(planPushRes.delivered).toBe(1);
    expect(sent.at(-1)?.payload.category).toBe("plan");
    expect(sent.at(-1)?.payload.deepLink).toBe("ramulus://plans/sched-1");
    expect(sent.at(-1)?.payload.target).toEqual({ kind: "plan", hostId: host.hostId, scheduleId: "sched-1" });
    expect(sent.at(-1)?.payload.title).toContain("定时计划失败");

    // Handoff groupPrefix & scheduleId auto-resolution
    host.notifications.record({
      kind: "agent.approval",
      title: "Browser",
      body: "Solve login",
      groupKey: "browser.handoff:bs-1:ho-1",
      deepLink: "ramulus://browser/bs-1",
    });
    expect(host.notifications.badgeCounts().unreadCount).toBe(3);

    host.notifications.markAllRead({ groupPrefix: "browser.handoff:bs-1:" });
    expect(host.notifications.badgeCounts().unreadCount).toBe(2);

    host.notifications.markAllRead({ scheduleId: "sched-1" });
    expect(host.notifications.badgeCounts().unreadCount).toBe(1);

    host.notifications.markAllRead({ companionId: "companion-1" });
    expect(host.notifications.badgeCounts().unreadCount).toBe(0);
  });
});
