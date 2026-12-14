import { describe, expect, it } from "vitest";
import {
  AssignmentBlockerDetail,
  clampText,
  HostEvent,
  HostRoute,
  normalizeAssignmentBlockerDetail,
  parseHostEventResilient,
  parseSnapshotResilient,
  Snapshot,
} from "./index.ts";

/** Deterministic PRNG (Mulberry32) so every fuzz run is 100% reproducible on failure. */
function makeRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return Math.floor(this.next() * (max - min + 1)) + min;
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)]!;
    },
    bool(p = 0.5): boolean {
      return this.next() < p;
    },
  };
}

const UNICODE_ALPHABET = [
  "a",
  "Z",
  "0",
  " ",
  "\t",
  "\n",
  "\r",
  "\0",
  "/",
  ":",
  "[",
  "]",
  "{",
  "}",
  "中",
  "文",
  "🚀",
  "🧪",
  "👨‍👩‍👧‍👦",
  "🇺🇸",
  "e\u0301",
  "…",
];

function randomWellFormedString(rng: ReturnType<typeof makeRng>, minLen: number, maxLen: number): string {
  const tokens = rng.int(minLen, maxLen);
  let out = "";
  for (let i = 0; i < tokens; i++) {
    out += rng.pick(UNICODE_ALPHABET);
  }
  return out;
}

function randomJsonValue(rng: ReturnType<typeof makeRng>, depth = 0): unknown {
  if (depth >= 3) {
    return rng.pick([
      null,
      undefined,
      true,
      false,
      0,
      -1,
      42,
      Number.NaN,
      "",
      "x".repeat(300),
      randomWellFormedString(rng, 0, 16),
    ]);
  }
  const kind = rng.int(0, 6);
  if (kind === 0) return null;
  if (kind === 1) return rng.bool();
  if (kind === 2) return rng.int(-10_000, 10_000);
  if (kind === 3) return randomWellFormedString(rng, 0, 260);
  if (kind === 4) {
    const arr: unknown[] = [];
    const len = rng.int(0, 8);
    for (let i = 0; i < len; i++) arr.push(randomJsonValue(rng, depth + 1));
    return arr;
  }
  if (kind === 5) {
    const obj: Record<string, unknown> = {};
    const keys = ["id", "title", "tool", "summary", "seq", "type", "host", "blockerDetail", "extra"];
    const len = rng.int(0, 5);
    for (let i = 0; i < len; i++) {
      obj[rng.pick(keys)] = randomJsonValue(rng, depth + 1);
    }
    return obj;
  }
  return undefined;
}

const VALID_HOST = {
  id: "host-fuzz-1",
  name: "Fuzz Host",
  kind: "local" as const,
  status: "online" as const,
  version: "0.1.0",
  dataEpoch: "epoch-1",
  instanceId: "inst-1",
};

const VALID_ASSIGNMENT = {
  id: "asgn-fuzz-1",
  coordinationId: "coord-fuzz-1",
  suiteName: null,
  suiteDigest: null,
  rootAgent: { hostId: "host-fuzz-1", dataEpoch: "epoch-1", agentId: "a-root", workspaceId: "ws-1" },
  parentAssignmentId: null,
  fromAgent: { hostId: "host-fuzz-1", dataEpoch: "epoch-1", agentId: "a-root", workspaceId: "ws-1" },
  toAgent: { hostId: "host-fuzz-1", dataEpoch: "epoch-1", agentId: "a-child", workspaceId: "ws-1" },
  targetHostId: "host-fuzz-1",
  targetWorkspaceId: "ws-1",
  scope: "same-workspace" as const,
  depth: 1,
  title: "Valid fuzz assignment",
  profile: null,
  executor: "claude",
  model: null,
  effort: null,
  dependsOn: [],
  gate: "auto" as const,
  context: {
    objective: "Verify fuzz invariants",
    background: "",
    decisions: [],
    constraints: [],
    acceptanceCriteria: [],
    refs: [],
  },
  status: "blocked" as const,
  runId: null,
  latestReportId: null,
  hasExplicitReport: false,
  dispatchCommandId: null,
  reason: "Awaiting approval",
  blockerDetail: null,
  createdAt: 1000,
  updatedAt: 1000,
  completedAt: null,
};

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

describe("Seeded property and fuzz invariants for @ramulus/core resilience", () => {
  it("clampText satisfies length bound, UTF-16 well-formedness, and idempotence over 1,000 fuzzed inputs", () => {
    const rng = makeRng(0x5eed0001);
    const ellipses = ["…", "...", "", "✂️"];
    for (let i = 0; i < 1000; i++) {
      const input = randomWellFormedString(rng, 0, 120);
      const maxLen = rng.pick([-5, 0, 1, 2, 3, 4, 5, 10, 32, 160, rng.int(0, 200)]);
      const ellipsis = rng.pick(ellipses);
      const once = clampText(input, maxLen, ellipsis);
      const twice = clampText(once, maxLen, ellipsis);

      // Property 1: hard length bound
      expect(once.length).toBeLessThanOrEqual(Math.max(0, maxLen));
      // Property 2: idempotence f(f(x)) === f(x)
      expect(twice).toBe(once);
      // Property 3: UTF-16 well-formedness preserved (never splits a surrogate pair)
      if (isWellFormedUtf16(input) && isWellFormedUtf16(ellipsis)) {
        expect(isWellFormedUtf16(once)).toBe(true);
      }
      // Property 4: identity on inputs already within bound
      if (maxLen > 0 && input.length <= maxLen) {
        expect(once).toBe(input);
      }
    }
  });

  it("normalizeAssignmentBlockerDetail is idempotent and always satisfies AssignmentBlockerDetail schema over 500 fuzzed records", () => {
    const rng = makeRng(0x5eed0002);
    const kinds = ["approval", "question", "gate", "failure"] as const;
    for (let i = 0; i < 500; i++) {
      const optCount = rng.int(0, 30);
      const options: string[] = [];
      for (let j = 0; j < optCount; j++) {
        options.push(randomWellFormedString(rng, 0, 240));
      }
      const raw = {
        kind: rng.pick(kinds),
        requestId: rng.bool(0.7) ? randomWellFormedString(rng, 0, 300) : null,
        summary: randomWellFormedString(rng, 0, 900),
        tool: rng.bool(0.8) ? randomWellFormedString(rng, 0, 400) : null,
        command: rng.bool(0.8) ? randomWellFormedString(rng, 0, 600) : null,
        options,
      };
      const normalized = normalizeAssignmentBlockerDetail(raw);
      // Must pass strict Zod schema without error
      const parsed = AssignmentBlockerDetail.safeParse(normalized);
      expect(parsed.success).toBe(true);
      // Idempotence: normalize(normalize(x)) === normalize(x)
      if (normalized) {
        expect(normalizeAssignmentBlockerDetail(normalized)).toEqual(normalized);
      }
    }
  });

  it("HostRoute.safeParse never throws TypeError across 1,000 malformed URLs and adversarial inputs", () => {
    const rng = makeRng(0x5eed0003);
    const adversarial = [
      "",
      "not a url",
      "http://[broken",
      "https://[::1",
      "http://192.168.1.1:4317/trailing",
      "http://100.64.0.1:4317",
      "http://100.128.0.1:4317",
      "http://172.16.0.1:4317",
      "http://172.32.0.1:4317",
      "http://10.0.0.1:4317",
      "https://user:pass@example.com",
      "wss://relay.example.com/v1/relay",
      "ws://127.0.0.1:9000/v1/relay",
      "ws://evil.example.com/v1/relay",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://",
      "wss://[::1]:8080/v1/relay?x=1",
      "wss://[::1]:8080/v1/relay#frag",
    ];
    for (const candidate of adversarial) {
      expect(() => HostRoute.safeParse({ kind: "lan", origin: candidate })).not.toThrow();
      expect(() => HostRoute.safeParse({ kind: "tailscale", origin: candidate })).not.toThrow();
      expect(() =>
        HostRoute.safeParse({
          kind: "relay",
          origin: candidate,
          hostPublicKey: "a".repeat(32),
          accessToken: "b".repeat(32),
        }),
      ).not.toThrow();
    }
    for (let i = 0; i < 1000; i++) {
      const origin = randomWellFormedString(rng, 0, 80);
      const kind = rng.pick(["lan", "tailscale", "relay"] as const);
      expect(() =>
        HostRoute.safeParse(
          kind === "relay"
            ? { kind, origin, hostPublicKey: "a".repeat(32), accessToken: "b".repeat(32) }
            : { kind, origin },
        ),
      ).not.toThrow();
    }
  });

  it("parseSnapshotResilient preserves valid core+records, caps diagnostics, and always outputs Snapshot-valid data over 300 fuzzed corrupted snapshots", () => {
    const rng = makeRng(0x5eed0004);
    const sliceKeys = [
      "executors",
      "projects",
      "workspaces",
      "agents",
      "library",
      "schedules",
      "runs",
      "companions",
      "assignments",
      "reports",
      "crossQuestions",
      "worktreeOps",
      "peerHosts",
      "computerSessions",
      "terminals",
      "notifications",
      "librarySettings",
      "userPreferences",
      "archivedAgentTotal",
    ] as const;

    for (let i = 0; i < 300; i++) {
      const raw: Record<string, unknown> = {
        seq: i + 1,
        host: VALID_HOST,
        executors: [],
        projects: [],
        workspaces: [],
        agents: [],
        library: [],
        assignments: [VALID_ASSIGNMENT],
      };
      // Randomly corrupt 1 to 6 slices with garbage, wrong types, or mixed valid+corrupt arrays
      const corruptions = rng.int(1, 6);
      for (let c = 0; c < corruptions; c++) {
        const key = rng.pick(sliceKeys);
        if (key === "assignments") {
          raw[key] = [
            VALID_ASSIGNMENT,
            { ...VALID_ASSIGNMENT, id: `asgn-bad-${i}`, blockerDetail: { kind: "invalid-kind" } },
            randomJsonValue(rng, 1),
          ];
        } else {
          raw[key] = randomJsonValue(rng, 0);
        }
      }

      const decoded = parseSnapshotResilient(raw, 1000 + i);
      // Invariant 1: valid Tier-A core (seq + host) NEVER fails overall snapshot decode
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      // Invariant 2: decoded snapshot ALWAYS validates against the strict Snapshot schema
      expect(Snapshot.safeParse(decoded.snapshot).success).toBe(true);
      // Invariant 3: valid records survive alongside corrupted siblings
      expect(decoded.snapshot.assignments?.some((a) => a.id === VALID_ASSIGNMENT.id)).toBe(true);
      // Invariant 4: issue diagnostics are strictly bounded
      expect(decoded.issues.length).toBeLessThanOrEqual(24);
    }

    // High-volume corruption (50 bad records in one snapshot) MUST cap diagnostics at MAX_ISSUES_PER_DECODE (24).
    const heavyCorrupt = {
      seq: 9999,
      host: VALID_HOST,
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
      assignments: [
        VALID_ASSIGNMENT,
        ...Array.from({ length: 50 }, (_, idx) => ({ id: `bad-asgn-${idx}`, invalid: true })),
      ],
    };
    const heavyDecoded = parseSnapshotResilient(heavyCorrupt, 9999);
    expect(heavyDecoded.ok).toBe(true);
    if (heavyDecoded.ok) {
      expect(heavyDecoded.snapshot.assignments).toHaveLength(1);
      expect(heavyDecoded.issues).toHaveLength(24);
    }

    // Completely arbitrary non-snapshot payloads never throw
    for (let i = 0; i < 200; i++) {
      const res = parseSnapshotResilient(randomJsonValue(rng, 0), 2000 + i);
      expect(typeof res.ok).toBe("boolean");
      expect(res.issues.length).toBeLessThanOrEqual(24);
    }
  });

  it("parseHostEventResilient never drops SSE on valid integer seq and always emits HostEvent-valid frames over 400 fuzzed events", () => {
    const rng = makeRng(0x5eed0005);
    for (let i = 0; i < 400; i++) {
      const seq = i + 1;
      const candidate = rng.bool(0.3)
        ? {
            seq,
            type: "assignment.upserted",
            assignment: {
              ...VALID_ASSIGNMENT,
              blockerDetail: randomJsonValue(rng, 1),
            },
          }
        : {
            seq,
            type: rng.pick([
              "agent.upserted",
              "item.upserted",
              "workspace.upserted",
              "unknown.future.event",
              123,
              null,
            ]),
            payload: randomJsonValue(rng, 1),
          };
      const decoded = parseHostEventResilient(candidate, 5000 + i);
      // Valid integer seq must ALWAYS produce ok:true (either salvaged event or host.cursor advance)
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect(decoded.event.seq).toBe(seq);
      expect(HostEvent.safeParse(decoded.event).success).toBe(true);
    }

    // Invalid seq framing returns ok:false cleanly without throwing
    for (const bad of [null, undefined, "str", 42, {}, { seq: "not-int", type: "x" }, { seq: 1.5, type: "x" }]) {
      const res = parseHostEventResilient(bad);
      expect(res.ok).toBe(false);
    }
  });
});
