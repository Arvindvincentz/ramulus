import { findGitCloneProgress, newCommandId } from "@ramulus/client";
import type {
  PackageInitialTargets,
  PackageKind,
  PackageSourceCandidate,
  PackageSourceProbeResult,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { CloneProgressCard } from "../../ui/CloneProgressCard.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { useInitialCatalog } from "./InitialTargets.tsx";
import { LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { ARCHETYPE_ICON } from "./SuiteMiniTopology.tsx";
import { TargetSelection } from "./TargetSelection.tsx";
import { targetEligibility } from "./target-catalog.ts";

export function PackageInstallModal({
  defaultKinds,
  onInstalled,
  close,
}: {
  defaultKinds?: readonly PackageKind[] | undefined;
  onInstalled?: () => void;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const { catalog, status, workspaceId, workspaceName, initialAgent } = useInitialCatalog();
  const [assignments, setAssignments] = useState<Record<string, string[]>>({});
  const gitCloneProgress = useHostTree((s) => s.gitCloneProgress);
  const [source, setSource] = useState("");
  const [probing, setProbing] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<PackageSourceProbeResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [activeOp, setActiveOp] = useState<{ id: string; label: string; startedAt: number } | null>(null);
  const [cancellingOp, setCancellingOp] = useState(false);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => activeAbortRef.current?.abort(), []);

  const isLocalSourcePath = (src: string) =>
    src.startsWith("/") ||
    src.startsWith("./") ||
    src.startsWith("../") ||
    src.startsWith("~") ||
    /^[A-Za-z]:\\/.test(src);

  const cancelActiveOp = () => {
    if (!activeOp || cancellingOp) return;
    setCancellingOp(true);
    activeAbortRef.current?.abort();
    void host.client.cancelGitClone?.({ operationId: activeOp.id }).catch(() => {});
  };

  const candidateKey = (c: PackageSourceCandidate) => `${c.kind}:${c.subpath}:${c.name}`;

  // Only new, explicitly selected entries are eligible. A suite's transitive
  // dependencies and already installed packages keep their own assignments.
  const assignable = probe?.supportsInitialTargets
    ? probe.candidates.filter(
        (c) =>
          selected.has(candidateKey(c)) &&
          !c.alreadyInstalledEntryId &&
          c.digest &&
          (c.kind === "skill" || (c.kind === "profile" && c.nativeSubagentEligible)),
      )
    : [];
  const invalidTargets = assignable.some((c) =>
    (assignments[candidateKey(c)] ?? []).some((id) =>
      targetEligibility(catalog.get(id), { kind: c.kind === "skill" ? "skill" : "profile" }, workspaceId, status),
    ),
  );
  const runProbe = async (overrideSource?: string) => {
    const trimmed = (overrideSource ?? source).trim();
    if (!trimmed) return;
    if (!host.client.libraryPackagesProbe) return;
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeAbortRef.current = ac;
    setProbing(true);
    setCancellingOp(false);
    setError(null);
    setProbe(null);
    setAssignments({});
    if (!isLocalSourcePath(trimmed)) setActiveOp({ id: opId, label: trimmed, startedAt: Date.now() });
    try {
      const res = await host.client.libraryPackagesProbe(trimmed, {
        ...(defaultKinds?.length ? { kinds: [...defaultKinds] } : {}),
        operationId: opId,
        signal: ac.signal,
      });
      setProbe(res);
      if (initialAgent && catalog.has(initialAgent) && res.supportsInitialTargets) {
        setAssignments(
          Object.fromEntries(
            res.candidates
              .filter(
                (c) =>
                  !c.alreadyInstalledEntryId &&
                  (c.kind === "skill" || (c.kind === "profile" && c.nativeSubagentEligible)),
              )
              .map((c) => [candidateKey(c), [initialAgent]]),
          ),
        );
      }
      const validKeys = res.candidates.filter((c) => !c.issues.some((i) => i.severity === "error")).map(candidateKey);
      setSelected(new Set(validKeys));
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeAbortRef.current === ac) activeAbortRef.current = null;
      setProbing(false);
      setActiveOp(null);
      setCancellingOp(false);
    }
  };

  const runInstall = async () => {
    if (!probe || !host.client.libraryPackagesInstall || invalidTargets) return;
    const chosen = probe.candidates.filter((c) => selected.has(candidateKey(c)));
    if (chosen.length === 0) return;
    const trimmed = source.trim();
    const opId = `gitcl-${newCommandId()}`;
    const ac = new AbortController();
    activeAbortRef.current = ac;
    setInstalling(true);
    setCancellingOp(false);
    setError(null);
    if (!isLocalSourcePath(trimmed)) setActiveOp({ id: opId, label: probe.label || trimmed, startedAt: Date.now() });
    try {
      const subpaths = chosen.map((c) => c.subpath);
      const kinds = [...new Set(chosen.map((c) => c.kind))];
      const initialTargets: PackageInitialTargets[] = [];
      for (const candidate of assignable) {
        const ids = assignments[candidateKey(candidate)];
        const { kind, subpath, digest } = candidate;
        if (!ids?.length || kind === "suite") continue;
        initialTargets.push({ kind, subpath, digest, targets: ids.map((executor) => ({ executor, workspaceId })) });
      }
      const res = await host.client.libraryPackagesInstall(
        {
          source: trimmed,
          ...(initialTargets.length ? { initialTargets } : {}),
          kinds,
          subpaths,
          replaceExisting,
          operationId: opId,
        },
        ac.signal,
      );
      if (res.installed.length > 0) {
        api.overlays.toast(t("library.pkg.installedToast", { count: res.installed.length }), { kind: "ok" });
        const missing = [...res.missingProfiles, ...res.missingSkills];
        if (missing.length > 0) {
          api.overlays.toast(t("library.pkg.missingDepsHint", { deps: missing.join(", ") }), { kind: "info" });
        }
        onInstalled?.();
        close();
      } else if (res.skipped.length > 0) {
        setError(res.skipped.map((s) => `${s.name}: ${s.reason}`).join("; "));
      } else {
        setError(t("library.pkg.noCandidates"));
      }
    } catch (err) {
      if (ac.signal.aborted) {
        api.overlays.toast(t("clone.cancelledNotice"), { kind: "info" });
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeAbortRef.current === ac) activeAbortRef.current = null;
      setInstalling(false);
      setActiveOp(null);
      setCancellingOp(false);
    }
  };

  const activeCloneProgress = findGitCloneProgress(gitCloneProgress, activeOp?.id);

  const toggleKey = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectableKeys = (probe?.candidates ?? [])
    .filter((c) => !c.issues.some((i) => i.severity === "error"))
    .map(candidateKey);

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        <p className="dim lib-pkg-sub">{t("library.pkg.installSub")}</p>
        <form
          className="lib-pkg-search-row"
          onSubmit={(e) => {
            e.preventDefault();
            void runProbe();
          }}
        >
          <input
            className="input mono"
            aria-label={t("library.pkg.sourcePlaceholder")}
            placeholder={t("library.pkg.sourcePlaceholder")}
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              setProbe(null);
            }}
            disabled={probing || installing}
          />
          {api.platform.pickFolder ? (
            <button
              type="button"
              className="btn sm"
              aria-label={t("library.browseEllipsis")}
              title={t("library.browseEllipsis")}
              disabled={probing || installing}
              onClick={async () => {
                const picked = await api.platform.pickFolder?.();
                if (picked) {
                  setSource(picked);
                  void runProbe(picked);
                }
              }}
            >
              <Icon name="folder" cls="xs" />
            </button>
          ) : null}
          <button type="submit" className="btn sm primary" disabled={!source.trim() || probing || installing}>
            {probing ? <span className="spin" /> : <Icon name="search" cls="xs" />}
            <span>{t("library.pkg.probeBtn")}</span>
          </button>
        </form>

        {activeOp ? (
          <CloneProgressCard
            compact
            progress={activeCloneProgress}
            fallbackLabel={activeOp.label}
            fallbackTitle={t("clone.libraryWorking")}
            startedAt={activeOp.startedAt}
            cancelling={cancellingOp}
            onCancel={cancelActiveOp}
          />
        ) : null}

        {error ? (
          <div className="notice err" role="alert">
            {error}
          </div>
        ) : null}

        {probe ? (
          <div className="lib-pkg-probe-results">
            <div className="lib-subhead">
              <div className="lib-inline-title">
                <strong className="mono lib-pkg-probe-label">{probe.label}</strong>
                <span className="orch-pill is-muted num">{probe.candidates.length}</span>
              </div>
              {probe.candidates.length > 1 ? (
                <div className="acts">
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={installing || selected.size === selectableKeys.length}
                    onClick={() => setSelected(new Set(selectableKeys))}
                  >
                    {t("library.pkg.selectAll")}
                  </button>
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={installing || selected.size === 0}
                    onClick={() => setSelected(new Set())}
                  >
                    {t("library.pkg.selectNone")}
                  </button>
                </div>
              ) : null}
            </div>
            {probe.candidates.length === 0 ? (
              <p className="dim">{t("library.pkg.noCandidates")}</p>
            ) : (
              <>
                <WizardOptionGroup mode="check" layout="stack" label={t("library.market.candidates")}>
                  {probe.candidates.map((cand) => {
                    const key = candidateKey(cand);
                    const hasError = cand.issues.some((i) => i.severity === "error");
                    const checked = selected.has(key);
                    const fallbackIcon =
                      cand.kind === "suite"
                        ? "suites"
                        : cand.kind === "profile" && cand.archetype
                          ? ARCHETYPE_ICON[cand.archetype]
                          : cand.kind === "profile"
                            ? "agent"
                            : "sparkles";
                    const details: string[] = [];
                    if (cand.description) details.push(cand.description);
                    if (cand.requiresProfiles.length > 0) {
                      details.push(
                        `${t("library.suite.detail.requiresProfiles")}: ${cand.requiresProfiles.join(", ")}`,
                      );
                    }
                    const errorText = hasError ? cand.issues.map((i) => i.message).join("; ") : null;
                    return (
                      <WizardOptionCard
                        key={key}
                        mode="check"
                        compact
                        selected={checked}
                        disabled={hasError || installing}
                        leading={
                          <LibraryItemIcon
                            kind={cand.kind === "suite" ? "suite" : cand.kind === "profile" ? "profile" : "skill"}
                            name={cand.name}
                            description={cand.description}
                            repo={source.trim()}
                            fallbackIcon={fallbackIcon}
                            size={32}
                          />
                        }
                        title={<span className="mono">{cand.name}</span>}
                        badge={
                          cand.alreadyInstalledEntryId
                            ? t("library.installedTag")
                            : cand.archetype || cand.mode || cand.kind
                        }
                        meta={cand.kind}
                        description={
                          <>
                            {details.length > 0 ? <span>{details.join(" · ")}</span> : null}
                            {errorText ? <span className="lib-pkg-cand-err">{errorText}</span> : null}
                          </>
                        }
                        onSelect={() => toggleKey(key)}
                      />
                    );
                  })}
                </WizardOptionGroup>
                {assignable.map((candidate) => {
                  const key = candidateKey(candidate);
                  const ids = assignments[key] ?? [];
                  const label = t("library.targets", { name: candidate.name });
                  return (
                    <div className="lib-subhead" key={key}>
                      <span className="lbl">
                        {label} · {workspaceId ? workspaceName : t("library.scope.global")}
                      </span>
                      <TargetSelection
                        label={label}
                        nativeStatus={status}
                        workspaceId={workspaceId}
                        resource={{ kind: candidate.kind === "skill" ? "skill" : "profile" }}
                        executors={Array.from(new Set([...catalog.keys(), ...ids]))}
                        selected={ids}
                        disabled={installing}
                        onChange={(next) => setAssignments((prev) => ({ ...prev, [key]: next }))}
                      />
                    </div>
                  );
                })}
                {invalidTargets ? (
                  <div className="notice err" role="alert">
                    {t("library.delivery.review")}
                  </div>
                ) : null}
                <WizardToggleList cls="lib-editor-toggles">
                  <WizardToggleRow
                    title={t("library.pkg.replaceExisting")}
                    checked={replaceExisting}
                    disabled={installing}
                    onChange={setReplaceExisting}
                  />
                </WizardToggleList>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="dlg-f lib-pkg-install-foot">
        <span className="sp" />
        <button type="button" className="btn sm ghost" onClick={close} disabled={installing}>
          {t("common.cancel")}
        </button>
        {probe && probe.candidates.length > 0 ? (
          <button
            type="button"
            className="btn sm primary"
            disabled={selected.size === 0 || installing || invalidTargets}
            onClick={() => void runInstall()}
          >
            {installing ? <span className="spin" /> : <Icon name="download" cls="xs" />}
            <span>{t("library.pkg.installSelected", { count: selected.size })}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
