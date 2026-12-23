import { describe, expect, it } from "vitest";
import { catalogs, createI18n, translate } from "./index.ts";

describe("Companion v2.0 i18n parity and ICU messages", () => {
  it("exposes all 7 primary views, 4 inspector tabs, 5 skill discovery levels, 7 trigger channels, and Plans/Graph keys", () => {
    const requiredKeys = [
      "companion.view.talk",
      "companion.view.matters",
      "companion.view.triggers",
      "companion.view.workspace",
      "companion.view.market",
      "companion.view.capabilities",
      "companion.view.settings",
      "companion.inspector.run",
      "companion.inspector.radar",
      "companion.inspector.files",
      "companion.inspector.capabilities",
      "companion.skill.level.configured",
      "companion.skill.level.prepared",
      "companion.skill.level.native_discovered",
      "companion.skill.level.recently_used",
      "companion.skill.level.pending_or_conflict",
      "companion.trigger.channel.chat",
      "companion.trigger.channel.cli",
      "companion.trigger.channel.schedule",
      "companion.trigger.channel.ramulus_event",
      "companion.trigger.channel.filesystem",
      "companion.trigger.channel.webhook",
      "companion.trigger.channel.mcp",
      "companion.trigger.channel.internal_wake",
      "companion.outbox.queued_offline",
      "companion.outbox.sending",
      "companion.outbox.accepted",
      "companion.outbox.unconfirmed",
      "companion.outbox.rejected",
      "companion.scope.host_shared",
      "companion.scope.companion_scoped",
      "companion.scope.installScope",
      "companion.panel.overview",
      "companion.panel.work",
      "companion.panel.memoryTriggers",
      "companion.panel.filesComputer",
      "companion.panel.memoryPrivateBadge",
      "companion.delegate.status.needs_input",
      "chat.dictateStart",
      "graph.companion.matter",
      "graph.companion.worker",
      "graph.companion.delegation",
      "plans.filter.all",
      "plans.filter.workbench",
      "plans.filter.companion",
      "plans.target.companion_trigger",
      "set.companion.hostDefaults",
    ] as const;

    for (const key of requiredKeys) {
      expect(catalogs.en[key], `en missing ${key}`).toBeTruthy();
      expect(catalogs["zh-CN"][key], `zh-CN missing ${key}`).toBeTruthy();
    }
  });

  it("formats Companion v2.0 ICU templates cleanly in zh-CN and en", () => {
    const zh = createI18n("zh-CN");
    const en = createI18n("en");
    expect(translate(zh, "companion.create.hostCount", { n: 2 })).toBe("2 位伙伴");
    expect(translate(en, "companion.create.hostCount", { n: 1 })).toBe("1 companion");
    expect(translate(en, "companion.create.hostCount", { n: 2 })).toBe("2 companions");
    expect(translate(zh, "sel.target.companion", { name: "My Companion" })).toBe("伙伴 · My Companion");
    expect(translate(zh, "companion.budget.warn_80", { pct: 84 })).toContain("84%");
    expect(translate(en, "companion.budget.warn_80", { pct: 84 })).toContain("84%");
    expect(translate(zh, "companion.capacity.slots", { used: 2, limit: 4 })).toContain("2/4");
    expect(translate(en, "companion.capacity.slots", { used: 2, limit: 4 })).toContain("2/4");
    expect(translate(zh, "companion.capacity.active", { used: 3 })).toContain("3");
    expect(translate(en, "companion.capacity.active", { used: 3 })).toContain("3");
    expect(translate(zh, "plans.capacityActive", { used: 5 })).toContain("5");
    expect(translate(en, "plans.capacityActive", { used: 5 })).toContain("5");
    expect(translate(zh, "peers.testOkActive", { ms: 12, active: 2 })).toContain("12ms");
    expect(translate(en, "peers.testOkActive", { ms: 12, active: 2 })).toContain("12ms");
  });
});
