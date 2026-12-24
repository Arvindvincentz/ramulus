import { type ExecutorInfo, rawExecutorKey } from "@ramulus/core";
import { type ComposerTarget, readComposerMemory, updateComposerMemory } from "../model/host-composer-memory.ts";
import type { ShellApi } from "../shell/api.ts";
import {
  type ComposerMemoryPrefs,
  clearExecutorModelDefault,
  pinExecutorModelDefault,
  resolveModelSwitchTier,
} from "../state/composer-memory.ts";
import type { ModelChipProps } from "./ModelPicker.tsx";

/** Shared by draft, conversation and Companion pickers. Only an explicit pin changes the Host default. */
export function modelPickerPreferences(
  api: ShellApi,
  target: ComposerTarget,
  exec: ExecutorInfo,
  memory: ComposerMemoryPrefs,
): Pick<ModelChipProps, "resolveTierForModel" | "pinnedDefault" | "onPinDefault" | "onClearPinnedDefault"> {
  const raw = rawExecutorKey(exec.id);
  return {
    resolveTierForModel: (nextModel, currentModelId, currentEffort, currentFast) =>
      resolveModelSwitchTier({
        prefs: readComposerMemory(api, target),
        exec,
        nextModel,
        currentModelId,
        currentEffort,
        currentFast,
        workspaceId: typeof target === "string" ? target : null,
      }),
    pinnedDefault: raw ? (memory.executorDefaults[raw] ?? null) : null,
    onPinDefault: async ({ model, effort, fast }) => {
      const saved = await updateComposerMemory(api, target, (prev) =>
        pinExecutorModelDefault(prev, { executorId: exec.id, modelId: model, effort, fast }),
      );
      if (!saved) return;
      const label = exec.readiness.models.find((x) => x.id === model)?.label ?? model ?? exec.name;
      api.overlays.toast(api.t("model.pinnedToast", { exec: exec.name, model: label }), { kind: "ok" });
    },
    onClearPinnedDefault: async () => {
      const saved = await updateComposerMemory(api, target, (prev) => clearExecutorModelDefault(prev, exec.id));
      if (saved) api.overlays.toast(api.t("model.clearedPinnedToast", { exec: exec.name }), { kind: "ok" });
    },
  };
}
