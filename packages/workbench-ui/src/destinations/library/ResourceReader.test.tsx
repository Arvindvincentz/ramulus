import { createHostStore } from "@ramulus/client";
import type { LibraryEntry } from "@ramulus/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";
import { findPreviewEntry, readerTarget } from "./ResourceReader.tsx";

it("joins a renamed pinned entry by its Host ID and honors the parent Agent's pinned version", () => {
  const renamed: LibraryEntry = {
    id: "source~id1",
    resource: { kind: "skill", name: "renamed", text: "Latest", description: "Current" },
    revision: 3,
    createdAt: 1,
    targets: [{ executor: "codex", workspaceId: "w", pinnedRevision: 1 }],
  };
  const other: LibraryEntry = {
    ...renamed,
    id: "source~id2",
    resource: { kind: "skill", name: "previous", text: "Other", description: "Other" },
  };
  const rows = [other, renamed];
  expect(findPreviewEntry(rows, "skill", { entryId: "id1", name: "previous" })).toBe(renamed);
  expect(findPreviewEntry(rows, "skill", { entryId: "lost", name: "previous" })).toBeUndefined();
  expect(findPreviewEntry(rows, "skill", { name: "previous" })).toBe(other);
  expect(
    readerTarget(renamed, "w", {
      id: "@profile/codex/work",
      profile: true,
      logo: "codex",
      installed: true,
      name: "Work",
    }),
  ).toMatchObject({ enabled: true, pinnedRevision: 1, parent: true });
});

it("opens rendered Skill content, guards dismissal during edits and saves the same reference with its precondition", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const write = vi.spyOn(client, "librarySkillFileWrite");
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 10000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    const row = await screen.findByRole("button", { name: /^release-checklist Verify/ }, { timeout: 20000 });
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog", { name: /release-checklist/ });
    const reader = within(dialog);
    await reader.findByText("Release Checklist", { selector: "[data-heading]" }, { timeout: 5000 });
    expect(reader.queryByRole("textbox")).toBeNull();
    fireEvent.click(reader.getByRole("button", { name: /references\/viewports.md/ }));
    await reader.findByText("Viewport Matrix", { selector: "[data-heading]" });
    fireEvent.click(reader.getByRole("button", { name: "编辑" }));
    const input = reader.getByRole("textbox", { name: "references/viewports.md" });
    fireEvent.change(input, { target: { value: "# Revised viewport matrix" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(await reader.findByRole("button", { name: "继续编辑" }));
    expect((input as HTMLTextAreaElement).value).toBe("# Revised viewport matrix");
    fireEvent.click(reader.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(write).toHaveBeenCalledWith("lib-skill-1", {
        path: "references/viewports.md",
        text: "# Revised viewport matrix",
        expectedHash: "fixture",
      }),
    );
    await reader.findByText("Revised viewport matrix", { selector: "[data-heading]" });
    expect(reader.queryByRole("textbox")).toBeNull();
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);

it("reads only the resolved revision from preview and returns to the same skill list", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const read = vi.spyOn(client, "librarySkillFileRead");
  vi.spyOn(client, "libraryEffective").mockImplementation(async (workspaceId, executor) => ({
    workspaceId,
    executor,
    activeInstructionSetId: "default",
    instructions: "",
    instructionBlocks: [],
    skills: [{ entryId: "lib-skill-1", revision: 1, name: "earlier-name", source: "library", routed: false }],
    hooks: [],
    servers: [],
    subagents: [],
    deduplicatedByNativeSync: [],
  }));
  const revisions = vi.spyOn(client, "libraryRevisions").mockResolvedValue([
    {
      revision: 1,
      resource: { kind: "skill", name: "earlier-name", text: "# Earlier revision", description: "Old description" },
    },
  ]);
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 10000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    fireEvent.click(await screen.findByRole("button", { name: "生效预览" }, { timeout: 20000 }));
    const dialog = await screen.findByRole("dialog", { name: "生效预览" });
    const preview = within(dialog);
    fireEvent.click(await preview.findByRole("button", { name: /earlier-name/ }));
    await preview.findByText("Earlier revision", { selector: "[data-heading]" }, { timeout: 5000 });
    expect(revisions).toHaveBeenCalledWith("lib-skill-1", expect.anything());
    expect(read).not.toHaveBeenCalled();
    expect(preview.queryByRole("textbox")).toBeNull();
    fireEvent.click(preview.getByRole("button", { name: "生效预览" }));
    expect(await preview.findByRole("button", { name: /earlier-name/ })).toBeTruthy();
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);
