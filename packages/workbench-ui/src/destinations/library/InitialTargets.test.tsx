import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

it("starts unassigned and sends only explicit targets from the MCP JSON editor", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    chooseDestinationMenuItem(/^Library|^资料库/);
    const sidebar = await waitFor(
      () => {
        const el = document.getElementById("destination-sidebar");
        if (!el) throw new Error("Library sidebar not ready");
        return within(el).getByText(/^MCP/);
      },
      { timeout: 15_000 },
    );
    fireEvent.click(sidebar);
    fireEvent.click(await screen.findByRole("button", { name: "添加服务器" }));
    const editor = await screen.findByRole("dialog", { name: "添加服务器" });
    const ui = within(editor);
    fireEvent.click(ui.getByRole("tab", { name: ".mcp.json" }));
    fireEvent.change(ui.getByRole("textbox"), {
      target: { value: JSON.stringify({ mcpServers: { "shared-calendar": { command: "calendar" } } }) },
    });
    const summary = editor.querySelector(".lib-pick-summary");
    if (!summary) throw new Error("Missing Agent picker");
    expect(summary.textContent).toMatch(/^0\//);
    fireEvent.click(summary);
    const sheet = await screen.findByRole("dialog", { name: "Agent 列表" });
    const codex = within(sheet).getByRole("switch", { name: "Codex" });
    fireEvent.click(codex);
    expect(codex.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(sheet).getByRole("button", { name: "关闭" }));
    expect(summary.textContent).toMatch(/^1\//);
    const form = editor.querySelector("form");
    if (!form) throw new Error("Missing MCP form");
    fireEvent.submit(form);
    await waitFor(() => {
      const entry = store.getState().library.find((i) => i.resource.name === "shared-calendar");
      expect(entry?.targets).toEqual([{ executor: "codex", workspaceId: null, mode: "enable" }]);
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 30_000);
