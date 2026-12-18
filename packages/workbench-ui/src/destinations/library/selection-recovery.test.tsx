import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";
import { batchCounts, countReceipt } from "./bulk.ts";

it("counts only confirmed mutations, including zero changes, and separates missing counts and skips", () => {
  const totals = batchCounts(2, 3);
  countReceipt(totals, 200, "199");
  countReceipt(totals, 2, "0");
  countReceipt(totals, 10, undefined);
  countReceipt(totals, 3, "-1");
  countReceipt(totals, 4, "5");
  countReceipt(totals, 1, "");
  expect(totals).toEqual({ changed: 199, unchanged: 5, skipped: 3, unknown: 18 });
});

it("keeps a group read-only during selection and recovers a zero-removal receipt without replay", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    for (const name of ["receipt-alpha", "receipt-beta"])
      await client.command("library.add", {
        resource: { kind: "skill", name, description: name, text: name },
        group: "Receipt",
      });
    const original = store.command.bind(store);
    let id = "",
      attempts = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    store.command = async (type, input, commandId) => {
      if (type !== "library.removeBatch") return original(type, input, commandId);
      attempts++;
      id = commandId ?? "";
      await gate;
      throw new CommandOutcomeUnknownError(id, Error("Dropped response"));
    };
    const recover = vi.fn(async () => ({
      commandId: id,
      status: "accepted" as const,
      result: { removedCount: "0" },
      at: 1,
      error: null,
    }));
    store.recoverReceipt = recover;
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    const search = await screen.findByRole("searchbox", { name: "筛选 Library" }, { timeout: 20000 });
    fireEvent.change(search, { target: { value: "receipt-" } });
    await waitFor(() => expect(document.querySelector(".lib-group-coverage")).toBeTruthy());
    fireEvent.click(await screen.findByRole("button", { name: "多选" }));
    expect(document.querySelector(".lib-group-coverage")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "receipt-alpha" }));
    const bar = within(screen.getByRole("region", { name: "多选" }));
    fireEvent.click(bar.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "从 Library 移除" }));
    const sheet = await screen.findByRole("dialog", { name: "从 Library 移除" });
    const dialog = within(sheet);
    expect(dialog.queryByRole("checkbox", { name: "receipt-beta" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "从 Library 移除" }));
    await waitFor(() => expect(attempts).toBe(1));
    expect(dialog.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    release?.();
    const check = await dialog.findByRole("button", { name: "检查结果" });
    fireEvent.click(dialog.getByRole("button", { name: "关闭" }));
    expect(dialog.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(check);
    await waitFor(() =>
      expect(recover).toHaveBeenCalledWith(expect.objectContaining({ commandId: id, type: "library.removeBatch" })),
    );
    expect(await screen.findByText("已更改 0 项，未更改 1 项")).toBeTruthy();
    expect(attempts).toBe(1);
    expect(store.getState().library.some((e) => e.resource.name === "receipt-alpha")).toBe(true);
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);

it("reports an uncounted target batch separately from the unchecked slot", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    for (const name of ["unconfirmed-alpha", "unconfirmed-beta"])
      await client.command("library.add", { resource: { kind: "skill", name, description: name, text: name } });
    const original = store.command.bind(store);
    store.command = async (type, input, id) => {
      if (type !== "library.targetBatch") return original(type, input, id);
      return { commandId: id ?? "", status: "accepted" as const, result: null, at: 1, error: null };
    };
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    const search = await screen.findByRole("searchbox", { name: "筛选 Library" }, { timeout: 20000 });
    fireEvent.change(search, { target: { value: "unconfirmed-" } });
    fireEvent.click(await screen.findByRole("button", { name: "批量分配" }));
    const panel = within(await screen.findByRole("dialog", { name: "批量分配" }));
    fireEvent.click(panel.getByRole("button", { name: "Codex" }));
    fireEvent.click(panel.getByRole("button", { name: "启用" }));
    fireEvent.click(panel.getByRole("checkbox", { name: "Codex · unconfirmed-beta" }));
    expect(panel.getByText(/已跳过 1 项/)).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "应用更改" }));
    await waitFor(() => expect(panel.getByRole("status").textContent).toContain("结果未知"));
    expect(panel.getByRole("status").textContent).toContain("已跳过 1 项");
    expect(panel.getByRole("status").textContent).not.toContain("已更改 1 项");
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);
