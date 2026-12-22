import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Locale } from "@ramulus/i18n/locales";
import { type BrowserWindow, dialog, type Session, webContents } from "electron";
import { WEBAUTHN_COPY } from "./i18n.ts";

const run = promisify(execFile);

// Electron's platformPasskeys switch alone makes availability probes return true even
// when macOS would reject every request. Only advertise services in the app signature.
export function webAuthnOptions(
  entitlements: Record<string, unknown>,
  appId: string,
): Electron.ConfigureWebAuthnOptions {
  const id = entitlements["com.apple.application-identifier"];
  if (typeof id !== "string" || !/^[A-Z0-9]+\./.test(id) || id.slice(id.indexOf(".") + 1) !== appId) return {};
  const domains = entitlements["com.apple.developer.associated-domains"];
  const groups = entitlements["keychain-access-groups"];
  const options: Electron.ConfigureWebAuthnOptions = {};
  if (
    entitlements["com.apple.developer.web-browser.public-key-credential"] === true ||
    (Array.isArray(domains) && domains.some((d) => typeof d === "string" && /^webcredentials:.+/.test(d)))
  ) {
    options.platformPasskeys = true;
  }
  const keychainAccessGroup = `${id}.webauthn`;
  if (Array.isArray(groups) && groups.includes(keychainAccessGroup)) {
    options.touchID = { keychainAccessGroup };
  }
  return options;
}

export async function configureBrowserWebAuthn(app: Electron.App, appId: string) {
  if (
    process.platform !== "darwin" ||
    !app.isPackaged ||
    !process.resourcesPath ||
    !existsSync(join(process.resourcesPath, "..", "embedded.provisionprofile"))
  )
    return;
  try {
    const { stdout } = await run("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", process.execPath], {
      timeout: 2000,
    });
    const convert = run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { timeout: 2000 });
    convert.child.stdin?.on("error", () => {}).end(stdout);
    const options = webAuthnOptions(JSON.parse((await convert).stdout), appId);
    if (options.platformPasskeys || options.touchID) app.configureWebAuthn(options);
  } catch {
    // Do not log entitlements, account details or raw system errors.
    console.warn("[browser] Platform WebAuthn unavailable for this build.");
  }
}

function accountLabel(account: Electron.WebAuthnAccount, index: number): string {
  const label = [...new Set([account.displayName, account.name].filter(Boolean))].join(" · ");
  // Labels are supplied by the relying party, never use them as identifiers.
  return `${index + 1}. ${label
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim()
    .slice(0, 90)}`;
}

export function attachWebAuthnPicker(
  session: Session,
  ownerOf: (guest: Electron.WebContents) => BrowserWindow | undefined,
  locale: () => Locale,
) {
  const pending = new WeakSet<BrowserWindow>();
  async function choose(
    details: { frame: Electron.WebFrameMain | null; relyingPartyId: string },
    choices: { label: string; value: string }[],
    done: (value?: string) => void,
  ) {
    let selected: string | undefined;
    let owner: BrowserWindow | undefined;
    try {
      const { frame, relyingPartyId } = details;
      if (!frame || frame.detached || !choices.length || !relyingPartyId) return;
      const guest = webContents.fromFrame(frame);
      const win = guest && ownerOf(guest);
      if (!guest || !win || pending.has(win)) return;
      const active = () =>
        !win.isDestroyed() &&
        !guest.isDestroyed() &&
        !frame.detached &&
        ownerOf(guest) === win &&
        win.isFocused() &&
        guest.isFocused() &&
        frame.top === guest.mainFrame &&
        frame.origin === guest.mainFrame.origin;
      if (!active()) return;
      const copy = WEBAUTHN_COPY[locale()];
      owner = win;
      pending.add(win);
      // A same-origin navigation can reuse the WebFrameMain. Dismiss the old
      // document's sheet even if the frame and its origin still compare equal.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const navigating = (event: Electron.WebContentsDidStartNavigationEventParams) => {
        if (!event.isSameDocument && (event.isMainFrame || event.frame === frame)) cancel();
      };
      guest.on("did-start-navigation", navigating);
      guest.once("destroyed", cancel);
      try {
        const { response } = await dialog.showMessageBox(win, {
          message: copy.choose,
          detail: relyingPartyId,
          buttons: [copy.cancel, ...choices.map((c) => c.label)],
          cancelId: 0,
          defaultId: 0,
          noLink: true,
          signal: controller.signal,
        });
        if (!controller.signal.aborted && active()) selected = choices[response - 1]?.value;
      } finally {
        guest.off("did-start-navigation", navigating);
        guest.off("destroyed", cancel);
      }
    } catch {
      // Closing a guest, switching tabs or invalidating the frame cancels the choice.
    } finally {
      if (owner) pending.delete(owner);
      done(selected);
    }
  }

  session.on("select-webauthn-account", (_, details, done) => {
    void choose(
      details,
      details.accounts.map((account, i) => ({
        label: accountLabel(account, i),
        value: account.credentialId,
      })),
      done,
    );
  });
  if (process.platform === "darwin") {
    session.on("select-webauthn-authenticator", (event, done) => {
      const copy = WEBAUTHN_COPY[locale()];
      void choose(
        event,
        event.authenticators.flatMap((value) =>
          value === "touchID" || value === "platformPasskeys" ? [{ value, label: copy[value] }] : [],
        ),
        done,
      );
    });
  }
}

// A website may consume NotAllowedError without displaying anything. Observe only
// trusted button activations in an isolated world. Never wrap credentials.get/create,
// inspect form values, prevent the site's action or return any page text.
export function watchPasskeyClick(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!window.isSecureContext) return resolve(false);
    const finish = (clicked: boolean) => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("pagehide", onHide);
      resolve(clicked);
    };
    const onHide = () => finish(false);
    const onClick = (event: MouseEvent) => {
      if (!event.isTrusted || document.visibilityState !== "visible") return;
      const control = event
        .composedPath()
        .find(
          (node): node is Element =>
            node instanceof Element &&
            node.matches('button, a, [role="button"], input[type="button"], input[type="submit"]'),
        );
      if (!control) return;
      const label = control.getAttribute("aria-label") || control.getAttribute("title") || control.textContent || "";
      if (
        /\bpass[ -]?keys?\b|通行[密金][钥鑰]|パスキー|패스키|llave de acceso|clave de acceso|clé d[’']accès|chave de acesso|ключ доступа/iu.test(
          label.slice(0, 200),
        )
      )
        finish(true);
    };
    document.addEventListener("click", onClick, { capture: true, passive: true });
    window.addEventListener("pagehide", onHide, { once: true });
  });
}
