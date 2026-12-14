import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_OK, EXIT_UNKNOWN, EXIT_USAGE } from "../framework/envelope.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

interface MockRouteResult {
  status?: number;
  body?: unknown;
}

async function startMockCompanionHost(
  handler: (
    req: IncomingMessage,
    pathname: string,
    search: URLSearchParams,
    body: unknown,
  ) => MockRouteResult | Promise<MockRouteResult>,
) {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-companion-reg-"));
  tempDirs.push(home);
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "op-reg-token\n", "utf8");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;

    const result = await handler(req, url.pathname, url.searchParams, parsedBody);
    res.setHeader("x-ramulus-host-id", "host-reg-1");
    res.setHeader("x-ramulus-data-epoch", "epoch-reg-1");
    const status = result.status ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body ?? {}));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return {
    baseUrl,
    home,
    opEnv: { RAMULUS_HOME: home, RAMULUS_HOST_URL: baseUrl },
    pinnedAgentEnv: (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_AGENT_TOKEN: "t".repeat(48),
      RAMULUS_AGENT_ID: "companion_primary",
      RAMULUS_COMPANION_TURN_ID: "cturn_reg_1",
      RAMULUS_COMPANION_ROLE: "main",
      ...extra,
    }),
    close,
  };
}

function makeCompanions() {
  const now = 1_733_256_000_000;
  const appearance = {
    speciesId: "ramulus",
    colorwayId: "sage",
    accessoryId: "none",
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
  };
  return [
    {
      companionId: "companion_primary",
      hostId: "host-reg-1",
      dataEpoch: "epoch-reg-1",
      slug: "ramulus",
      name: "Ramulus",
      isPrimary: true,
      configured: true,
      status: "active",
      nativeSessionState: "live",
      appearance,
      workspacePath: "/tmp/companions/ramulus",
      isCustomDirectory: false,
      workspaceUnavailableReason: null,
      runtimeRevision: "rev-1",
      memoryRevision: "mrev-1",
      activeWorkerCount: 0,
      activeDelegationCount: 0,
      unreadCount: 0,
      blockingCount: 0,
      latestActivityAt: now,
      updatedAt: now,
    },
  ];
}

describe("Gate 2 Regression: ramulus companion CLI edge cases", () => {
  it("handles repeatable --artifact/--name/--mime (including partial overrides & MIME inference), --ref (all kinds + JSON + invalid), and --choice (plain + JSON)", async () => {
    const commandsSent: Array<Record<string, unknown>> = [];
    const mock = await startMockCompanionHost((req, pathname, _search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as Record<string, unknown>;
        commandsSent.push(cmd);
        return {
          body: {
            commandId: String(cmd.commandId),
            status: "accepted",
            result: { messageId: "cmsg_reg_1", seq: "1" },
            error: null,
            at: 1,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
    });

    // 3 repeatable artifacts with partial --name / --mime (3rd falls back to basename + ext MIME)
    const pub = await runCli(
      [
        "companion",
        "publish",
        "--id",
        "op-reg-123456",
        "--intent",
        "answer",
        "--artifact",
        "outputs/a.png",
        "--name",
        "chart.png",
        "--mime",
        "image/png",
        "--artifact",
        "outputs/b.unknownext",
        "--name",
        "raw-dump",
        "--mime",
        "application/custom",
        "--artifact",
        "outputs/summary.md",
        "--ref",
        "matter:pm_1:release-v2:Release V2",
        "--ref",
        "file:ws_1:src/app.ts:99",
        "--ref",
        "coordination:coord_1",
        "--ref",
        '{"kind":"spec","sourceId":"ks_1","relPath":"arch/companion.md"}',
        "--choice",
        "Approve",
        "--choice",
        '{"id":"reject_id","label":"Reject"}',
        "--choice",
        "   ",
        "--json",
        "Multi-artifact publish",
      ],
      mock.pinnedAgentEnv(),
    );
    expect(pub.exitCode, pub.stdout + pub.stderr).toBe(EXIT_OK);
    const envelope = JSON.parse(pub.stdout);
    expect(envelope).toMatchObject({
      ok: true,
      schemaVersion: 1,
      command: "companion publish",
      hostId: "host-reg-1",
      dataEpoch: "epoch-reg-1",
      data: { messageId: "cmsg_reg_1", seq: "1" },
    });
    expect(envelope.receipt.status).toBe("accepted");

    expect(commandsSent[0]).toMatchObject({
      type: "companion.publish",
      companionId: "companion_primary",
      artifacts: [
        { path: "outputs/a.png", name: "chart.png", mime: "image/png" },
        { path: "outputs/b.unknownext", name: "raw-dump", mime: "application/custom" },
        { path: "outputs/summary.md", name: "summary.md", mime: "text/markdown" },
      ],
      refs: [
        { kind: "matter", matterId: "pm_1", slug: "release-v2", title: "Release V2" },
        { kind: "file", workspaceId: "ws_1", path: "src/app.ts", line: 99 },
        { kind: "coordination", coordinationId: "coord_1" },
        { kind: "spec", sourceId: "ks_1", relPath: "arch/companion.md" },
      ],
      choices: [{ label: "Approve" }, { id: "reject_id", label: "Reject" }],
      text: "Multi-artifact publish",
    });

    // Edge case: positional text "receipt" with `companion publish --id ... --intent answer receipt`
    // MUST NOT collide with `companion publish receipt` subcommand!
    const receiptWordPublish = await runCli(
      ["companion", "publish", "--id", "op-reg-word", "--intent", "answer", "--json", "receipt"],
      mock.pinnedAgentEnv(),
    );
    expect(receiptWordPublish.exitCode, receiptWordPublish.stdout + receiptWordPublish.stderr).toBe(EXIT_OK);
    expect(JSON.parse(receiptWordPublish.stdout).command).toBe("companion publish");

    // Empty --artifact "" fails with EXIT_USAGE and JSON error envelope
    const emptyArt = await runCli(
      ["companion", "publish", "--id", "op-bad-1", "--intent", "answer", "--artifact", "", "--json", "hi"],
      mock.pinnedAgentEnv(),
    );
    expect(emptyArt.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(emptyArt.stdout)).toMatchObject({
      ok: false,
      schemaVersion: 1,
      error: { code: "invalid_argument" },
    });

    // Invalid --ref kind & invalid line 0 fail with EXIT_USAGE
    const badRefKind = await runCli(
      ["companion", "publish", "--id", "op-bad-2", "--intent", "answer", "--ref", "bogus:123", "--json", "hi"],
      mock.pinnedAgentEnv(),
    );
    expect(badRefKind.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badRefKind.stdout).error.code).toBe("invalid_ref");

    const badRefLine = await runCli(
      ["companion", "publish", "--id", "op-bad-3", "--intent", "answer", "--ref", "file:ws_1:a.ts:0", "--json", "hi"],
      mock.pinnedAgentEnv(),
    );
    expect(badRefLine.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badRefLine.stdout).error.code).toBe("invalid_ref");
  });

  it("handles repeatable --attachment on delegate start and ambiguous target errors", async () => {
    const commandsSent: Array<Record<string, unknown>> = [];
    const mock = await startMockCompanionHost((req, pathname, _search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/companions/delegation-targets") {
        return {
          body: [
            {
              hostId: "host-r1",
              hostName: "Remote 1",
              dataEpoch: "ep-r1",
              companionId: "companion_fox_1",
              slug: "shared-fox",
              name: "Fox 1",
              isPrimary: false,
              status: "active",
              local: false,
              transportMode: "client_relay",
              eligible: true,
              ineligibleReason: null,
            },
            {
              hostId: "host-r2",
              hostName: "Remote 2",
              dataEpoch: "ep-r2",
              companionId: "companion_fox_2",
              slug: "shared-fox",
              name: "Fox 2",
              isPrimary: false,
              status: "active",
              local: false,
              transportMode: "client_relay",
              eligible: true,
              ineligibleReason: null,
            },
          ],
        };
      }
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as Record<string, unknown>;
        commandsSent.push(cmd);
        return {
          body: {
            commandId: String(cmd.commandId),
            status: "accepted",
            result: { delegationId: "cdel_reg_1" },
            error: null,
            at: 1,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
    });

    // Ambiguous slug across two remote Hosts rejects with EXIT_USAGE
    const ambig = await runCli(
      ["companion", "delegate", "start", "--to", "shared-fox", "--title", "Check", "--brief", "Run", "--json"],
      mock.pinnedAgentEnv(),
    );
    expect(ambig.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(ambig.stdout).error.code).toBe("ambiguous_target");

    // Disambiguated hostId:slug with repeatable --attachment/--name/--mime succeeds
    const ok = await runCli(
      [
        "companion",
        "delegate",
        "start",
        "--to",
        "host-r2:shared-fox",
        "--title",
        "Check",
        "--brief",
        "Run",
        "--attachment",
        "docs/spec.md",
        "--name",
        "spec-v2.md",
        "--mime",
        "text/markdown",
        "--attachment",
        "outputs/log.txt",
        "--json",
      ],
      mock.pinnedAgentEnv(),
    );
    expect(ok.exitCode, ok.stdout + ok.stderr).toBe(EXIT_OK);
    expect(commandsSent[0]).toMatchObject({
      type: "companion.delegate.start",
      toCompanion: { hostId: "host-r2", dataEpoch: "ep-r2", companionId: "companion_fox_2" },
      attachments: [
        { path: "docs/spec.md", name: "spec-v2.md", mime: "text/markdown" },
        { path: "outputs/log.txt", name: "log.txt", mime: "text/plain" },
      ],
    });
  });

  it("returns EXIT_CONFLICT (5) on HTTP 409 or conflict receipt, EXIT_UNKNOWN (6) on 502/outcome_unknown, and EXIT_AUTH (3) when Pinned Agent Mode uses --host", async () => {
    const mock = await startMockCompanionHost((req, pathname, _search, body) => {
      if (pathname === "/api/companions") return { body: makeCompanions() };
      if (pathname === "/api/commands" && req.method === "POST") {
        const cmd = body as { commandId: string; opId?: string };
        if (cmd.opId === "op-http-409") {
          return { status: 409, body: { error: { code: "command_conflict", message: "HTTP 409 conflict" } } };
        }
        if (cmd.opId === "op-receipt-409") {
          return {
            body: {
              commandId: cmd.commandId,
              status: "rejected",
              result: null,
              error: { code: "command_conflict", message: "Receipt 409 conflict" },
              at: 1,
            },
          };
        }
        if (cmd.opId === "op-http-502") {
          return { status: 502, body: { error: { code: "bad_gateway", message: "Dropped" } } };
        }
        if (cmd.opId === "op-receipt-unknown") {
          return {
            body: {
              commandId: cmd.commandId,
              status: "rejected",
              result: null,
              error: { code: "outcome_unknown", message: "Ambiguous receipt" },
              at: 1,
            },
          };
        }
        return { body: { commandId: cmd.commandId, status: "accepted", result: { ok: "1" }, error: null, at: 1 } };
      }
      return { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
    });

    // HTTP 409 -> EXIT_CONFLICT (5)
    const c1 = await runCli(
      ["companion", "publish", "--id", "op-http-409", "--intent", "answer", "--json", "hello"],
      mock.opEnv,
    );
    expect(c1.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(c1.stdout)).toMatchObject({ ok: false, error: { code: "command_conflict" } });

    // Rejected receipt with command_conflict -> EXIT_CONFLICT (5)
    const c2 = await runCli(
      ["companion", "publish", "--id", "op-receipt-409", "--intent", "answer", "--json", "hello"],
      mock.opEnv,
    );
    expect(c2.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(c2.stdout)).toMatchObject({ ok: false, error: { code: "command_conflict" } });

    // HTTP 502 transport ambiguity -> EXIT_UNKNOWN (6)
    const u1 = await runCli(
      [
        "companion",
        "publish",
        "--id",
        "op-http-502",
        "--intent",
        "answer",
        "--command-id",
        "cid-502",
        "--json",
        "hello",
      ],
      mock.opEnv,
    );
    expect(u1.exitCode).toBe(EXIT_UNKNOWN);
    expect(JSON.parse(u1.stdout)).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown", commandId: "cid-502" },
    });

    // Rejected receipt with outcome_unknown -> EXIT_UNKNOWN (6)
    const u2 = await runCli(
      [
        "companion",
        "publish",
        "--id",
        "op-receipt-unknown",
        "--intent",
        "answer",
        "--command-id",
        "cid-unk",
        "--json",
        "hello",
      ],
      mock.opEnv,
    );
    expect(u2.exitCode).toBe(EXIT_UNKNOWN);
    expect(JSON.parse(u2.stdout)).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown", commandId: "cid-unk" },
    });

    // Pinned Agent Mode (RAMULUS_AGENT_TOKEN + RAMULUS_AGENT_ID) rejecting --host <other> -> EXIT_AUTH (3)
    const p1 = await runCli(["companion", "list", "--host", "tablet", "--json"], mock.pinnedAgentEnv());
    expect(p1.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(p1.stdout)).toMatchObject({ ok: false, error: { code: "agent_mode_pinned" } });

    // Pinned Agent Mode with --host local is permitted and resolves companion via RAMULUS_AGENT_ID (without RAMULUS_COMPANION_ID)
    const p2 = await runCli(
      ["companion", "publish", "--id", "op-ok", "--intent", "answer", "--host", "local", "--json", "ok"],
      mock.pinnedAgentEnv(),
    );
    expect(p2.exitCode, p2.stdout + p2.stderr).toBe(EXIT_OK);

    // Pinned Agent Mode NEVER falls back to operator token even if RAMULUS_HOME has host/token
    const p3 = await runCli(["companion", "list", "--host", "tablet", "--json"], {
      ...mock.opEnv,
      ...mock.pinnedAgentEnv(),
    });
    expect(p3.exitCode).toBe(EXIT_AUTH);
  });
});
