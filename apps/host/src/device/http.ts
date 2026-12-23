// HTTP routes for self-contained ADB device discovery, streaming, and control.
// Mounted at `/v1/devices` in `apps/host/src/server.ts`.

import { type Context, Hono } from "hono";
import { z } from "zod";
import { isValidSerial } from "./adb.ts";
import { DeviceError, DeviceService } from "./service.ts";

const ActionBodySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tap"),
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
  }),
  z.object({
    type: z.literal("swipe"),
    x1: z.number().finite().min(0).max(1),
    y1: z.number().finite().min(0).max(1),
    x2: z.number().finite().min(0).max(1),
    y2: z.number().finite().min(0).max(1),
    durationMs: z.number().finite().optional(),
  }),
  z.object({
    type: z.literal("key"),
    keycode: z.number().int().min(0).max(1000),
  }),
  z.object({
    type: z.literal("text"),
    text: z.string().max(4096),
  }),
  z.object({
    type: z.literal("rotate"),
  }),
  z.object({
    type: z.literal("brightness"),
    value: z.number().finite(),
  }),
]);

export interface DeviceRouteHelpers {
  fail: (c: Context, status: 400 | 401 | 403 | 404 | 409 | 500 | 502 | 503, code: string, message: string) => Response;
  authorize?: (c: Context) => Promise<Response | null> | Response | null;
}

function clampFps(raw: string | undefined): number {
  const n = raw ? Number.parseInt(raw, 10) : 6;
  if (!Number.isFinite(n)) return 6;
  return Math.max(1, Math.min(15, n));
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function deviceHttpRoutes(helpers: DeviceRouteHelpers, service = new DeviceService()): Hono {
  const app = new Hono();

  // CORS & auth middleware matching Host conventions.
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "authorization, content-type, x-ramulus-host, x-ramulus-epoch",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-max-age": "7200",
      });
    }
    if (c.req.header("authorization") !== undefined) {
      c.header("access-control-allow-origin", "*");
      c.header("access-control-expose-headers", "x-ramulus-host-id, x-ramulus-data-epoch");
    }
    if (helpers.authorize) {
      const denied = await helpers.authorize(c);
      if (denied) return denied;
    }
    return next();
  });

  app.get("/", async (c) => {
    try {
      const payload = await service.listDevices();
      return c.json(payload, 200, { "cache-control": "no-store" });
    } catch (err) {
      if (err instanceof DeviceError) {
        return helpers.fail(c, err.status, err.code, err.message);
      }
      return helpers.fail(c, 500, "device_error", err instanceof Error ? err.message : "Failed to list devices");
    }
  });

  app.get("/:serial/frame", async (c) => {
    const serial = c.req.param("serial");
    try {
      const png = await service.captureFrame(serial);
      const body = new Uint8Array(png.byteLength);
      body.set(png);
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof DeviceError) {
        return helpers.fail(c, err.status, err.code, err.message);
      }
      return helpers.fail(c, 500, "device_error", err instanceof Error ? err.message : "Failed to capture frame");
    }
  });

  app.get("/:serial/stream", async (c) => {
    const serial = c.req.param("serial");
    if (!isValidSerial(serial)) {
      return helpers.fail(c, 400, "invalid_serial", "Invalid device serial format");
    }
    const fps = clampFps(c.req.query("fps"));
    const intervalMs = Math.round(1000 / fps);
    const boundary = "frame";
    const abortController = new AbortController();

    // Stop the capture loop cleanly when the client disconnects.
    c.req.raw.signal?.addEventListener("abort", () => abortController.abort(), { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        while (!abortController.signal.aborted) {
          const started = Date.now();
          try {
            const png = await service.captureFrame(serial);
            if (abortController.signal.aborted) break;
            const header = `--${boundary}\r\nContent-Type: image/png\r\nContent-Length: ${png.byteLength}\r\n\r\n`;
            controller.enqueue(encoder.encode(header));
            controller.enqueue(new Uint8Array(png.buffer, png.byteOffset, png.byteLength));
            controller.enqueue(encoder.encode("\r\n"));
          } catch (err) {
            if (err instanceof DeviceError && (err.status === 400 || err.status === 503)) {
              break;
            }
            // Transient capture failure; retry after interval unless aborted.
          }
          const elapsed = Date.now() - started;
          const waitMs = Math.max(0, intervalMs - elapsed);
          if (waitMs > 0) {
            await delay(waitMs, abortController.signal);
          }
        }
        try {
          controller.close();
        } catch {
          // Stream may already be closed/errored.
        }
      },
      cancel() {
        abortController.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": `multipart/x-mixed-replace; boundary=${boundary}`,
        "cache-control": "no-store",
        connection: "keep-alive",
      },
    });
  });

  app.get("/:serial/h264", async (c) => {
    const serial = c.req.param("serial");
    if (!isValidSerial(serial)) {
      return helpers.fail(c, 400, "invalid_serial", "Invalid device serial format");
    }
    const maxRaw = c.req.query("max");
    const bitRaw = c.req.query("bitrate");
    const maxLongSide = maxRaw ? Number.parseInt(maxRaw, 10) : 1280;
    const bitRate = bitRaw ? Number.parseInt(bitRaw, 10) : 6_000_000;
    const abortController = new AbortController();
    let activeProc: ReturnType<DeviceService["openH264Stream"]> extends Promise<infer R>
      ? R extends { proc: infer P }
        ? P | null
        : never
      : never = null;

    const killProc = () => {
      if (activeProc && !activeProc.killed) {
        try {
          activeProc.kill();
        } catch {
          // ignore
        }
      }
      activeProc = null;
    };

    c.req.raw.signal?.addEventListener(
      "abort",
      () => {
        abortController.abort();
        killProc();
      },
      { once: true },
    );

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        while (!abortController.signal.aborted) {
          let proc: Awaited<ReturnType<DeviceService["openH264Stream"]>>["proc"];
          try {
            const opened = await service.openH264Stream(serial, {
              ...(Number.isFinite(maxLongSide) ? { maxLongSide } : {}),
              ...(Number.isFinite(bitRate) ? { bitRate } : {}),
            });
            proc = opened.proc;
            activeProc = proc;
          } catch (err) {
            if (err instanceof DeviceError && (err.status === 400 || err.status === 503)) {
              break;
            }
            await delay(500, abortController.signal);
            continue;
          }

          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              if (activeProc === proc) activeProc = null;
              resolve();
            };
            proc.stdout.on("data", (chunk: Buffer) => {
              if (abortController.signal.aborted) return;
              try {
                controller.enqueue(new Uint8Array(chunk));
              } catch {
                abortController.abort();
                killProc();
                finish();
              }
            });
            proc.stdout.on("error", finish);
            proc.once("error", finish);
            proc.once("close", finish);
          });

          if (!abortController.signal.aborted) {
            await delay(80, abortController.signal);
          }
        }
        try {
          controller.close();
        } catch {
          // ignore
        }
      },
      cancel() {
        abortController.abort();
        killProc();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "video/h264",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        connection: "keep-alive",
      },
    });
  });

  app.post("/:serial/action", async (c) => {
    const serial = c.req.param("serial");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = ActionBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid action payload" }, 400);
    }

    try {
      const action =
        parsed.data.type === "swipe"
          ? {
              type: "swipe" as const,
              x1: parsed.data.x1,
              y1: parsed.data.y1,
              x2: parsed.data.x2,
              y2: parsed.data.y2,
              ...(parsed.data.durationMs !== undefined ? { durationMs: parsed.data.durationMs } : {}),
            }
          : parsed.data;
      const result = await service.performAction(serial, action);
      return c.json(result, result.ok ? 200 : 502, { "cache-control": "no-store" });
    } catch (err) {
      if (err instanceof DeviceError) {
        return c.json({ ok: false, error: err.message }, err.status);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : "Action failed" }, 500);
    }
  });

  return app;
}
