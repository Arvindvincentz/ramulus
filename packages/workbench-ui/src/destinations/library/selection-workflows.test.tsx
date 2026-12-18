import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

it("keeps custom gallery cards mounted and restricts multi-select to the active role filter", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    for (const archetype of ["scout", "builder"] as const) {
      const name = `selection-${archetype}`;
      await client.command("library.add", {
        resource: { kind: "profile", name, description: name, text: name, archetype },
      });
    }
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    await screen.findByRole("searchbox", { name: "筛选 Library" }, { timeout: 20000 });
    const sidebar = document.getElementById("destination-sidebar");
    if (!sidebar) throw Error("Missing sidebar");
    fireEvent.click(within(sidebar).getByText("角色 Profiles"));
    await waitFor(() => expect(document.querySelector('[data-profile="selection-builder"]')).toBeTruthy());
    const card = document.querySelector('[data-profile="selection-builder"]');
    const tab = document.querySelector('.prof-filter-pill[data-archetype="builder"]');
    if (!card || !tab) throw Error("Missing card or filter");
    fireEvent.click(tab);
    fireEvent.click(await screen.findByRole("button", { name: "多选" }));
    const cb = await screen.findByRole("checkbox", { name: "selection-builder" });
    expect(cb.closest("article")).toBe(card);
    expect(screen.queryByRole("checkbox", { name: "selection-scout" })).toBeNull();
    const bar = within(screen.getByRole("region", { name: "多选" }));
    fireEvent.click(bar.getByRole("button", { name: "全选" }));
    expect((cb as HTMLInputElement).checked).toBe(true);
    expect(bar.getByText("已选 1 项")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(document.querySelector('[data-profile="selection-builder"]')).toBe(card);
    expect(tab.getAttribute("aria-selected")).toBe("true");
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);

it("retries only unfinished Agent slots and never adds back an excluded row", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    for (const name of ["retry-alpha", "retry-beta"])
      await client.command("library.add", { resource: { kind: "skill", name, description: name, text: name } });
    const original = client.command.bind(client);
    let sent = 0;
    client.command = async (type, input, commandId) => {
      if (type === "library.targetBatch" && ++sent === 2)
        return {
          commandId: commandId ?? "reject",
          at: Date.now(),
          status: "rejected" as const,
          result: null,
          error: { code: "library_changed", message: "Stale fixture" },
        };
      return original(type, input, commandId);
    };
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    const search = await screen.findByRole("searchbox", { name: "筛选 Library" }, { timeout: 20000 });
    fireEvent.change(search, { target: { value: "retry-" } });
    fireEvent.click(await screen.findByRole("button", { name: "批量分配" }));
    const panel = within(await screen.findByRole("dialog", { name: "批量分配" }));
    for (const name of ["Codex", "Claude Code"]) fireEvent.click(panel.getByRole("button", { name }));
    fireEvent.click(panel.getByRole("button", { name: "启用" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "Claude Code · retry-beta" }));
    fireEvent.click(panel.getByRole("button", { name: "应用更改" }));
    const retry = await panel.findByRole("button", { name: "核对变更" }, { timeout: 10000 });
    expect(sent).toBe(2);
    expect(panel.queryByRole("checkbox", { name: "Claude Code · retry-beta" })).toBeNull();
    expect(panel.getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.click(retry);
    fireEvent.click(panel.getByRole("button", { name: "应用更改" }));
    await waitFor(() =>
      expect(store.getState().library.find((e) => e.resource.name === "retry-alpha")?.targets.length).toBe(2),
    );
    expect(sent).toBe(3);
    expect(
      store
        .getState()
        .library.find((e) => e.resource.name === "retry-beta")
        ?.targets.map((t) => t.executor),
    ).toEqual(["codex"]);
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);
