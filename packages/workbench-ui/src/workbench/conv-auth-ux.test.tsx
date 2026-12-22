import { createHostStore } from "@ramulus/client";
import type { Agent, AgentProfile, ExecutorBinding, HostCredential } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import type { T } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { buildAgentAuthMenuItems, resolveAgentAuth } from "./model/agent-auth.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createTestT(): T {
  const i18n = createI18n("zh-CN");
  return (key, values) => translate(i18n, key, values);
}

describe("resolveAgentAuth", () => {
  it("resolves workspace > project > executor default bindings cleanly across host-scoped IDs", async () => {
    const t = createTestT();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snap = await client.snapshot();
    const baseWs = snap.workspaces[0];
    const baseExec = snap.executors.find((e) => e.id === "codex");
    const baseAgent = snap.agents.find((a) => !a.parentId && !a.forkOf);
    expect(baseWs && baseExec && baseAgent).toBeTruthy();
    if (!baseWs || !baseExec || !baseAgent) return;

    const scopedWs = { ...baseWs, id: "remote~ws-1", projectId: "remote~p-1" };
    const scopedExec = { ...baseExec, id: "remote~codex" };
    const scopedAgent: Agent = {
      ...baseAgent,
      id: "remote~a-1",
      workspaceId: "remote~ws-1",
      executor: "remote~codex",
      authBindingOverride: null,
    };

    const profiles: AgentProfile[] = [
      {
        id: "prof-work",
        executor: "codex",
        name: "Work Profile",
        mode: "managed",
        directory: "/tmp/work",
        clonedFromDefault: true,
        envOverrides: {},
        lastAccountSummary: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const credentials: HostCredential[] = [
      {
        id: "cred-magpie",
        provider: "magpie",
        kind: "custom_gateway",
        label: "Magpie Gateway",
        hint: "mp-***",
        baseUrl: "http://127.0.0.1:4141/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: 1,
        usedBy: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const bindings: ExecutorBinding[] = [
      {
        id: "b-exec",
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId: "prof-work" },
        envOverrides: {},
        customBinary: null,
        updatedAt: 1,
      },
      {
        id: "b-ws",
        executor: "codex",
        scope: { kind: "workspace", workspaceId: "ws-1" },
        target: { kind: "host_credential", credentialId: "cred-magpie" },
        envOverrides: {},
        customBinary: null,
        updatedAt: 1,
      },
    ];

    const resolved = resolveAgentAuth({
      agent: scopedAgent,
      workspace: scopedWs,
      exec: scopedExec,
      profiles,
      credentials,
      bindings,
      hostKey: "remote",
      canRun: true,
      t,
    });

    expect(resolved.loginProfileId).toBeNull();
    const inherited = resolveAgentAuth({
      agent: scopedAgent,
      workspace: scopedWs,
      exec: scopedExec,
      profiles,
      credentials,
      bindings: bindings.slice(0, 1),
      hostKey: "remote",
      canRun: true,
      t,
    });
    expect(inherited.loginProfileId).toBe("prof-work");
    expect(resolved.hasExplicitOverride).toBe(false);
    expect(resolved.canSwitch).toBe(true);
    expect(resolved.defaultDetail).toBe("Magpie Gateway");
    expect(resolved.activeLabel).toBe("Magpie Gateway");

    const explicit = resolveAgentAuth({
      agent: { ...scopedAgent, authBindingOverride: { kind: "isolated_profile", profileId: "prof-work" } },
      workspace: scopedWs,
      exec: scopedExec,
      profiles,
      credentials,
      bindings,
      hostKey: "remote",
      canRun: true,
      t,
    });
    expect(explicit.loginProfileId).toBe("prof-work");
    expect(explicit.hasExplicitOverride).toBe(true);
    expect(explicit.isolatedProfileName).toBe("Work Profile");
    expect(explicit.menuSummary).toBe("Work Profile");

    // Recovery menu sorts healthy alternates ahead of rate-limited accounts and tags the top healthy alternate as 推荐.
    const execWithPool = {
      ...scopedExec,
      auth: {
        ...scopedExec.auth!,
        canSwitchAccount: true,
        accounts: [
          {
            id: "acct-rl",
            provider: "openai",
            source: "native_store" as const,
            authKind: "subscription_oauth" as const,
            status: "rate_limited" as const,
            email: "limited@example.com",
            displayName: "limited@example.com",
            orgOrWorkspace: null,
            plan: "Plus",
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
          {
            id: "acct-ok",
            provider: "openai",
            source: "native_store" as const,
            authKind: "subscription_oauth" as const,
            status: "available" as const,
            email: "healthy@example.com",
            displayName: "healthy@example.com",
            orgOrWorkspace: null,
            plan: "Pro",
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: false,
          },
        ],
      },
    };
    const poolAuth = resolveAgentAuth({
      agent: scopedAgent,
      workspace: scopedWs,
      exec: execWithPool,
      profiles,
      credentials,
      bindings,
      hostKey: "remote",
      canRun: true,
      t,
    });
    const fakeApi = {
      t,
      host: { client, getState: () => snap },
      overlays: { toast: vi.fn() },
    } as unknown as Parameters<typeof buildAgentAuthMenuItems>[0];
    const recItems = buildAgentAuthMenuItems(fakeApi, scopedAgent, poolAuth, { forRecovery: true });
    const nativeMenuEntries = recItems.flatMap((item) =>
      "label" in item && (item.label === "healthy@example.com" || item.label === "limited@example.com") ? [item] : [],
    );
    expect(nativeMenuEntries.map((i) => i.label)).toEqual(["healthy@example.com", "limited@example.com"]);
    expect(nativeMenuEntries[0]?.sub).toContain("推荐");
    expect(nativeMenuEntries[1]?.sub).toContain("已限流");

    client.dispose();
  });
});

describe("Conversation account stream hygiene & non-stream switching", () => {
  it("hides the default account line from the conversation stream while keeping Inspector and topbar menu switching", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Pick a normal root conversation using the default account (no forkOf, no outgoing forks/transfers, no parentId, no override)
    const allAgents = store.getState().agents;
    const normalAgent = allAgents.find(
      (a) =>
        !a.archived &&
        !a.parentId &&
        !a.forkOf &&
        !a.nativeSubagent &&
        !a.authBindingOverride &&
        !allAgents.some((other) => !other.archived && other.forkOf === a.id) &&
        (a.executor === "claude" || a.executor === "codex"),
    );
    expect(normalAgent).toBeDefined();
    if (!normalAgent) return;

    fireEvent.click(await screen.findByText(normalAgent.title));
    await waitFor(() => {
      const targetConv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${normalAgent.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(targetConv).not.toBeNull();
    });

    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${normalAgent.id}"]`)!
      .closest<HTMLElement>(".conv")!;

    // Default account must NOT inject a hairline divider or account pill into the conversation stream
    expect(convEl.querySelector(".conv-lineage")).toBeNull();
    expect(convEl.querySelector(".conv-auth-pill")).toBeNull();

    // Open Right Inspector › Structure tab and switch to an explicit credential/profile from there
    const toggleRight = container.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
    if (toggleRight && toggleRight.getAttribute("aria-pressed") !== "true") {
      fireEvent.click(toggleRight);
    }
    const structTab = await waitFor(() => {
      const el = Array.from(container.querySelectorAll<HTMLButtonElement>('.hd-right [data-act="rtab"]')).find((btn) =>
        /Agent 结构|Structure/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
      );
      if (!el) throw new Error("structure tab not found");
      return el;
    });
    fireEvent.click(structTab);
    await waitFor(() => expect(container.querySelector(".right-auth-pill")).not.toBeNull());

    const rightAuthBtn = container.querySelector<HTMLButtonElement>(".right-auth-pill")!;
    fireEvent.click(rightAuthBtn);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const menuEl = document.querySelector<HTMLElement>('[role="menu"]')!;
    const overrideOption = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find(
      (btn) => btn.textContent?.includes("凭据 ·") || btn.textContent?.includes("档案 ·"),
    );
    expect(overrideOption).toBeDefined();
    fireEvent.click(overrideOption!);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.configure",
        expect.objectContaining({
          agentId: normalAgent.id,
          authBindingOverride: expect.objectContaining({
            kind: expect.stringMatching(/host_credential|isolated_profile/),
          }),
        }),
        expect.any(String),
      ),
    );

    // Explicit non-default override renders a quiet warning pill in the thread header
    await waitFor(() => expect(convEl.querySelector(".conv-lineage .profile-warn-pill.conv-auth-pill")).not.toBeNull());

    // Switch back to Default via the topbar overflow menu (`agent.actions` -> `账号` submenu)
    const topbarEl = container.querySelector<HTMLElement>(".topbar");
    expect(topbarEl).not.toBeNull();
    const actionsBtn = within(topbarEl!).getByRole("button", { name: "Agent 操作" });
    fireEvent.click(actionsBtn);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const topMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
    fireEvent.click(within(topMenu).getByRole("menuitem", { name: /账号/ }));

    await waitFor(() => {
      const defaultOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
        b.textContent?.includes("默认（当前："),
      );
      expect(defaultOpt).toBeDefined();
    });
    const defaultOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
      b.textContent?.includes("默认（当前："),
    )!;
    fireEvent.click(defaultOpt);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.configure",
        expect.objectContaining({ agentId: normalAgent.id, authBindingOverride: null }),
        expect.any(String),
      ),
    );

    // Returning to default removes the override pill and the `.conv-lineage` hairline from the conversation stream
    await waitFor(() => expect(convEl.querySelector(".conv-lineage")).toBeNull());
    expect(convEl.querySelector(".conv-auth-pill")).toBeNull();

    store.stop();
    client.dispose();
  }, 15_000);

  it("keeps fork lineage clean without appending a default account pill beside it", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const forkedAgent = store.getState().agents.find((a) => !a.archived && Boolean(a.forkOf) && !a.authBindingOverride);
    expect(forkedAgent).toBeDefined();
    if (!forkedAgent) return;

    fireEvent.click(await screen.findByText(forkedAgent.title));
    await waitFor(() => {
      const targetConv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${forkedAgent.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(targetConv?.querySelector(".conv-lineage")).not.toBeNull();
    });

    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${forkedAgent.id}"]`)!
      .closest<HTMLElement>(".conv")!;
    expect(convEl.querySelector(".conv-lineage .conv-lineage-chip")).not.toBeNull();
    expect(convEl.querySelector(".conv-lineage .conv-auth-pill")).toBeNull();

    store.stop();
    client.dispose();
  }, 15_000);

  it("never shows an account divider line in the conversation stream when sending the first message on default account", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const newBtns = await screen.findAllByRole("button", { name: /新建 Agent/ });
    expect(newBtns.length).toBeGreaterThan(0);
    fireEvent.click(newBtns[0]!);

    const newWrap = await waitFor(() => {
      const wrap = container.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .newwrap');
      if (!wrap) throw new Error("new-agent wrap not ready");
      return wrap;
    });
    const input = await waitFor(() => {
      const box = newWrap.querySelector<HTMLElement>('[role="textbox"]');
      if (!box) throw new Error("new-agent composer textbox not ready");
      return box;
    });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "帮我检查一下当前仓库结构" }));
    const sendBtn = newWrap.querySelector<HTMLButtonElement>(".send");
    expect(sendBtn).not.toBeNull();
    fireEvent.click(sendBtn!);

    const convEl = await waitFor(() => {
      const activePanel = container.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .conv');
      if (!activePanel || !activePanel.textContent?.includes("帮我检查一下当前仓库结构")) {
        throw new Error("new conversation did not render first message yet");
      }
      return activePanel;
    });
    expect(convEl.querySelector(".conv-lineage")).toBeNull();
    expect(convEl.querySelector(".conv-auth-pill")).toBeNull();

    store.stop();
    client.dispose();
  }, 15_000);

  it("renders active pool sticky lease pill and switches pool member via agent.switchAccount", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const now = Date.now();
    const pool = {
      id: "pool-conv-1",
      executor: "codex",
      name: "Codex Team Pool",
      strategy: "priority" as const,
      members: [
        { id: "pm-1", target: { kind: "native_default" as const }, enabled: true, priority: 0, label: "Primary OAuth" },
        {
          id: "pm-2",
          target: { kind: "isolated_profile" as const, profileId: "prof-codex-work" },
          enabled: true,
          priority: 1,
          label: "Backup Work",
        },
      ],
      autoSwitchOnRateLimit: true,
      autoSwitchOnAuthFailure: true,
      maxSwitchesPerTurn: 2,
      health: {},
      createdAt: now - 1000,
      updatedAt: now - 1000,
    };
    const client = {
      ...base,
      snapshot: async (signal?: AbortSignal) => {
        const snap = await base.snapshot(signal);
        const target = snap.agents.find((a) => !a.archived && a.executor === "codex" && !a.forkOf);
        return {
          ...snap,
          accountPools: [pool],
          agents: snap.agents.map((a) =>
            target && a.id === target.id
              ? {
                  ...a,
                  authBindingOverride: { kind: "account_pool" as const, poolId: pool.id },
                  poolLease: {
                    poolId: pool.id,
                    memberId: "pm-1",
                    targetKey: "native_default",
                    label: "Primary OAuth",
                    pinnedAt: now,
                    switchCount: 0,
                  },
                }
              : a,
          ),
        };
      },
    };
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const pooledAgent = store.getState().agents.find((a) => a.poolLease?.poolId === pool.id);
    expect(pooledAgent).toBeDefined();
    if (!pooledAgent) return;

    fireEvent.click(await screen.findByText(pooledAgent.title));
    const poolPill = await screen.findByTestId("conv-pool-pill");
    expect(poolPill.textContent).toContain("Primary OAuth · Codex Team Pool");

    fireEvent.click(poolPill);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const backupItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((el) =>
      el.textContent?.includes("Backup Work"),
    );
    expect(backupItem).toBeDefined();
    fireEvent.click(backupItem!);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.switchAccount",
        expect.objectContaining({
          agentId: pooledAgent.id,
          poolId: pool.id,
          memberId: "pm-2",
        }),
        expect.any(String),
      ),
    );

    store.stop();
    base.dispose();
  }, 15_000);
});
