import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

it("keeps a filtered selection visible, previews exclusions, and separates a local pause from a Library pause", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    for (const name of ["query-alpha", "query-beta", "query-gamma"])
      await client.command("library.add", { resource: { kind: "skill", name, description: name, text: name } });
    const commands = vi.spyOn(client, "command");
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    const search = await screen.findByRole("searchbox", { name: "筛选 Library" }, { timeout: 20000 });
    const filter = (value: string) => fireEvent.change(search, { target: { value } });
    filter("query-");
    fireEvent.click(await screen.findByRole("button", { name: "多选" }));
    const bar = () => within(screen.getByRole("region", { name: "多选" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "query-alpha" }));
    filter("query-beta");
    fireEvent.click(bar().getByRole("button", { name: "全选" }));
    expect(bar().getByText("筛选外 1 项")).toBeTruthy();
    fireEvent.click(bar().getByTitle("只看已选"));
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    // The Host advertises batch support asynchronously. Until then the menu uses single-entry commands.
    await bar().findByRole("button", { name: "移到分组" }, { timeout: 10000 });
    fireEvent.click(bar().getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "仅本机关闭" }));
    const confirm = within(await screen.findByRole("dialog", { name: "仅本机关闭" }));
    fireEvent.click(confirm.getByRole("checkbox", { name: /query-alpha/ }));
    expect(confirm.getByRole("status").textContent).toContain("将更改 1 项");
    fireEvent.click(confirm.getByRole("button", { name: "仅本机关闭" }));
    const find = (name: string) => store.getState().library.find((e) => e.resource.name === name);
    await waitFor(() => expect(find("query-beta")?.offHere).toBe(true), { timeout: 10000 });
    expect(find("query-beta")?.disabled).toBeFalsy();
    expect(find("query-alpha")?.offHere).toBeFalsy();
    expect(find("query-gamma")?.offHere).toBeFalsy();
    expect(commands.mock.calls.filter(([type]) => type === "library.editBatch")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "仅本机关闭" })).toBeNull());
    filter("query-");
    fireEvent.click(await screen.findByRole("button", { name: "多选" }));
    fireEvent.click(bar().getByRole("button", { name: "全选" }));
    fireEvent.click(bar().getByRole("button", { name: "批量分配" }));
    const panel = within(await screen.findByRole("dialog", { name: "批量分配" }));
    fireEvent.click(panel.getByRole("button", { name: "Codex" }));
    fireEvent.click(panel.getByRole("button", { name: "启用" }));
    expect(panel.getByText("将更改 2 项")).toBeTruthy();
    expect(commands.mock.calls.some(([type]) => type === "library.targetBatch")).toBe(false);
    fireEvent.click(panel.getByRole("button", { name: "应用更改" }));
    await waitFor(
      () => {
        const batch = commands.mock.calls.find(([type]) => type === "library.targetBatch");
        expect(batch?.[1]).toMatchObject({
          entryIds: expect.arrayContaining([find("query-alpha")?.id, find("query-gamma")?.id]),
        });
        expect(find("query-alpha")?.targets.some((t) => t.executor === "codex")).toBe(true);
        expect(find("query-gamma")?.targets.some((t) => t.executor === "codex")).toBe(true);
      },
      { timeout: 5000 },
    );
    expect(find("query-beta")?.targets).toEqual([]);
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);
