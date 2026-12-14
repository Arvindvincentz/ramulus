// Dispatches structured `CompanionMessageRef` deep-links inside the Workbench via the unified `ramulus://` router.
import type { HostStore } from "@ramulus/client";
import type { CompanionMessageRef } from "@ramulus/core";
import { findDeepLinkAgent, openCompanionRefUnified } from "../model/ramulus-navigation.ts";
import type { ShellApi } from "../shell/api.ts";

export { findDeepLinkAgent };

/** Dispatches a structured v2.0 `CompanionMessageRef` deep-link inside the Workbench. */
export function openCompanionMessageRef(api: ShellApi, ref: CompanionMessageRef, store: HostStore = api.host): void {
  openCompanionRefUnified(api, ref, store);
}
