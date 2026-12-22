// Preload core test locale catalogs (zh-CN + en) and lazy UI primitives in Vitest so synchronous
// component tests never wait on dynamic imports without forcing every worker to parse all 10 catalogs.
// Additional locales (zh-TW, ja, ko, es, fr, de, pt-BR, ru) still load on demand via `loadCatalog()`.
import { loadCatalog } from "@ramulus/i18n/runtime";
import { preloadCompanionDestination } from "./destinations/companion.tsx";
import { preloadMobileShell } from "./shell/lazy-mobile-shell.tsx";
import { LazyRemoteStartSurface } from "./shell/Stage.tsx";
import { preloadEmptyArt } from "./ui/EmptyState.tsx";
import { preloadQuestionDock } from "./workbench/Composer.tsx";
import { preloadComposerEditor } from "./workbench/LazyComposerEditor.tsx";
import { Conversation, NewAgentDraft, WorkbenchRight } from "./workbench/lazy-surfaces.ts";
import { preloadImageLightboxModal } from "./workbench/rich/ImageLightbox.tsx";
import { preloadOrchestrationCards } from "./workbench/Thread.tsx";

await Promise.all([
  loadCatalog("zh-CN"),
  loadCatalog("en"),
  preloadMobileShell(),
  LazyRemoteStartSurface.preload(),
  preloadCompanionDestination(),
  preloadComposerEditor(),
  preloadEmptyArt(),
  preloadOrchestrationCards(),
  preloadImageLightboxModal(),
  preloadQuestionDock(),
  NewAgentDraft.preload(),
  Conversation.preload(),
  WorkbenchRight.preload(),
]);

// Keep happy-dom's system locale deterministic ("zh-CN") unless a test overrides it.
if (typeof navigator !== "undefined") {
  try {
    Object.defineProperty(navigator, "language", { value: "zh-CN", configurable: true });
    Object.defineProperty(navigator, "languages", { value: ["zh-CN"], configurable: true });
  } catch {
    // Ignore non-configurable navigator in restricted runtimes.
  }
}
