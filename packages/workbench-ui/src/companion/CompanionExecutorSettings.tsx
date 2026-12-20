import {
  type CompanionExecutorSpec,
  type CompanionInstanceConfig,
  companionExecutorSettings,
  DEFAULT_COMPANION_EXECUTOR_SPEC,
  defaultCompanionExecutor,
  type ExecutorInfo,
  type HostCompanionDefaults,
} from "@ramulus/core";
import { useRef } from "react";
import { useT } from "../i18n.tsx";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { rawExecutorKey } from "../state/permissions.ts";
import { ExecChip } from "../workbench/AgentPicker.tsx";
import { ModelChip } from "../workbench/ModelPicker.tsx";
import { defaultModel, resolveModel } from "../workbench/model/composer.ts";

export function CompanionExecutorSettings({
  defaults,
  config,
  executors,
  workspaceId,
  disabled,
  onSave,
}: {
  defaults: HostCompanionDefaults | null;
  config: CompanionInstanceConfig | null;
  executors: readonly ExecutorInfo[];
  workspaceId: string;
  disabled: boolean;
  onSave: (role: "main" | "worker", spec: CompanionExecutorSpec) => Promise<void>;
}) {
  const t = useT();
  // A model pick can be followed by several effort changes in the same open popover.
  const pending = useRef(Promise.resolve());
  return (["main", "worker"] as const).map((role) => {
    const main = role === "main";
    const spec = main ? config?.mainExec : config?.workerExec;
    const overridden = spec?.mode === "override";
    const inheritLabel = t(
      !main && config?.mainExec.mode === "override" ? "companion.cfg.inheritMain" : "set.companion.inheritHost",
    );
    const effective = companionExecutorSettings(defaults, config, role);
    const exec = effective.executor
      ? findExecutorByRawKey(executors, effective.executor)
      : defaultCompanionExecutor(executors);
    const model = resolveModel(exec, effective.model, effective.effort, effective.serviceTier);
    const title = t(main ? "companion.cfg.mainExec" : "companion.cfg.matterExec");
    const save = (next: CompanionExecutorSpec) => {
      pending.current = pending.current.then(() => onSave(role, next));
    };
    const hasHostSelection = main
      ? defaults?.mainExecutor || defaults?.mainModel || defaults?.mainEffort || defaults?.mainServiceTier
      : defaults?.workerExecutor || defaults?.workerModel || defaults?.workerEffort || defaults?.workerServiceTier;
    return (
      <fieldset
        key={role}
        className="companion-cfg-row is-wrap companion-exec-row"
        disabled={disabled}
        aria-label={title}
      >
        <div className="companion-cfg-copy">
          <b>
            {title}
            {config ? (
              <span className={`companion-inherit-badge${overridden ? " is-overridden" : ""}`}>
                {overridden ? t("set.companion.scopePerCompanion") : inheritLabel}
              </span>
            ) : null}
          </b>
          <span>{t(main ? "companion.cfg.mainExecSub" : "companion.cfg.matterExecSub")}</span>
        </div>
        <div className="companion-cfg-ctl">
          <ExecChip
            className="btn sm"
            side="bottom"
            align="start"
            executors={executors}
            exec={exec}
            execId={exec?.id ?? effective.executor}
            disabled={!executors.length}
            allowReselect={
              config ? !spec?.executor || !overridden : !(main ? defaults?.mainExecutor : defaults?.workerExecutor)
            }
            onPick={(picked) =>
              save({
                mode: "override",
                executor: rawExecutorKey(picked.id),
                ...(picked.id === exec?.id
                  ? {
                      model: effective.model,
                      effort: effective.effort,
                      serviceTier: effective.serviceTier,
                      fast: effective.fast,
                    }
                  : { ...defaultModel(picked), fast: false }),
              })
            }
          />
          {exec && (exec.readiness.models.length > 0 || effective.model) ? (
            <ModelChip
              className="btn sm"
              side="bottom"
              align="start"
              initialView="browse"
              workspaceId={workspaceId}
              exec={exec}
              modelId={model.modelId}
              effort={model.effort}
              serviceTier={model.serviceTier}
              {...(config ? { fast: effective.fast } : {})}
              onPick={(choice) =>
                save({
                  mode: "override",
                  executor: rawExecutorKey(exec.id),
                  model: choice.model === undefined ? model.modelId : choice.model,
                  effort: choice.effort === undefined ? model.effort : choice.effort,
                  serviceTier: choice.serviceTier !== undefined ? choice.serviceTier : model.serviceTier,
                  fast: choice.fast ?? effective.fast,
                })
              }
            />
          ) : null}
          {(config ? overridden : hasHostSelection) ? (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => save({ ...DEFAULT_COMPANION_EXECUTOR_SPEC, fast: false })}
            >
              {config ? inheritLabel : t("model.resetShort")}
            </button>
          ) : null}
        </div>
      </fieldset>
    );
  });
}
