import { parseHostInviteInput } from "@ramulus/client";
import { type HostInvitation, RAMULUS_URLS } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { createWebAppInstallation } from "./install.ts";

function browser({ secure = true, standalone = false } = {}): Window {
  const displayMode = Object.assign(new EventTarget(), { matches: standalone });
  return Object.assign(new EventTarget(), {
    isSecureContext: secure,
    navigator: {},
    matchMedia: () => displayMode,
  }) as unknown as Window;
}

describe("Workbench web app installation", () => {
  it("only offers a local handoff at the top-level loopback origin and never grants administration", async () => {
    const win = browser();
    const origin = "http://127.0.0.1:17411";
    const assign = vi.fn();
    const local = { kind: "lan", origin } as const;
    const other = { kind: "tailscale", origin: "https://other.ts.net" } as const;
    const invitation: HostInvitation = {
      id: "inv-1",
      hostId: "local",
      dataEpoch: "epoch-1",
      publicKey: "K".repeat(43),
      code: "A".repeat(43),
      shortCode: "0123-ABCD",
      expiresAt: Date.now() + 60_000,
      routes: [local, other],
    };
    const invite = vi.fn(async () => invitation);
    Object.assign(win, { top: win, location: { hostname: "example.org", origin, assign } });
    expect(createWebAppInstallation(win, { invite }).connectToWebApp).toBeUndefined();
    Object.assign(win.location, { hostname: "127.0.0.1" });
    Object.assign(win, { top: {} });
    expect(createWebAppInstallation(win, { invite }).connectToWebApp).toBeUndefined();
    Object.assign(win, { top: win });
    expect(createWebAppInstallation(win).connectToWebApp).toBeUndefined();
    const app = createWebAppInstallation(win, { invite });
    expect(invite).not.toHaveBeenCalled();
    await app.connectToWebApp?.();
    expect(invite).toHaveBeenCalledWith({
      scope: "all_workspaces",
      capabilities: ["read", "operate"],
      lanOrigin: origin,
      relay: false,
    });
    const url = new URL(assign.mock.calls[0]?.[0]);
    expect(url.origin + url.pathname + url.search).toBe(RAMULUS_URLS.webInvite);
    await createWebAppInstallation(win, { invite }, "nightly").connectToWebApp?.();
    const preview = new URL(assign.mock.calls[1]?.[0]);
    expect(preview.origin + preview.pathname + preview.search).toBe(RAMULUS_URLS.webInviteNightly);
    expect(parseHostInviteInput(preview.href)).toEqual(parseHostInviteInput(url.href));
    const parsed = parseHostInviteInput(url.href);
    expect(parsed.kind).toBe("invitation");
    if (parsed.kind !== "invitation") throw new Error("missing invitation");
    expect(parsed.invitation.routes).toEqual([local]);
    expect(parsed.invitation.shortCode).toBeUndefined();
    for (const change of [{ routes: [other] }, { expiresAt: Date.now() - 1 }]) {
      invite.mockResolvedValueOnce({ ...invitation, ...change });
      await expect(app.connectToWebApp?.()).rejects.toThrow("invalid_invite");
    }
    expect(assign).toHaveBeenCalledTimes(2);
  });

  it("offers one browser prompt after the event and exposes manual installation after dismissal", async () => {
    const win = browser();
    const app = createWebAppInstallation(win);
    const observed: string[] = [];
    const stop = app.subscribe(() => observed.push(app.getState()));
    const prompt = vi.fn().mockResolvedValue({ outcome: "dismissed" });
    expect(app.getState()).toBe("manual");
    win.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt }));
    await app.prompt();
    await app.prompt();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(observed).toEqual(["ready", "prompting", "manual"]);
    win.dispatchEvent(new Event("appinstalled"));
    expect(app.getState()).toBe("installed");
    stop();
  });

  it("consumes a rejected prompt and restores the manual install path", async () => {
    const win = browser();
    const app = createWebAppInstallation(win);
    const prompt = vi.fn().mockRejectedValue(new Error("not allowed"));
    win.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt }));
    await expect(app.prompt()).rejects.toThrow("not allowed");
    expect(app.getState()).toBe("manual");
    await app.prompt();
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("keeps the prompt unavailable on HTTP and in an installed window", async () => {
    const prompt = vi.fn();
    for (const [win, state] of [
      [browser({ secure: false }), "insecure"],
      [browser({ standalone: true }), "installed"],
    ] as const) {
      const app = createWebAppInstallation(win);
      win.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt }));
      expect(app.getState()).toBe(state);
      await app.prompt();
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it("keeps an installed window recognized when fullscreen changes its display mode", () => {
    const win = browser({ standalone: true });
    const app = createWebAppInstallation(win);
    const displayMode = win.matchMedia("(display-mode: standalone)");
    Object.assign(displayMode, { matches: false });
    displayMode.dispatchEvent(new Event("change"));
    expect(app.getState()).toBe("installed");
  });
});
