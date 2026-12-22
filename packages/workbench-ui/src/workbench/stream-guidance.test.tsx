// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { Agent, Item, Turn } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { workbenchDest } from "./index.tsx";
import { isRedundantTechnicalDetail, localizePermissionOption } from "./model/approval-guidance.ts";
import { buildEntries } from "./model/entries.ts";
import { buildErrorCardPresentation } from "./model/error-guidance.ts";
import { type ThreadActions, type ThreadMeta, ThreadView } from "./Thread.tsx";

afterEach(cleanup);

function makeAgent(): Agent {
  const now = Date.now();
  return {
    id: "a-guidance",
    workspaceId: "ws-1",
    title: "Guidance Test",
    executor: "codex",
    model: "gpt-5",
    effort: null,
    permissionMode: "ask",
    parentId: null,
    forkOf: null,
    state: "running",
    attention: null,
    unread: false,
    archived: false,
    archivedAt: null,
    pinned: false,
    nativeRef: null,
    createdAt: now - 30_000,
    updatedAt: now,
  };
}

function renderThread(
  turns: Turn[],
  items: Item[],
  options: {
    locale?: "zh-CN" | "en";
    actions?: Partial<ThreadActions>;
    meta?: Partial<ThreadMeta>;
  } = {},
) {
  const i18n = createI18n(options.locale ?? "zh-CN");
  const ui = createUiStore();
  const client = createFixtureClient();
  const store = createHostStore(client);
  const agent = makeAgent();
  const actions: ThreadActions = {
    agent,
    openFile: vi.fn(),
    openDiff: vi.fn(),
    answerPermission: vi.fn(),
    focusQuestion: vi.fn(),
    stop: vi.fn(),
    canStop: true,
    inspectTurn: vi.fn(),
    checkTurn: vi.fn(),
    restoreInput: vi.fn(),
    resendTurn: vi.fn(),
    openAccountsSettings: vi.fn(),
    openAgentsSettings: vi.fn(),
    openSystemSettings: vi.fn(),
    openModelPicker: vi.fn(),
    openLibrary: vi.fn(),
    compactContext: vi.fn(),
    resetNativeSession: vi.fn(),
    reconcileUnknown: vi.fn(),
    copy: vi.fn(),
    onLink: vi.fn(),
    ...options.actions,
  };
  const meta: ThreadMeta = {
    unresolvedTurnId: null,
    checkingTurn: null,
    restorableTurnId: null,
    requestErrors: {},
    pendingRequests: new Set(),
    ...options.meta,
  };

  function Wrapper() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <ThreadView entries={buildEntries(turns, items)} actions={actions} meta={meta} freshIds={new Set()} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const rendered = render(
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <OverlayProvider>
          <Wrapper />
        </OverlayProvider>
      </UiContext.Provider>
    </I18nProvider>,
  );

  return {
    ...rendered,
    actions,
    dispose: () => {
      store.stop();
      client.dispose();
    },
  };
}

describe("in-stream approval, error, and unknown-turn guidance", () => {
  it.each(["protocol_error", "start_failed"] as const)("explains Codex managed preferences on %s cards", (code) => {
    const i18n = createI18n("en");
    const item = {
      id: "prefs",
      agentId: "a-guidance",
      turnId: "t1",
      order: 1,
      createdAt: 1,
      kind: "error" as const,
      code,
      nativeCode: "-32600",
      message: "Codex failed to start thread: Failed to synchronize managed preferences",
      retryable: code === "start_failed",
    };
    const t = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate(i18n, k, v);
    expect(buildErrorCardPresentation(item, t)).toMatchObject({
      title: t("error.start_failed"),
      guide: t("error.guide.macPreferences"),
      nativeCode: "-32600",
    });
    expect(buildErrorCardPresentation({ ...item, message: "Invalid request" }, t).managedPreferences).toBe(false);
  });

  it("localizes standard native adapter permission options in zh-CN while preserving custom labels", () => {
    const i18n = createI18n("zh-CN");
    const t = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate(i18n, k, v);

    expect(localizePermissionOption({ id: "accept", label: "Allow once", kind: "allow_once" }, t).label).toBe(
      "允许一次",
    );
    expect(
      localizePermissionOption({ id: "acceptForSession", label: "Allow for session", kind: "allow_always" }, t).label,
    ).toBe("本次会话允许");
    expect(localizePermissionOption({ id: "decline", label: "Deny", kind: "reject_once" }, t).label).toBe("拒绝");
    expect(
      localizePermissionOption({ id: "cancel", label: "Deny and stop turn", kind: "reject_once" }, t),
    ).toMatchObject({ label: "拒绝并停止", icon: "stop", isStopReject: true });
    expect(
      localizePermissionOption({ id: "custom", label: "Allow bash(git status:*)", kind: "allow_always" }, t).label,
    ).toBe("Allow bash(git status:*)");

    expect(isRedundantTechnicalDetail("$ git log --oneline", { command: "git log --oneline" })).toBe(true);
    expect(
      isRedundantTechnicalDetail('{"command":"git log --oneline","cwd":"/repo"}', { command: "git log --oneline" }),
    ).toBe(false);
  });

  it("rebuilds an older Host preview while retaining the risk, reason and complete masked command", () => {
    const now = Date.now();
    const command = `/bin/zsh -lc 'export PATH=${"/a/bin:".repeat(30)}$PATH; pnpm install > /tmp/log && sudo rm -rf dist'`;
    const turn: Turn = {
      id: "t",
      agentId: "a-guidance",
      index: 1,
      status: "running",
      startedAt: now,
      endedAt: null,
      message: null,
    };
    const item: Item = {
      id: "p",
      agentId: turn.agentId,
      turnId: turn.id,
      order: 1,
      createdAt: now,
      kind: "permission_request",
      requestId: "r",
      toolCallId: null,
      title: command,
      detail: "Install dependencies. TOKEN=private-value\ncwd: /repo",
      riskView: {
        riskTier: "high_risk",
        actionKind: "run_command",
        targetPaths: [],
        command,
        cwd: "/repo",
        summaryKey: "approval.summary.highRiskCommand",
        summaryParams: { command: command.slice(0, 80) },
        summaryFallback: "old",
        technicalDetail: command,
      },
      options: [{ id: "deny", label: "Deny", kind: "reject_once" }],
      status: "pending",
      decision: null,
      decidedAt: null,
    };
    const copy = vi.fn();
    const { container, dispose } = renderThread([turn], [item], { actions: { copy } });
    try {
      const card = container.querySelector<HTMLElement>('.approval-card[data-risk="high_risk"]')!;
      expect(card.querySelector(".approval-summary")?.textContent).toContain(
        "pnpm install > /tmp/log && sudo rm -rf dist",
      );
      expect(card.textContent).toContain("Agent 给出的原因");
      expect(card.textContent).toContain("Install dependencies.");
      expect(card.textContent).not.toContain("private-value");
      expect(card.querySelector(".approval-cmd-code")?.textContent).toBe(command);
      fireEvent.click(within(card).getByRole("button", { name: "复制命令" }));
      expect(copy.mock.calls[0]?.[0]).toBe(command);
    } finally {
      dispose();
    }
  });

  it("renders friendly localized approval cards with clickable file pills, high-risk guardrails, and offline hints", () => {
    const now = Date.now();
    const openFile = vi.fn();
    const copy = vi.fn();
    const answerPermission = vi.fn();
    const upgradeAndApprovePermission = vi.fn();
    const turn: Turn = {
      id: "t-1",
      agentId: "a-guidance",
      index: 1,
      status: "running",
      startedAt: now - 5_000,
      endedAt: null,
      message: null,
    };
    const items: Item[] = [
      {
        id: "perm-exec",
        agentId: "a-guidance",
        turnId: "t-1",
        order: 1,
        createdAt: now - 4_000,
        kind: "permission_request",
        requestId: "req-exec",
        toolCallId: null,
        title: "运行 git status",
        detail: "$ git status",
        options: [
          { id: "accept", label: "Allow once", kind: "allow_once" },
          { id: "acceptForSession", label: "Allow for session", kind: "allow_always" },
          { id: "decline", label: "Deny", kind: "reject_once" },
          { id: "cancel", label: "Deny and stop turn", kind: "reject_once" },
        ],
        status: "pending",
        decision: null,
        decidedAt: null,
      },
      {
        id: "perm-high",
        agentId: "a-guidance",
        turnId: "t-1",
        order: 2,
        createdAt: now - 2_000,
        kind: "permission_request",
        requestId: "req-high",
        toolCallId: null,
        title: "Delete sensitive file",
        detail: "command: rm -rf /repo/.env",
        riskView: {
          riskTier: "high_risk",
          actionKind: "run_command",
          targetPaths: ["src/config/.env"],
          command: "rm -rf /repo/.env",
          cwd: "/repo",
          summaryKey: "approval.summary.highRiskCommand",
          summaryParams: { command: "rm -rf /repo/.env" },
          summaryFallback: "High-risk command: rm -rf /repo/.env",
          technicalDetail: "rm -rf /repo/.env",
        },
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "reject_once" },
        ],
        status: "pending",
        decision: null,
        decidedAt: null,
      },
    ];

    const { container, dispose } = renderThread([turn], items, {
      locale: "zh-CN",
      actions: {
        openFile,
        copy,
        answerPermission,
        upgradeApprovalTarget: "full",
        upgradeAndApprovePermission,
      },
      meta: { pendingApprovalCount: 2 },
    });

    try {
      const execCard = container.querySelector<HTMLElement>('.approval-card[data-risk="execute"]')!;
      const highCard = container.querySelector<HTMLElement>('.approval-card[data-risk="high_risk"]')!;

      // Localized native options & redundant `$ git status` technical disclosure suppressed
      expect(within(execCard).getByRole("button", { name: "允许一次" })).toBeTruthy();
      expect(within(execCard).getByRole("button", { name: "拒绝" })).toBeTruthy();
      expect(within(execCard).getByRole("button", { name: "本次会话允许" })).toBeTruthy();
      expect(within(execCard).getByRole("button", { name: /全开畅行.*全部项目/ })).toBeTruthy();
      expect(execCard.querySelector("details.approval-tech")).toBeNull();
      expect(execCard.textContent).toContain("+1 待审批");
      expect(execCard.textContent).toContain("将在工作目录运行该命令");

      // Extra stop-reject option is tucked cleanly into `⋯` overflow menu
      fireEvent.click(within(execCard).getByRole("button", { name: "更多审批选项" }));
      expect(screen.getByRole("menuitem", { name: /拒绝并停止/ })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });

      // Copy command button copies the exact shell command
      fireEvent.click(within(execCard).getByRole("button", { name: "复制命令" }));
      expect(copy).toHaveBeenCalledWith("git status");

      // High-risk card renders dedicated caution callout, clickable file pill, and a visible, scoped Full autopilot action
      expect(highCard.querySelector(".approval-caution")?.textContent).toContain("高风险提示");
      fireEvent.click(within(highCard).getByRole("button", { name: "src/config/.env" }));
      expect(openFile).toHaveBeenCalledWith("src/config/.env");

      fireEvent.click(within(highCard).getByRole("button", { name: /全开畅行.*全部项目/ }));
      expect(upgradeAndApprovePermission).toHaveBeenCalledWith(expect.objectContaining({ id: "perm-high" }), "full");
    } finally {
      dispose();
    }

    const first = items[0]!;
    if (first.kind !== "permission_request") throw new Error("Expected a permission request");
    for (const options of [
      [{ id: "deny", label: "Deny", kind: "reject_once" as const }],
      [{ id: "login", label: "Completed", kind: "allow_once" as const, requiresUserInput: true }],
      [{ id: "always", label: "Allow always", kind: "allow_always" as const }],
    ]) {
      const manual = renderThread([turn], [{ ...first, options }], {
        locale: "en",
        actions: { upgradeApprovalTarget: "full", upgradeAndApprovePermission },
      });
      try {
        expect(within(manual.container).queryByRole("button", { name: /Full autopilot/ })).toBeNull();
      } finally {
        manual.dispose();
      }
    }

    // Offline / read-only approval renders explicit disabled guidance notice
    const offline = renderThread([turn], [items[0]!], {
      locale: "zh-CN",
      actions: { canAnswer: false },
    });
    try {
      expect(offline.container.querySelector(".approval-disabled-note")?.textContent).toContain("离线或只读模式");
      expect(within(offline.container).getByRole("button", { name: "允许一次" })).toHaveProperty("disabled", true);
    } finally {
      offline.dispose();
    }
  });

  it("folds verbose raw stack traces, surfaces missing-runtime and start_failed routes, and prioritizes safe unknown-turn check", () => {
    const now = Date.now();
    const openAgentsSettings = vi.fn();
    const openSystemSettings = vi.fn();
    const checkTurn = vi.fn();
    const reconcileUnknown = vi.fn();

    const turns: Turn[] = [
      {
        id: "t-runtime",
        agentId: "a-guidance",
        index: 1,
        status: "failed",
        startedAt: now - 20_000,
        endedAt: now - 19_000,
        message: "spawn uvx ENOENT",
      },
      {
        id: "t-start",
        agentId: "a-guidance",
        index: 2,
        status: "failed",
        startedAt: now - 15_000,
        endedAt: now - 14_000,
        message: "CLI failed",
      },
      {
        id: "t-trace",
        agentId: "a-guidance",
        index: 3,
        status: "failed",
        startedAt: now - 10_000,
        endedAt: now - 9_000,
        message: "Boom",
      },
      {
        id: "t-unknown",
        agentId: "a-guidance",
        index: 4,
        status: "unknown",
        startedAt: now - 5_000,
        endedAt: null,
        message: "Host 重启后无法确认这个回合是否完成",
      },
    ];
    const longStack =
      "Error: Unexpected crash in worker\n    at runTurn (/repo/packages/agents/src/codex.ts:412:11)\n    at async processLoop (/repo/packages/agents/src/codex.ts:518:7)";
    const items: Item[] = [
      {
        id: "err-rt",
        agentId: "a-guidance",
        turnId: "t-runtime",
        order: 1,
        createdAt: now - 19_000,
        kind: "error",
        code: "start_failed",
        message: "spawn uvx ENOENT",
        retryable: true,
      },
      {
        id: "err-start",
        agentId: "a-guidance",
        turnId: "t-start",
        order: 1,
        createdAt: now - 14_000,
        kind: "error",
        code: "start_failed",
        message: "Executable returned status 127",
        retryable: false,
      },
      {
        id: "err-trace",
        agentId: "a-guidance",
        turnId: "t-trace",
        order: 1,
        createdAt: now - 9_000,
        kind: "error",
        code: "internal",
        message: longStack,
        retryable: true,
      },
    ];

    // Pure presentation folds multiline stack trace automatically into collapsedDetail
    const i18n = createI18n("zh-CN");
    const t = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate(i18n, k, v);
    const tracePres = buildErrorCardPresentation(items[2] as Extract<Item, { kind: "error" }>, t);
    expect(tracePres.reasonPreview).toBe("Error: Unexpected crash in worker");
    expect(tracePres.collapsedDetail).toBe(longStack);

    const { container, dispose } = renderThread(turns, items, {
      locale: "zh-CN",
      actions: {
        openAgentsSettings,
        openSystemSettings,
        checkTurn,
        reconcileUnknown,
      },
    });

    try {
      // Missing runtime opens Settings -> Environment directly
      const rtCard = container.querySelector<HTMLElement>('[data-find-entry="err-rt"]')!;
      expect(rtCard.textContent).toContain("缺少环境");
      fireEvent.click(within(rtCard).getByRole("button", { name: "打开环境设置" }));
      expect(openSystemSettings).toHaveBeenCalledOnce();

      // Generic start_failed routes directly to Agent settings
      const startCard = container.querySelector<HTMLElement>('[data-find-entry="err-start"]')!;
      expect(startCard.textContent).toContain("Agent CLI 启动失败");
      fireEvent.click(within(startCard).getByRole("button", { name: "检查 Agent 设置" }));
      expect(openAgentsSettings).toHaveBeenCalledOnce();

      // Long multiline stack trace is cleanly folded behind Disclosure
      const traceCard = container.querySelector<HTMLElement>('[data-find-entry="err-trace"]')!;
      expect(traceCard.querySelector(".err-reason")?.textContent).toBe("Error: Unexpected crash in worker");
      const disc = traceCard.querySelector<HTMLDetailsElement>("details.err-details")!;
      expect(disc).toBeTruthy();
      expect(disc.open).toBe(false);
      expect(disc.textContent).toContain("processLoop");

      // UnknownTurnCard puts non-destructive "重新检查" as primary CTA ahead of "标记已核对"
      const unknownCard = container.querySelector<HTMLElement>(".card.unknown-card")!;
      expect(unknownCard).toBeTruthy();
      expect(unknownCard.textContent).toContain("状态待确认");
      expect(unknownCard.querySelector(".unknown-step-hint")?.textContent).toContain("重新检查");
      const checkBtn = within(unknownCard).getByRole("button", { name: "重新检查" });
      const reconcileBtn = within(unknownCard).getByRole("button", { name: "标记已核对" });
      expect(checkBtn.classList.contains("primary")).toBe(true);
      expect(reconcileBtn.classList.contains("primary")).toBe(false);
      fireEvent.click(checkBtn);
      expect(checkTurn).toHaveBeenCalledWith("t-unknown");
      fireEvent.click(reconcileBtn);
      expect(reconcileUnknown).toHaveBeenCalledWith("t-unknown");
    } finally {
      dispose();
    }
  });
});
