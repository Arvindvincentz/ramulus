// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { Agent, ItemOf, Turn } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { webPlatform } from "../platform.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { Workbench } from "../Workbench.tsx";

afterEach(cleanup);

type PlanTestEvent =
  | { type: "agent.upserted"; agent: Agent }
  | { type: "item.upserted"; item: ItemOf<"plan"> }
  | { type: "turn.upserted"; turn: Turn };

function wrapObservableFixture() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const baseObserve = client.observe.bind(client);
  type Observed = typeof baseObserve extends (...args: never[]) => AsyncIterable<infer E> ? E : never;
  let seq = 10_000;
  let pushEvent: ((ev: Observed) => void) | null = null;
  client.observe = (since, signal, onOpen) =>
    (async function* () {
      const base = baseObserve(since, signal, onOpen);
      const queue: Observed[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      const notify = () => {
        const w = wake;
        wake = null;
        w?.();
      };
      pushEvent = (ev) => {
        queue.push(ev);
        notify();
      };
      const pumpBase = (async () => {
        try {
          for await (const ev of base) {
            queue.push(ev);
            notify();
          }
        } finally {
          done = true;
          notify();
        }
      })();
      void pumpBase;
      while (!done && !signal?.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        while (queue.length > 0) {
          const next = queue.shift();
          if (next) yield next;
        }
      }
    })();

  const emit = (ev: PlanTestEvent) => {
    if (!pushEvent) throw new Error("SSE stream not open yet");
    pushEvent({ ...ev, seq: ++seq } as Observed);
  };
  return { client, emit };
}

describe("PlanDock", () => {
  it("renders collapsed by default above Composer, expands/collapses, preserves open state across live updates, and archives into Worked for on settle", async () => {
    const { client, emit } = wrapObservableFixture();
    const snapshot = client.snapshot.bind(client);
    client.snapshot = async (...args) => {
      const data = await snapshot(...args);
      return {
        ...data,
        executors: data.executors.map((e) =>
          e.id === "codex" ? { ...e, capabilities: { ...e.capabilities, goals: true } } : e,
        ),
        agents: data.agents.map((a) =>
          a.id === "a-scroll"
            ? {
                ...a,
                nativeRef: { executor: a.executor, nativeId: "native-a-scroll" },
                nativeTasks: { nativeId: "native-a-scroll", tasks: [{ id: "task-1", callId: "call-sc1" }] },
                nativeGoal: {
                  nativeId: "native-a-scroll",
                  status: "active" as const,
                  objective: "Eliminate virtual list jump flicker",
                  tokensUsed: 900,
                  tokenBudget: 8000,
                  timeUsedSeconds: 14,
                },
              }
            : a,
        ),
      };
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 8000 });

    const row = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>('[data-flip-key="a-scroll"] [role="treeitem"]');
        expect(el).toBeTruthy();
        return el!;
      },
      { timeout: 8000 },
    );
    fireEvent.click(row);

    const dock = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(".dock-in > .plan-dock");
        expect(el).toBeTruthy();
        return el!;
      },
      { timeout: 8000 },
    );

    // Concentric stacking order inside `.dock-in`: GoalDock -> PlanDock -> Composer.
    const dockIn = dock.parentElement!;
    const goal = dockIn.querySelector<HTMLElement>(".goal-dock");
    const composer = dockIn.querySelector<HTMLElement>(".composer");
    expect(goal).toBeTruthy();
    expect(composer).toBeTruthy();
    expect(goal?.nextElementSibling).toBe(dock);
    expect(dock.nextElementSibling).toBe(composer);
    expect(goal?.querySelector('.goal-summary .sr-only[role="status"]')?.textContent).toBe("正在推进目标");
    expect(dock.querySelector(".plan-dock-head .sr-only")?.textContent).toBe("计划");

    // Live running-turn plan is pinned above Composer and NOT duplicated inside `.scroll`.
    expect(document.querySelector(".scroll .plan")).toBeNull();
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(dock.querySelector(".plan-dock-count")?.textContent).toBe("1/4");
    expect(dock.querySelector(".plan-dock-step")?.textContent).toContain("运行 virtual-list 回归单测并核对测量时序");
    expect(dock.querySelector(".plan-dock-list")).toBeNull();

    expect(dockIn.querySelector(".task-dock")).toBeNull();
    const task = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(".scroll .tool:has(.tool-background)");
      expect(button?.textContent).toContain("pnpm vitest");
      return button!;
    });
    expect(task.querySelector(".tool-background")?.textContent).toBe("后台运行");
    fireEvent.click(task);
    expect(task.getAttribute("aria-expanded")).toBe("true");
    expect(task.parentElement?.querySelector(".tool-detail")?.textContent).toContain("RUN");
    fireEvent.click(task);

    // Clicking the header expands the full checklist and hides the duplicated single-line step preview.
    const head = dock.querySelector<HTMLButtonElement>(".plan-dock-head")!;
    expect(head.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(head);

    expect(task.querySelector(".tool-background")).toBeTruthy();
    expect(dock.getAttribute("data-open")).toBe("true");
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(dock.querySelector(".plan-dock-step")).toBeNull();
    const rows = dock.querySelectorAll(".plan-dock-list > li");
    expect(rows).toHaveLength(4);
    expect(rows[0]?.classList.contains("done")).toBe(true);
    expect(rows[1]?.classList.contains("cur")).toBe(true);

    // Live SSE plan.updated keeps expanded state intact and switches cleanly to complete state at 4/4.
    const conv = store.getState().conversations["a-scroll"];
    if (!conv) throw new Error("Expected a-scroll conversation");
    const livePlan = conv.items.find((it): it is ItemOf<"plan"> => it.kind === "plan");
    if (!livePlan) throw new Error("Expected live plan item in a-scroll");
    const completedPlan: ItemOf<"plan"> = {
      ...livePlan,
      entries: livePlan.entries.map((entry) => ({ ...entry, status: "completed" })),
    };

    await act(async () => {
      emit({ type: "item.upserted", item: completedPlan });
    });

    await waitFor(() => expect(dock.getAttribute("data-complete")).toBe("true"), { timeout: 5000 });
    expect(dock.getAttribute("data-open")).toBe("true");
    expect(dock.querySelector(".plan-dock-count")?.textContent).toBe("4/4");

    // Pressing Escape inside the expanded dock collapses it back to the single-line completed summary.
    fireEvent.keyDown(head, { key: "Escape" });
    expect(dock.getAttribute("data-open")).toBe("false");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(dock.querySelector(".plan-dock-step")?.textContent).toBe("全部步骤已完成");

    // Once the turn finishes, PlanDock unmounts and the plan archives inside `Worked for …` (`ProcessGroup`).
    const liveTurn = conv.turns.at(-1)!;
    await act(async () => {
      emit({
        type: "turn.upserted",
        turn: { ...liveTurn, status: "completed", endedAt: liveTurn.startedAt + 45_000 },
      });
    });

    await waitFor(() => expect(document.querySelector(".plan-dock")).toBeNull(), { timeout: 5000 });
    expect(dockIn.querySelector(".task-dock")).toBeNull();
    const foldBtn = await waitFor(
      () => {
        const btn = document.querySelector<HTMLButtonElement>(".turn-group > .work-head");
        expect(btn).toBeTruthy();
        return btn!;
      },
      { timeout: 5000 },
    );
    expect(foldBtn.textContent).toContain("计划 4/4");
    expect(foldBtn.querySelector(".tool-background")).toBeTruthy();
    fireEvent.click(foldBtn);
    expect(foldBtn.querySelector(".tool-background")).toBeNull();
    expect(document.querySelector(".proc-body .tool .tool-background")).toBeTruthy();
    const owner = store.getState().agents.find((a) => a.id === "a-scroll")!;
    await act(async () => {
      emit({ type: "agent.upserted", agent: { ...owner, nativeTasks: null } });
    });
    await waitFor(() => expect(document.querySelector(".tool-background")).toBeNull());
    expect(foldBtn.getAttribute("aria-expanded")).toBe("true");

    // Starting a brand-new turn with a new plan ID mounts PlanDock collapsed by default.
    const nextTurn = {
      id: "t-plan-2",
      agentId: "a-scroll",
      index: liveTurn.index + 1,
      status: "running" as const,
      startedAt: liveTurn.startedAt + 60_000,
      endedAt: null,
      message: null,
    };
    const nextPlan: ItemOf<"plan"> = {
      id: "p-next-turn",
      agentId: "a-scroll",
      turnId: nextTurn.id,
      order: 1,
      createdAt: nextTurn.startedAt + 2_000,
      kind: "plan",
      entries: [
        { text: "Verify second turn", status: "pending" },
        { text: "Verify second turn", status: "pending" },
      ],
    };
    await act(async () => {
      emit({ type: "turn.upserted", turn: nextTurn });
      emit({ type: "item.upserted", item: nextPlan });
    });

    const nextDock = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(".plan-dock");
        expect(el).toBeTruthy();
        return el!;
      },
      { timeout: 5000 },
    );
    expect(nextDock.getAttribute("data-open")).toBe("false");
    expect(nextDock.querySelector(".plan-dock-count")?.textContent).toBe("0/2");
    expect(nextDock.querySelector(".plan-dock-step")?.textContent).toBe("Verify second turn");
  }, 30_000);

  it("auto-expands an archived plan inside Worked for when matched by in-chat find (Cmd+F)", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 8000 });

    const row = await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }, { timeout: 8000 });
    fireEvent.click(row);
    const foldHead = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(".turn-group > .work-head");
        expect(el).toBeTruthy();
        return el!;
      },
      { timeout: 8000 },
    );

    // Archived plan is initially tucked inside the collapsed ProcessGroup.
    expect(document.querySelector(".turn-group .proc-body .plan")).toBeNull();

    // Open in-chat find on the active a-wiki conversation and search for text from Turn 1's archived plan.
    const convEl = foldHead.closest<HTMLElement>(".conv")!;
    fireEvent.keyDown(convEl, { key: "f", code: "KeyF", ...primaryModifier() });
    const findInput = await waitFor(
      () => {
        const input = convEl.querySelector<HTMLInputElement>(".conv-findbar input");
        expect(input).toBeTruthy();
        return input!;
      },
      { timeout: 5000 },
    );
    fireEvent.change(findInput, { target: { value: "核对每条结论的源码引用" } });

    await waitFor(
      () => {
        expect(convEl.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 1");
        const archivedPlan = convEl.querySelector<HTMLElement>(".turn-group .proc-body .plan");
        expect(archivedPlan).toBeTruthy();
        expect(archivedPlan?.getAttribute("data-find-hit")).toBe("active");
      },
      { timeout: 5000 },
    );
  }, 30_000);
});
