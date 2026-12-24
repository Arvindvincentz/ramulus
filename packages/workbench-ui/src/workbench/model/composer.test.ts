import type { ExecutorInfo } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  busySendMode,
  composerGates,
  effectivePermission,
  executorGate,
  matchCatalogEffort,
  modelSupportsFast,
  permissionDescription,
  resolveModel,
} from "./composer.ts";
import { agentMentionToken, fileMentions, fileMentionToken, formatMentionSubPath, unscopeHostId } from "./mentions.ts";
import { matchEffortArg } from "./slash-router.ts";

it("describes each read-only policy without presuming native protection on older Hosts", () => {
  expect(permissionDescription("read-only")).toBe("perm.readOnlyUnknown");
  for (const [mode, label] of [
    ["approval", "Approval"],
    ["tools", "Tools"],
    ["native", "Native"],
    ["plan", "Plan"],
  ] as const) {
    expect(permissionDescription("read-only", mode)).toBe(`perm.readOnly${label}`);
    expect(permissionDescription("ask", mode)).toBe("perm.ask.desc");
  }
});

const caps = {
  permissionRequests: true,
  permissionModes: ["ask", "auto", "full"] as ExecutorInfo["capabilities"]["permissionModes"],
  questions: true,
  plans: true,
  cancel: true,
  steer: true,
  resume: true,
  fork: false,
  modelCatalog: true,
};
const codex: ExecutorInfo = {
  id: "codex",
  name: "Codex",
  kind: "external",
  protocol: "app-server",
  readiness: {
    status: "ready",
    version: "1",
    binary: null,
    message: null,
    loginCommand: "codex login",
    models: [
      { id: "m1", label: "M1", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
      { id: "m2", label: "M2", efforts: [], defaultEffort: null, isDefault: false },
    ],
  },
  capabilities: caps,
};
const claude: ExecutorInfo = {
  ...codex,
  id: "claude",
  capabilities: { ...caps, steer: false, permissionModes: ["ask", "auto"], modelCatalog: false },
};
const ramulus: ExecutorInfo = {
  ...codex,
  id: "ramulus",
  kind: "builtin",
  readiness: { ...codex.readiness, status: "unsupported", message: "后续版本提供", models: [] },
  capabilities: { ...caps, permissionModes: [], steer: false, cancel: false, modelCatalog: false },
};

describe("composer capability gating", () => {
  it("uses a verified isolated login when the native account is signed out", () => {
    const exec = { ...codex, readiness: { ...codex.readiness, status: "needs-login" as const } };
    const profile = {
      executor: "codex",
      lastAccountSummary: {
        id: "p",
        provider: "openai",
        authKind: "subscription_oauth",
        source: "isolated_profile",
        status: "active",
        email: null,
        displayName: null,
        orgOrWorkspace: null,
        plan: null,
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      },
    } as const;
    const ctx = { running: false, accountProfile: profile };
    expect(composerGates(exec, ctx).send.enabled).toBe(true);
    expect(composerGates(exec, { ...ctx, accountProfile: { ...profile, executor: "claude" } }).send.enabled).toBe(
      false,
    );
    expect(composerGates(exec, { ...ctx, accountProfile: { ...profile, lastAccountSummary: null } }).send.enabled).toBe(
      false,
    );
    expect(
      composerGates({ ...exec, readiness: { ...exec.readiness, status: "not-installed" } }, ctx).send.enabled,
    ).toBe(false);
  });

  it("enables native controls only", () => {
    const g = composerGates(codex, { running: true });
    expect(g.send.enabled).toBe(true);
    expect(g.steer.enabled).toBe(true);
    expect(g.stop.enabled).toBe(true);
    expect(g.models?.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("disables steer and unsupported permission modes with reasons", () => {
    const g = composerGates(claude, { running: true });
    expect(g.steer.enabled).toBe(false);
    expect(g.permission.full).toEqual({ enabled: false, reason: "composer.perm.unsupported" });
    expect(g.permission.auto.enabled).toBe(true);
    expect(g.models).toBeNull();
  });

  it("keeps the model picker reachable for a refresh when a supported catalog is empty", () => {
    const empty = { ...codex, readiness: { ...codex.readiness, models: [] } };
    expect(composerGates(empty, { running: false }).models).toEqual([]);
  });

  it("blocks a not-ready executor with the Host's message", () => {
    expect(executorGate(ramulus)).toEqual({
      enabled: false,
      reason: "composer.exec.unsupported",
      detail: "后续版本提供",
    });
    expect(composerGates(ramulus, { running: false }).stop.reason).toBe("composer.stop.notRunning");
  });

  it("falls back to queue when steering is not native", () => {
    expect(busySendMode("steer", codex)).toBe("steer");
    expect(busySendMode("steer", claude)).toBe("queue");
    expect(busySendMode("queue", codex)).toBe("queue");
  });

  it("resolves model, effort and permission against the catalog", () => {
    expect(resolveModel(codex, null, null)).toMatchObject({ modelId: "m1", effort: "medium" });
    expect(resolveModel(codex, "m1", "high").effort).toBe("high");
    expect(resolveModel(codex, "m1", "bogus").effort).toBe("medium");
    expect(resolveModel(codex, "m2", "high").effort).toBeNull();
    // Monotonic step-down: full -> auto when executor supports [ask, auto]
    expect(effectivePermission(claude, "full")).toBe("auto");
    const askFull: ExecutorInfo = {
      ...claude,
      capabilities: { ...claude.capabilities, permissionModes: ["ask", "full"] },
    };
    expect(effectivePermission(askFull, "auto")).toBe("ask");
  });

  it("uses the configured effort only for native selection and never guesses from catalog order", () => {
    const option = { ...codex.readiness.models[0]!, nativeDefaultEffort: "high" };
    const exec = { ...codex, readiness: { ...codex.readiness, models: [option] } };
    expect(resolveModel(exec, null, null).effort).toBe("high");
    expect(resolveModel(exec, option.id, null).effort).toBe("medium");
    expect(resolveModel(exec, null, "low").effort).toBe("low");
    option.isDefault = false;
    expect(resolveModel(exec, null, null).modelId).toBeNull();
  });

  it("gates Fast service tier on executor capability and per-model opt-out", () => {
    const fastCodex: ExecutorInfo = { ...codex, capabilities: { ...caps, fastTier: true } };
    const firstModel = fastCodex.readiness.models[0];
    expect(firstModel).toBeDefined();
    expect(modelSupportsFast(codex, firstModel)).toBe(false);
    expect(modelSupportsFast(fastCodex, firstModel)).toBe(true);
    expect(modelSupportsFast(fastCodex, null)).toBe(true);
    if (firstModel) {
      expect(modelSupportsFast(fastCodex, { ...firstModel, supportsFast: true })).toBe(true);
      expect(modelSupportsFast(fastCodex, { ...firstModel, supportsFast: false })).toBe(false);
    }
  });

  it("maps legacy persisted efforts and localized /effort aliases onto canonical catalog stops", () => {
    const canonEfforts = ["off", "auto", "low", "medium", "on", "high", "xhigh", "max"];
    expect(matchCatalogEffort(canonEfforts, "none")).toBe("off");
    expect(matchCatalogEffort(canonEfforts, "default")).toBe("auto");
    expect(matchCatalogEffort(canonEfforts, "thinking")).toBe("on");
    expect(matchCatalogEffort(canonEfforts, "high-fast")).toBe("high");
    expect(matchEffortArg(canonEfforts, "none")).toBe("off");
    expect(matchEffortArg(canonEfforts, "default")).toBe("auto");
    expect(matchEffortArg(canonEfforts, "关")).toBe("off");
    expect(matchEffortArg(canonEfforts, "自动")).toBe("auto");
    expect(matchEffortArg(canonEfforts, "开")).toBe("on");
    expect(matchEffortArg(canonEfforts, "超高")).toBe("xhigh");
    const canonicalExec: ExecutorInfo = {
      ...codex,
      readiness: {
        ...codex.readiness,
        models: [{ id: "m1", label: "M1", efforts: ["off", "auto", "high"], defaultEffort: "auto", isDefault: true }],
      },
    };
    expect(resolveModel(canonicalExec, "m1", "none").effort).toBe("off");
    expect(resolveModel(canonicalExec, "m1", "default").effort).toBe("auto");
    expect(resolveModel(canonicalExec, "m1", "high-fast").effort).toBe("high");
  });
});

it("keeps a picked path with spaces and quotes through draft restoration and send", () => {
  const path = 'docs/first "check".txt';
  const token = fileMentionToken(path);
  const mention = { kind: "file", ref: path, label: 'first "check".txt' };
  expect(fileMentions(`Read ${token} and ${token}`, null)).toEqual([mention]);
  expect(fileMentions(`Read ${token}`, [{ name: mention.label, path, kind: "file", size: 10 }])).toEqual([mention]);
});

it("unscopes HostDirectory IDs, formats compact sub-paths, and parses unscoped @agent mentions", () => {
  const scopedAgentId =
    "%5B%221c29c656-4ce1-4f52-906d-94e8984f6097%22%2C%2216e576db-6273-4b41-9ef4-1f4a34d0051e%22%2Cnull%5D~a-demo123";
  expect(unscopeHostId(scopedAgentId)).toBe("a-demo123");
  expect(unscopeHostId("a-plain")).toBe("a-plain");
  expect(agentMentionToken(scopedAgentId)).toBe("@a-demo123");

  expect(formatMentionSubPath(".ramulus/design/motion-fsfb/composition.html", "composition.html")).toBe(
    ".ramulus/design/motion-fsfb",
  );
  expect(formatMentionSubPath("README.md", "README.md")).toBe("");

  const mentions = fileMentions(
    "Follow up with @a-demo123",
    [],
    [
      {
        id: scopedAgentId,
        workspaceId: "w1",
        title: "Motion demo",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  );
  expect(mentions).toEqual([{ kind: "agent", ref: scopedAgentId, label: "Motion demo" }]);
});
