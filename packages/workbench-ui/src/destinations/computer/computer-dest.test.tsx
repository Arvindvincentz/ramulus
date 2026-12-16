// Dedicated Computer destination tests: Device Deck, Cinema Immersion, Co-Pilot drawer,
// Phone and tablet touch input and landscape auto-immersion.

import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRemoteOsKind } from "../../computer/host-helpers.ts";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";
import "./ComputerDestViews.tsx";
import { useComputerDestStore } from "./store.ts";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

afterEach(async () => {
  cleanup();
  // Fleet probes are shared across mounts. Let the previous fixture finish writing its
  // status before resetting the snapshot for the next Host with the same local key.
  await waitFor(() => {
    expect(Object.values(useComputerDestStore.getState().hostSnapshots).some((host) => host.loading)).toBe(false);
  });
  useComputerDestStore.setState({
    route: { view: "deck" },
    warmSessionIds: [],
    knownSessionIds: [],
    openingHostKey: null,
    hostSnapshots: {},
  });
  setViewport(1440, 900);
});

describe("Dedicated Computer Destination and touch viewer", () => {
  it("ends only the confirmed desktop session from the phone device list", async () => {
    setViewport(390, 844);
    const client = createFixtureClient({ latencyMs: 0 });
    const second = await client.computer.openSession("display:901");
    await client.computer.updateSession!(second.id, { customTitle: "Test desktop" });
    const store = createHostStore(client);
    await store.start();
    const command = vi.spyOn(store, "command");
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    fireEvent.click(await view.findByRole("button", { name: "电脑" }));

    const session = await view.findByText("Test desktop", { selector: ".comp-deck-sess-copy .ell" });
    const endButton = within(session.closest("li")!).getByRole("button", {
      name: "结束会话",
      description: "Test desktop",
    });
    fireEvent.click(endButton);
    const dialog = await view.findByRole("dialog", { name: "结束「Test desktop」？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect((endButton as HTMLButtonElement).disabled).toBe(false));
    expect(command).not.toHaveBeenCalled();

    fireEvent.click(endButton);
    fireEvent.click(
      within(await view.findByRole("dialog", { name: "结束「Test desktop」？" })).getByRole("button", {
        name: "结束会话",
      }),
    );
    await waitFor(() => expect(store.getState().computerSessions?.map((s) => s.id)).toEqual(["cs-fx-1"]));
    expect(command).toHaveBeenCalledWith("computer.session.close", { sessionId: second.id }, expect.any(String));
    expect(useComputerDestStore.getState().route).toEqual({ view: "deck" });
    store.stop();
  });

  it("recovers a lost browser close receipt without closing Computer sessions", async () => {
    const client = createFixtureClient({ latencyMs: 0 });
    const store = createHostStore(client);
    await store.start();
    const command = vi.spyOn(store, "command");
    command.mockImplementationOnce(async (_type, _input, commandId) => {
      throw new CommandOutcomeUnknownError(commandId!, new Error("Response lost"));
    });
    const recover = vi.fn(async () => null);
    store.recoverReceipt = recover;
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    chooseDestinationMenuItem(/^电脑/);

    const browser = await view.findByText("anomalyco/opencode", { selector: ".comp-deck-browser-copy strong" });
    const card = within(browser.closest("article")!);
    fireEvent.click(card.getByRole("button", { name: "关闭浏览器" }));
    const dialog = await view.findByRole("dialog", { name: "关闭「anomalyco/opencode」？" });
    expect(dialog.textContent).not.toContain("结束关联的桌面会话");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭浏览器" }));

    const retry = await card.findByRole("button", { name: "重试" });
    const originalId = command.mock.calls[0]?.[2];
    expect(originalId).toBeTruthy();
    expect(recover).toHaveBeenCalledWith({
      type: "browser.session.close",
      sessionId: "bs-fx-docs",
      commandId: originalId,
    });
    expect(store.getState().computerSessions?.map((session) => session.id)).toEqual(["cs-fx-1"]);
    fireEvent.click(retry);
    await waitFor(() => expect(browser.isConnected).toBe(false));
    expect(command).toHaveBeenLastCalledWith("browser.session.close", { sessionId: "bs-fx-docs" }, originalId);
    expect(store.getState().computerSessions?.map((s) => s.id)).toEqual(["cs-fx-1"]);
    expect(store.getState().browserSessions?.some((s) => s.id === "bs-fx-preview")).toBe(true);
    store.stop();
  });

  it("opens the target picker rather than starting a full-screen session on a fresh Host", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    await client.computer.closeSession("cs-fx-1");
    const start = vi.spyOn(client.computer, "openSession");
    const store = createHostStore(client);
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
    chooseDestinationMenuItem(/^电脑/);
    const action = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(button?.disabled).toBe(false);
      return button!;
    });
    fireEvent.click(action);
    expect(await screen.findByRole("radio", { name: /Ramulus Preview/i })).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    store.stop();
  });

  it("resolves the remote platform independently of the local OS", () => {
    expect(resolveRemoteOsKind("darwin")).toBe("macos");
    expect(resolveRemoteOsKind("macOS")).toBe("macos");
    expect(resolveRemoteOsKind("win32")).toBe("windows");
    expect(resolveRemoteOsKind("Windows_NT")).toBe("windows");
    expect(resolveRemoteOsKind("linux")).toBe("linux");
  });

  it("navigates to the Computer destination on Desktop (1440x900), renders Device Deck, enters desktop, and toggles Cinema Immersion", async () => {
    setViewport(1440, 900);
    const store = createHostStore(createFixtureClient({ latencyMs: 0 }));
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    chooseDestinationMenuItem(/^电脑/);

    // Act 1: Device Deck renders with at least one computer card and never renders a floating PiP
    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy(), { timeout: 5_000 });
    expect(container.querySelector(".comp-pip")).toBeNull();
    const enterBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(btn).toBeTruthy();
      return btn!;
    });

    // Act 2: Clicking Enter Desktop transitions cleanly into the live Computer Stage
    fireEvent.click(enterBtn);
    await waitFor(() =>
      expect(container.querySelector(".comp-dest-warm-slot[data-active='true'] .comp-tab")).toBeTruthy(),
    );
    expect(container.querySelector(".comp-l1-bar")).toBeTruthy();

    // Toggle Cinema Immersion on Desktop -> collapses shell chrome via data-computer-immersive="true"
    fireEvent.click(screen.getByRole("button", { name: /^(沉浸全屏|Immersive fullscreen)$/ }));
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeTruthy());

    // Open Co-Pilot from the same menu in every pane size.
    const toolbar = within(container.querySelector<HTMLElement>(".comp-l1-bar")!);
    expect(toolbar.queryByRole("button", { name: /随行|Co-Pilot/ })).toBeNull();
    fireEvent.click(toolbar.getByRole("button", { name: /^(控制栏|Controls)$/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /随行|Co-Pilot/ }));
    await waitFor(() => expect(container.querySelector('.comp-copilot-drawer[data-open="true"]')).toBeTruthy());

    store.stop();
  });

  it("opens direct touch on phone and tablet and auto-immerses in phone landscape", async () => {
    setViewport(390, 844);
    const store = createHostStore(createFixtureClient({ latencyMs: 0 }));
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    const tabs = [...container.querySelectorAll(".mob-bnav .mob-btab")];
    expect(tabs).toHaveLength(5);
    const computerTab = tabs.find((tab) => /^(电脑|Computer)$/i.test(tab.textContent?.trim() ?? ""));
    expect(computerTab).toBeTruthy();
    fireEvent.click(computerTab!);

    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy());
    const enterBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(btn).toBeTruthy();
      return btn!;
    });

    fireEvent.click(enterBtn);
    const directSurface = '.comp-gesture-surface[data-touch-mode="direct"]';
    await waitFor(() => expect(container.querySelector(directSurface)).toBeTruthy());
    expect(container.querySelector(".comp-portrait-deck")).toBeNull();
    fireEvent.click(container.querySelector<HTMLButtonElement>(".comp-fdock-pill")!);
    fireEvent.click(container.querySelector<HTMLButtonElement>('.comp-fdock-actions [aria-expanded="false"]')!);
    await waitFor(() => {
      const modText = Array.from(container.querySelectorAll(".comp-fdock-mods .comp-mod-key"))
        .map((el) => el.textContent?.trim())
        .join(" ");
      expect(modText).toContain("⌘");
      expect(modText).not.toContain("Win");
    });

    setViewport(844, 390);
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeTruthy());
    expect(container.querySelector(directSurface)).toBeTruthy();

    setViewport(820, 1180);
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeNull());
    expect(container.querySelector(directSurface)).toBeTruthy();

    store.stop();
  });

  it("auto-syncs Mobile detail view on Desktop->Phone resize mid-session and handles two-stage Android hardware Back", async () => {
    setViewport(1440, 900);
    const store = createHostStore(createFixtureClient({ latencyMs: 0 }));
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    // Enter a Computer session on Desktop
    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() => expect(container.querySelector(".comp-deck-actions .btn.primary")).toBeTruthy());
    fireEvent.click(container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary")!);
    await waitFor(() =>
      expect(container.querySelector('.comp-dest-warm-slot[data-active="true"] .comp-l1-bar')).toBeTruthy(),
    );

    // Enter manual Cinema Immersion
    fireEvent.click(screen.getByRole("button", { name: /^(沉浸全屏|Immersive fullscreen)$/ }));
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeTruthy());

    // Resize mid-session from Desktop -> Phone Portrait (390x844):
    // Keep the active canvas in mobile detail so the bottom navigation clears the viewer.
    setViewport(390, 844);
    await waitFor(() =>
      expect(container.querySelector('.app[data-tier="mobile"][data-mobile-view="detail"]')).toBeTruthy(),
    );
    expect(container.querySelector(".mob-bnav-wrap")?.classList.contains("is-hidden")).toBe(true);

    // 1st Android hardware Back press exits manual Cinema Immersion, keeping the active session
    const ev1 = new CustomEvent("ramulus:back-navigation", { cancelable: true });
    window.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector('.app[data-computer-immersive="true"]')).toBeNull());
    expect(container.querySelector('.comp-gesture-surface[data-touch-mode="direct"]')).toBeTruthy();

    // 2nd Android hardware Back press pops cleanly back to Device Deck and restores MobileBottomNav
    const ev2 = new CustomEvent("ramulus:back-navigation", { cancelable: true });
    window.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy());
    await waitFor(() => expect(container.querySelector('.app[data-mobile-view="hub"]')).toBeTruthy());

    store.stop();
  });

  it("re-probes non-ready Computer hosts on window focus and clears stale permissions-required state", async () => {
    setViewport(1440, 900);
    let ready = false;
    const baseClient = createFixtureClient({ latencyMs: 0 });
    const origComputer = baseClient.computer;
    const statusSpy = async () => ({
      ready,
      status: (ready ? "ready" : "permissions-required") as "ready" | "permissions-required",
      version: "2.0.0-fixture",
      message: ready ? null : "Ramulus needs macOS Accessibility and Screen Recording access.",
      connected: true,
      platform: "darwin",
      arch: "arm64",
      encoders: ["videotoolbox"],
      capabilities: { pointerShape: true, backgroundInput: true },
      permissions: { accessibility: ready, screenRecording: true },
      activeSessions: 0,
    });
    const client = {
      ...baseClient,
      computer: {
        ...origComputer,
        status: statusSpy,
      },
    };
    const store = createHostStore(client);
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() =>
      expect(container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /配置权限|Check permissions/i,
      ),
    );

    // Grant permissions externally and return focus to Ramulus -> Device Deck updates automatically.
    ready = true;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() =>
      expect(container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /继续桌面|进入桌面|Resume Desktop|Enter Desktop/i,
      ),
    );

    store.stop();
  });

  it("shows honest service-offline recovery CTA on Device Deck, skips listTargets while offline, and recovers via Start service", async () => {
    setViewport(1440, 900);
    let ready = false;
    let listTargetsCalls = 0;
    let reconnectCalls = 0;
    const baseClient = createFixtureClient({ latencyMs: 0 });
    const origComputer = baseClient.computer;
    const buildStatus = () => ({
      ready,
      status: (ready ? "ready" : "unavailable") as "ready" | "unavailable",
      version: ready ? "0.2.0" : null,
      message: ready ? null : "Ramulus Computer daemon is not connected.",
      connected: ready,
      platform: "darwin",
      arch: "arm64",
      encoders: ready ? ["videotoolbox"] : [],
      capabilities: { pointerShape: ready, backgroundInput: ready },
      activeSessions: 0,
    });
    const client = {
      ...baseClient,
      computer: {
        ...origComputer,
        status: async () => buildStatus(),
        reconnect: async () => {
          reconnectCalls += 1;
          ready = true;
          return buildStatus();
        },
        listTargets: async (opts?: Parameters<typeof origComputer.listTargets>[0]) => {
          listTargetsCalls += 1;
          return origComputer.listTargets(opts);
        },
      },
    };
    const store = createHostStore(client);
    await store.start();
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    chooseDestinationMenuItem(/^电脑/);
    const startServiceBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(".comp-deck-actions .btn.primary");
      expect(btn?.textContent).toMatch(/启动服务|Start service/i);
      return btn!;
    });
    expect(container.querySelector(".comp-deck-title-row .tag")?.textContent).toMatch(/服务未运行|Service offline/i);
    // Must not hammer /api/computer/targets while the daemon is unavailable.
    expect(listTargetsCalls).toBe(0);

    // Clicking Start service calls reconnect() and transitions straight to Enter/Resume desktop.
    fireEvent.click(startServiceBtn);
    await waitFor(() => expect(reconnectCalls).toBe(1));
    await waitFor(() =>
      expect(container.querySelector(".comp-deck-actions .btn.primary")?.textContent).toMatch(
        /继续桌面|进入桌面|Resume Desktop|Enter Desktop/i,
      ),
    );
    expect(listTargetsCalls).toBeGreaterThanOrEqual(1);

    store.stop();
  });

  it("populates Device Deck capabilities on initial mount under React StrictMode without needing manual refresh", async () => {
    setViewport(1440, 900);
    let statusCalls = 0;
    const baseClient = createFixtureClient({ latencyMs: 0 });
    const origComputer = baseClient.computer;
    const client = {
      ...baseClient,
      computer: {
        ...origComputer,
        status: async (signal?: AbortSignal, opts?: { fresh?: boolean }) => {
          statusCalls += 1;
          if (signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          return origComputer.status(signal, opts);
        },
      },
    };
    const store = createHostStore(client);
    await store.start();
    const { container } = render(
      <StrictMode>
        <Workbench store={store} platform={webPlatform()} storageKey={null} />
      </StrictMode>,
    );

    chooseDestinationMenuItem(/^电脑/);
    await waitFor(() => expect(container.querySelector(".comp-deck-page")).toBeTruthy(), { timeout: 5_000 });
    await waitFor(() => {
      const meta = container.querySelector(".comp-deck-meta")?.textContent ?? "";
      expect(meta).toContain("VideoToolbox");
    });
    expect(statusCalls).toBe(1);

    store.stop();
  });
});
