// @vitest-environment happy-dom
import { encodeHostInvitation, encodeHostInvitationWebLink, parseHostInviteInput } from "@ramulus/client";
import type { HostBindingsDocument, HostInvitation } from "@ramulus/core";
import { preloadSavedConversation } from "@ramulus/workbench-ui";
import { describe, expect, it, vi } from "vitest";
import {
  createWebBindingsStorage,
  detectBrowserNetworkType,
  resumePairedApp,
  watchLocalPairing,
} from "./remote-shell.ts";
import { detectWebRemoteMode } from "./web-launch.ts";

function sampleInvitation(): HostInvitation {
  return {
    id: "inv-web-1",
    code: "A".repeat(43),
    hostId: "host-mac-1",
    dataEpoch: "epoch-1",
    publicKey: "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    routes: [
      {
        kind: "relay",
        origin: "wss://relay.example.com",
        hostPublicKey: "K".repeat(43),
        accessToken: "T".repeat(43),
      },
    ],
    expiresAt: Date.now() + 600_000,
  };
}

describe("Web/H5 zero-install Remote Relay shell", () => {
  it("distinguishes a connectivity change from a new bandwidth estimate", () => {
    const connection = { effectiveType: "3g", type: "" };
    vi.stubGlobal("navigator", { onLine: true, connection });
    try {
      expect(detectBrowserNetworkType()).toBe("unknown");
      connection.effectiveType = "4g";
      expect(detectBrowserNetworkType()).toBe("unknown");
      connection.type = "cellular";
      expect(detectBrowserNetworkType()).toBe("cellular");
      connection.type = "wifi";
      expect(detectBrowserNetworkType()).toBe("wifi");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function sampleBinding(source: HostInvitation) {
    return {
      ...source,
      name: "This computer",
      routes: [{ kind: "lan" as const, origin: "http://127.0.0.1:15417" }],
      mode: "auto" as const,
      token: "T".repeat(43),
      grant: {
        id: "grant-1",
        devicePublicKey: "D".repeat(43),
        name: "Test browser",
        expiresAt: source.expiresAt,
        scope: "all_workspaces" as const,
        capabilities: ["read" as const],
        paths: ["lan" as const],
        workspaceIds: [],
        revokedAt: null,
      },
    };
  }

  it("opens the installed app at a paired workspace without suppressing browser or recovery flows", () => {
    const binding = sampleBinding(sampleInvitation());
    const doc: HostBindingsDocument = { hosts: [{ binding, enabled: true }], pending: null };
    expect(resumePairedApp(doc, "installed")).toBe(true);
    expect(resumePairedApp(doc, "ready")).toBe(false);
    expect(resumePairedApp(doc, "manual")).toBe(false);
    expect(resumePairedApp(doc, undefined)).toBe(false);
    expect(resumePairedApp({ ...doc, hosts: [] }, "installed")).toBe(false);
    expect(resumePairedApp({ ...doc, hosts: [{ binding, enabled: false }] }, "installed")).toBe(false);
    expect(
      resumePairedApp(
        { ...doc, pendingRotation: { hostId: binding.hostId, grantId: binding.grant.id, token: "U".repeat(43) } },
        "installed",
      ),
    ).toBe(false);
    for (const change of [{ expiresAt: Date.now() - 1 }, { revokedAt: Date.now() }]) {
      const invalid = { ...binding, grant: { ...binding.grant, ...change } };
      expect(resumePairedApp({ ...doc, hosts: [{ binding: invalid, enabled: true }] }, "installed")).toBe(false);
    }
  });

  it("resumes only once for a committed, active local grant and stops watching on cleanup", () => {
    const source = sampleInvitation();
    const binding = sampleBinding(source);
    const row = { binding, enabled: true };
    const storage = createWebBindingsStorage("ramulus.test.handoff");
    const resume = vi.fn();
    const stop = watchLocalPairing(storage, resume);
    const signal = (hosts: HostBindingsDocument["hosts"], key = "ramulus.web.remoteBindings.v1") => {
      storage.save({ hosts, pending: null });
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    try {
      signal([]);
      signal([row], "other-key");
      signal([{ ...row, enabled: false }]);
      signal([{ ...row, binding: { ...binding, routes: source.routes } }]);
      storage.save({
        hosts: [row],
        pending: {
          invitation: source,
          name: binding.name,
          input: {
            id: source.id,
            code: source.code,
            name: binding.name,
            devicePublicKey: binding.grant.devicePublicKey,
            deviceToken: binding.token,
            proof: "P".repeat(43),
          },
        },
      });
      window.dispatchEvent(new Event("pageshow"));
      storage.save({
        hosts: [row],
        pending: null,
        pendingRotation: { hostId: source.hostId, grantId: binding.grant.id, token: "U".repeat(43) },
      });
      window.dispatchEvent(new Event("pageshow"));
      signal([{ ...row, binding: { ...binding, grant: { ...binding.grant, revokedAt: Date.now() } } }]);
      expect(resume).not.toHaveBeenCalled();
      signal([{ ...row, binding: { ...binding, grant: { ...binding.grant, expiresAt: Date.now() - 1 } } }]);
      signal([row, { ...row, binding: { ...binding, hostId: "other" } }]);
      expect(resume).not.toHaveBeenCalled();
      signal([row]);
      signal([row]);
      expect(resume).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledWith(storage.load());
      watchLocalPairing(storage, resume)();
      signal([row]);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      stop();
      storage.clear();
    }
  });

  it("stops observing after the invitation window and tolerates unreadable browser storage", () => {
    vi.useFakeTimers();
    const load = vi.fn(() => {
      throw new Error("storage unavailable");
    });
    const resume = vi.fn();
    const stop = watchLocalPairing({ load, save: vi.fn(), clear: vi.fn() }, resume);
    try {
      window.dispatchEvent(new Event("pageshow"));
      expect(load).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(10 * 60_000);
      window.dispatchEvent(new Event("pageshow"));
      expect(load).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("encodes and detects universal /invite#<payload> URLs without leaking payloads to server paths", () => {
    const inv = sampleInvitation();
    const webUrl = encodeHostInvitationWebLink(inv, "https://relay.example.com");
    expect(webUrl).toMatch(/^https:\/\/relay\.example\.com\/invite#[A-Za-z0-9_-]+$/);

    // Universal URL parses identically in client SDK (used by both Mobile App and Web Remote shell)
    const parsed = parseHostInviteInput(webUrl);
    expect(parsed.kind).toBe("invitation");
    if (parsed.kind === "invitation") {
      expect(parsed.invitation.hostId).toBe("host-mac-1");
      expect(parsed.invitation.routes[0]?.kind).toBe("relay");
    }

    const url = new URL(webUrl);
    const detected = detectWebRemoteMode(
      { href: url.href, pathname: url.pathname, search: url.search, hash: url.hash },
      { querySelector: () => null },
      undefined,
    );
    expect(detected.remote).toBe(true);
    expect(detected.initialInvite).toBe(encodeHostInvitation(inv));
  });

  it("stays in same-origin mode for normal Host root and /pair#<code> URLs, and activates remote mode on Relay meta tag", () => {
    const localNormal = detectWebRemoteMode(
      { href: "http://192.168.1.42:4317/", pathname: "/", search: "", hash: "" },
      { querySelector: () => null },
      undefined,
    );
    expect(localNormal).toEqual({ remote: false, initialInvite: null });

    const localPair = detectWebRemoteMode(
      {
        href: "http://192.168.1.42:4317/pair#AbCdEf1234567890",
        pathname: "/pair",
        search: "",
        hash: "#AbCdEf1234567890",
      },
      { querySelector: () => null },
      undefined,
    );
    expect(localPair).toEqual({ remote: false, initialInvite: null });

    const relayHosted = detectWebRemoteMode(
      { href: "https://relay.example.com/", pathname: "/", search: "", hash: "" },
      {
        querySelector: (selector: string) =>
          selector.includes("ramulus-web-mode") ? ({ getAttribute: () => "remote" } as unknown as Element) : null,
      },
      undefined,
    );
    expect(relayHosted).toEqual({ remote: true, initialInvite: null });
  });

  it("persists and clears remote Host bindings in localStorage safely", () => {
    const key = `ramulus.test.web.bindings.${Date.now()}`;
    const storage = createWebBindingsStorage(key);
    expect(storage.load()).toEqual({ hosts: [], pending: null });

    storage.save({
      hosts: [],
      pending: null,
    });
    expect(storage.load()).toEqual({ hosts: [], pending: null });
    storage.clear();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("reads the active saved agent tab ID from Workbench UI state for parallel cold-boot prefetch", () => {
    const key = `ramulus.test.ui.${Date.now()}`;
    const loadConversation = vi.fn(async () => {});
    const loadCompanionMessages = vi.fn(async () => {});
    const preload = () => preloadSavedConversation({ loadConversation, loadCompanionMessages }, key);
    preload();
    expect(loadConversation).not.toHaveBeenCalled();
    // The active workspace can be behind another workspace and a legacy group.
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          dest: "workbench",
          ws: "ws-1",
          groups: {
            workbench: { focus: "p1", root: { kind: "pane", id: "p1", tabs: ["agent:old"], act: 0 } },
            "workbench@ws-2": { focus: "p1", root: { kind: "pane", id: "p1", tabs: ["agent:other"], act: 0 } },
            "workbench@ws-1": {
              focus: "p2",
              root: {
                kind: "split",
                id: "s1",
                dir: "row",
                ratio: 0.5,
                a: { kind: "pane", id: "p1", tabs: ["file:ws-1:README.md"], act: 0 },
                b: { kind: "pane", id: "p2", tabs: ["file:ws-1:a.ts", "agent:a-real-persisted"], act: 1 },
              },
            },
          },
        },
        version: 1,
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-real-persisted", { silent: true });

    localStorage.setItem(
      key,
      JSON.stringify({
        active: "agent:a-prefetched-1",
        tabs: ["agent:a-prefetched-1", "file:ws-1:README.md"],
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-prefetched-1", { silent: true });

    localStorage.setItem(
      key,
      JSON.stringify({
        groups: {
          activePaneId: "p-2",
          panes: {
            "p-1": { active: "file:ws-1:a.ts" },
            "p-2": { active: "agent:a-from-pane-2" },
          },
        },
      }),
    );
    preload();
    expect(loadConversation).toHaveBeenLastCalledWith("a-from-pane-2", { silent: true });

    // Companion destination active tab unwrapping (`dest: "companion"` + `companion@<id>` scoped group)
    localStorage.setItem(
      key,
      JSON.stringify({
        state: {
          dest: "companion",
          groups: {
            "companion@companion-01": {
              focus: "p-companion",
              root: { kind: "pane", id: "p-companion", tabs: ["companion:companion-01:talk"], act: 0 },
            },
          },
        },
        version: 1,
      }),
    );
    preload();
    expect(loadCompanionMessages).toHaveBeenCalledWith("companion-01", { silent: true });
    localStorage.removeItem(key);
  });

  it("preloads one selected Companion chat and ignores unrelated, empty or malformed saved tabs", () => {
    const key = "ramulus.test.saved-target";
    const store = { loadConversation: vi.fn(async () => {}), loadCompanionMessages: vi.fn(async () => {}) };
    const pane = (tab: string) => ({ focus: "p", root: { kind: "pane", id: "p", tabs: [tab], act: 0 } });
    const groups = {
      "companion@one": pane("companion-talk:one"),
      "companion@two": pane("companion-talk:two"),
      "workbench@w": pane("file:w:notes"),
      workbench: pane("agent:old"),
    };
    const load = (state: object) => {
      localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
      preloadSavedConversation(store, key);
    };
    load({ dest: "companion", groups, selectedCompanionRef: { companionId: "two" } });
    load({ dest: "companion", groups });
    load({ dest: "workbench", ws: "w", groups, active: "agent:unrelated" });
    load({ dest: "workbench", ws: "other", groups });
    load({ dest: "plans", groups });
    load({ groups: { "workbench@-": { focus: "p", root: { kind: "split" } } } });
    localStorage.setItem(key, "{");
    preloadSavedConversation(store, key);
    localStorage.removeItem(key);
    expect(store.loadCompanionMessages).toHaveBeenCalledExactlyOnceWith("two", { silent: true });
    expect(store.loadConversation).not.toHaveBeenCalled();
  });

  it("uses Stale-While-Revalidate navigation in sw.js, injects HTML early preloader, and omits bulky i18n/Onboarding chunks from SW install precache", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const sw = readFileSync(resolve(import.meta.dirname, "../public/sw.js"), "utf8");
    const viteCfg = readFileSync(resolve(import.meta.dirname, "../vite.config.ts"), "utf8");

    expect(sw).toContain('if (request.mode === "navigate")');
    expect(sw).toContain("if (cached)");
    expect(sw).toContain("event.waitUntil(revalidate)");
    expect(sw).toContain("self.registration.update()");
    expect(viteCfg).not.toContain('chunk.name.startsWith("i18n-")');
    expect(viteCfg).not.toContain('endsWith("/onboarding/Onboarding.tsx")');
    expect(viteCfg).toMatch(/setHeader\("authorization",\s*`Ramulus-Host \$\{token\}`\)/);
  });
});
