import type { ExecutorId, LibraryEntry, LibraryExecutor, NativeSyncStatus, ProfilePackage } from "@ramulus/core";
import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { copyClientText, saveClientFile } from "../../platform-io.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { BottomSheet } from "../../ui/BottomSheet.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { usePresence } from "../../ui/use-presence.ts";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { localizeBuiltinProfileMeta } from "./builtin-l10n.ts";
import { ARCHETYPE_ICON, inferArchetype, profileDisplayTitle, useDialogFocusTrap } from "./SuiteMiniTopology.tsx";
import {
  EXECUTOR_NAMES,
  estimateTokens,
  promptPathDialog,
  TargetChipMatrix,
  type useLibraryMutation,
  useLibrarySettings,
} from "./shared.tsx";

export { profileDisplayTitle };

export function ProfileDetailSheet({
  open = true,
  profile,
  entry,
  usedSuites,
  scopeWorkspaceId,
  workspaceName,
  targetExecutors,
  nativeStatus,
  mutation,
  onClose,
  onExited,
  onStartChat,
  onDuplicate,
  onEdit,
  onHistory,
  onRemove,
  onTogglePause,
  onSetTarget,
  onJumpToSuite,
  onJumpToSkill,
}: {
  open?: boolean | undefined;
  profile: ProfilePackage;
  entry?: LibraryEntry | undefined;
  usedSuites: readonly string[];
  scopeWorkspaceId: string | null;
  workspaceName: string | null;
  targetExecutors: readonly ExecutorId[];
  nativeStatus?: NativeSyncStatus | null | undefined;
  mutation: ReturnType<typeof useLibraryMutation>;
  onClose: () => void;
  onExited?: (() => void) | undefined;
  onStartChat: (profileName: string, prompt?: string) => void;
  onDuplicate: (profile: ProfilePackage) => void;
  onEdit?: ((entry: LibraryEntry) => void) | undefined;
  onHistory?: ((entry: LibraryEntry) => void) | undefined;
  onRemove?: ((entry: LibraryEntry) => void) | undefined;
  onTogglePause?: ((entry: LibraryEntry) => void) | undefined;
  onSetTarget?:
    | ((entry: LibraryEntry, executor: LibraryExecutor, enabled: boolean, inherit?: boolean) => void)
    | undefined;
  onJumpToSuite: (suiteName: string) => void;
  onJumpToSkill: (skillName: string) => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const isMobile = useFormTier() === "mobile";
  const settings = useLibrarySettings();
  const sheetRef = useRef<HTMLDivElement>(null);

  const presence = usePresence(open, isMobile ? 260 : 160);

  useEffect(() => {
    if (!open && !presence.mounted) {
      onExited?.();
    }
  }, [onExited, open, presence.mounted]);

  useDialogFocusTrap(!isMobile && open, sheetRef, onClose, () => api.overlays.hasOverlay());

  const arch = inferArchetype(profile.name, profile.archetype);
  const displayTitle = profileDisplayTitle(t, profile.name);
  const showSlug = displayTitle.toLowerCase() !== profile.name.toLowerCase();
  const archLabel = t(`library.archetype.${arch}` as "library.archetype.planner");
  const isTurnedOff = Boolean(entry && (entry.disabled || entry.offHere));

  const slotExec =
    profile.executor ??
    (settings.capabilityRouting.enabled !== false ? settings.capabilityRouting.slots?.[arch]?.executor : null) ??
    null;

  const refEntries = useMemo(() => Object.entries(profile.references ?? {}), [profile.references]);
  const promptTokens = useMemo(
    () => (profile.entryMarkdown ? estimateTokens(profile.entryMarkdown) : 0),
    [profile.entryMarkdown],
  );

  const handleExport = async () => {
    if (entry && host.client.libraryPackageExport) {
      const outDir = await promptPathDialog(overlays, {
        title: t("library.profile.exportPkg"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${profile.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const res = await host.client.libraryPackageExport(entry.id, outDir);
        api.overlays.toast(`${t("library.skill.exported")}: ${res.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    if (host.client.libraryPackageExportCatalog) {
      const outDir = await promptPathDialog(overlays, {
        title: t("library.profile.exportPkg"),
        label: t("library.skill.exportPkg"),
        placeholder: `/tmp/${profile.name}`,
        okLabel: t("library.skill.exportPkg"),
        cancelLabel: t("common.cancel"),
      });
      if (!outDir) return;
      try {
        const res = await host.client.libraryPackageExportCatalog({
          kind: "profile",
          name: profile.name,
          outDir,
        });
        api.overlays.toast(`${t("library.skill.exported")}: ${res.path}`, { kind: "ok" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
      return;
    }
    void saveClientFile(
      {
        filename: `${profile.name}.profile.json`,
        text: JSON.stringify(entry ? entry.resource : profile, null, 2),
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("library.skill.exported"), { kind: "ok" });
  };

  const openMoreMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [];
    if (entry) {
      items.push({
        label: t("library.profile.detail.duplicateCustom"),
        icon: "copy",
        disabled: mutation.locked,
        run: () => onDuplicate(profile),
      });
      if (onHistory) {
        items.push({
          label: t("library.revisions.btn"),
          icon: "history",
          run: () => {
            onClose();
            onHistory(entry);
          },
        });
      }
    }
    items.push({ label: t("library.profile.exportPkg"), icon: "download", run: () => void handleExport() });
    if (entry && onRemove) {
      items.push(
        { sep: true },
        {
          label: t("library.remove"),
          icon: "trash",
          danger: true,
          disabled: mutation.locked,
          run: () => {
            onClose();
            onRemove(entry);
          },
        },
      );
    }
    overlays.menu(anchor, items, { align: "start" });
  };

  const hasSkillsOrMcp =
    profile.bundledSkills.length > 0 ||
    profile.optionalLibrarySkills.length > 0 ||
    profile.bundledMcp.length > 0 ||
    profile.optionalLibraryMcp.length > 0;

  const headerContent = (
    <div className="suite-detail-head">
      <span className="prof-card-tile is-lg" data-archetype={arch}>
        <Icon name={ARCHETYPE_ICON[arch]} cls="sm" />
      </span>
      <div className="suite-detail-head-copy">
        <div className="orch-title-row">
          <strong className="suite-detail-title">{displayTitle}</strong>
          {showSlug ? <span className="suite-detail-slug mono">{profile.name}</span> : null}
          {entry ? (
            <span className="orch-pill is-accent">{t("library.suite.badge.custom")}</span>
          ) : (
            <span className="orch-pill is-muted">{t("library.suite.badge.builtin")}</span>
          )}
        </div>
        <small className="suite-detail-sub">
          <span>{archLabel}</span>
          <span aria-hidden="true">·</span>
          <span>
            {profile.access === "read-only" ? t("library.profile.readOnlyRole") : t("library.profile.workspaceTag")}
          </span>
        </small>
      </div>
      {!isMobile ? (
        <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" cls="xs" />
        </button>
      ) : null}
    </div>
  );

  const locMeta = localizeBuiltinProfileMeta(profile, t);
  const bodyContent = (
    <div className="suite-detail-body">
      {isTurnedOff ? (
        <div className="prof-detail-paused-notice" role="status">
          <Icon name="pause" cls="xs" />
          <span>{t("library.profile.detail.pausedHint")}</span>
        </div>
      ) : null}

      <div className="suite-detail-sec">
        <p className="suite-detail-desc">{locMeta.description}</p>
        {locMeta.whenToUse ? (
          <div className="suite-detail-when">
            <span className="dim">{t("library.suite.detail.whenToUse")}:</span> <span>{locMeta.whenToUse}</span>
          </div>
        ) : null}
        <div className="suite-detail-policies">
          {slotExec ? (
            <span className="orch-chip">
              <span className="orch-chip-logo">
                <ExecLogo executor={slotExec} />
              </span>
              <span>{EXECUTOR_NAMES[slotExec as ExecutorId] ?? slotExec}</span>
            </span>
          ) : null}
          {profile.model ? <span className="orch-chip mono">{profile.model}</span> : null}
          {profile.effort ? <span className="orch-chip">{profile.effort}</span> : null}
          {profile.access === "read-only" ? (
            <span className="orch-pill is-muted">
              <Icon name="lock" cls="xs" />
              <span>{t("library.profile.readOnlyTag")}</span>
            </span>
          ) : null}
          {profile.preferHeterogeneousFrom && profile.preferHeterogeneousFrom.length > 0 ? (
            <span className="orch-pill is-run">{t("library.suite.policy.heterogeneous")}</span>
          ) : null}
          {profile.requiredHostTags && profile.requiredHostTags.length > 0 ? (
            <span className="orch-pill is-muted">{profile.requiredHostTags.join(", ")}</span>
          ) : null}
        </div>
      </div>

      {locMeta.starters && locMeta.starters.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.suite.detail.starters")}</strong>
          </div>
          <div className="suite-detail-starters">
            {locMeta.starters.map((st) => (
              <button
                key={st.label}
                type="button"
                className="suite-detail-starter-btn"
                disabled={isTurnedOff}
                onClick={() => {
                  onStartChat(profile.name, st.prompt);
                  onClose();
                }}
              >
                <Icon name="spark" cls="xs" />
                <span className="suite-starter-copy">
                  <b>{st.label}</b>
                  <small className="ell">{st.prompt}</small>
                </span>
                <Icon name="arrowR" cls="xs" />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {usedSuites.length > 0 ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.profile.usedBySuites")}</strong>
            <span className="orch-pill is-muted num">{usedSuites.length}</span>
          </div>
          <div className="prof-detail-chips">
            {usedSuites.map((sn) => {
              const sTitle = suiteShortTitle(t, sn);
              return (
                <button
                  key={sn}
                  type="button"
                  className="orch-chip is-btn is-lib"
                  onClick={() => {
                    onClose();
                    onJumpToSuite(sn);
                  }}
                >
                  <Icon name="suites" cls="xs" />
                  <span>{sTitle}</span>
                  {sTitle.toLowerCase() !== sn.toLowerCase() ? <span className="dim mono">{sn}</span> : null}
                  <Icon name="arrowR" cls="xs" />
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {hasSkillsOrMcp ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.profile.bundledSkills")}</strong>
          </div>
          <div className="prof-detail-chips">
            {profile.bundledSkills.map((s) => (
              <button
                key={`b:${s.name}`}
                type="button"
                className="orch-chip is-btn mono"
                onClick={() => {
                  onClose();
                  onJumpToSkill(s.name);
                }}
              >
                <Icon name="sparkles" cls="xs" />
                <span>{s.name}</span>
              </button>
            ))}
            {profile.optionalLibrarySkills.map((name) => (
              <button
                key={`o:${name}`}
                type="button"
                className="orch-chip is-btn mono"
                onClick={() => {
                  onClose();
                  onJumpToSkill(name);
                }}
              >
                <Icon name="sparkles" cls="xs" />
                <span>{name}</span>
              </button>
            ))}
            {profile.bundledMcp.map((m) => (
              <span key={`bm:${m.name}`} className="orch-chip mono">
                <Icon name="server" cls="xs" />
                <span>{m.name}</span>
              </span>
            ))}
            {profile.optionalLibraryMcp.map((name) => (
              <span key={`om:${name}`} className="orch-chip mono">
                <Icon name="server" cls="xs" />
                <span>{name}</span>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {entry && onSetTarget ? (
        <div className="suite-detail-sec">
          <div className="lib-subhead">
            <strong>{t("library.profile.syncTargets")}</strong>
            {onTogglePause ? (
              <button
                type="button"
                role="switch"
                aria-checked={!isTurnedOff}
                aria-label={entry.resource.name}
                className={`switch lib-row-switch${!isTurnedOff ? " on" : ""}`}
                disabled={mutation.locked}
                onClick={() => onTogglePause(entry)}
              />
            ) : null}
          </div>
          <div className="prof-detail-sync-box">
            <TargetChipMatrix
              entry={entry}
              scopeWorkspaceId={scopeWorkspaceId}
              workspaceName={workspaceName}
              targetExecutors={targetExecutors}
              nativeStatus={nativeStatus}
              mutation={mutation}
              onToggleTarget={onSetTarget}
            />
          </div>
        </div>
      ) : null}

      {profile.entryMarkdown ? (
        <div className="suite-detail-sec">
          <Disclosure
            variant="card"
            summary={t("library.profile.body")}
            trailing={
              <span className="prof-detail-disc-trail">
                {promptTokens > 0 ? (
                  <span className="orch-pill is-muted num">{t("library.tokens", { count: promptTokens })}</span>
                ) : null}
              </span>
            }
          >
            <div className="prof-detail-md-head">
              <span className="mono dim">PROFILE.md</span>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() =>
                  void copyClientText(profile.entryMarkdown, api.platform).then((ok) => {
                    if (ok) api.overlays.toast(t("library.builtin.copiedMd"), { kind: "ok" });
                  })
                }
              >
                <Icon name="copy" cls="xs" />
                <span>{t("common.copy")}</span>
              </button>
            </div>
            <pre className="lib-code-preview">{profile.entryMarkdown}</pre>
            {refEntries.length > 0 ? (
              <div className="lib-ref-list">
                {refEntries.map(([rk, body]) => (
                  <Disclosure key={rk} className="lib-ref-item" mono summary={`references/${rk}`}>
                    <pre className="lib-code-preview">{body}</pre>
                  </Disclosure>
                ))}
              </div>
            ) : null}
          </Disclosure>
        </div>
      ) : null}
    </div>
  );

  const footerContent = (
    <div className="suite-detail-foot">
      <div className="suite-detail-foot-secondary">
        {entry ? (
          <>
            {onEdit ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  onClose();
                  onEdit(entry);
                }}
              >
                <Icon name="edit" cls="xs" />
                <span>{t("common.edit")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm ghost"
              disabled={mutation.locked}
              onClick={() => onDuplicate(profile)}
            >
              <Icon name="copy" cls="xs" />
              <span>{t("library.profile.detail.duplicateCustom")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.more")}
              aria-haspopup="menu"
              onClick={(e) => openMoreMenu(e.currentTarget)}
            >
              <Icon name="more" cls="xs" />
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn sm" disabled={mutation.locked} onClick={() => onDuplicate(profile)}>
              <Icon name="copy" cls="xs" />
              <span>{t("library.profile.duplicate")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.more")}
              aria-haspopup="menu"
              onClick={(e) => openMoreMenu(e.currentTarget)}
            >
              <Icon name="more" cls="xs" />
            </button>
          </>
        )}
      </div>
      <button
        type="button"
        className="btn sm primary suite-detail-foot-primary"
        disabled={isTurnedOff}
        onClick={() => {
          onStartChat(profile.name);
          onClose();
        }}
      >
        <Icon name="spark" cls="xs" />
        <span>{t("library.profile.startHere")}</span>
      </button>
    </div>
  );

  if (isMobile) {
    if (!presence.mounted) return null;
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        ariaLabel={displayTitle}
        detents={["half", "full"]}
        initialDetent="full"
        cls="suite-detail-mobile-sheet"
        header={headerContent}
        footer={footerContent}
        closeLabel={t("common.close")}
      >
        {bodyContent}
      </BottomSheet>
    );
  }

  if (!presence.mounted) return null;

  const sheetNode = (
    <>
      <div className="suite-detail-backdrop" data-state={presence.state} aria-hidden="true" onClick={onClose} />
      <div
        ref={sheetRef}
        className="suite-detail-sheet"
        data-state={presence.state}
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle}
        tabIndex={-1}
      >
        {headerContent}
        {bodyContent}
        {footerContent}
      </div>
    </>
  );

  return typeof document !== "undefined" ? createPortal(sheetNode, document.body) : sheetNode;
}
