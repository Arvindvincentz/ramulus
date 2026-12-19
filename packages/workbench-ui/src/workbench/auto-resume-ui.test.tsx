// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { AutoResumeState } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ContextType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { AutoResumeSettingsSection } from "../settings/host/AutoResumeSettingsSection.tsx";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider } from "../ui/overlays.tsx";
import { Composer } from "./Composer.tsx";
import { buildEntries } from "./model/entries.ts";
import { ThreadView } from "./Thread.tsx";

afterEach(() => {
  cleanup();
});

function createHarness() {
  const client = createFixtureClient({ script: false });
  const host = createHostStore(client);
  const ui = createUiStore(null);
  const i18n = createI18n("zh-CN");
  const overlays = {
    toast: vi.fn(),
    confirm: vi.fn(),
    dialog: vi.fn(),
    menu: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
  };
  const api = {
    host,
    ui,
    overlays,
    platform: { kind: "web" as const },
    openTab: vi.fn(),
    closeTab: vi.fn(),
    focusTab: vi.fn(),
    openSettings: vi.fn(),
    openOnboarding: vi.fn(),
    handleBackNavigation: vi.fn(),
  } as unknown as ContextType<typeof ShellContext>;
  return { client, host, ui, i18n, api };
}

describe("Auto-resume Workbench UI", () => {
  it("renders Settings › Host auto-resume controls and persists policy updates directly to Host", async () => {
    const { client, host, ui, i18n, api } = createHarness();
    const updateSpy = vi.spyOn(client, "updateAutoResumeSettings");
    const prefsSpy = vi.spyOn(client, "updatePreferences");

    render(
      <UiContext.Provider value={ui}>
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <ShellContext.Provider value={api}>
              <AutoResumeSettingsSection connected={true} isPrimary={true} />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>
      </UiContext.Provider>,
    );

    expect(screen.getByText("断联自动恢复")).toBeTruthy();
    expect(screen.getByText("尽量恢复")).toBeTruthy();
    expect(screen.getByText("Host 重启后")).toBeTruthy();

    expect(screen.queryByText("重试次数上限")).toBeNull();

    // Switch to safe mode -> persists directly via Host auto-resume endpoint (never via client preferences sync)
    fireEvent.click(screen.getByText("仅状态明确时"));
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "safe", maxAttempts: 2 }),
      undefined,
      undefined,
    );
    expect(prefsSpy).not.toHaveBeenCalled();

    // Switch to off -> hides trigger toggles
    fireEvent.click(screen.getByText("关闭"));
    expect(screen.queryByText("Host 重启后")).toBeNull();
  });

  it("renders Composer autoResumeBar countdown, triggerNow, cancel, and exhausted states", async () => {
    const { host, ui, i18n, api } = createHarness();
    host.start();
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const onTriggerNow = vi.fn();
    const onCancel = vi.fn();
    const onDismiss = vi.fn();

    const scheduledState: AutoResumeState = {
      rootTurnId: "t-1",
      trigger: "host_restart",
      tier: "clean_interrupted",
      status: "scheduled",
      attempt: 0,
      maxAttempts: 2,
      scheduledAt: Date.now(),
      runAt: Date.now() + 4_000,
      updatedAt: Date.now(),
      reason: null,
    };

    const { rerender } = render(
      <UiContext.Provider value={ui}>
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <OverlayProvider>
              <ShellContext.Provider value={api}>
                <Composer
                  target="agent:a-1"
                  workspaceId="ws-1"
                  fixedExecutor="codex"
                  blocked={null}
                  running={false}
                  autoResumeBar={{
                    state: scheduledState,
                    onTriggerNow,
                    onCancel,
                    onDismiss,
                  }}
                  prepareSend={(req, commandId) => ({
                    type: "agent.send",
                    commandId,
                    agentId: "a-1",
                    text: req.text,
                    mentions: req.mentions,
                    mode: "queue",
                  })}
                />
              </ShellContext.Provider>
            </OverlayProvider>
          </HostProvider>
        </I18nProvider>
      </UiContext.Provider>,
    );

    expect(screen.getByText(/断联已恢复，\d+s 后自动继续/)).toBeTruthy();
    expect(document.querySelector(".auto-resume-bar .continue-track-fill")).not.toBeNull();
    expect(document.querySelector(".auto-resume-bar .continue-emblem")).not.toBeNull();
    fireEvent.click(screen.getByText("立即继续"));
    expect(onTriggerNow).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("取消"));
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Exhausted crash-loop state renders error-tone bar with dismiss
    rerender(
      <UiContext.Provider value={ui}>
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <OverlayProvider>
              <ShellContext.Provider value={api}>
                <Composer
                  target="agent:a-1"
                  workspaceId="ws-1"
                  fixedExecutor="codex"
                  blocked={null}
                  running={false}
                  autoResumeBar={{
                    state: { ...scheduledState, status: "exhausted", runAt: null, reason: "crash_loop_detected" },
                    onTriggerNow,
                    onCancel,
                    onDismiss,
                  }}
                  prepareSend={(req, commandId) => ({
                    type: "agent.send",
                    commandId,
                    agentId: "a-1",
                    text: req.text,
                    mentions: req.mentions,
                    mode: "queue",
                  })}
                />
              </ShellContext.Provider>
            </OverlayProvider>
          </HostProvider>
        </I18nProvider>
      </UiContext.Provider>,
    );

    expect(screen.getByText("检测到连续断联，已触发熔断停止自动恢复")).toBeTruthy();
  });

  it.each(["running", "completed"] as const)("keeps steers visible in a %s auto-resumed turn", (status) => {
    const { host, ui, i18n, api } = createHarness();
    const turns = [
      {
        id: "t-ar-1",
        agentId: "a-1",
        index: 2,
        status,
        startedAt: 1_000,
        endedAt: status === "running" ? null : 2_000,
        message: null,
        origin: "auto_resume" as const,
        autoResumeOfTurnId: "t-1",
        autoResumeAttempt: 1,
      },
    ];
    const items = [
      {
        id: "i-ar-u",
        agentId: "a-1",
        turnId: "t-ar-1",
        order: 0,
        createdAt: 1_000,
        kind: "user_message" as const,
        text: "[Ramulus Auto-Resume] Continue from where you left off.",
        mentions: [],
      },
      {
        id: "i-steer",
        agentId: "a-1",
        turnId: "t-ar-1",
        order: 1,
        createdAt: 1_300,
        kind: "user_message" as const,
        text: "Check the logs first.",
        mentions: [],
      },
      {
        id: "i-ar-a",
        agentId: "a-1",
        turnId: "t-ar-1",
        order: 2,
        createdAt: 1_500,
        kind: "agent_message" as const,
        text: "All remaining tasks are done.",
        streaming: false,
      },
    ];
    const list = buildEntries(turns, items);
    expect(list[0]).toMatchObject({ k: "user", turnOrigin: "auto_resume", autoResumeAttempt: 1 });

    render(
      <UiContext.Provider value={ui}>
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <ShellContext.Provider value={api}>
              <ThreadView
                entries={list}
                freshIds={new Set()}
                meta={{
                  unresolvedTurnId: null,
                  checkingTurn: null,
                  restorableTurnId: null,
                  requestErrors: {},
                  pendingRequests: new Set(),
                }}
                actions={{
                  agent: {
                    id: "a-1",
                    workspaceId: "ws-1",
                    title: "Worker",
                    executor: "codex",
                  },
                  onLink: vi.fn(),
                  copy: vi.fn(),
                  openFile: vi.fn(),
                  openDiff: vi.fn(),
                  answerPermission: vi.fn(),
                  focusQuestion: vi.fn(),
                  stop: vi.fn(),
                  canStop: false,
                  checkTurn: vi.fn(),
                  inspectTurn: vi.fn(),
                  restoreInput: vi.fn(),
                  openRunReview: vi.fn(),
                }}
              />
            </ShellContext.Provider>
          </HostProvider>
        </I18nProvider>
      </UiContext.Provider>,
    );

    expect(screen.getByText("Check the logs first.").closest('[data-msg-role="user"]')).toBeTruthy();
    expect(screen.getByText("断联后自动恢复")).toBeTruthy();
    expect(screen.getByText("第 1 次")).toBeTruthy();
    expect(screen.queryByText(/Continue from where you left off/)).toBeNull();

    // Expand prompt disclosure
    fireEvent.click(screen.getByRole("button", { name: /断联后自动恢复/ }));
    expect(screen.getByText(/Continue from where you left off/)).toBeTruthy();
  });
});
