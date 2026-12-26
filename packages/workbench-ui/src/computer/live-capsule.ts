import { useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import type { ComputerLiveCapsuleStatePatch, WorkbenchComputerLiveAdapter } from "../platform.ts";
import { useShell } from "../shell/context.ts";

// One native capsule per Desktop renderer, even with split panes or two
// views of the same session. Retain only this view in the shell's MRUs.
type Owner = {
  token: symbol;
  sessionId: string;
  scope: string;
  publish(state: ComputerLiveCapsuleStatePatch): void;
  release(hide: boolean): void;
};

export const useLiveCapsule = create<{ owner: Owner | null }>(() => ({ owner: null }));

function presentation(bridge: WorkbenchComputerLiveAdapter, token: symbol, sessionId: string, scope: string): Owner {
  let retired = false;
  let shown = false;
  let sending = false;
  let latest: ComputerLiveCapsuleStatePatch | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  // Serialize IPC, keeping just the newest projection while a show or
  // update is outstanding. A rejected show is never treated as a window.
  async function flush() {
    if (retired || sending || retry || !latest) return;
    const patch = latest;
    latest = undefined;
    sending = true;
    try {
      if (shown) await bridge.updateCapsuleState(patch);
      else await bridge.showCapsule(patch);
      shown = true;
      failures = 0;
    } catch {
      shown = false;
      if (!retired && failures < 3) {
        latest ??= patch;
        retry = setTimeout(
          () => {
            retry = undefined;
            void flush();
          },
          250 * 2 ** failures++,
        );
      }
    } finally {
      sending = false;
      if (latest && !retry) void flush();
    }
  }

  return {
    token,
    sessionId,
    scope,
    publish(patch) {
      latest = patch;
      void flush();
    },
    release(hide) {
      retired = true;
      clearTimeout(retry);
      if (hide) void bridge.hideCapsule(sessionId).catch(() => {});
    },
  };
}

export function useLiveCapsuleOwner(sessionId: string, visible: boolean, sharing: boolean, retain: boolean) {
  const api = useShell();
  const bridge = api.platform.computerLive;
  const scope = api.scope();
  const token = useRef(Symbol("Live viewer")).current;
  const owner = useLiveCapsule((s) => s.owner);
  const available = !owner;
  // Only a newly visible sharing view can supersede the current owner.
  // Streaming changes and updates in other panes cannot claim the window.
  useLayoutEffect(() => {
    if (!visible || !bridge || !sharing || !retain) return;
    const current = useLiveCapsule.getState().owner;
    if (current?.token === token && current.sessionId === sessionId) return;
    if (available && current) return;
    current?.release(false);
    useLiveCapsule.setState({ owner: presentation(bridge, token, sessionId, scope) });
  }, [scope, bridge, sessionId, token, visible, sharing, retain, available]);

  useLayoutEffect(() => {
    if (!bridge || !retain) return;
    return () => {
      const current = useLiveCapsule.getState().owner;
      if (current?.token !== token || current.sessionId !== sessionId) return;
      current.release(true);
      useLiveCapsule.setState({ owner: null });
    };
  }, [bridge, retain, sessionId, token]);

  return retain && owner?.token === token && owner.sessionId === sessionId ? owner : null;
}
