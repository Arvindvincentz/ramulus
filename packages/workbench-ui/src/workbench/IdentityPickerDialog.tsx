// Signature Project & Workspace / Worktree Identity Studio (.dlg.wiz.dlg-identity).
// Supports GitHub auto-fetch (default) & manual fetch, 2-char monograms, curated stroke icons,
// emojis, and center-cropped custom image upload — with live hero + sidebar-row preview.
import {
  AVATAR_ICONS,
  AVATAR_TONES,
  type AvatarIconId,
  type AvatarTone,
  deriveMonogram,
  type EntityAvatar as EntityAvatarModel,
  type GitHubRepoRef,
  MAX_AVATAR_DATA_URL_LENGTH,
  normalizeMonogramInput,
  type Project,
  parseGitHubUrlOrRef,
  resolveAvatarTone,
  resolveProjectGitHub,
  suggestMonograms,
  type Workspace,
} from "@ramulus/core";
import {
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type GitHubAvatarStatus, refreshGitHubAvatar } from "../model/github-avatar.ts";
import type { ShellApi } from "../shell/api.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { EntityAvatar } from "../ui/EntityAvatar.tsx";
import { WizardFooter, WizardOptionCard } from "../ui/Wizard.tsx";

type PickerMode = "github" | "monogram" | "icon" | "emoji" | "image";

const CURATED_EMOJIS = [
  "🚀",
  "✨",
  "⚡",
  "🌿",
  "🧩",
  "🛠️",
  "📦",
  "🎨",
  "🧪",
  "📱",
  "🌐",
  "🧠",
  "🤖",
  "📝",
  "📚",
  "🏗️",
  "🧭",
  "🔒",
  "🎯",
  "💎",
  "🌊",
  "🪐",
  "🔥",
  "🦊",
  "🐙",
  "🐳",
  "🦀",
  "🐍",
  "⚛️",
  "🎙️",
  "🎬",
  "💡",
  "🔔",
  "🏷️",
  "🗂️",
  "🧬",
] as const;

const TONE_OPTIONS: readonly AvatarTone[] = ["auto", ...AVATAR_TONES];

async function prepareSquareAvatarImage(file: File): Promise<string | null> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") return null;
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("read failed"));
    reader.readAsDataURL(file);
  }).catch(() => null);
  if (!rawUrl) return null;

  const probe = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode failed"));
    img.src = rawUrl;
  }).catch(() => null);
  if (!probe || probe.naturalWidth < 1 || probe.naturalHeight < 1) return null;

  const target = 192;
  const side = Math.min(probe.naturalWidth, probe.naturalHeight);
  const sx = Math.floor((probe.naturalWidth - side) / 2);
  const sy = Math.floor((probe.naturalHeight - side) / 2);

  const canvas = document.createElement("canvas");
  canvas.width = target;
  canvas.height = target;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(probe, sx, sy, side, side, 0, 0, target, target);

  for (const [mime, quality] of [
    ["image/webp", 0.88],
    ["image/webp", 0.72],
    ["image/jpeg", 0.86],
    ["image/png", undefined],
  ] as const) {
    const encoded = quality !== undefined ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
    if (encoded.startsWith(`data:${mime};base64,`) && encoded.length <= MAX_AVATAR_DATA_URL_LENGTH) {
      return encoded;
    }
  }
  return null;
}

function initialModeFor(avatar: EntityAvatarModel | null | undefined): PickerMode {
  if (!avatar || avatar.kind === "auto" || avatar.kind === "github") return "github";
  return avatar.kind;
}

export interface IdentityPickerTarget {
  kind: "project" | "workspace" | "worktree";
  resourceId?: string;
  name: string;
  branch?: string | null;
  seed?: string;
  detectedGitHub?: GitHubRepoRef | null;
  currentAvatar: EntityAvatarModel | null;
  onSave: (avatar: EntityAvatarModel | null) => Promise<string | null>;
}

export function openIdentityPickerDialog(api: ShellApi, target: IdentityPickerTarget) {
  const t = api.t;
  const titleKey =
    target.kind === "project"
      ? "avatar.titleProject"
      : target.kind === "worktree"
        ? "avatar.titleWorktree"
        : "avatar.titleWorkspace";
  api.overlays.dialog((close) => <IdentityPickerBody api={api} target={target} close={close} />, {
    title: t(titleKey, { name: target.name }),
    cls: "wiz wiz-compact dlg-identity",
  });
}

export function openProjectIdentityDialog(api: ShellApi, project: Project) {
  const workspaces = api.host.getState().workspaces;
  const detectedGitHub = project.personal ? null : resolveProjectGitHub(project, workspaces);
  openIdentityPickerDialog(api, {
    kind: "project",
    resourceId: project.id,
    name: project.name,
    seed: detectedGitHub ? `${detectedGitHub.owner}/${detectedGitHub.repo}` : project.id,
    detectedGitHub,
    currentAvatar: project.avatar ?? null,
    onSave: async (avatar) => {
      const r = await runCommand(api.host, "project.setAvatar", { projectId: project.id, avatar });
      if (!r.error) api.overlays.toast(api.t("avatar.saved", { name: project.name }), { kind: "ok" });
      return r.error;
    },
  });
}

export function openWorkspaceIdentityDialog(api: ShellApi, workspace: Workspace) {
  const isSystem = workspace.role === "home" || workspace.role === "companion";
  openIdentityPickerDialog(api, {
    kind: workspace.worktree ? "worktree" : "workspace",
    resourceId: workspace.id,
    name: workspace.name,
    branch: workspace.branch,
    seed: workspace.worktree
      ? `${workspace.id}:${workspace.branch ?? workspace.name}`
      : (workspace.git?.repoKey ?? workspace.id),
    detectedGitHub: isSystem ? null : (workspace.git?.github ?? null),
    currentAvatar: workspace.avatar ?? null,
    onSave: async (avatar) => {
      const r = await runCommand(api.host, "workspace.setAvatar", { workspaceId: workspace.id, avatar });
      if (!r.error) api.overlays.toast(api.t("avatar.saved", { name: workspace.name }), { kind: "ok" });
      return r.error;
    },
  });
}

function IdentityPickerBody({
  api,
  target,
  close,
}: {
  api: ShellApi;
  target: IdentityPickerTarget;
  close: () => void;
}) {
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  void workspaces;
  const ghInputId = useId();
  const monoInputId = useId();
  const emojiInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isWorktree = target.kind === "worktree";
  const monogramBaseName = isWorktree && target.branch ? target.branch : target.name;
  const defaultMonogram = useMemo(
    () => deriveMonogram(monogramBaseName, { isBranch: isWorktree }),
    [monogramBaseName, isWorktree],
  );
  const suggestions = useMemo(
    () => suggestMonograms(monogramBaseName, { isBranch: isWorktree }),
    [monogramBaseName, isWorktree],
  );

  const initial = target.currentAvatar;
  const [mode, setMode] = useState<PickerMode>(() => initialModeFor(initial));
  const [tone, setTone] = useState<AvatarTone>(() =>
    initial && "tone" in initial && initial.tone ? initial.tone : "auto",
  );

  // GitHub mode state
  const [ghFollowAuto, setGhFollowAuto] = useState<boolean>(() => !initial || initial.kind === "auto");
  const [ghInput, setGhInput] = useState<string>(() => {
    if (initial?.kind === "github") {
      return initial.repo ? `${initial.owner}/${initial.repo}` : initial.owner;
    }
    if (target.detectedGitHub) {
      return `${target.detectedGitHub.owner}/${target.detectedGitHub.repo}`;
    }
    return "";
  });
  const [ghOwner, setGhOwner] = useState<string | null>(() => (initial?.kind === "github" ? initial.owner : null));
  const [ghRepo, setGhRepo] = useState<string | null>(() =>
    initial?.kind === "github" ? (initial.repo ?? null) : null,
  );
  const [ghSnapshot, setGhSnapshot] = useState<{ owner: string; dataUrl: string } | null>(() =>
    initial?.kind === "github" && initial.imageDataUrl
      ? { owner: initial.owner.toLowerCase(), dataUrl: initial.imageDataUrl }
      : null,
  );
  const [ghFetching, setGhFetching] = useState(false);
  const [ghNotice, setGhNotice] = useState<{
    kind: "ok" | "warn" | "err";
    text: string;
    source: "auto" | "manual";
  } | null>(null);
  const [ghLiveStatus, setGhLiveStatus] = useState<GitHubAvatarStatus>("idle");

  // Monogram / Icon / Emoji / Image states
  const [monogramText, setMonogramText] = useState<string>(() =>
    initial?.kind === "monogram" ? initial.text : defaultMonogram,
  );
  const [selectedIcon, setSelectedIcon] = useState<AvatarIconId>(() =>
    initial?.kind === "icon" ? initial.icon : isWorktree ? "branch" : target.kind === "project" ? "tree" : "code",
  );
  const [selectedEmoji, setSelectedEmoji] = useState<string>(() => (initial?.kind === "emoji" ? initial.emoji : "🚀"));
  const [uploadedImage, setUploadedImage] = useState<string | null>(() =>
    initial?.kind === "image" ? initial.dataUrl : null,
  );
  const [dragActive, setDragActive] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const buildDraftAvatar = useCallback((): EntityAvatarModel | null => {
    if (mode === "github") {
      if (ghFollowAuto) {
        return tone === "auto" ? null : { kind: "auto", tone };
      }
      const parsed = ghOwner ? { owner: ghOwner, repo: ghRepo } : parseGitHubUrlOrRef(ghInput);
      if (!parsed) {
        return tone === "auto" ? null : { kind: "auto", tone };
      }
      return {
        kind: "github",
        owner: parsed.owner,
        repo: parsed.repo ?? null,
        ...(ghSnapshot?.owner === parsed.owner.toLowerCase() ? { imageDataUrl: ghSnapshot.dataUrl } : {}),
        ...(tone !== "auto" ? { tone } : {}),
      };
    }
    if (mode === "monogram") {
      const clean = normalizeMonogramInput(monogramText) || defaultMonogram;
      return { kind: "monogram", text: clean, tone };
    }
    if (mode === "icon") {
      return { kind: "icon", icon: selectedIcon, tone };
    }
    if (mode === "emoji") {
      const clean = selectedEmoji.trim() || "🚀";
      return { kind: "emoji", emoji: clean, tone };
    }
    if (mode === "image" && uploadedImage) {
      return { kind: "image", dataUrl: uploadedImage };
    }
    return null;
  }, [
    mode,
    ghFollowAuto,
    tone,
    ghOwner,
    ghRepo,
    ghInput,
    ghSnapshot,
    monogramText,
    defaultMonogram,
    selectedIcon,
    selectedEmoji,
    uploadedImage,
  ]);

  const draftAvatar = useMemo(() => buildDraftAvatar(), [buildDraftAvatar]);
  const isDefault = draftAvatar === null;
  const resolvedTone = resolveAvatarTone(tone, target.seed || target.name);

  const handleFetchGitHub = useCallback(
    async (explicitTarget?: string, forceAuto = false) => {
      if (ghFetching) return;
      const source: "auto" | "manual" = forceAuto ? "auto" : "manual";
      const raw = explicitTarget ?? (forceAuto ? (target.detectedGitHub?.owner ?? "") : ghInput);
      const parsed = parseGitHubUrlOrRef(raw);
      if (!parsed) {
        setGhNotice({ kind: "err", text: t("avatar.github.invalid"), source });
        return;
      }
      setGhFetching(true);
      setGhNotice(null);
      if (!forceAuto) {
        setGhFollowAuto(false);
        setGhOwner(parsed.owner);
        setGhRepo(parsed.repo);
      }
      try {
        const image = await refreshGitHubAvatar(api.host, parsed.owner, target.resourceId);
        if (image) {
          if (!forceAuto) {
            setGhSnapshot(
              image.length <= MAX_AVATAR_DATA_URL_LENGTH ? { owner: parsed.owner.toLowerCase(), dataUrl: image } : null,
            );
          }
          setGhNotice({ kind: "ok", text: t("avatar.github.fetched", { owner: parsed.owner }), source });
        } else {
          setGhNotice({
            kind: "warn",
            text: t("avatar.github.notFound", { owner: parsed.owner }),
            source,
          });
        }
      } catch {
        setGhNotice({
          kind: "warn",
          text: t("avatar.github.notFound", { owner: parsed.owner }),
          source,
        });
      } finally {
        setGhFetching(false);
      }
    },
    [api.host, ghFetching, ghInput, t, target.detectedGitHub?.owner, target.resourceId],
  );

  const handleFile = useCallback(
    async (file: File | null | undefined) => {
      if (!file) return;
      setImageError(null);
      const encoded = await prepareSquareAvatarImage(file);
      if (!encoded) {
        setImageError(t("avatar.image.invalid"));
        return;
      }
      setUploadedImage(encoded);
      setMode("image");
    },
    [t],
  );

  // Support pasting an image from clipboard directly while the Identity Studio is open.
  useEffect(() => {
    const onPaste = (ev: ClipboardEvent) => {
      const files = ev.clipboardData?.files;
      if (!files?.length) return;
      const imageFile = [...files].find((f) => f.type.startsWith("image/") && f.type !== "image/svg+xml");
      if (!imageFile) return;
      ev.preventDefault();
      void handleFile(imageFile);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleFile]);

  const onDrop = (ev: DragEvent<HTMLDivElement>) => {
    ev.preventDefault();
    setDragActive(false);
    const file = ev.dataTransfer.files?.[0];
    void handleFile(file);
  };

  const resetToDefault = () => {
    setMode("github");
    setGhFollowAuto(true);
    setGhOwner(null);
    setGhRepo(null);
    setGhSnapshot(null);
    setTone("auto");
    setGhNotice(null);
    setSubmitError(null);
  };

  const activeStatus = useMemo(() => {
    if (!draftAvatar || draftAvatar.kind === "auto") {
      if (target.detectedGitHub?.owner) {
        if (ghLiveStatus === "loading") {
          return { dot: "loading", text: t("avatar.status.githubLoading", { owner: target.detectedGitHub.owner }) };
        }
        if (ghLiveStatus === "unavailable") {
          return {
            dot: "fallback",
            text: t("avatar.status.githubFallback", {
              owner: target.detectedGitHub.owner,
              text: defaultMonogram,
            }),
          };
        }
        return { dot: "ok", text: t("avatar.status.autoGithub", { owner: target.detectedGitHub.owner }) };
      }
      return { dot: "fallback", text: t("avatar.status.autoFallback", { text: defaultMonogram }) };
    }
    switch (draftAvatar.kind) {
      case "github":
        if (ghFetching || ghLiveStatus === "loading") {
          return { dot: "loading", text: t("avatar.status.githubLoading", { owner: draftAvatar.owner }) };
        }
        if (!draftAvatar.imageDataUrl && ghLiveStatus === "unavailable") {
          return {
            dot: "fallback",
            text: t("avatar.status.githubFallback", { owner: draftAvatar.owner, text: defaultMonogram }),
          };
        }
        return { dot: "ok", text: t("avatar.status.github", { owner: draftAvatar.owner }) };
      case "monogram":
        return { dot: "custom", text: t("avatar.status.monogram", { text: draftAvatar.text }) };
      case "icon":
        return { dot: "custom", text: t("avatar.status.icon") };
      case "emoji":
        return { dot: "custom", text: t("avatar.status.emoji") };
      case "image":
        return { dot: "custom", text: t("avatar.status.image") };
    }
  }, [draftAvatar, target.detectedGitHub?.owner, ghLiveStatus, ghFetching, defaultMonogram, t]);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (mode === "github" && !ghFollowAuto && !ghOwner && !parseGitHubUrlOrRef(ghInput)) {
      setGhNotice({ kind: "err", text: t("avatar.github.invalid"), source: "manual" });
      return;
    }
    if (mode === "image" && !uploadedImage) {
      setImageError(t("avatar.image.invalid"));
      return;
    }
    setBusy(true);
    setSubmitError(null);
    try {
      const err = await target.onSave(draftAvatar);
      if (err) {
        setSubmitError(err);
        return;
      }
      triggerHaptic(api.platform, api.ui, "light");
      close();
    } finally {
      setBusy(false);
    }
  };

  const modes: { id: PickerMode; label: string }[] = [
    { id: "github", label: t("avatar.mode.github") },
    { id: "monogram", label: t("avatar.mode.monogram") },
    { id: "icon", label: t("avatar.mode.icon") },
    { id: "emoji", label: t("avatar.mode.emoji") },
    { id: "image", label: t("avatar.mode.image") },
  ];

  const renderToneStrip = (label: string) => (
    <div className="id-tone-block">
      <span className="lbl">{label}</span>
      <fieldset className="id-tones" aria-label={label}>
        {TONE_OPTIONS.map((item) => {
          const active = tone === item;
          const previewTone = item === "auto" ? resolveAvatarTone("auto", target.seed || target.name) : item;
          return (
            <button
              key={item}
              type="button"
              aria-pressed={active}
              aria-label={t(`avatar.tone.${item}`)}
              data-tip={t(`avatar.tone.${item}`)}
              className={`id-tone-dot tone-${previewTone}${item === "auto" ? " is-auto" : ""}${active ? " is-active" : ""}`}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                setTone(item);
              }}
            >
              {active ? <Icon name="check" cls="xs" /> : item === "auto" ? <Icon name="sparkles" cls="xs" /> : null}
            </button>
          );
        })}
      </fieldset>
    </div>
  );

  return (
    <form className="wiz-form id-studio" onSubmit={(ev) => void submit(ev)}>
      {/* Live Hero + Sidebar Row Preview Stage */}
      <div className={`id-hero tone-${resolvedTone}`}>
        <div className="id-hero-main">
          <div className="id-hero-avatar">
            <EntityAvatar
              avatar={draftAvatar}
              name={monogramBaseName}
              seed={target.seed || target.name}
              githubOwner={target.detectedGitHub?.owner ?? null}
              resourceId={target.resourceId}
              isBranch={isWorktree}
              worktreeBadge={isWorktree}
              size="hero"
              onGitHubStatus={setGhLiveStatus}
            />
          </div>
          <div className="id-hero-meta">
            <div className="id-hero-title-row">
              <b className="ell">{target.name}</b>
              <span className="tag">{t(`avatar.kind.${target.kind}`)}</span>
            </div>
            <div className={`id-hero-status is-${activeStatus.dot}`}>
              <span className="id-status-dot" aria-hidden="true" />
              <span className="ell">{activeStatus.text}</span>
            </div>
            <div className="id-sb-preview">
              <span className="id-sb-preview-lbl">{t("avatar.sidebarPreview")}</span>
              <span className="id-sb-preview-pill">
                <EntityAvatar
                  avatar={draftAvatar}
                  name={monogramBaseName}
                  seed={target.seed || target.name}
                  githubOwner={target.detectedGitHub?.owner ?? null}
                  resourceId={target.resourceId}
                  isBranch={isWorktree}
                  size="sm"
                />
                <span className="ell">{target.name}</span>
                {target.branch ? (
                  <span className="id-sb-preview-br">
                    <Icon name="branch" cls="xs" />
                    <span className="ell">{target.branch}</span>
                  </span>
                ) : null}
              </span>
            </div>
          </div>
        </div>
        {!isDefault ? (
          <button
            type="button"
            className="btn xs ghost id-reset-btn"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              resetToDefault();
            }}
          >
            <Icon name="reset" cls="xs" />
            <span>{t("avatar.resetDefault")}</span>
          </button>
        ) : null}
      </div>

      {/* Mode Switcher */}
      <div className="seg id-modes" role="tablist">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            role="tab"
            aria-selected={mode === m.id}
            className={mode === m.id ? "on" : undefined}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setMode(m.id);
              setSubmitError(null);
            }}
          >
            {m.label}
          </button>
        ))}
      </div>

      {/* Mode Body */}
      <div key={mode} className="wiz-body id-body">
        {mode === "github" ? (
          <>
            <WizardOptionCard
              compact
              selected={ghFollowAuto}
              leading={
                <EntityAvatar
                  avatar={tone === "auto" ? null : { kind: "auto", tone }}
                  name={monogramBaseName}
                  seed={target.seed || target.name}
                  githubOwner={target.detectedGitHub?.owner ?? null}
                  resourceId={target.resourceId}
                  isBranch={isWorktree}
                  size="lg"
                />
              }
              title={t("avatar.github.autoCardTitle")}
              badge={
                target.detectedGitHub ? (
                  <span className="mono">{`${target.detectedGitHub.owner}/${target.detectedGitHub.repo}`}</span>
                ) : undefined
              }
              description={
                target.detectedGitHub
                  ? t("avatar.github.autoCardDetected", {
                      repo: `${target.detectedGitHub.owner}/${target.detectedGitHub.repo}`,
                      text: defaultMonogram,
                    })
                  : t("avatar.github.autoCardMissing", { text: defaultMonogram })
              }
              onSelect={() => {
                setGhFollowAuto(true);
                setGhNotice(null);
              }}
            />

            {target.detectedGitHub && ghFollowAuto ? (
              <div className="id-auto-actions">
                <div className="id-inline-row">
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={ghFetching || ghLiveStatus === "loading"}
                    onClick={() => void handleFetchGitHub(target.detectedGitHub?.owner, true)}
                  >
                    {ghFetching ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                    <span>
                      {ghFetching
                        ? t("avatar.github.fetching")
                        : ghLiveStatus === "unavailable"
                          ? t("avatar.github.retry")
                          : t("avatar.github.refresh")}
                    </span>
                  </button>
                </div>
                {ghNotice?.source === "auto" ? (
                  <div
                    className={`id-gh-notice is-${ghNotice.kind}`}
                    role={ghNotice.kind === "err" ? "alert" : "status"}
                  >
                    <Icon name={ghNotice.kind === "ok" ? "check" : "info"} cls="xs" />
                    <span>{ghNotice.text}</span>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="field">
              <label htmlFor={ghInputId}>{t("avatar.github.inputLabel")}</label>
              <div className="input-wrap">
                <input
                  id={ghInputId}
                  className="mono"
                  value={ghInput}
                  placeholder={t("avatar.github.inputPlaceholder")}
                  onChange={(ev) => {
                    const nextVal = ev.currentTarget.value;
                    setGhInput(nextVal);
                    setGhNotice(null);
                    const parsed = parseGitHubUrlOrRef(nextVal);
                    if (parsed) {
                      setGhFollowAuto(false);
                      setGhOwner(parsed.owner);
                      setGhRepo(parsed.repo);
                    }
                  }}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter") {
                      ev.preventDefault();
                      void handleFetchGitHub();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn sm"
                  disabled={ghFetching || !ghInput.trim()}
                  onClick={() => void handleFetchGitHub()}
                >
                  {ghFetching ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                  <span>{ghFetching ? t("avatar.github.fetching") : t("avatar.github.fetch")}</span>
                </button>
              </div>
              {ghNotice?.source === "manual" ? (
                <div className={`id-gh-notice is-${ghNotice.kind}`} role={ghNotice.kind === "err" ? "alert" : "status"}>
                  <Icon name={ghNotice.kind === "ok" ? "check" : "info"} cls="xs" />
                  <span>{ghNotice.text}</span>
                </div>
              ) : null}
            </div>

            {renderToneStrip(t("avatar.github.fallbackTone"))}
          </>
        ) : null}

        {mode === "monogram" ? (
          <>
            <div className="field">
              <label htmlFor={monoInputId}>{t("avatar.monogram.label")}</label>
              <div className="id-mono-row">
                <input
                  id={monoInputId}
                  className="input id-mono-input"
                  value={monogramText}
                  maxLength={6}
                  placeholder={t("avatar.monogram.placeholder")}
                  onChange={(ev) => setMonogramText(ev.currentTarget.value)}
                  onBlur={() => {
                    const normalized = normalizeMonogramInput(monogramText);
                    setMonogramText(normalized || defaultMonogram);
                  }}
                />
                <fieldset className="id-mono-chips" aria-label={t("avatar.monogram.suggestions")}>
                  {suggestions.map((chip) => {
                    const currentNorm = normalizeMonogramInput(monogramText) || defaultMonogram;
                    return (
                      <button
                        key={chip}
                        type="button"
                        className={`id-mono-chip${currentNorm === chip ? " is-active" : ""}`}
                        onClick={() => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          setMonogramText(chip);
                        }}
                      >
                        {chip}
                      </button>
                    );
                  })}
                </fieldset>
              </div>
            </div>
            {renderToneStrip(t("avatar.tone.label"))}
          </>
        ) : null}

        {mode === "icon" ? (
          <>
            <div className="field">
              <span className="lbl">{t("avatar.icon.label")}</span>
              <fieldset className="id-icon-grid" aria-label={t("avatar.icon.label")}>
                {AVATAR_ICONS.map((ic) => {
                  const active = selectedIcon === ic;
                  return (
                    <button
                      key={ic}
                      type="button"
                      aria-pressed={active}
                      aria-label={ic}
                      className={`id-icon-cell${active ? ` is-active tone-${resolvedTone}` : ""}`}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setSelectedIcon(ic);
                      }}
                    >
                      <Icon name={ic} cls="sm" />
                    </button>
                  );
                })}
              </fieldset>
            </div>
            {renderToneStrip(t("avatar.tone.label"))}
          </>
        ) : null}

        {mode === "emoji" ? (
          <>
            <div className="field">
              <label htmlFor={emojiInputId}>{t("avatar.emoji.label")}</label>
              <input
                id={emojiInputId}
                className="input id-emoji-input"
                value={selectedEmoji}
                maxLength={12}
                placeholder={t("avatar.emoji.placeholder")}
                onChange={(ev) => setSelectedEmoji(ev.currentTarget.value)}
              />
              <fieldset className="id-emoji-grid" aria-label={t("avatar.emoji.label")}>
                {CURATED_EMOJIS.map((em) => {
                  const active = selectedEmoji.trim() === em;
                  return (
                    <button
                      key={em}
                      type="button"
                      aria-pressed={active}
                      className={`id-emoji-cell${active ? " is-active" : ""}`}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setSelectedEmoji(em);
                      }}
                    >
                      <span>{em}</span>
                    </button>
                  );
                })}
              </fieldset>
            </div>
            {renderToneStrip(t("avatar.tone.label"))}
          </>
        ) : null}

        {mode === "image" ? (
          <div className="field">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              hidden
              onChange={(ev: ChangeEvent<HTMLInputElement>) => {
                void handleFile(ev.currentTarget.files?.[0]);
                ev.currentTarget.value = "";
              }}
            />
            <section
              aria-label={t("avatar.image.dropTitle")}
              className={`id-dropzone${dragActive ? " is-drag" : ""}${uploadedImage ? " has-img" : ""}`}
              onDragOver={(ev) => {
                ev.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={onDrop}
            >
              {uploadedImage ? (
                <div className="id-drop-preview">
                  <img src={uploadedImage} alt="" className="id-drop-thumb" />
                  <div className="id-drop-acts">
                    <button type="button" className="btn sm" onClick={() => fileInputRef.current?.click()}>
                      <Icon name="camera" cls="xs" />
                      <span>{t("avatar.image.replace")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() => {
                        setUploadedImage(null);
                        setImageError(null);
                      }}
                    >
                      <Icon name="trash" cls="xs" />
                      <span>{t("avatar.image.remove")}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className="id-drop-trigger" onClick={() => fileInputRef.current?.click()}>
                  <span className="id-drop-ic" aria-hidden="true">
                    <Icon name="camera" cls="md" />
                  </span>
                  <b>{t("avatar.image.dropTitle")}</b>
                  <span>{t("avatar.image.dropSub")}</span>
                </button>
              )}
            </section>
            {imageError ? (
              <div className="err" role="alert">
                <Icon name="info" cls="xs" />
                <span>{imageError}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {submitError ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{submitError}</span>
          </div>
        ) : null}
      </div>

      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("avatar.save")}
        primaryDisabled={busy || (mode === "image" && !uploadedImage)}
      />
    </form>
  );
}
