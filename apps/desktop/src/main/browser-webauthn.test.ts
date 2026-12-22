import { EventEmitter } from "node:events";
import { createContext, runInContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { attachWebAuthnPicker, watchPasskeyClick, webAuthnOptions } from "./browser-webauthn.ts";
import { desktopRuntimeIdentity } from "./distribution.ts";

const mocks = vi.hoisted(() => ({ fromFrame: vi.fn(), showMessageBox: vi.fn() }));
vi.mock("electron", () => ({
  webContents: { fromFrame: mocks.fromFrame },
  dialog: { showMessageBox: mocks.showMessageBox },
}));

describe("macOS WebAuthn signing", () => {
  const stable = desktopRuntimeIdentity("stable").appId;
  const nightly = desktopRuntimeIdentity("nightly").appId;
  const id = "A123456789.dev.ramulus.desktop";
  const app = { "com.apple.application-identifier": id };
  it("does not claim a platform authenticator for missing, foreign or unrelated entitlements", () => {
    expect(webAuthnOptions({}, stable)).toEqual({});
    expect(
      webAuthnOptions(
        {
          ...app,
          "com.apple.developer.associated-domains": ["applinks:example.test"],
          "keychain-access-groups": ["other"],
        },
        stable,
      ),
    ).toEqual({});
    expect(
      webAuthnOptions(
        {
          "com.apple.application-identifier": "A123456789.example",
          "com.apple.developer.web-browser.public-key-credential": true,
        },
        stable,
      ),
    ).toEqual({});
  });
  it("matches the signed app and Touch ID group to the running distribution", () => {
    const nightlyId = `${id}.nightly`;
    const entitlements = {
      "com.apple.application-identifier": nightlyId,
      "com.apple.developer.web-browser.public-key-credential": true,
      "keychain-access-groups": [`${id}.webauthn`],
    };
    expect(webAuthnOptions(entitlements, nightly)).toEqual({ platformPasskeys: true });
    expect(webAuthnOptions(entitlements, stable)).toEqual({});
    expect(webAuthnOptions({ ...entitlements, ...app }, nightly)).toEqual({});
    expect(webAuthnOptions({ ...entitlements, "keychain-access-groups": [`${nightlyId}.webauthn`] }, nightly)).toEqual({
      platformPasskeys: true,
      touchID: { keychainAccessGroup: `${nightlyId}.webauthn` },
    });
  });
  it("enables only the provisioned platform and device-bound mechanisms", () => {
    expect(
      webAuthnOptions({ ...app, "com.apple.developer.associated-domains": ["webcredentials:example.test"] }, stable),
    ).toEqual({ platformPasskeys: true });
    expect(
      webAuthnOptions(
        {
          ...app,
          "com.apple.developer.web-browser.public-key-credential": true,
          "keychain-access-groups": [`${id}.webauthn`],
        },
        stable,
      ),
    ).toEqual({ platformPasskeys: true, touchID: { keychainAccessGroup: `${id}.webauthn` } });
  });
});

describe("WebAuthn account choice", () => {
  beforeEach(() => vi.resetAllMocks());
  function harness() {
    const frame = { origin: "https://example.test", detached: false };
    const guest = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isFocused: (): boolean => true,
      isDestroyed: () => false,
    });
    Object.assign(frame, { top: frame });
    const win = { isFocused: (): boolean => true, isDestroyed: () => false };
    mocks.fromFrame.mockReturnValue(guest);
    const on = vi.fn();
    attachWebAuthnPicker(
      { on } as never,
      (g) => (Object.is(g, guest) ? (win as never) : undefined),
      () => "en",
    );
    const details = {
      frame,
      relyingPartyId: "example.test",
      accounts: [
        { name: "a\nname", credentialId: "private-id" },
        { name: "other", credentialId: "other-id" },
      ],
    };
    const select = on.mock.calls.find(([name]) => name === "select-webauthn-account")![1];
    const authenticator = on.mock.calls.find(([name]) => name === "select-webauthn-authenticator")?.[1];
    return { guest, details, select, authenticator };
  }
  it.runIf(process.platform === "darwin")("maps native choices only to offered authenticators", async () => {
    const { details, authenticator } = harness();
    const done = vi.fn();
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    authenticator({ ...details, authenticators: ["unknown", "platformPasskeys", "touchID"] }, done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith("platformPasskeys"));
    expect(mocks.showMessageBox.mock.calls[0]?.[1].buttons).toEqual([
      "Cancel",
      "System passkeys",
      "Touch ID on this Mac",
    ]);
  });
  it("keeps credential IDs out of the dialog and requires an explicit account choice", async () => {
    const { details, select } = harness();
    const done = vi.fn();
    mocks.showMessageBox.mockResolvedValue({ response: 2 });
    select({}, details, done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith("other-id"));
    expect(mocks.showMessageBox.mock.calls[0]?.[1]).toMatchObject({
      cancelId: 0,
      defaultId: 0,
      detail: "example.test",
      buttons: ["Cancel", "1. a name", "2. other"],
    });
  });
  it("cancels missing, unowned or detached frames and overlapping prompts exactly once", async () => {
    const { details, select } = harness();
    const done = vi.fn();
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    select({}, details, done);
    select({}, details, done);
    select({}, { ...details, frame: null }, done);
    mocks.fromFrame.mockReturnValueOnce({});
    select({}, details, done);
    details.frame.detached = true;
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(4));
    expect(done.mock.calls.every(([value]) => value === undefined)).toBe(true);
    expect(mocks.showMessageBox).toHaveBeenCalledOnce();
  });
  it("dismisses a stale sheet even when a navigation reuses the same frame", async () => {
    const { guest, details, select } = harness();
    const done = vi.fn();
    mocks.showMessageBox.mockResolvedValue({ response: 1 });
    select({}, details, done);
    const signal = mocks.showMessageBox.mock.calls[0]?.[1].signal;
    guest.emit("did-start-navigation", { frame: {}, isMainFrame: false });
    guest.emit("did-start-navigation", { frame: details.frame, isSameDocument: true });
    expect(signal.aborted).toBe(false);
    guest.emit("did-start-navigation", { frame: details.frame, isMainFrame: true });
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(undefined));
    expect(guest.eventNames()).toEqual([]);
  });
  it("cancels on OS dismissal, dialog failure or background requests", async () => {
    const { guest, details, select } = harness();
    for (const response of [0, -1, 100, null]) {
      const done = vi.fn();
      if (response === null) mocks.showMessageBox.mockRejectedValueOnce(new Error("closed"));
      else mocks.showMessageBox.mockResolvedValueOnce({ response });
      select({}, details, done);
      await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(undefined));
    }
    guest.isFocused = () => false;
    const done = vi.fn();
    select({}, details, done);
    expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(mocks.showMessageBox).toHaveBeenCalledTimes(4);
  });
});

it("only signals a visible trusted passkey click and never sends the button label", async () => {
  class Element {
    textContent = "Sign in";
    matches() {
      return true;
    }
    getAttribute() {
      return null;
    }
  }
  const button = new Element();
  const document = { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const window = { isSecureContext: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const result = runInContext(`(${watchPasskeyClick.toString()})()`, createContext({ document, window, Element }));
  const click = document.addEventListener.mock.calls[0]?.[1];
  const event = { isTrusted: true, composedPath: () => [button] };
  click(event);
  button.textContent = "Resume with passkey";
  click({ ...event, isTrusted: false });
  expect(document.removeEventListener).not.toHaveBeenCalled();
  click(event);
  expect(await result).toBe(true);
  expect(document.removeEventListener).toHaveBeenCalledOnce();
});
