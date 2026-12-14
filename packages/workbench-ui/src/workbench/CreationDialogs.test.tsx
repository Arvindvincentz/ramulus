import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { openAddWorkspaceDialog, openCreateProjectDialog, openMoveWorkspaceDialog } from "./CreationDialogs.tsx";

const i18n = createI18n("en");

async function makeHarness() {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(fixture);
  host.start();
  await waitFor(() => expect(host.getState().projects.length).toBeGreaterThan(0));
  const ui = createUiStore(null);
  const newAgent = vi.fn();
  const addWorkspace = vi.fn();
  const setWs = vi.fn();
  const go = vi.fn();

  function Launcher({ onReady }: { onReady: (api: ShellApi) => void }) {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: {
        kind: "web",
        pickFolder: vi.fn().mockResolvedValue("/Users/demo/new-app"),
      },
      actions: {
        newAgent,
        addWorkspace,
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      setWs,
      go,
      openTab: vi.fn(),
      activeKey: () => null,
      dests: {},
    } as unknown as ShellApi;
    return (
      <button type="button" onClick={() => onReady(api)}>
        Trigger
      </button>
    );
  }

  return {
    fixture,
    host,
    ui,
    newAgent,
    addWorkspace,
    setWs,
    go,
    renderWith(action: (api: ShellApi) => void) {
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <Launcher onReady={action} />
                <OverlayLayer />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    },
    dispose() {
      host.stop();
      fixture.dispose();
    },
  };
}

afterEach(cleanup);

describe("Guided CreationDialogs", () => {
  it("guides CreateProjectDialog into a completion screen with a direct Add Workspace CTA", async () => {
    const h = await makeHarness();
    try {
      h.renderWith((api) => openCreateProjectDialog(api));

      const input = screen.getByLabelText("Name");
      fireEvent.change(input, { target: { value: "Design System" } });
      fireEvent.click(screen.getByRole("button", { name: "Create project" }));

      await waitFor(() => {
        expect(screen.getByText(/Created the empty project “Design System”/)).toBeTruthy();
      });

      fireEvent.click(screen.getByRole("button", { name: "Add Workspace" }));
      expect(h.addWorkspace).toHaveBeenCalledTimes(1);
    } finally {
      h.dispose();
    }
  });

  it("walks AddWorkspaceDialog through Step 1 (Folder) -> Step 2 (Project cards) -> Done (New Agent)", async () => {
    const h = await makeHarness();
    try {
      h.renderWith((api) => openAddWorkspaceDialog(api));

      expect(screen.getByText("Choose a folder")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Choose…" }));
      await waitFor(() => {
        expect((screen.getByLabelText("Folder path") as HTMLInputElement).value).toBe("/Users/demo/new-app");
      });
      // Live Workspace name preview appears once a folder path is chosen
      expect(screen.getByText("new-app")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByText("Assign a project and name")).toBeTruthy();
      expect(screen.getByRole("radiogroup", { name: "Project" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Add Workspace" }));
      await waitFor(() => {
        expect(screen.getByText("Workspace ready")).toBeTruthy();
      });

      fireEvent.click(screen.getByRole("button", { name: "New Agent" }));
      expect(h.newAgent).toHaveBeenCalledTimes(1);
    } finally {
      h.dispose();
    }
  });

  it("presents visual project radio-cards in MoveWorkspaceDialog and excludes personal projects", async () => {
    const h = await makeHarness();
    try {
      const state = h.host.getState();
      const ws = state.workspaces.find((w) => !w.archived && !w.role) ?? state.workspaces[0]!;
      const personalNames = state.projects.filter((p) => p.personal).map((p) => p.name);
      h.renderWith((api) => openMoveWorkspaceDialog(api, ws));

      expect(screen.getByText("Choose a destination project")).toBeTruthy();
      const radios = screen.getAllByRole("radio");
      expect(radios.length).toBeGreaterThan(0);
      expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
      for (const pName of personalNames) {
        expect(screen.queryByRole("radio", { name: new RegExp(pName) })).toBeNull();
      }
    } finally {
      h.dispose();
    }
  });

  it("supports switching between local, scan, clone, and empty modes with dynamic copy and previews", async () => {
    const h = await makeHarness();
    try {
      const fsScan = vi.fn().mockResolvedValue({
        rootPath: "/Users/demo/umbrella",
        rootKind: "folder",
        rootBranch: null,
        rootGithub: null,
        rootAlreadyRegistered: false,
        truncated: false,
        scannedAt: 1000,
        entries: [
          {
            path: "/Users/demo/umbrella/api",
            relativePath: "api",
            name: "api",
            kind: "git-primary",
            branch: "main",
            github: { owner: "acme", repo: "api" },
            repoKey: "rk-api",
            alreadyRegistered: false,
            registeredWorkspaceId: null,
            registeredProjectId: null,
          },
          {
            path: "/Users/demo/umbrella/docs",
            relativePath: "docs",
            name: "docs",
            kind: "folder",
            branch: null,
            github: null,
            repoKey: null,
            alreadyRegistered: false,
            registeredWorkspaceId: null,
            registeredProjectId: null,
          },
        ],
      });
      h.fixture.fsScan = fsScan;
      h.fixture.githubRepos = vi.fn().mockResolvedValue({ available: false, reason: "gh_not_installed", repos: [] });

      h.renderWith((api) => openAddWorkspaceDialog(api));

      // Switch to Scan folder mode and run scan
      fireEvent.click(screen.getByRole("radio", { name: /Scan folder/i }));
      expect(screen.getByText("Scan a parent folder")).toBeTruthy();
      const scanInput = screen.getByLabelText("Parent folder");
      fireEvent.change(scanInput, { target: { value: "/Users/demo/umbrella" } });
      fireEvent.click(screen.getByRole("button", { name: "Scan" }));

      await waitFor(() => {
        expect(fsScan).toHaveBeenCalledWith("/Users/demo/umbrella", { maxDepth: 1 });
        expect(screen.getByText("api")).toBeTruthy();
        expect(screen.getByText("docs")).toBeTruthy();
        expect(screen.getByText("1 of 2 selected")).toBeTruthy();
      });

      // Toggle select all
      fireEvent.click(screen.getByRole("button", { name: "Select all" }));
      expect(screen.getByText("2 of 2 selected")).toBeTruthy();

      // Switch to Clone Git mode and verify dynamic heading + destination preview
      fireEvent.click(screen.getByRole("radio", { name: /Clone Git/i }));
      expect(screen.getByText("Clone a Git repository")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("GitHub repo or Git URL"), { target: { value: "acme/web" } });
      fireEvent.change(screen.getByLabelText("Save inside folder"), { target: { value: "/Users/demo/dev" } });
      expect(screen.getByText("/Users/demo/dev/web")).toBeTruthy();

      // Advance to Step 2 and confirm mode-honest CTA
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByRole("button", { name: "Clone & add" })).toBeTruthy();

      // Go back via Change button and switch to New folder mode
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      fireEvent.click(screen.getByRole("radio", { name: /New folder/i }));
      expect(screen.getByText("Create a new folder")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Parent folder"), { target: { value: "/Users/demo/dev" } });
      fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "scratch" } });
      expect(screen.getByText("/Users/demo/dev/scratch")).toBeTruthy();
    } finally {
      h.dispose();
    }
  });

  it("stages multiple folders cleanly without leaving phantom duplicates in the single-path input", async () => {
    const h = await makeHarness();
    try {
      const pickFolders = vi.fn().mockResolvedValue(["/Users/demo/app-a", "/Users/demo/app-b"]);
      h.renderWith((api) => {
        api.platform.pickFolders = pickFolders;
        openAddWorkspaceDialog(api);
      });

      fireEvent.click(screen.getByRole("button", { name: "Pick multiple…" }));
      await waitFor(() => {
        expect(screen.getByText("app-a")).toBeTruthy();
        expect(screen.getByText("app-b")).toBeTruthy();
      });
      expect((screen.getByLabelText("Folder path") as HTMLInputElement).value).toBe("");

      // Remove first folder cleanly
      const removeBtns = screen.getAllByRole("button", { name: "Remove folder" });
      fireEvent.click(removeBtns[0]!);
      expect(screen.queryByText("app-a")).toBeNull();
      expect(screen.getByText("app-b")).toBeTruthy();
    } finally {
      h.dispose();
    }
  });

  it("streams live CloneProgressCard updates, supports Cancel and Run in background, and recovers seamlessly from transportUnknown", async () => {
    const h = await makeHarness();
    try {
      h.fixture.githubRepos = vi.fn().mockResolvedValue({ available: false, reason: "gh_not_installed", repos: [] });
      let pendingResolve!: (receipt: Awaited<ReturnType<typeof h.fixture.command>>) => void;
      let pendingReject!: (err: unknown) => void;
      let lastCommandId = "";
      const cancelSpy = vi.fn().mockResolvedValue({ cancelled: true });
      h.fixture.cancelGitClone = cancelSpy;
      const origCommand = h.fixture.command.bind(h.fixture);
      let failWithUnknown = false;
      h.fixture.command = ((
        type: Parameters<typeof origCommand>[0],
        input: Parameters<typeof origCommand>[1],
        id?: string,
      ) => {
        if (type === "workspace.create") {
          lastCommandId = id ?? "cmd-test";
          return new Promise((resolve, reject) => {
            pendingResolve = resolve;
            pendingReject = reject;
            if (failWithUnknown) {
              queueMicrotask(() => reject(new CommandOutcomeUnknownError(lastCommandId, new Error("dropped"))));
            }
          });
        }
        return origCommand(type, input, id);
      }) as typeof h.fixture.command;

      h.renderWith((api) =>
        openAddWorkspaceDialog(api, null, {
          initialMode: "clone",
          initialCloneUrl: "git clone -b feat/stream --depth 1 https://github.com/acme/web.git",
        }),
      );

      // Pasted `git clone` command normalizes destination preview cleanly.
      const parentInput = screen.getByLabelText("Save inside folder");
      fireEvent.change(parentInput, { target: { value: "/Users/demo/dev" } });
      expect(screen.getByText("/Users/demo/dev/web")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fireEvent.click(screen.getByRole("button", { name: "Clone & add" }));

      // Dialog transitions to live cloning progress stage.
      await waitFor(() => {
        expect(screen.getByRole("progressbar")).toBeTruthy();
        expect(screen.getByText("Cloning repository")).toBeTruthy();
      });

      // Stream live git.clone.progress event via fixture SSE.
      h.fixture.emitGitCloneProgress?.({
        type: "git.clone.progress",
        operationId: "op-live-1",
        commandId: lastCommandId,
        scope: "workspace",
        label: "acme/web",
        targetPath: "/Users/demo/dev/web",
        phase: "receiving",
        percent: 62,
        stagePercent: 55,
        current: 550,
        total: 1000,
        transferred: "18.50 MiB",
        speed: "6.20 MiB/s",
        detail: "Receiving objects",
        startedAt: Date.now() - 2000,
        updatedAt: Date.now(),
      });

      await waitFor(() => {
        expect(screen.getByText("62%")).toBeTruthy();
        expect(screen.getByText(/550\s*\/\s*1,000/)).toBeTruthy();
        expect(screen.getByText("18.50 MiB")).toBeTruthy();
        expect(screen.getByText("6.20 MiB/s")).toBeTruthy();
      });

      // Clicking Cancel invokes cancelGitClone with operationId + commandId.
      fireEvent.click(screen.getByRole("button", { name: "Cancel clone" }));
      await waitFor(() => {
        expect(cancelSpy).toHaveBeenCalledWith(
          expect.objectContaining({ operationId: "op-live-1", commandId: lastCommandId }),
        );
      });

      // Resolve with git_clone_cancelled -> calm info notice, no red error.
      pendingResolve({
        commandId: lastCommandId,
        status: "rejected",
        result: null,
        error: { code: "git_clone_cancelled", message: "Git clone was cancelled." },
        at: Date.now(),
      });
      await waitFor(() => {
        expect(screen.getByText("Clone was cancelled and partial files were cleaned up.")).toBeTruthy();
      });

      // Now test transportUnknown recovery: command rejects with CommandOutcomeUnknownError,
      // dialog stays in live progress ("Reconnecting...") and completes cleanly when SSE emits completed!
      failWithUnknown = true;
      fireEvent.click(screen.getByRole("button", { name: "Clone & add" }));
      await waitFor(() => {
        expect(screen.getByText(/Connection interrupted — tracking live clone progress/)).toBeTruthy();
      });

      h.fixture.emitGitCloneProgress?.({
        type: "git.clone.progress",
        operationId: "op-live-2",
        commandId: lastCommandId,
        scope: "workspace",
        label: "acme/web",
        targetPath: "/Users/demo/dev/web",
        phase: "completed",
        percent: 100,
        workspaceId: "w-recovered",
        projectId: "p-main",
        startedAt: Date.now() - 4000,
        updatedAt: Date.now(),
      });

      await waitFor(() => {
        expect(screen.getByText("Workspace ready")).toBeTruthy();
      });
      void pendingReject;
    } finally {
      h.dispose();
    }
  });

  it("does not carry stale branch across GitHub repos, toggles HTTPS/SSH, validates depth, and reconciles fenced destinations", async () => {
    const h = await makeHarness();
    try {
      h.fixture.githubRepos = vi.fn().mockResolvedValue({
        available: true,
        repos: [
          {
            nameWithOwner: "acme/alpha",
            name: "alpha",
            description: "Alpha service",
            url: "https://github.com/acme/alpha",
            sshUrl: "git@github.com:acme/alpha.git",
            defaultBranch: "main",
            isPrivate: false,
            updatedAt: "2026-01-01T00:00:00Z",
          },
          {
            nameWithOwner: "acme/beta",
            name: "beta",
            description: "Beta service",
            url: "https://github.com/acme/beta",
            sshUrl: "git@github.com:acme/beta.git",
            defaultBranch: "develop",
            isPrivate: true,
            updatedAt: "2026-01-02T00:00:00Z",
          },
        ],
      });

      const origCommand = h.fixture.command.bind(h.fixture);
      const reconcileSpy = vi.fn().mockResolvedValue({
        commandId: "cmd-rec",
        status: "accepted",
        result: { workspaceId: "w-reconciled" },
        error: null,
        at: Date.now(),
      });
      h.fixture.command = ((
        type: Parameters<typeof origCommand>[0],
        input: Parameters<typeof origCommand>[1],
        id?: string,
      ) => {
        if (type === "workspace.create") {
          return Promise.resolve({
            commandId: id ?? "cmd-fenced",
            status: "rejected",
            result: { operationId: "op-fenced-1" },
            error: {
              code: "worktree_destination_fenced",
              message: "Destination is fenced by an interrupted operation.",
            },
            at: Date.now(),
          });
        }
        if (type === "workspace.reconcile") return reconcileSpy(type, input, id);
        return origCommand(type, input, id);
      }) as typeof h.fixture.command;

      h.renderWith((api) => openAddWorkspaceDialog(api, null, { initialMode: "clone" }));

      await waitFor(() => {
        expect(screen.getByText("acme/alpha")).toBeTruthy();
        expect(screen.getByText("acme/beta")).toBeTruthy();
      });

      // Pick alpha -> URL populates HTTPS, branch input stays empty (defaultBranch is placeholder only).
      fireEvent.click(screen.getByText("acme/alpha"));
      expect((screen.getByLabelText("GitHub repo or Git URL") as HTMLInputElement).value).toBe(
        "https://github.com/acme/alpha",
      );

      // Toggle SSH protocol -> URL switches to SSH form.
      fireEvent.click(screen.getByRole("button", { name: "SSH" }));
      expect((screen.getByLabelText("GitHub repo or Git URL") as HTMLInputElement).value).toBe(
        "git@github.com:acme/alpha.git",
      );

      // Switch to beta -> picks beta's SSH URL, never carries stale "main" branch into input.
      fireEvent.click(screen.getByText("acme/beta"));
      expect((screen.getByLabelText("GitHub repo or Git URL") as HTMLInputElement).value).toBe(
        "git@github.com:acme/beta.git",
      );

      // Verify branch input stays empty with beta's defaultBranch as placeholder, recent parent chip works, and invalid depth is rejected.
      const branchInput = screen.getByLabelText("Branch (optional)") as HTMLInputElement;
      expect(branchInput.value).toBe("");
      expect(branchInput.placeholder).toBe("develop");

      fireEvent.click(screen.getByRole("button", { name: "~/dev" }));
      expect((screen.getByLabelText("Save inside folder") as HTMLInputElement).value).toBe("~/dev");
      fireEvent.change(screen.getByLabelText("Save inside folder"), { target: { value: "/Users/demo/dev" } });
      fireEvent.change(screen.getByLabelText("Shallow depth (optional)"), { target: { value: "0" } });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByText("Shallow depth must be an integer between 1 and 1000.")).toBeTruthy();

      // Fix depth, continue, submit -> receives worktree_destination_fenced -> inline Reconcile recovers to Workspace ready!
      fireEvent.change(screen.getByLabelText("Shallow depth (optional)"), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fireEvent.click(screen.getByRole("button", { name: "Clone & add" }));

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Reconcile & clear lock" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "Reconcile & clear lock" }));
      await waitFor(() => {
        expect(reconcileSpy).toHaveBeenCalledWith(
          "workspace.reconcile",
          { operationId: "op-fenced-1" },
          expect.any(String),
        );
        expect(screen.getByText("Workspace ready")).toBeTruthy();
      });
    } finally {
      h.dispose();
    }
  });
});
