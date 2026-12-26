import { createHostStore } from "@ramulus/client";
import type { Agent } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { DraftStarters } from "./DraftStarters.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function idle(id: string): Agent {
  return { id, title: id, workspaceId: "main", state: "idle", executor: "codex", attention: null } as Agent;
}

function show(agents: Agent[]) {
  vi.useFakeTimers();
  const host = createHostStore(createFixtureClient({ script: false }));
  const i18n = createI18n("en");
  const onOpen = vi.fn();
  const view = (rows: Agent[], workspaceId = "main") => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <DraftStarters key={workspaceId} workspaceId={workspaceId} agents={rows} onOpen={onOpen} />
      </HostProvider>
    </I18nProvider>
  );
  const { rerender } = render(view(agents));
  return { onOpen, update: (next: Agent[], ws?: string) => rerender(view(next, ws)) };
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

it("keeps the same focused conversation through reordering, renames and unrelated activity", () => {
  const a = idle("Alpha");
  const b = idle("Beta");
  const { update, onOpen } = show([a, b]);
  const button = screen.getByRole("button", { name: /Continue.*Alpha/ });
  button.focus();
  update([b, { ...a, title: "Renamed" }]);
  advance(1000);
  expect(screen.getByRole("button", { name: /Continue.*Renamed/ })).toBe(button);
  const approval = { ...b, state: "waiting", attention: "approval" } as const;
  update([approval, a]);
  const alert = screen.getByRole("button", { name: /Beta.*approval/ });
  expect(screen.getAllByRole("button")).toEqual([button, alert]);
  update([{ ...idle("Gamma"), attention: "failure" }, { ...approval, attention: "question" }, a]);
  expect(screen.getByRole("button", { name: /Beta.*answer/ })).toBe(alert);
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledWith("Alpha");
  fireEvent.click(alert);
  expect(onOpen).toHaveBeenCalledWith("Beta");
});

it("absorbs short busy gaps and replaces a persistently busy link even if other candidates change", () => {
  const a = idle("Alpha");
  const busy = { ...a, state: "running" } as const;
  const b = idle("Beta");
  const { update } = show([a, b]);
  const button = screen.getByRole("button");
  update([busy, b]);
  advance(150);
  update([a, b]);
  advance(500);
  expect(screen.getByRole("button")).toBe(button);
  update([busy]);
  advance(200);
  update([busy, b]);
  advance(200);
  expect(screen.getByRole("button", { name: /Continue.*Beta/ })).toBeTruthy();
  update([a, b]);
  advance(500);
  expect(screen.getByRole("button").textContent).toContain("Beta");
});

it("suppresses brief idle gaps between turns and clears the last link when work resumes", () => {
  const a = idle("Alpha");
  const busy = { ...a, state: "running" } as const;
  const { update } = show([busy]);
  update([a]);
  advance(150);
  expect(screen.queryByRole("button")).toBeNull();
  update([busy]);
  advance(500);
  expect(screen.queryByRole("button")).toBeNull();
  update([a]);
  advance(500);
  expect(screen.getByRole("button").textContent).toContain("Alpha");
  update([busy]);
  advance(500);
  expect(screen.queryByRole("group")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("never holds invalid links or duplicates an attention request, including during a workspace switch", () => {
  const a = idle("Alpha");
  const b = idle("Beta");
  const other = { ...idle("Other"), workspaceId: "second" };
  const child = { ...idle("Child"), parentId: a.id };
  const { update } = show([child, a, b, other]);
  update([{ ...a, state: "pending" }, child, b]);
  update([{ ...a, attention: "review" }, child, b]);
  expect(screen.getByRole("button", { name: /Alpha.*review/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Continue.*Beta/ })).toBeTruthy();
  update([child, { ...b, archived: true }, other]);
  expect(screen.queryByRole("button")).toBeNull();
  update([child, b, other]);
  advance(100);
  expect(screen.queryByRole("button")).toBeNull();
  update([child, b, other], "second");
  expect(screen.getByRole("button").textContent).toContain("Other");
  advance(1000);
  expect(screen.getByRole("button").textContent).toContain("Other");
  update([], "second");
  expect(screen.queryByRole("button")).toBeNull();
});
