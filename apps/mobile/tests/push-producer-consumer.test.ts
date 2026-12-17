import type { RedactedPushPayload } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  buildRedactedCompanionPushPayload,
  buildRedactedPlanPushPayload,
  buildRedactedPushPayload,
} from "../../host/src/connections/push.ts";
import { extractPushNotificationDeepLink } from "../src/push.ts";

type ProducedPayload = RedactedPushPayload;

function actionFor(payload: ProducedPayload): Parameters<typeof extractPushNotificationDeepLink>[0] {
  return { notification: { data: payload as unknown as Record<string, unknown> } };
}

function withoutTarget(payload: RedactedPushPayload): Record<string, unknown> {
  const { target: _target, ...legacy } = payload;
  return legacy;
}

const produced = [
  {
    name: "Agent question",
    payload: () => buildRedactedPushPayload("needs_answer", { hostId: "host_1", agentId: "agent_1" }),
    stable: "ramulus://agent/host_1/agent_1",
    nightly: "ramulus-nightly://agent/host_1/agent_1",
  },
  {
    name: "Plan failure",
    payload: () => buildRedactedPlanPushPayload({ hostId: "host_1", scheduleId: "schedule_1" }),
    stable: "ramulus://plans/schedule_1",
    nightly: "ramulus-nightly://plans/schedule_1",
  },
  {
    name: "Plan failure linked to an Agent",
    payload: () => buildRedactedPlanPushPayload({ hostId: "host_1", scheduleId: "schedule_1", agentId: "agent_2" }),
    stable: "ramulus://agent/host_1/agent_2",
    nightly: "ramulus-nightly://agent/host_1/agent_2",
  },
  {
    name: "Companion message",
    payload: () => buildRedactedCompanionPushPayload("completed", { hostId: "host_1", companionId: "companion_1" }),
    stable: "ramulus://companion/host_1/companion_1",
    nightly: "ramulus-nightly://companion/host_1/companion_1",
  },
] as const;

describe("Host push payload to Mobile deep-link routing", () => {
  it.each(produced)(
    "routes the Host's $name target to both installed distributions",
    ({ payload, stable, nightly }) => {
      const producedPayload = payload();
      expect(producedPayload.target).toBeDefined();
      expect(extractPushNotificationDeepLink(actionFor(producedPayload), undefined)).toBe(stable);
      expect(extractPushNotificationDeepLink(actionFor(producedPayload), "nightly")).toBe(nightly);
    },
  );

  it.each(produced)(
    "routes legacy Host $name payloads without structured target fields",
    ({ payload, stable, nightly }) => {
      const oldPayload = withoutTarget(payload());
      const action = { notification: { data: oldPayload } };
      expect(extractPushNotificationDeepLink(action, undefined)).toBe(stable);
      expect(extractPushNotificationDeepLink(action, "nightly")).toBe(nightly);
    },
  );

  it("uses legacy category and IDs when the old Host omits its direct deep link", () => {
    expect(
      extractPushNotificationDeepLink(
        { notification: { data: { hostId: "host_1", agentId: "agent_1", category: "approval" } } },
        "nightly",
      ),
    ).toBe("ramulus-nightly://agent/host_1/agent_1");
    expect(
      extractPushNotificationDeepLink(
        { notification: { data: { hostId: "host_1", agentId: "companion_1", category: "companion" } } },
        "nightly",
      ),
    ).toBe("ramulus-nightly://companion/host_1/companion_1");
    expect(
      extractPushNotificationDeepLink(
        { notification: { data: { hostId: "host_1", agentId: "schedule_1", category: "plan" } } },
        "nightly",
      ),
    ).toBe("ramulus-nightly://plans/schedule_1");
  });

  it("rejects malformed, mismatched, and unsupported structured targets without legacy fallback", () => {
    const validPayload = buildRedactedPushPayload("needs_answer", { hostId: "host_1", agentId: "agent_1" });
    const malformed = [
      { ...validPayload, target: { kind: "agent", hostId: "host_1", agentId: "../other" } },
      { ...validPayload, target: { kind: "agent", hostId: "host_1", agentId: "agent_1", extra: true } },
      { ...validPayload, target: { kind: "host", hostId: "host_1", hostId2: "other" } },
      { ...validPayload, target: null },
      { ...validPayload, target: { kind: "agent", hostId: "host_2", agentId: "agent_1" } },
      { ...validPayload, agentId: "agent_2" },
      { ...validPayload, category: "plan" },
      { ...validPayload, deepLink: "ramulus://agent/host_1/agent_2" },
      { ...validPayload, deepLink: "https://example.com/other-channel" },
      { ...validPayload, deepLink: "ramulus://auth/callback?code=secret&state=state" },
    ];

    for (const payload of malformed) {
      expect(
        extractPushNotificationDeepLink({ notification: { data: payload as Record<string, unknown> } }, "nightly"),
      ).toBeNull();
    }

    const mismatchedLegacy = {
      ...withoutTarget(validPayload),
      deepLink: "ramulus://agent/host_1/agent_2",
    };
    expect(extractPushNotificationDeepLink({ notification: { data: mismatchedLegacy } }, undefined)).toBeNull();
  });

  it("keeps external links cross-channel and isolates OAuth and unsupported system schemes", () => {
    const external = "https://example.com/continue?host=host_1";
    expect(extractPushNotificationDeepLink({ notification: { data: { deepLink: external } } }, "nightly")).toBe(
      external,
    );

    const oldInternal = {
      hostId: "host_1",
      agentId: "agent_1",
      category: "task",
      deepLink: "ramulus://agent/host_1/agent_1",
    };
    expect(extractPushNotificationDeepLink({ notification: { data: oldInternal } }, "nightly")).toBe(
      "ramulus-nightly://agent/host_1/agent_1",
    );

    const stableOAuth = "ramulus://auth/callback?code=code&state=state";
    const nightlyOAuth = "ramulus-nightly://auth/callback?code=code&state=state";
    expect(extractPushNotificationDeepLink({ notification: { data: { deepLink: stableOAuth } } }, undefined)).toBe(
      stableOAuth,
    );
    expect(extractPushNotificationDeepLink({ notification: { data: { deepLink: nightlyOAuth } } }, "nightly")).toBe(
      nightlyOAuth,
    );
    expect(
      extractPushNotificationDeepLink({ notification: { data: { deepLink: stableOAuth } } }, "nightly"),
    ).toBeNull();
    expect(
      extractPushNotificationDeepLink({ notification: { data: { deepLink: nightlyOAuth } } }, undefined),
    ).toBeNull();

    const unsupported = "ramulus://computer/session_1";
    expect(extractPushNotificationDeepLink({ notification: { data: { deepLink: unsupported } } }, undefined)).toBe(
      unsupported,
    );
    expect(
      extractPushNotificationDeepLink({ notification: { data: { deepLink: unsupported } } }, "nightly"),
    ).toBeNull();
  });
});
