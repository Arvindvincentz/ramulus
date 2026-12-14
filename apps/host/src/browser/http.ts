// HTTP routes for Ramulus Browser V1 mounted at `/api/browser/*`.
import {
  BROWSER_STREAM_TYPE,
  BrowserActInput,
  BrowserAppearanceOverride,
  BrowserBackendKind,
  BrowserBatchStep,
  BrowserCustomViewport,
  BrowserHandoffKind,
  BrowserRawInputAction,
  BrowserViewportPreset,
  BrowserWaitInput,
  type CompanionTokenPrincipal,
  type DeviceGrant,
  RuntimeSessionLifecycle,
} from "@ramulus/core";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AgentPrincipal } from "../application/agents/access.ts";
import type { HostInstance } from "../host.ts";
import { type BrowserActor, BrowserError } from "./coordinator.ts";

interface BrowserRequestAccess {
  authorityId: string;
  actorKind: "local-operator" | "browser" | "device" | "agent" | "companion_turn";
  grant: DeviceGrant | null;
  agentPrincipal?: AgentPrincipal | null;
  companionPrincipal?: CompanionTokenPrincipal | null;
}

type BrowserEnv = { Variables: { access?: BrowserRequestAccess } };

const fail = (
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 503,
  code: string,
  message: string,
  detail?: Record<string, unknown>,
  nextAction?: Record<string, unknown> | string,
) => c.json({ error: { code, message, ...(detail ? { detail } : {}), ...(nextAction ? { nextAction } : {}) } }, status);

const limitBody = (maxSize: number) =>
  bodyLimit({ maxSize, onError: (c) => fail(c, 413, "body_too_large", "Browser request body too large") });

function stripUndefined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

const CONTROL_BODY_BYTES = 128 * 1024;
const EVAL_BODY_BYTES = 256 * 1024;

const OpenBrowserSessionBody = z.object({
  workspaceId: z.string().min(1).nullable().optional(),
  agentId: z.string().min(1).nullable().optional(),
  url: z.string().max(4096).optional(),
  name: z.string().trim().max(80).nullable().optional(),
  customTitle: z.string().trim().max(160).nullable().optional(),
  profileId: z.string().min(1).max(32).optional(),
  viewport: BrowserViewportPreset.optional(),
  customViewport: BrowserCustomViewport.nullable().optional(),
  rotated: z.boolean().optional(),
  zoom: z.number().min(0.25).max(3).optional(),
  appearance: BrowserAppearanceOverride.optional(),
  lifecycle: RuntimeSessionLifecycle.optional(),
  backend: z.union([BrowserBackendKind, z.literal("auto")]).optional(),
  reuse: z.boolean().optional(),
  lazy: z.boolean().optional(),
});

const BatchBody = z.object({
  steps: z.array(BrowserBatchStep).min(1).max(64),
  includeSnapshot: z.boolean().optional(),
});

const EscalateBody = z.object({
  width: z.number().int().min(640).max(3840).optional(),
  height: z.number().int().min(480).max(2400).optional(),
  scale: z.number().positive().max(4).optional(),
});

const CreateProfileBody = z.object({
  id: z.string().trim().min(1).max(32).optional(),
  name: z.string().trim().min(1).max(64),
  color: z.string().max(32).optional(),
});

const EmergencyStopBody = z.object({
  reason: z.string().max(500).optional(),
});

const UpdateBrowserSessionBody = z.object({
  workspaceId: z.string().min(1).nullable().optional(),
  name: z.string().trim().max(80).nullable().optional(),
  customTitle: z.string().trim().max(160).nullable().optional(),
});

const SyncRendererBody = z.object({
  url: z.string().max(4096).optional(),
  title: z.string().max(500).optional(),
  favicon: z.string().max(2048).nullable().optional(),
  profileId: z.string().min(1).max(32).optional(),
  viewport: BrowserViewportPreset.optional(),
  customViewport: BrowserCustomViewport.nullable().optional(),
  rotated: z.boolean().optional(),
  zoom: z.number().min(0.25).max(3).optional(),
  appearance: BrowserAppearanceOverride.optional(),
  loading: z.boolean().optional(),
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
  audible: z.boolean().optional(),
  muted: z.boolean().optional(),
  consoleErrorCount: z.number().int().nonnegative().optional(),
  networkErrorCount: z.number().int().nonnegative().optional(),
  lastError: z.string().max(400).nullable().optional(),
});

const NavigateBody = z.object({
  url: z.string().min(1).max(4096),
});

const ReloadBody = z.object({
  hard: z.boolean().optional(),
});

const SnapshotBody = z.object({
  interactiveOnly: z.boolean().optional(),
  selector: z.string().max(512).optional(),
  maxNodes: z.number().int().min(10).max(500).optional(),
  since: z.number().int().nonnegative().optional(),
  screenshot: z.enum(["none", "jpeg", "png"]).optional(),
  fullPage: z.boolean().optional(),
});

const EvalBody = z.object({
  expression: z.string().min(1).max(128_000),
});

const ViewportBody = z.object({
  viewport: BrowserViewportPreset.optional(),
  customViewport: BrowserCustomViewport.nullable().optional(),
  rotated: z.boolean().optional(),
  width: z.number().int().min(280).max(3840).nullable().optional(),
  height: z.number().int().min(320).max(2400).nullable().optional(),
  appearance: BrowserAppearanceOverride.optional(),
  zoom: z.number().min(0.25).max(3).optional(),
  settleMs: z.number().int().min(0).max(5_000).optional(),
});

const HandoffBody = z.object({
  reason: z.string().trim().min(1).max(1000),
  kind: BrowserHandoffKind.optional(),
});

const HandoffResolveBody = z.object({
  handoffId: z.string().min(1).optional(),
  note: z.string().max(1000).nullable().optional(),
});

function actorFrom(c: Context<BrowserEnv>): BrowserActor {
  const access = c.get("access");
  return {
    kind: access?.actorKind ?? "local-operator",
    actorId: access?.companionPrincipal
      ? `companion:${access.companionPrincipal.companionId}`
      : (access?.authorityId ?? "local-operator"),
    deviceGrant: access?.grant ?? null,
    agentPrincipal: access?.agentPrincipal ?? null,
    companionPrincipal: access?.companionPrincipal ?? null,
  };
}

export function browserHttpRoutes(host: HostInstance, relay = false): Hono<BrowserEnv> {
  const app = new Hono<BrowserEnv>();
  const { browser } = host;

  app.onError((err, c) => {
    if (err instanceof BrowserError) {
      c.header("x-ramulus-instance-id", host.identity.identity.instanceId);
      return fail(c, err.status, err.code, err.message, err.detail, err.nextAction);
    }
    console.error("[browser-http]", err);
    throw err;
  });

  app.get("/status", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await browser.status(c.req.raw.signal));
  });

  app.get("/profiles", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ profiles: browser.listProfiles() });
  });

  app.post("/profiles", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = CreateProfileBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser profile payload");
    return c.json(browser.createProfile(stripUndefined(parsed.data)), 201);
  });

  app.delete("/profiles/:id", (c) => {
    browser.deleteProfile(c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/sessions", (c) => {
    c.header("cache-control", "no-store");
    const wsId = c.req.query("workspaceId") || undefined;
    return c.json(browser.listSessions(actorFrom(c), wsId));
  });

  app.post("/sessions", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = OpenBrowserSessionBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser session open payload");
    const session = await browser.openSession(stripUndefined(parsed.data), actorFrom(c), c.req.raw.signal);
    return c.json(session, 201);
  });

  app.get("/sessions/:id", (c) => {
    c.header("cache-control", "no-store");
    return c.json(browser.getSession(c.req.param("id"), actorFrom(c)));
  });

  app.patch("/sessions/:id", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = UpdateBrowserSessionBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser session update payload");
    return c.json(browser.updateSession(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c)));
  });

  app.post("/sessions/:id/sync", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = SyncRendererBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser sync payload");
    return c.json(browser.syncRendererState(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c)));
  });

  app.delete("/sessions/:id", async (c) => {
    await browser.closeSession(c.req.param("id"), actorFrom(c));
    return c.body(null, 204);
  });

  app.post("/sessions/:id/navigate", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = NavigateBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid navigation payload");
    return c.json(await browser.navigate(c.req.param("id"), parsed.data.url, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/back", async (c) => {
    return c.json(await browser.back(c.req.param("id"), actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/forward", async (c) => {
    return c.json(await browser.forward(c.req.param("id"), actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/reload", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ReloadBody.safeParse(await c.req.json().catch(() => ({})));
    return c.json(
      await browser.reload(
        c.req.param("id"),
        parsed.success ? stripUndefined(parsed.data) : {},
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/snapshot", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = SnapshotBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid snapshot payload");
    return c.json(
      await browser.snapshot(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c), c.req.raw.signal),
    );
  });

  app.post("/sessions/:id/act", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = BrowserActInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser act payload");
    return c.json(await browser.act(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/batch", limitBody(EVAL_BODY_BYTES), async (c) => {
    const parsed = BatchBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser batch payload");
    return c.json(await browser.batch(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/input", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = BrowserRawInputAction.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser raw input payload");
    return c.json(await browser.dispatchRawInput(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/eval", limitBody(EVAL_BODY_BYTES), async (c) => {
    const parsed = EvalBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid eval payload");
    return c.json(await browser.evaluate(c.req.param("id"), parsed.data.expression, actorFrom(c), c.req.raw.signal));
  });

  app.get("/sessions/:id/console", async (c) => {
    c.header("cache-control", "no-store");
    const level = c.req.query("level") || undefined;
    const tailRaw = c.req.query("tail");
    const sinceRaw = c.req.query("since");
    const tail = tailRaw ? Number.parseInt(tailRaw, 10) : undefined;
    const since = sinceRaw ? Number.parseInt(sinceRaw, 10) : undefined;
    const entries = await browser.consoleLogs(
      c.req.param("id"),
      {
        ...(level ? { level } : {}),
        ...(tail !== undefined && Number.isFinite(tail) ? { tail } : {}),
        ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
      },
      actorFrom(c),
      c.req.raw.signal,
    );
    return c.json({ entries });
  });

  app.get("/sessions/:id/network", async (c) => {
    c.header("cache-control", "no-store");
    const failedOnly = c.req.query("failedOnly") === "1" || c.req.query("failedOnly") === "true";
    const tailRaw = c.req.query("tail");
    const sinceRaw = c.req.query("since");
    const tail = tailRaw ? Number.parseInt(tailRaw, 10) : undefined;
    const since = sinceRaw ? Number.parseInt(sinceRaw, 10) : undefined;
    const entries = await browser.networkLogs(
      c.req.param("id"),
      {
        failedOnly,
        ...(tail !== undefined && Number.isFinite(tail) ? { tail } : {}),
        ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
      },
      actorFrom(c),
      c.req.raw.signal,
    );
    return c.json({ entries });
  });

  app.post("/sessions/:id/viewport", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ViewportBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid viewport payload");
    return c.json(
      await browser.setViewport(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c), c.req.raw.signal),
    );
  });

  app.get("/sessions/:id/screenshot", async (c) => {
    c.header("cache-control", "no-store");
    const format = c.req.query("format") === "png" ? "png" : "jpeg";
    const fullPage = c.req.query("fullPage") === "1" || c.req.query("fullPage") === "true";
    const settleRaw = c.req.query("settleMs");
    const settleParsed = settleRaw ? Number.parseInt(settleRaw, 10) : undefined;
    const settleMs =
      settleParsed !== undefined && Number.isFinite(settleParsed)
        ? Math.max(0, Math.min(5_000, settleParsed))
        : undefined;
    const qualityRaw = c.req.query("quality");
    const qualityParsed = qualityRaw ? Number.parseInt(qualityRaw, 10) : undefined;
    const quality =
      qualityParsed !== undefined && Number.isFinite(qualityParsed)
        ? Math.max(30, Math.min(95, qualityParsed))
        : undefined;
    return c.json(
      await browser.screenshot(
        c.req.param("id"),
        {
          format,
          fullPage,
          ...(settleMs !== undefined ? { settleMs } : {}),
          ...(quality !== undefined ? { quality } : {}),
        },
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/wait", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = BrowserWaitInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid wait payload");
    return c.json(await browser.waitFor(c.req.param("id"), parsed.data, actorFrom(c), c.req.raw.signal));
  });

  app.post("/sessions/:id/lease", (c) => {
    return c.json(browser.takeControl(c.req.param("id"), actorFrom(c)), 201);
  });

  app.post("/sessions/:id/lease/:leaseId/renew", (c) => {
    return c.json(browser.renewLease(c.req.param("id"), c.req.param("leaseId"), actorFrom(c)));
  });

  app.delete("/sessions/:id/lease/:leaseId", (c) => {
    browser.releaseControl(c.req.param("id"), c.req.param("leaseId"), actorFrom(c));
    return c.body(null, 204);
  });

  app.post("/sessions/:id/handoff", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = HandoffBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser handoff payload");
    return c.json(browser.requestHandoff(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c)), 201);
  });

  app.post("/sessions/:id/handoff/resume", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = HandoffResolveBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser handoff resume payload");
    return c.json(browser.resumeHandoff(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c)));
  });

  app.get("/sessions/:id/har", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await browser.exportHar(c.req.param("id"), actorFrom(c), c.req.raw.signal));
  });

  app.get("/sessions/:id/stream-http", async (c) => {
    const actor = actorFrom(c);
    const grant = actor.deviceGrant;
    if (!relay || actor.kind !== "device" || !grant) {
      return fail(c, 403, "forbidden", "Browser relay streaming requires a paired device");
    }
    const allowed = () => !host.remoteAccess.isFreeRelayTier();
    c.header("cache-control", "no-store");
    if (!allowed() || c.req.method === "HEAD") return c.body(null, 204);
    const revoked = new AbortController();
    const release = host.devices.watch(grant, () => revoked.abort());
    const signal = AbortSignal.any([c.req.raw.signal, revoked.signal]);
    try {
      const stream = await browser.openRelayStream(c.req.param("id"), actor, signal, allowed, release);
      if (!stream) {
        release();
        return c.body(null, 204);
      }
      return c.newResponse(stream, 200, {
        "content-type": BROWSER_STREAM_TYPE,
        "x-ramulus-stream": "1",
        "x-content-type-options": "nosniff",
      });
    } catch (error) {
      release();
      throw error;
    }
  });

  app.post("/sessions/:id/stream-ticket", (c) => {
    c.header("cache-control", "no-store");
    return c.json(browser.issueStreamTicket(c.req.param("id"), actorFrom(c)), 201);
  });

  app.post("/sessions/:id/escalate", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = EscalateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser escalation payload");
    return c.json(
      await browser.escalateToVirtualDisplay(
        c.req.param("id"),
        stripUndefined(parsed.data),
        actorFrom(c),
        c.req.raw.signal,
      ),
    );
  });

  app.post("/sessions/:id/emergency-stop", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = EmergencyStopBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid emergency stop payload");
    return c.json(browser.emergencyStop(c.req.param("id"), parsed.data.reason, actorFrom(c)));
  });

  app.post("/sessions/:id/handoff/cancel", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = HandoffResolveBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid browser handoff cancel payload");
    return c.json(browser.cancelHandoff(c.req.param("id"), stripUndefined(parsed.data), actorFrom(c)));
  });

  return app;
}
