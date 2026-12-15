import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createHostClient } from "@ramulus/client";
import {
  decodeTerminalServerPacket,
  encodeTerminalAckPacket,
  encodeTerminalInputPacket,
  encodeTerminalResizePacket,
  TERMINAL_WS_PROTOCOL,
  TERMINAL_WS_TICKET_PREFIX,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createHost } from "../host.ts";
import { attachServerUpgrade, createApp } from "../server.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function startHostServer() {
  const home = mkdtempSync(join(tmpdir(), "term-ws-"));
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      hostName: "term-ws-test",
      webDist: null,
    },
    { adapters: [], probeOnStart: false, env: { RAMULUS_VAULT_FILE_ONLY: "1" } },
  );
  const app = createApp(host);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }) as Server;
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  host.setBoundPort(port);
  const detachUpgrade = attachServerUpgrade(server, host);
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  cleanups.push(async () => {
    detachUpgrade();
    await host.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    rmSync(home, { recursive: true, force: true });
  });

  const client = createHostClient({ baseUrl, token: host.token });
  const snap = await client.snapshot();
  const wsId = snap.workspaces[0]!.id;
  return { host, client, wsId, baseUrl, wsBase };
}

describe("Terminal full-duplex binary WebSocket", () => {
  it("streams real PTY output, input, idempotent resize, since-cursor resume, and exit over binary WS", async () => {
    const { host, client, wsId } = await startHostServer();
    const term = await client.createTerminal(wsId, { cols: 80, rows: 24 });

    let received = "";
    let lastCursor = 0;
    let openedMode: string | null = null;

    const conn = client.connectTerminal!(
      term.id,
      {
        onOpen: (mode) => {
          openedMode = mode;
        },
        onData: (data, cursor) => {
          received += data;
          if (cursor !== undefined) lastCursor = cursor;
          conn.ack(data.length);
        },
        onExit: () => {},
      },
      { WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket },
    );

    await vi.waitFor(() => expect(openedMode).toBe("ws"), { timeout: 5_000 });
    await conn.resize(110, 34);
    await vi.waitFor(() => {
      const info = host.terminals.info(term.id);
      expect(info?.cols).toBe(110);
      expect(info?.rows).toBe(34);
    });

    await conn.sendInput("printf 'WS_%s_OK\\n' 42\r");
    await vi.waitFor(() => expect(received).toContain("WS_42_OK"), { timeout: 5_000 });
    expect(lastCursor).toBeGreaterThan(0);

    // Reconnect from lastCursor should not duplicate earlier output and should deliver subsequent output & exit.
    conn.close();
    let resumed = "";
    let exitedCode: number | null | undefined;
    let resumedOpen = false;
    const conn2 = client.connectTerminal!(
      term.id,
      {
        onOpen: () => {
          resumedOpen = true;
        },
        onData: (data) => {
          resumed += data;
        },
        onExit: (code) => {
          exitedCode = code;
        },
      },
      { since: lastCursor, WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket },
    );

    await vi.waitFor(() => expect(resumedOpen).toBe(true), { timeout: 5_000 });
    await conn2.sendInput("printf 'AFTER_%s_RESUME\\n' 99 && exit 0\r");
    await vi.waitFor(() => expect(exitedCode).toBe(0), { timeout: 5_000 });
    expect(resumed).toContain("AFTER_99_RESUME");
    expect(resumed).not.toContain("WS_42_OK");
    conn2.close();
  });

  it("enforces single-use tickets and rejects untrusted cross-origin upgrades without burning operator tickets", async () => {
    const { client, wsId, wsBase } = await startHostServer();
    const term = await client.createTerminal(wsId, { cols: 80, rows: 24 });
    const issued = await client.createTerminalStreamTicket!(term.id);

    // 1. Untrusted origin must be rejected (403) without burning the local operator ticket.
    const evilStatus = await new Promise<number>((resolve, reject) => {
      const evil = new WebSocket(
        `${wsBase}${issued.wsPath}`,
        [TERMINAL_WS_PROTOCOL, `${TERMINAL_WS_TICKET_PREFIX}${issued.ticket}`],
        { headers: { origin: "https://evil.example" } },
      );
      evil.on("error", () => {});
      evil.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      evil.once("open", () => {
        evil.close();
        reject(new Error("Evil origin should not connect"));
      });
    });
    expect(evilStatus).toBe(403);

    // 2. Legitimate local origin can still consume the unburned ticket.
    const good = new WebSocket(
      `${wsBase}${issued.wsPath}`,
      [TERMINAL_WS_PROTOCOL, `${TERMINAL_WS_TICKET_PREFIX}${issued.ticket}`],
      { headers: { origin: "file://" } },
    );
    await new Promise<void>((resolve, reject) => {
      good.once("open", () => resolve());
      good.once("error", reject);
    });
    expect(good.protocol).toBe(TERMINAL_WS_PROTOCOL);
    good.send(encodeTerminalResizePacket(96, 30));
    good.send(encodeTerminalInputPacket("echo LEGIT_OK\r"));
    good.send(encodeTerminalAckPacket(128));
    const gotOutput = await new Promise<boolean>((resolve) => {
      let buf = "";
      const timer = setTimeout(() => resolve(false), 5_000);
      good.on("message", (raw) => {
        const pkt = decodeTerminalServerPacket(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        if (pkt?.type === "data") {
          buf += pkt.data;
          if (buf.includes("LEGIT_OK")) {
            clearTimeout(timer);
            resolve(true);
          }
        }
      });
    });
    expect(gotOutput).toBe(true);
    good.close();

    // 3. Replaying the consumed ticket must fail with 401.
    const replayStatus = await new Promise<number>((resolve, reject) => {
      const replay = new WebSocket(`${wsBase}${issued.wsPath}`, [
        TERMINAL_WS_PROTOCOL,
        `${TERMINAL_WS_TICKET_PREFIX}${issued.ticket}`,
      ]);
      replay.on("error", () => {});
      replay.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      replay.once("open", () => {
        replay.close();
        reject(new Error("Replayed ticket should not connect"));
      });
    });
    expect(replayStatus).toBe(401);
  });

  it("applies credit-based PTY pause/resume backpressure over WS", async () => {
    const { host, client, wsId, wsBase } = await startHostServer();
    const term = await client.createTerminal(wsId, { cols: 80, rows: 24 });
    const internal = host.terminals.get(term.id)!;
    const pauseSpy = vi.spyOn(internal.pty!, "pause");
    const resumeSpy = vi.spyOn(internal.pty!, "resume");

    const issued = await client.createTerminalStreamTicket!(term.id);
    const sock = new WebSocket(`${wsBase}${issued.wsPath}`, [
      TERMINAL_WS_PROTOCOL,
      `${TERMINAL_WS_TICKET_PREFIX}${issued.ticket}`,
    ]);
    await new Promise<void>((resolve, reject) => {
      sock.once("open", () => resolve());
      sock.once("error", reject);
    });

    let totalChars = 0;
    sock.on("message", (raw) => {
      const pkt = decodeTerminalServerPacket(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      if (pkt?.type === "data") totalChars += pkt.data.length;
    });

    // Generate > 300 KiB of output without sending ACKs to trigger high-water PTY pause.
    sock.send(encodeTerminalInputPacket("node -e 'process.stdout.write(\"A\".repeat(320 * 1024))'\r"));
    await vi.waitFor(() => expect(pauseSpy).toHaveBeenCalled(), { timeout: 5_000 });

    // Send ACK covering received chars so PTY resumes cleanly.
    sock.send(encodeTerminalAckPacket(totalChars + 320 * 1024));
    await vi.waitFor(() => expect(resumeSpy).toHaveBeenCalled(), { timeout: 5_000 });
    sock.close();
  });

  it("arbitrates multi-device size ownership (claim vs passive update) and rehydrates VT modes without replaying device queries", async () => {
    const { host, client, wsId, wsBase } = await startHostServer();
    const term = await client.createTerminal(wsId, { cols: 100, rows: 30 });

    const ticketA = await client.createTerminalStreamTicket!(term.id);
    const ticketB = await client.createTerminalStreamTicket!(term.id);

    const openSocket = (ticket: { wsPath: string; ticket: string }) =>
      new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`${wsBase}${ticket.wsPath}`, [
          TERMINAL_WS_PROTOCOL,
          `${TERMINAL_WS_TICKET_PREFIX}${ticket.ticket}`,
        ]);
        s.once("open", () => resolve(s));
        s.once("error", reject);
      });

    const sockA = await openSocket(ticketA);
    const sockB = await openSocket(ticketB);

    // 1. Desktop (sockA) claims 120x36.
    sockA.send(encodeTerminalResizePacket(120, 36, true));
    await vi.waitFor(
      () => {
        const info = host.terminals.info(term.id);
        expect(info?.cols).toBe(120);
        expect(info?.rows).toBe(36);
      },
      { timeout: 3_000 },
    );
    const ownerA = host.terminals.getSizeOwner(term.id);
    expect(ownerA).toBeTruthy();

    // 2. Passive mobile viewer (sockB, claim=false) must NOT hijack Desktop's PTY dimensions.
    sockB.send(encodeTerminalResizePacket(44, 18, false));
    await new Promise((r) => setTimeout(r, 80));
    expect(host.terminals.info(term.id)?.cols).toBe(120);
    expect(host.terminals.info(term.id)?.rows).toBe(36);
    expect(host.terminals.getSizeOwner(term.id)).toBe(ownerA);

    // 3. Explicit claim from sockB transfers ownership cleanly.
    sockB.send(encodeTerminalResizePacket(64, 22, true));
    await vi.waitFor(
      () => {
        const info = host.terminals.info(term.id);
        expect(info?.cols).toBe(64);
        expect(info?.rows).toBe(22);
      },
      { timeout: 3_000 },
    );
    expect(host.terminals.getSizeOwner(term.id)).not.toBe(ownerA);

    // 4. Run a live TUI-like child that enters alt-screen + bracketed-paste + emits DA1/CPR queries and stays open.
    sockA.send(
      encodeTerminalInputPacket(
        `node -e 'process.stdout.write("\\x1b[?1049h\\x1b[?2004h\\x1b[6n\\x1b[cALT_SCREEN_BODY"); setInterval(()=>{}, 5000)'\r`,
      ),
    );
    await vi.waitFor(
      () => {
        expect(host.terminals.getModes(term.id)?.alternateScreen).toBe(true);
        expect(host.terminals.getModes(term.id)?.bracketedPaste).toBe(true);
      },
      { timeout: 4_000 },
    );

    const ticketC = await client.createTerminalStreamTicket!(term.id);
    const sockC = new WebSocket(`${wsBase}${ticketC.wsPath}`, [
      TERMINAL_WS_PROTOCOL,
      `${TERMINAL_WS_TICKET_PREFIX}${ticketC.ticket}`,
    ]);
    const replayed = await new Promise<string>((resolve, reject) => {
      let acc = "";
      const timer = setTimeout(() => resolve(acc), 3_000);
      sockC.on("error", reject);
      sockC.on("message", (raw) => {
        const pkt = decodeTerminalServerPacket(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        if (pkt?.type === "data") {
          acc += pkt.data;
          if (acc.includes("ALT_SCREEN_BODY")) {
            clearTimeout(timer);
            resolve(acc);
          }
        }
      });
    });

    expect(replayed).toContain("\x1b[?1049h");
    expect(replayed).toContain("\x1b[?2004h");
    expect(replayed).toContain("ALT_SCREEN_BODY");
    expect(replayed).not.toContain("\x1b[6n");
    expect(replayed).not.toContain("\x1b[c");

    // 5. Closing active owner releases size ownership.
    const currentOwner = host.terminals.getSizeOwner(term.id);
    sockA.close();
    sockB.close();
    sockC.close();
    await vi.waitFor(
      () => {
        expect(host.terminals.getSizeOwner(term.id)).not.toBe(currentOwner);
      },
      { timeout: 3_000 },
    );
  }, 15_000);
});
