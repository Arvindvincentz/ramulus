import { newCommandId } from "@ramulus/client";
import {
  type AgentAccessMode,
  type ExecutorId,
  type LibraryEntry,
  LibraryResource,
  PackageSlug,
  type ProfilePackage,
  type RoleArchetype,
  type SuitePackage,
} from "@ramulus/core";
import { useMemo, useRef, useState } from "react";
import { useEnsureExecutorModels, useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { draftKey } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { composerOf } from "../../state/ui-store.ts";
import { useOverlays } from "../../ui/overlays.tsx";
import {
  WizardDone,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { currentWs } from "../../workbench/actions.tsx";
import { useInitialTargets } from "./InitialTargets.tsx";
import { ARCHETYPE_ICON, getOrderedExternalExecutors, ROLE_ARCHETYPES } from "./SuiteMiniTopology.tsx";
import { LibraryError, promptPathDialog, useLibraryMutation } from "./shared.tsx";

const ARCHETYPE_DEFAULTS: Record<RoleArchetype, { slug: string; access: AgentAccessMode; instructions: string }> = {
  planner: {
    slug: "planner-lead",
    access: "workspace",
    instructions:
      "# Planner\n\nDecompose the objective into bounded tasks, delegate to specialists, and verify acceptance gates.",
  },
  scout: {
    slug: "code-scout",
    access: "read-only",
    instructions: "# Scout\n\nInvestigate files, contracts, and dependencies read-only and report grounded findings.",
  },
  builder: {
    slug: "feature-builder",
    access: "workspace",
    instructions:
      "# Builder\n\nImplement the scoped changes cleanly inside an isolated worktree and run focused tests.",
  },
  critic: {
    slug: "independent-critic",
    access: "read-only",
    instructions: "# Critic\n\nAudit diffs, edge cases, and test coverage independently without modifying code.",
  },
  chronicler: {
    slug: "docs-chronicler",
    access: "workspace",
    instructions:
      "# Chronicler\n\nSynthesize grounded documentation, specs, and architecture notes with source citations.",
  },
};

export function ProfileWizard({ entry, close }: { entry?: LibraryEntry | undefined; close: () => void }) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const initial = useInitialTargets({ kind: "profile" });
  const mutation = useLibraryMutation(initial.workspaceId);
  const library = useHostTree((s) => s.library);
  const executorsRaw = useHostTree((s) => s.executors);
  useEnsureExecutorModels(true);
  const existing = entry?.resource.kind === "profile" ? entry.resource : null;

  const listSuitesFn = host.client.listSuites;
  const suitesRes = useHostResource<SuitePackage[]>(
    host,
    listSuitesFn ? "library:suites" : null,
    (signal) => (listSuitesFn ? listSuitesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(listSuitesFn) },
  );
  const listProfilesFn = host.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    host,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfilesFn) },
  );

  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(existing ? 1 : 0);
  const [savedName, setSavedName] = useState<string | null>(null);

  const [archetype, setArchetype] = useState<RoleArchetype | null>(existing?.archetype ?? null);
  const [touchedIdentity, setTouchedIdentity] = useState(Boolean(existing));
  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [access, setAccess] = useState<AgentAccessMode>(existing?.access ?? "workspace");
  const [pinnedExecutor, setPinnedExecutor] = useState<ExecutorId | null>(existing?.executor ?? null);
  const [showAllExecutors, setShowAllExecutors] = useState(false);
  const [model, setModel] = useState(existing?.model ?? "");
  const [effort, setEffort] = useState(existing?.effort ?? "");
  const [preferHetero, setPreferHetero] = useState<Set<string>>(() => new Set(existing?.preferHeterogeneousFrom ?? []));
  const [customHeteroSlug, setCustomHeteroSlug] = useState("");

  const [text, setText] = useState(existing?.text ?? "");
  const [nativeSubagent, setNativeSubagent] = useState(existing?.nativeSubagentEligible ?? true);
  const [optSkills, setOptSkills] = useState<Set<string>>(() => new Set(existing?.optionalLibrarySkills ?? []));
  const [optMcps, setOptMcps] = useState<Set<string>>(() => new Set(existing?.optionalLibraryMcp ?? []));
  const [skillFilter, setSkillFilter] = useState("");
  const [mcpFilter, setMcpFilter] = useState("");
  const nextRefId = useRef(1);
  const [refs, setRefs] = useState<Array<{ id: string; path: string; text: string }>>(() =>
    Object.entries(existing?.references ?? {}).map(([path, body], i) => ({ id: `init-${i}`, path, text: body })),
  );
  const [note, setNote] = useState(entry?.note ?? "");
  const [validation, setValidation] = useState<string | null>(null);

  const orderedExecutors = useMemo(() => getOrderedExternalExecutors(executorsRaw, true), [executorsRaw]);
  const primaryExecutors = useMemo(() => {
    const ready = orderedExecutors.filter((e) => e.ready || e.id === pinnedExecutor);
    return ready.length > 0 ? ready : orderedExecutors.slice(0, 6);
  }, [orderedExecutors, pinnedExecutor]);
  const hiddenExecutorCount = Math.max(0, orderedExecutors.length - primaryExecutors.length);
  const visibleExecutors = showAllExecutors ? orderedExecutors : primaryExecutors;

  const selectedExecOption = useMemo(
    () => orderedExecutors.find((e) => e.id === pinnedExecutor) ?? null,
    [orderedExecutors, pinnedExecutor],
  );
  const availableModels = selectedExecOption?.info?.readiness.models ?? [];
  const activeModelOption = useMemo(
    () => (model ? availableModels.find((m) => m.id === model) : availableModels.find((m) => m.isDefault)),
    [availableModels, model],
  );
  const availableEfforts = activeModelOption?.efforts ?? [];

  const availableSkills = useMemo(
    () => library.filter((e) => e.resource.kind === "skill").map((e) => e.resource.name),
    [library],
  );
  const availableMcps = useMemo(
    () => library.filter((e) => e.resource.kind === "mcp").map((e) => e.resource.name),
    [library],
  );

  const filteredSkills = useMemo(() => {
    const q = skillFilter.trim().toLowerCase();
    return q ? availableSkills.filter((s) => s.toLowerCase().includes(q)) : availableSkills;
  }, [availableSkills, skillFilter]);

  const filteredMcps = useMemo(() => {
    const q = mcpFilter.trim().toLowerCase();
    return q ? availableMcps.filter((m) => m.toLowerCase().includes(q)) : availableMcps;
  }, [availableMcps, mcpFilter]);

  const knownRoleSlugs = useMemo(() => {
    const set = new Set<string>(preferHetero);
    for (const p of profilesRes.data ?? []) set.add(p.name);
    for (const s of suitesRes.data ?? []) {
      for (const r of s.profiles) set.add(r.name);
    }
    for (const e of library) {
      if (e.resource.kind === "profile") set.add(e.resource.name);
      if (e.resource.kind === "suite") {
        for (const r of e.resource.profiles) set.add(r.name);
      }
    }
    if (name.trim()) set.delete(name.trim());
    return [...set].sort();
  }, [library, name, preferHetero, profilesRes.data, suitesRes.data]);

  const pickStarterArchetype = (next: RoleArchetype | null) => {
    setArchetype(next);
    if (!next) return;
    if (!touchedIdentity) {
      const def = ARCHETYPE_DEFAULTS[next];
      setName(def.slug);
      setDescription(t(`library.archetype.${next}.desc`));
      setAccess(def.access);
      setText(def.instructions);
      if (next === "critic") {
        setPreferHetero(new Set(["builder", "worker"]));
      }
    }
  };

  const selectExecutor = (next: ExecutorId | null) => {
    if (next !== pinnedExecutor) {
      setPinnedExecutor(next);
      setModel("");
      setEffort("");
    }
  };

  const addCustomHeteroSlug = () => {
    const slug = customHeteroSlug.trim().toLowerCase();
    if (!PackageSlug.safeParse(slug).success) return;
    setPreferHetero((prev) => new Set(prev).add(slug));
    setCustomHeteroSlug("");
  };

  const steps = useMemo(
    () => [
      { id: "identity", label: t("library.profile.wizard.step1") },
      { id: "capabilities", label: t("library.profile.wizard.step2") },
    ],
    [t],
  );

  const trimmedName = name.trim();
  const slugInvalid = trimmedName.length > 0 && !PackageSlug.safeParse(trimmedName).success;
  const canAdvanceStep0 = Boolean(trimmedName && !slugInvalid && description.trim());

  const invalidTargets = !entry && nativeSubagent && initial.invalid;
  const submit = async () => {
    if (invalidTargets) return;
    const references: Record<string, string> = {};
    for (const r of refs) {
      const p = r.path.trim();
      if (p && r.text.trim()) references[p] = r.text;
    }
    const parsed = LibraryResource.safeParse({
      kind: "profile",
      name: trimmedName,
      description: description.trim(),
      text: text.trim() || `# ${trimmedName}\n\n${description.trim()}`,
      access,
      ...(archetype ? { archetype } : {}),
      executor: pinnedExecutor ?? null,
      model: model.trim() || null,
      effort: effort.trim() || null,
      ...(preferHetero.size > 0 ? { preferHeterogeneousFrom: [...preferHetero] } : {}),
      ...(existing?.requiredHostTags?.length ? { requiredHostTags: existing.requiredHostTags } : {}),
      nativeSubagentEligible: nativeSubagent,
      ...(Object.keys(references).length ? { references } : {}),
      ...(existing?.bundledSkills?.length ? { bundledSkills: existing.bundledSkills } : {}),
      ...(existing?.bundledMcp?.length ? { bundledMcp: existing.bundledMcp } : {}),
      optionalLibrarySkills: [...optSkills],
      optionalLibraryMcp: [...optMcps],
      ...(existing?.version ? { version: existing.version } : {}),
    });
    if (!parsed.success) {
      setValidation(t("library.invalid"));
      return;
    }
    setValidation(null);
    const commandId = newCommandId();
    const ok = await mutation.perform(
      entry
        ? {
            type: "library.update",
            commandId,
            entryId: entry.id,
            revision: entry.revision,
            resource: parsed.data,
            note: note.trim() || null,
          }
        : {
            type: "library.add",
            commandId,
            targets: nativeSubagent ? initial.targets : [],
            resource: parsed.data,
            ...(note.trim() ? { note: note.trim() } : {}),
          },
    );
    if (ok) {
      setSavedName(parsed.data.name);
    }
  };

  const handleStartFromDone = (profileName: string) => {
    const ws = currentWs(api);
    if (ws) {
      const key = draftKey(ws);
      api.ui.getState().set((s) => ({
        comp: {
          ...s.comp,
          [key]: {
            ...composerOf(s, key),
            workspaceId: ws,
            suite: null,
            profile: profileName,
            orchTouched: true,
          },
        },
      }));
      api.openTab(key, { dest: "workbench" });
    } else {
      api.actions.newAgent();
    }
    close();
  };

  const exportPkg = async () => {
    if (!entry || !host.client.libraryPackageExport) return;
    const outDir = await promptPathDialog(overlays, {
      title: t("library.skill.exportPkg"),
      label: t("library.importDirLabel"),
      defaultValue: `/tmp/${entry.resource.name}`,
      okLabel: t("library.skill.exportPkg"),
      cancelLabel: t("common.cancel"),
    });
    if (!outDir) return;
    try {
      const res = await host.client.libraryPackageExport(entry.id, outDir);
      api.overlays.toast(res.path, { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  if (savedName) {
    return (
      <div className="library-editor wiz-form">
        <div className="library-editor-body">
          <WizardDone
            icon={archetype ? ARCHETYPE_ICON[archetype] : "agent"}
            title={t("library.profile.wizard.doneTitle")}
            sub={t("library.profile.wizard.doneSub", { name: savedName })}
            actions={
              <>
                <button type="button" className="btn ghost" onClick={close}>
                  {t("wizard.done")}
                </button>
                <button type="button" className="btn primary" onClick={() => handleStartFromDone(savedName)}>
                  <Icon name="spark" cls="xs" />
                  <span>{t("library.profile.startHere")}</span>
                </button>
              </>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <form
      className="library-editor wiz-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (step === 0) {
          if (!canAdvanceStep0) {
            setValidation(slugInvalid ? t("library.suite.wizard.slugError") : t("library.invalid"));
            return;
          }
          setValidation(null);
          setStep(1);
          setHighest((h) => Math.max(h, 1));
          return;
        }
        if (!mutation.locked) void submit();
      }}
    >
      <div className="library-editor-body">
        <WizardRail
          steps={steps}
          current={step}
          highest={highest}
          disabled={mutation.locked}
          onSelect={(idx) => {
            setValidation(null);
            setStep(idx);
          }}
        />

        <fieldset disabled={mutation.locked}>
          {step === 0 ? (
            <WizardStep stepKey="profile-step-1">
              <WizardHead title={t("library.profile.wizard.step1Head")} sub={t("library.profile.wizard.step1Sub")} />

              <div className="field">
                <span className="lbl">{t("library.profile.wizard.archetypePrompt")}</span>
                <WizardOptionGroup mode="radio" layout="grid" label={t("library.profile.wizard.archetypePrompt")}>
                  {ROLE_ARCHETYPES.map((arch) => (
                    <WizardOptionCard
                      key={arch}
                      compact
                      icon={ARCHETYPE_ICON[arch]}
                      title={t(`library.archetype.${arch}`)}
                      description={t(`library.archetype.${arch}.desc`)}
                      selected={archetype === arch}
                      onSelect={() => pickStarterArchetype(arch)}
                    />
                  ))}
                  {!existing ? (
                    <WizardOptionCard
                      compact
                      icon="agent"
                      title={t("library.profile.wizard.blankCard")}
                      description={t("library.profile.wizard.blankCardDesc")}
                      selected={archetype === null}
                      onSelect={() => pickStarterArchetype(null)}
                    />
                  ) : null}
                </WizardOptionGroup>
              </div>

              <div className="lib-form-grid-2">
                <label className="field">
                  <span className="lbl">{t("library.profile.wizard.name")}</span>
                  <input
                    className="input mono"
                    required
                    maxLength={64}
                    aria-invalid={slugInvalid || undefined}
                    placeholder={t("library.profile.wizard.namePlaceholder")}
                    value={name}
                    onChange={(e) => {
                      setTouchedIdentity(true);
                      setName(e.target.value);
                    }}
                  />
                  {slugInvalid ? (
                    <span className="lib-field-err" role="alert">
                      {t("library.suite.wizard.slugError")}
                    </span>
                  ) : null}
                </label>
                <label className="field">
                  <span className="lbl">{t("library.profile.wizard.description")}</span>
                  <input
                    className="input"
                    required
                    maxLength={256}
                    value={description}
                    onChange={(e) => {
                      setTouchedIdentity(true);
                      setDescription(e.target.value);
                    }}
                  />
                </label>
              </div>

              <label className="field">
                <span className="lbl">{t("library.profile.wizard.instructions")}</span>
                <textarea
                  className="input mono"
                  rows={7}
                  maxLength={32_768}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
            </WizardStep>
          ) : (
            <WizardStep stepKey="profile-step-2">
              <WizardHead title={t("library.profile.wizard.step2Head")} sub={t("library.profile.wizard.step2Sub")} />

              <WizardToggleList>
                <WizardToggleRow
                  icon="read"
                  title={t("library.profile.readOnlyRole")}
                  description={t("library.profile.readOnlyRoleSub")}
                  checked={access === "read-only"}
                  onChange={(ro) => setAccess(ro ? "read-only" : "workspace")}
                />
                <WizardToggleRow
                  icon="agent"
                  title={t("library.profile.nativeSubagent")}
                  checked={nativeSubagent}
                  onChange={setNativeSubagent}
                />
              </WizardToggleList>
              {!entry && nativeSubagent ? initial.field(mutation.locked) : null}
              <WizardSection title={t("library.profile.wizard.executorBind")}>
                <div className="profile-wiz-pill-row">
                  <button
                    type="button"
                    className={`lib-mini-pill${pinnedExecutor === null ? " is-on" : ""}`}
                    aria-pressed={pinnedExecutor === null}
                    onClick={() => selectExecutor(null)}
                  >
                    {t("library.profile.wizard.executorFollowRouting")}
                  </button>
                  {visibleExecutors.map((ex) => {
                    const active = pinnedExecutor === ex.id;
                    return (
                      <button
                        key={ex.id}
                        type="button"
                        className={`lib-mini-pill${active ? " is-on" : ""}`}
                        aria-pressed={active}
                        onClick={() => selectExecutor(ex.id)}
                      >
                        <ExecLogo executor={ex.id} />
                        <span>{ex.name}</span>
                      </button>
                    );
                  })}
                  {hiddenExecutorCount > 0 ? (
                    <button
                      type="button"
                      className="routing-slot-more-btn num"
                      onClick={() => setShowAllExecutors((v) => !v)}
                    >
                      {showAllExecutors
                        ? t("library.routing.lessRefs")
                        : t("library.routing.moreRefs", { count: hiddenExecutorCount })}
                    </button>
                  ) : null}
                </div>

                {pinnedExecutor ? (
                  <div className="profile-wiz-model-grid">
                    {availableModels.length > 0 ? (
                      <label className="field">
                        <span className="lbl">{t("library.profile.model")}</span>
                        <select
                          className="input sm mono"
                          value={model}
                          onChange={(e) => {
                            const nextModel = e.target.value;
                            setModel(nextModel);
                            const opt = availableModels.find((m) => m.id === nextModel);
                            if (effort && opt && opt.efforts.length > 0 && !opt.efforts.includes(effort)) {
                              setEffort("");
                            }
                          }}
                        >
                          <option value="">{t("library.routing.followDefault")}</option>
                          {model && !availableModels.some((m) => m.id === model) ? (
                            <option value={model}>{model}</option>
                          ) : null}
                          {availableModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label || m.id}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <label className="field">
                        <span className="lbl">{t("library.profile.model")}</span>
                        <input
                          className="input sm mono"
                          placeholder={t("library.routing.followDefault")}
                          value={model}
                          onChange={(e) => setModel(e.target.value)}
                        />
                      </label>
                    )}

                    {availableEfforts.length > 0 ? (
                      <div className="field">
                        <span className="lbl">{t("library.profile.effort")}</span>
                        <div className="profile-wiz-pill-row">
                          <button
                            type="button"
                            className={`lib-mini-pill${!effort ? " is-on" : ""}`}
                            aria-pressed={!effort}
                            onClick={() => setEffort("")}
                          >
                            {t("library.routing.followDefault")}
                          </button>
                          {availableEfforts.map((eff) => (
                            <button
                              key={eff}
                              type="button"
                              className={`lib-mini-pill${effort === eff ? " is-on" : ""}`}
                              aria-pressed={effort === eff}
                              onClick={() => setEffort(eff)}
                            >
                              {eff}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </WizardSection>

              <WizardSection title={t("library.suite.wizard.roleHetero")}>
                <div className="profile-wiz-pill-row">
                  {knownRoleSlugs.map((slug) => {
                    const active = preferHetero.has(slug);
                    return (
                      <button
                        key={slug}
                        type="button"
                        className={`lib-mini-pill mono${active ? " is-on" : ""}`}
                        aria-pressed={active}
                        onClick={() =>
                          setPreferHetero((prev) => {
                            const next = new Set(prev);
                            if (next.has(slug)) next.delete(slug);
                            else next.add(slug);
                            return next;
                          })
                        }
                      >
                        {slug}
                      </button>
                    );
                  })}
                </div>
                <div className="lib-inline-form">
                  <input
                    className="input sm mono"
                    placeholder={t("library.profile.wizard.namePlaceholder")}
                    value={customHeteroSlug}
                    onChange={(e) => setCustomHeteroSlug(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomHeteroSlug();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn xs"
                    disabled={!PackageSlug.safeParse(customHeteroSlug.trim().toLowerCase()).success}
                    onClick={addCustomHeteroSlug}
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.suite.wizard.addRole")}</span>
                  </button>
                </div>
              </WizardSection>

              {availableSkills.length > 0 ? (
                <WizardSection
                  title={t("library.profile.wizard.skillsSelect")}
                  aside={
                    <input
                      type="search"
                      className="input sm profile-wiz-search"
                      placeholder={t("library.filter")}
                      aria-label={t("library.filter")}
                      value={skillFilter}
                      onChange={(e) => setSkillFilter(e.target.value)}
                    />
                  }
                >
                  <div className="profile-wiz-pill-row">
                    {filteredSkills.map((sk) => {
                      const on = optSkills.has(sk);
                      return (
                        <button
                          key={sk}
                          type="button"
                          className={`lib-mini-pill mono${on ? " is-on" : ""}`}
                          aria-pressed={on}
                          onClick={() =>
                            setOptSkills((prev) => {
                              const next = new Set(prev);
                              if (next.has(sk)) next.delete(sk);
                              else next.add(sk);
                              return next;
                            })
                          }
                        >
                          {sk}
                        </button>
                      );
                    })}
                  </div>
                </WizardSection>
              ) : null}

              {availableMcps.length > 0 ? (
                <WizardSection
                  title={t("library.profile.optionalMcp")}
                  aside={
                    <input
                      type="search"
                      className="input sm profile-wiz-search"
                      placeholder={t("library.filter")}
                      aria-label={t("library.filter")}
                      value={mcpFilter}
                      onChange={(e) => setMcpFilter(e.target.value)}
                    />
                  }
                >
                  <div className="profile-wiz-pill-row">
                    {filteredMcps.map((srv) => {
                      const on = optMcps.has(srv);
                      return (
                        <button
                          key={srv}
                          type="button"
                          className={`lib-mini-pill mono${on ? " is-on" : ""}`}
                          aria-pressed={on}
                          onClick={() =>
                            setOptMcps((prev) => {
                              const next = new Set(prev);
                              if (next.has(srv)) next.delete(srv);
                              else next.add(srv);
                              return next;
                            })
                          }
                        >
                          {srv}
                        </button>
                      );
                    })}
                  </div>
                </WizardSection>
              ) : null}

              <div className="field lib-refs-editor">
                <div className="lib-subhead">
                  <span className="lbl">{t("library.references")}</span>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      setRefs((prev) => [
                        ...prev,
                        { id: `ref-${nextRefId.current++}`, path: `guide-${prev.length + 1}.md`, text: "" },
                      ])
                    }
                  >
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.addReference")}</span>
                  </button>
                </div>
                {refs.map((refItem, idx) => (
                  <div key={refItem.id} className="lib-ref-row">
                    <div className="lib-ref-head">
                      <input
                        className="input sm mono"
                        placeholder={t("library.referencePath")}
                        value={refItem.path}
                        onChange={(e) =>
                          setRefs((prev) => prev.map((x, i) => (i === idx ? { ...x, path: e.target.value } : x)))
                        }
                      />
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.delete")}
                        onClick={() => setRefs((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>
                    <textarea
                      className="input mono"
                      rows={3}
                      value={refItem.text}
                      onChange={(e) =>
                        setRefs((prev) => prev.map((x, i) => (i === idx ? { ...x, text: e.target.value } : x)))
                      }
                    />
                  </div>
                ))}
              </div>

              <label className="field">
                <span className="lbl">{t("library.note")}</span>
                <input className="input" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </WizardStep>
          )}
        </fieldset>

        {validation ? <div className="notice err">{validation}</div> : null}
        <LibraryError mutation={mutation} done={close} />
      </div>

      <WizardFooter
        stepLabel={`${step + 1} / 2`}
        onBack={step > 0 ? () => setStep(0) : undefined}
        left={
          entry ? (
            <>
              <button
                type="button"
                className="btn ghost"
                disabled={mutation.locked}
                onClick={async () => {
                  if (
                    !(await overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true }))
                  )
                    return;
                  if (
                    await mutation.perform({
                      type: "library.remove",
                      commandId: newCommandId(),
                      entryId: entry.id,
                      revision: entry.revision,
                    })
                  )
                    close();
                }}
              >
                {t("library.remove")}
              </button>
              {host.client.libraryPackageExport ? (
                <button type="button" className="btn ghost" onClick={() => void exportPkg()}>
                  <Icon name="download" cls="xs" />
                  <span>{t("library.skill.exportPkg")}</span>
                </button>
              ) : null}
            </>
          ) : null
        }
        onCancel={close}
        primaryType="submit"
        primaryArrow={step === 0}
        primaryDisabled={mutation.locked || (step === 0 ? !canAdvanceStep0 : invalidTargets)}
        primaryLabel={
          step === 0
            ? t("wizard.next")
            : entry
              ? t("library.profile.wizard.saveBtn")
              : t("library.profile.wizard.createBtn")
        }
      />
    </form>
  );
}
