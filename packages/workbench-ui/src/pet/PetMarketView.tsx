// Unified Pet v2.0 Marketplace View (implements PetMarketViewProps from ./market-types.ts):
// Top centered pill search, instant fuzzy filtering across categories, context banner,
// one-click Install for <petName> vs Host-Shared, .dlg.wiz preflight & param wizard,
// desktop drag-drop (.ramulus-pet-pack.json / Skill .md), and sanitized Export Pet Template.
import "./pet-dest-styles.ts";
import type { PetMarketPreflightResult } from "@ramulus/client";
import {
  type ComposioStatus,
  DEFAULT_PET_APPEARANCE,
  type LibraryMcp,
  type PetAppearance,
  type PetLibraryBinding,
  type PetMarketPack,
  PetMarketPack as PetMarketPackSchema,
  type PetRef,
} from "@ramulus/core";
import { scanMemorySecrets } from "@ramulus/pet";
import { type ChangeEvent, type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ComposioLoginWizard, ConnectorsPanel } from "../destinations/library/ConnectorsPanel.tsx";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { copyClientText, openExternalUrl, saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { ServiceBrandIcon } from "../ui/ServiceBrandIcon.tsx";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { fuzzyMarketScore, PetMarketPackCard, packDisplayDescription, packDisplayTitle } from "./MarketCard.tsx";
import type { PetMarketFilterCategory, PetMarketViewProps } from "./market-types.ts";
import { PetAvatar } from "./PetAvatar.tsx";
import { usePetMarket, usePetSummary } from "./use-pet.ts";

type MarketFilterTab = PetMarketFilterCategory | "featured" | "installed" | "updates";

interface FilterTabDef {
  id: MarketFilterTab;
  icon: IconName;
  labelKey: string;
}

const FILTER_TABS: readonly FilterTabDef[] = [
  { id: "all", icon: "panels", labelKey: "pet.market.cat.all" },
  { id: "featured", icon: "spark", labelKey: "pet.market.cat.featured" },
  { id: "connector", icon: "link", labelKey: "pet.market.cat.connector" },
  { id: "petTemplate", icon: "pet", labelKey: "pet.market.cat.petTemplate" },
  { id: "triggerPreset", icon: "calendarClock", labelKey: "pet.market.cat.triggerPreset" },
  { id: "notificationPreset", icon: "volume", labelKey: "pet.market.cat.notificationPreset" },
  { id: "mcp", icon: "suites", labelKey: "pet.market.cat.mcp" },
  { id: "skill", icon: "sparkles", labelKey: "pet.market.cat.skill" },
  { id: "petSkin", icon: "design", labelKey: "pet.market.cat.petSkin" },
  { id: "preview", icon: "read", labelKey: "pet.market.cat.preview" },
  { id: "installed", icon: "check", labelKey: "pet.market.cat.installed" },
  { id: "updates", icon: "reload", labelKey: "pet.market.cat.updates" },
];

interface LocalDropPack {
  kind: "pack" | "skill";
  fileName: string;
  pack: PetMarketPack;
  skillText?: string;
  reused: Array<{ kind: string; id: string; name: string; reason: string }>;
  created: Array<{ kind: string; name: string; detail: string }>;
  conflicts: Array<{ kind: string; name: string; reason: string }>;
  warnings: string[];
}

function normalizePreflightReused(
  items: readonly ({ kind: string; id?: string | undefined; name: string; reason: string } | string)[],
): Array<{ kind: string; id: string; name: string; reason: string }> {
  return items.map((item, idx) =>
    typeof item === "string"
      ? { kind: "item", id: `${idx}`, name: item, reason: item }
      : { ...item, id: item.id ?? `${idx}` },
  );
}

function normalizePreflightCreated(
  items: readonly ({ kind: string; name: string; detail: string } | string)[],
): Array<{ kind: string; name: string; detail: string }> {
  return items.map((item) => (typeof item === "string" ? { kind: "item", name: item, detail: item } : item));
}

function parseSkillMarkdownPack(
  fileName: string,
  text: string,
  fallbackDesc: string,
): { slug: string; title: string; description: string; body: string } {
  const fmMatch = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  const fm = fmMatch?.[1] ?? "";
  const body = fmMatch?.[2] ?? text;
  const nameLine = fm
    .match(/^name:\s*(.+)$/m)?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, "");
  const descLine = fm
    .match(/^description:\s*(.+)$/m)?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, "");
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const baseName = fileName.replace(/\.(md|markdown)$/i, "").replace(/^SKILL$/i, "custom-skill");
  const slug =
    (nameLine || baseName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "custom-skill";
  return {
    slug,
    title: nameLine || heading || baseName,
    description: descLine || body.trim().split("\n")[0]?.slice(0, 180) || fallbackDesc,
    body: text,
  };
}

function downloadPackJson(pack: PetMarketPack): void {
  void saveClientFile({
    filename: `${pack.slug || "pet-template"}.ramulus-pet-pack.json`,
    text: JSON.stringify(pack, null, 2),
    mimeType: "application/json",
  });
}

export function PetMarketView({
  hostId,
  petId,
  petName,
  initialCategory = "all",
  onAdopted,
  onOpenWizard,
  onOpenTalk,
  onExportedTemplate,
  className = "",
}: PetMarketViewProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const hostStore = useHostStore();
  const library = useHostTree((s) => s.library);
  const host = useHostTree((s) => s.host);
  const hostSources = useHostTree((s) => s.hostSources);
  const oauthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const targetRef: PetRef | null = useMemo(
    () => (hostId && petId ? { hostId, dataEpoch: "", petId } : null),
    [hostId, petId],
  );
  const summary = usePetSummary(targetRef);

  const [category, setCategory] = useState<MarketFilterTab>(initialCategory);
  const [search, setSearch] = useState("");
  const [debouncedLiveQ, setDebouncedLiveQ] = useState("");
  const [installTarget, setInstallTarget] = useState<"host_shared" | "pet_scoped">(
    petId ? "pet_scoped" : "host_shared",
  );
  const [composioStatus, setComposioStatus] = useState<ComposioStatus | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCategory(initialCategory);
  }, [initialCategory]);

  const loadComposioStatus = useCallback(() => {
    if (!hostStore.client.libraryComposioStatus) return;
    void hostStore.client
      .libraryComposioStatus({ refresh: false })
      .then((next) => setComposioStatus(next))
      .catch(() => undefined);
  }, [hostStore.client]);

  useEffect(() => {
    void oauthSeq;
    loadComposioStatus();
  }, [loadComposioStatus, oauthSeq]);

  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed.length < 2) {
      setDebouncedLiveQ("");
      return;
    }
    const timer = setTimeout(() => setDebouncedLiveQ(trimmed), 320);
    return () => clearTimeout(timer);
  }, [search]);

  const { packs, loading, error, refresh, preflight, installPack, exportTemplate } = usePetMarket(petId, {
    ...(debouncedLiveQ ? { q: debouncedLiveQ, live: true } : {}),
  });

  const effectivePetName = petName || summary.name || "Ramulus";
  const hostLabel = useMemo(() => {
    if (hostId) {
      const matched = hostSources?.find((s) => s.host?.id === hostId || s.key === hostId);
      if (matched) return matched.alias ?? matched.name ?? matched.host?.name ?? hostId;
    }
    return summary.hostName || host?.name || "Host";
  }, [host?.name, hostId, hostSources, summary.hostName]);

  const counts = useMemo(() => {
    const map: Record<MarketFilterTab, number> = {
      all: packs.length,
      featured: 0,
      connector: 0,
      petTemplate: 0,
      triggerPreset: 0,
      notificationPreset: 0,
      mcp: 0,
      skill: 0,
      petSkin: 0,
      preview: 0,
      installed: 0,
      updates: 0,
    };
    for (const p of packs) {
      map[p.category] = (map[p.category] ?? 0) + 1;
      if (p.author === "Ramulus" || p.tags.includes("featured") || p.tags.includes("starter")) {
        map.featured += 1;
      }
      if (p.installedTarget !== "none") map.installed += 1;
      if (p.hasUpdate) map.updates += 1;
    }
    return map;
  }, [packs]);

  const visiblePacks = useMemo(() => {
    let list = packs;
    if (category === "featured") {
      list = list.filter((p) => p.author === "Ramulus" || p.tags.includes("featured") || p.tags.includes("starter"));
    } else if (category === "installed") {
      list = list.filter((p) => p.installedTarget !== "none");
    } else if (category === "updates") {
      list = list.filter((p) => p.hasUpdate);
    } else if (category !== "all") {
      list = list.filter((p) => p.category === category);
    }

    const q = search.trim();
    if (!q) return list;
    return list
      .map((pack) => {
        const payloadName = typeof pack.payload.name === "string" ? pack.payload.name : undefined;
        const triggerSource =
          pack.payload.trigger && typeof pack.payload.trigger === "object"
            ? (pack.payload.trigger as { source?: { type?: string } }).source?.type
            : undefined;
        const score = fuzzyMarketScore(
          [
            pack.title,
            pack.titleZh,
            pack.slug,
            pack.description,
            pack.descriptionZh,
            pack.author,
            pack.category,
            payloadName,
            triggerSource,
            ...pack.tags,
          ],
          q,
        );
        return { pack, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.pack);
  }, [category, packs, search]);

  const openPreflightWizard = useCallback(
    (pack: PetMarketPack, initialTarget: "host_shared" | "pet_scoped", opts?: { autoInstallOAuth?: boolean }) => {
      api.overlays.dialog(
        (close) => (
          <MarketPreflightWizardBody
            pack={pack}
            petId={petId}
            petName={effectivePetName}
            initialTarget={initialTarget}
            autoInstallOAuth={opts?.autoInstallOAuth}
            preflightFn={preflight}
            installFn={installPack}
            {...(onAdopted ? { onAdopted } : {})}
            {...(onOpenTalk ? { onOpenTalk } : {})}
            close={close}
          />
        ),
        {
          title: t("pet.market.preflight.title"),
          cls: "wiz",
        },
      );
    },
    [api.overlays, effectivePetName, installPack, onAdopted, onOpenTalk, petId, preflight, t],
  );

  const launchComposioAppConnect = useCallback(
    async (slug: string, displayName: string) => {
      if (!hostStore.client.libraryComposioAppConnect) {
        setCategory("connector");
        return;
      }
      try {
        const res = await hostStore.client.libraryComposioAppConnect({ toolkit: slug });
        if (res.status === "connected") {
          api.overlays.toast(t("library.connectors.appConnectedToast", { app: displayName }), { kind: "ok" });
          loadComposioStatus();
          void refresh();
          return;
        }
        if (res.redirectUrl) {
          openExternalUrl(res.redirectUrl, api.platform);
          api.overlays.toast(t("library.connectors.handoffTitle", { app: displayName }), { kind: "info" });
          loadComposioStatus();
          return;
        }
        setCategory("connector");
      } catch (err) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    },
    [api.overlays, api.platform, hostStore.client, loadComposioStatus, refresh, t],
  );

  const openQuickComposioLogin = useCallback(
    (pendingApp?: { slug: string; name: string } | null) => {
      api.overlays.dialog(
        (close) => (
          <ComposioLoginWizard
            scope={{
              kind: "pet",
              petId: petId ?? "",
              petName: effectivePetName,
              petTarget: installTarget,
            }}
            pendingApp={pendingApp}
            autoStartOAuth
            onConnected={(nextStatus, triggerToolkit) => {
              setComposioStatus(nextStatus);
              void refresh();
              if (triggerToolkit) {
                void launchComposioAppConnect(triggerToolkit, pendingApp?.name || triggerToolkit);
              }
            }}
            close={close}
          />
        ),
        {
          title: t("library.connectors.composioTitle"),
          cls: "wiz conn-login-dialog",
        },
      );
    },
    [api.overlays, effectivePetName, installTarget, launchComposioAppConnect, petId, refresh, t],
  );

  const handleInstallClick = useCallback(
    async (pack: PetMarketPack, target: "host_shared" | "pet_scoped") => {
      triggerHaptic(api.platform, api.ui, "selection");
      if (pack.category === "connector") {
        setInstallTarget(target);
        const toolkit =
          typeof pack.payload.composioToolkit === "string" && pack.payload.composioToolkit.trim()
            ? pack.payload.composioToolkit.trim()
            : pack.slug === "composio"
              ? null
              : pack.slug;
        if (!composioStatus?.connected) {
          openQuickComposioLogin(toolkit ? { slug: toolkit, name: packDisplayTitle(pack, locale) } : null);
          return;
        }
        if (toolkit) {
          await launchComposioAppConnect(toolkit, packDisplayTitle(pack, locale));
          return;
        }
        setSearch("");
        setCategory("connector");
        return;
      }

      const needsWizardInput =
        pack.category === "petTemplate" ||
        pack.category === "triggerPreset" ||
        Boolean(pack.requiredEnv && pack.requiredEnv.length > 0);
      if (needsWizardInput) {
        openPreflightWizard(pack, target);
        return;
      }

      // Zero-env OAuth MCP -> 1-click install + immediate browser sign-in
      if (pack.category === "mcp" && pack.authKind === "oauth") {
        openPreflightWizard(pack, target, { autoInstallOAuth: true });
        return;
      }

      // Zero-config Skill / Skin / Preview / Notification / HTTP or stdio MCP -> true 1-click instant install!
      const title = packDisplayTitle(pack, locale);
      try {
        const res = await installPack(pack.id, target);
        if (res.error) {
          api.overlays.toast(res.error, { kind: "err" });
          return;
        }
        api.overlays.toast(t("pet.market.installedToast", { title }), { kind: "ok" });
        onAdopted?.(pack, target);
      } catch (err) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    },
    [
      api.overlays,
      api.platform,
      api.ui,
      composioStatus?.connected,
      installPack,
      launchComposioAppConnect,
      locale,
      onAdopted,
      openPreflightWizard,
      openQuickComposioLogin,
      t,
    ],
  );

  const handleCustomizeClick = useCallback(
    (pack: PetMarketPack, target: "host_shared" | "pet_scoped") => {
      if (onOpenWizard) {
        onOpenWizard(pack, target);
        return;
      }
      openPreflightWizard(pack, target);
    },
    [onOpenWizard, openPreflightWizard],
  );

  const openExportWizard = useCallback(() => {
    if (!petId) return;
    api.overlays.dialog(
      (close) => (
        <ExportTemplateWizardBody
          petId={petId}
          petName={effectivePetName}
          previewAppearance={summary.appearance ?? DEFAULT_PET_APPEARANCE}
          exportFn={exportTemplate}
          onExported={(packId) => {
            onExportedTemplate?.(packId);
            void refresh();
          }}
          close={close}
        />
      ),
      {
        title: t("pet.market.exportTitle"),
        cls: "wiz",
      },
    );
  }, [api.overlays, effectivePetName, exportTemplate, onExportedTemplate, petId, refresh, summary.appearance, t]);

  const openLocalDropPreflight = useCallback(
    (dropPack: LocalDropPack) => {
      api.overlays.dialog(
        (close) => (
          <LocalDropPreflightWizardBody
            drop={dropPack}
            petId={petId}
            petName={effectivePetName}
            existingPacks={packs}
            installFn={installPack}
            onDone={() => void refresh()}
            close={close}
          />
        ),
        {
          title: t("pet.market.preflight.title"),
          cls: "wiz",
        },
      );
    },
    [api.overlays, effectivePetName, installPack, packs, petId, refresh, t],
  );

  const handlePickedFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      const lower = file.name.toLowerCase();

      if (lower.endsWith(".json")) {
        try {
          const rawText = await file.text();
          const secretScan = scanMemorySecrets(rawText);
          const parsedJson = JSON.parse(rawText) as unknown;
          const validated = PetMarketPackSchema.safeParse(parsedJson);
          if (!validated.success) {
            api.overlays.toast(t("pet.market.invalidPackFormat" as Parameters<typeof t>[0]), { kind: "err" });
            return;
          }
          const pack = validated.data;
          const reused: LocalDropPack["reused"] = [];
          const created: LocalDropPack["created"] = [];
          const conflicts: LocalDropPack["conflicts"] = [];
          const warnings: string[] = [];

          if (!secretScan.ok) {
            conflicts.push({
              kind: "security",
              name: file.name,
              reason: t("pet.market.secretDetected", { reason: secretScan.reason ?? "" }),
            });
          }
          const matchingLib = library.find(
            (e) =>
              (pack.category === "skill" && e.resource.kind === "skill" && e.resource.name === pack.slug) ||
              (pack.category === "mcp" && e.resource.kind === "mcp" && e.resource.name === pack.slug),
          );
          if (matchingLib) {
            reused.push({
              kind: matchingLib.resource.kind,
              id: matchingLib.id,
              name: matchingLib.resource.name,
              reason: t("pet.market.reuseExistingEntry"),
            });
          } else {
            created.push({
              kind: pack.category,
              name: pack.title,
              detail: `${pack.category} · ${pack.slug}`,
            });
          }
          openLocalDropPreflight({
            kind: "pack",
            fileName: file.name,
            pack,
            reused,
            created,
            conflicts,
            warnings,
          });
        } catch (err) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
        return;
      }

      if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
        try {
          const rawText = await file.text();
          const secretScan = scanMemorySecrets(rawText);
          const meta = parseSkillMarkdownPack(file.name, rawText, t("pet.market.importedSkillDesc"));
          const existingSkill = library.find((e) => e.resource.kind === "skill" && e.resource.name === meta.slug);
          const pack: PetMarketPack = {
            id: `local_skill_${meta.slug}`,
            category: "skill",
            slug: meta.slug,
            title: meta.title,
            description: meta.description,
            author: t("pet.market.localFileAuthor"),
            version: "1.0.0",
            tags: ["skill", "local"],
            iconKind: "tile",
            iconRef: "sparkles",
            installedTarget: existingSkill ? "host_shared" : "none",
            hasUpdate: false,
            payload: {
              name: meta.slug,
              description: meta.description,
              text: meta.body,
            },
          };
          openLocalDropPreflight({
            kind: "skill",
            fileName: file.name,
            pack,
            skillText: meta.body,
            reused: existingSkill
              ? [
                  {
                    kind: "skill",
                    id: existingSkill.id,
                    name: meta.slug,
                    reason: t("pet.market.sameSlugExists"),
                  },
                ]
              : [],
            created: existingSkill
              ? []
              : [{ kind: "skill", name: meta.slug, detail: t("pet.market.createSkillInLibrary") }],
            conflicts: !secretScan.ok
              ? [
                  {
                    kind: "security",
                    name: meta.slug,
                    reason: t("pet.market.secretDetected", { reason: secretScan.reason ?? "" }),
                  },
                ]
              : [],
            warnings: [],
          });
        } catch (err) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
        return;
      }

      api.overlays.toast(t("pet.market.dropSupportedTypes" as Parameters<typeof t>[0]), { kind: "err" });
    },
    [api, library, openLocalDropPreflight, t],
  );

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    void handlePickedFile(file);
  };

  const handleDragEnter = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDraggingOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDraggingOver(false);
    const file = e.dataTransfer?.files?.[0];
    void handlePickedFile(file);
  };

  const tabLabel = (tab: FilterTabDef): string => t(tab.labelKey as Parameters<typeof t>[0]);
  const visibleTabs = useMemo(
    () => FILTER_TABS.filter((tab) => tab.id !== "updates" || counts.updates > 0 || category === "updates"),
    [category, counts.updates],
  );
  const connectedApps = useMemo(
    () => (composioStatus?.toolkits ?? []).filter((tk) => tk.status === "connected"),
    [composioStatus?.toolkits],
  );

  return (
    <section
      className={`mkt-root${draggingOver ? " is-drop-over" : ""}${className ? ` ${className}` : ""}`}
      data-pet-market="true"
      aria-label={t("pet.market.dropZoneTitle")}
      onDragEnter={handleDragEnter}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
      }}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.md,.markdown"
        aria-label={t("pet.market.dropPickBtn")}
        style={{ display: "none" }}
        onChange={handleFileChange}
      />

      {draggingOver ? (
        <div className="mkt-drop-overlay" aria-hidden="true">
          <div className="mkt-drop-overlay-card">
            <span className="mkt-tile tone-accent" style={{ width: 44, height: 44 }}>
              <Icon name="importData" cls="sm" />
            </span>
            <strong>{t("pet.market.dropZoneTitle")}</strong>
            <span>{t("pet.market.dropZoneSub")}</span>
          </div>
        </div>
      ) : null}

      {/* Top Centered Pill Search + Category Filter Pills */}
      <header className="mkt-search-hero">
        <div className="mkt-search-pill">
          <Icon name="search" cls="sm" />
          <input
            type="search"
            aria-label={t("pet.market.search")}
            placeholder={t("pet.market.search")}
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
          {search ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("pet.market.clearSearch")}
              onClick={() => setSearch("")}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>

        <div className="mkt-cats" role="tablist" aria-label={t("pet.market.title")}>
          {visibleTabs.map((tab) => {
            const active = category === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`mkt-cat-pill${active ? " is-active" : ""}`}
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  setCategory(tab.id);
                }}
              >
                <Icon name={tab.icon} cls="xs" />
                <span>{tabLabel(tab)}</span>
                <span className="mkt-cat-count num">{counts[tab.id] ?? 0}</span>
              </button>
            );
          })}
        </div>
      </header>

      {/* Context Banner: Assembling for <petName> · <host> + Unified Scope Toggle + Import/Export */}
      <section className="mkt-ctx-banner" aria-label={t("pet.market.title")}>
        <div className="mkt-ctx-identity">
          <span className="mkt-ctx-avatar">
            <PetAvatar appearance={summary.appearance ?? DEFAULT_PET_APPEARANCE} state={summary.pose} size={32} />
          </span>
          <div className="mkt-ctx-copy">
            <strong>
              {(t as (key: string, values?: Record<string, string | number>) => string)(
                "pet.market.contextAssembling",
                {
                  petName: effectivePetName,
                  hostLabel,
                },
              )}
            </strong>
            <span>{t("pet.market.contextSub" as Parameters<typeof t>[0])}</span>
          </div>
        </div>
        <div className="mkt-ctx-acts">
          {petId ? (
            <fieldset className="conn-pet-scope" aria-label={t("pet.market.installScope")}>
              <button
                type="button"
                aria-pressed={installTarget === "pet_scoped"}
                className={`conn-pill${installTarget === "pet_scoped" ? " is-on" : ""}`}
                onClick={() => setInstallTarget("pet_scoped")}
              >
                {t("pet.market.targetThisPet", { name: effectivePetName })}
              </button>
              <button
                type="button"
                aria-pressed={installTarget === "host_shared"}
                className={`conn-pill${installTarget === "host_shared" ? " is-on" : ""}`}
                onClick={() => setInstallTarget("host_shared")}
              >
                {t("pet.market.targetAllPets")}
              </button>
            </fieldset>
          ) : null}
          <button
            type="button"
            className="btn sm ghost"
            title={t("pet.market.dropZoneTitle")}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="importData" cls="xs" />
            <span>{t("pet.market.dropPickBtn")}</span>
          </button>
          {petId ? (
            <button type="button" className="btn sm" onClick={openExportWizard}>
              <Icon name="download" cls="xs" />
              <span>{t("pet.market.exportBtn")}</span>
            </button>
          ) : null}
        </div>
      </section>

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
          <button type="button" className="btn sm" onClick={() => void refresh()}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {/* Connectors Full Interactive Surface when Connectors tab is active */}
      {category === "connector" && !search.trim() ? (
        <ConnectorsPanel
          scope={{
            kind: "pet",
            petId: petId ?? "",
            petName: effectivePetName,
            petTarget: installTarget,
            onChangePetTarget: setInstallTarget,
          }}
          onChanged={() => {
            loadComposioStatus();
            void refresh();
          }}
          {...(onOpenTalk ? { onOpenTalk } : {})}
        />
      ) : (
        <>
          {/* Live Connected Apps Quick Strip on All / Featured */}
          {(category === "all" || category === "featured") && !search.trim() ? (
            <section
              className={`mkt-conn-strip${composioStatus?.connected ? " is-connected" : ""}`}
              aria-label={t("library.connectors.composioTitle")}
            >
              <div className="mkt-conn-strip-main">
                <div className="mkt-conn-strip-icons" aria-hidden="true">
                  {composioStatus?.connected && connectedApps.length > 0
                    ? connectedApps
                        .slice(0, 6)
                        .map((tk) => (
                          <ServiceBrandIcon
                            key={tk.slug}
                            name={tk.iconRef || tk.slug}
                            size={28}
                            className="conn-mini-tile"
                          />
                        ))
                    : (["composio", "gmail", "google-calendar", "google-drive", "slack", "notion"] as const).map(
                        (slug) => <ServiceBrandIcon key={slug} name={slug} size={28} className="conn-mini-tile" />,
                      )}
                </div>
                <div className="mkt-conn-strip-copy">
                  <strong>
                    {composioStatus?.connected
                      ? connectedApps.length > 0
                        ? t("pet.market.connStripReadyApps", { pet: effectivePetName, count: connectedApps.length })
                        : t("pet.market.connStripReady", { pet: effectivePetName })
                      : t("pet.market.connStripTitle", { pet: effectivePetName })}
                  </strong>
                  <span>
                    {composioStatus?.connected
                      ? connectedApps.length > 0
                        ? connectedApps
                            .slice(0, 5)
                            .map((a) => a.name)
                            .join(" · ")
                        : t("library.connectors.connectedSub")
                      : t("pet.market.connStripSub")}
                  </span>
                </div>
              </div>
              <div className="mkt-conn-strip-acts">
                {composioStatus?.connected ? (
                  <>
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setCategory("connector");
                      }}
                    >
                      <Icon name="link" cls="xs" />
                      <span>{t("pet.cfg.manageConnectors")}</span>
                    </button>
                    {onOpenTalk && connectedApps.length > 0 ? (
                      <button type="button" className="btn sm ghost" onClick={onOpenTalk}>
                        <Icon name="pet" cls="xs" />
                        <span>{t("pet.market.chatWithPet", { pet: effectivePetName })}</span>
                      </button>
                    ) : null}
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        openQuickComposioLogin();
                      }}
                    >
                      <Icon name="link" cls="xs" />
                      <span>{t("library.connectors.connectCta")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setCategory("connector");
                      }}
                    >
                      <span>{t("pet.market.connStripCta")}</span>
                    </button>
                  </>
                )}
              </div>
            </section>
          ) : null}

          {/* Card Grid */}
          {loading && packs.length === 0 ? (
            <div className="mkt-empty" role="status">
              <span className="spin" />
              <p>{t("plans.loading")}</p>
            </div>
          ) : visiblePacks.length === 0 ? (
            <div className="mkt-empty">
              <Icon name="search" cls="md" />
              <strong>{t("pet.market.empty")}</strong>
              {search.trim() || category !== "all" ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setSearch("");
                    setCategory("all");
                  }}
                >
                  {t("pet.market.clearSearch")}
                </button>
              ) : null}
            </div>
          ) : (
            <div className="mkt-grid">
              {visiblePacks.map((pack) => (
                <PetMarketPackCard
                  key={pack.id}
                  pack={pack}
                  petName={effectivePetName}
                  hasPet={Boolean(petId)}
                  activeTarget={installTarget}
                  busy={installingId === pack.id}
                  onInstall={(p, target) => {
                    setInstallingId(p.id);
                    void handleInstallClick(p, target).finally(() => setInstallingId(null));
                  }}
                  onOpenWizard={handleCustomizeClick}
                />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ── Guided .dlg.wiz Preflight & Parameter Wizard ─────────────────────────────

function MarketPreflightWizardBody({
  pack,
  petId,
  petName,
  initialTarget,
  autoInstallOAuth = false,
  preflightFn,
  installFn,
  onAdopted,
  onOpenTalk,
  close,
}: {
  pack: PetMarketPack;
  petId: string | null;
  petName: string;
  initialTarget: "host_shared" | "pet_scoped";
  autoInstallOAuth?: boolean | undefined;
  preflightFn: (packId: string, target: "host_shared" | "pet_scoped") => Promise<PetMarketPreflightResult | null>;
  installFn: (
    packId: string,
    target: "host_shared" | "pet_scoped",
    options?: Record<string, unknown>,
  ) => Promise<{ receipt?: { result?: Record<string, unknown> | null } | null; error: string | null }>;
  onAdopted?: ((pack: PetMarketPack, target: "host_shared" | "pet_scoped") => void) | undefined;
  onOpenTalk?: (() => void) | undefined;
  close: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const hostStore = useHostStore();
  const oauthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const oauthEvent = useHostTree((s) => s.mcpOAuthEvent);
  const title = packDisplayTitle(pack, locale);
  const description = packDisplayDescription(pack, locale);

  const supportsHostShared =
    pack.category === "connector" ||
    pack.category === "skill" ||
    pack.category === "mcp" ||
    pack.category === "notificationPreset";
  const supportsPetScoped = Boolean(petId) || pack.category === "petTemplate";

  const [target, setTarget] = useState<"host_shared" | "pet_scoped">(
    initialTarget === "host_shared" && supportsHostShared
      ? "host_shared"
      : supportsPetScoped
        ? "pet_scoped"
        : "host_shared",
  );
  const [templateName, setTemplateName] = useState(title);
  const [createNewPet, setCreateNewPet] = useState(pack.category === "petTemplate" && !petId);
  const [triggerSlug, setTriggerSlug] = useState(pack.category === "triggerPreset" ? pack.slug : "");
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});

  const [preflightData, setPreflightData] = useState<PetMarketPreflightResult | null>(null);
  const [loadingPreflight, setLoadingPreflight] = useState(!autoInstallOAuth);
  const [busy, setBusy] = useState(Boolean(autoInstallOAuth));
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(Boolean(autoInstallOAuth));
  const [installedEntryId, setInstalledEntryId] = useState<string | null>(pack.entryId ?? null);
  const [oauthState, setOauthState] = useState<"idle" | "waiting" | "connected">(
    pack.oauthConnected ? "connected" : autoInstallOAuth ? "waiting" : "idle",
  );
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [oauthBusy, setOauthBusy] = useState(Boolean(autoInstallOAuth));
  const [oauthToolCount, setOauthToolCount] = useState<number | null>(pack.toolCount ?? null);
  const oauthStartSeqRef = useRef(oauthSeq);
  const autoOAuthRanRef = useRef(false);

  useEffect(() => {
    if (oauthState !== "waiting") return;
    if (oauthSeq <= oauthStartSeqRef.current || !oauthEvent) return;
    const mcpName = typeof pack.payload.mcpName === "string" ? pack.payload.mcpName : pack.slug;
    const matches =
      (installedEntryId && oauthEvent.entryId === installedEntryId) ||
      oauthEvent.name.toLowerCase() === mcpName.toLowerCase();
    if (!matches) return;
    if (oauthEvent.status === "error") {
      setError(oauthEvent.error || t("library.connectors.oauthFailed"));
      setOauthState("idle");
      return;
    }
    if (oauthEvent.status === "connected") {
      setOauthState("connected");
      if (oauthEvent.toolCount != null) setOauthToolCount(oauthEvent.toolCount);
      setError(null);
    }
  }, [installedEntryId, oauthEvent, oauthSeq, oauthState, pack.payload.mcpName, pack.slug, t]);

  useEffect(() => {
    if (autoInstallOAuth) return;
    let active = true;
    setLoadingPreflight(true);
    setError(null);
    void preflightFn(pack.id, target)
      .then((res) => {
        if (active) setPreflightData(res);
      })
      .catch((err) => {
        if (active) setError(formatUserError(err, t));
      })
      .finally(() => {
        if (active) setLoadingPreflight(false);
      });
    return () => {
      active = false;
    };
  }, [autoInstallOAuth, pack.id, preflightFn, t, target]);

  const startOAuthSignIn = useCallback(
    async (overrideEntryId?: string | null) => {
      const targetEntryId = overrideEntryId ?? installedEntryId;
      if (!targetEntryId || !hostStore.client.libraryMcpOAuthStart) return;
      setOauthBusy(true);
      setError(null);
      oauthStartSeqRef.current = oauthSeq;
      try {
        const flow = await hostStore.client.libraryMcpOAuthStart(targetEntryId);
        setOauthUrl(flow.authUrl);
        setOauthState("waiting");
        openExternalUrl(flow.authUrl, api.platform);
      } catch (err) {
        setError(formatUserError(err, t));
        setOauthState("idle");
      } finally {
        setOauthBusy(false);
      }
    },
    [api.platform, hostStore.client, installedEntryId, oauthSeq, t],
  );

  // True 1-click OAuth MCP connect in Pet Market: install + open browser immediately
  useEffect(() => {
    if (!autoInstallOAuth || autoOAuthRanRef.current) return;
    autoOAuthRanRef.current = true;
    void (async () => {
      setBusy(true);
      try {
        const res = await installFn(pack.id, target);
        if (res.error) {
          setError(res.error);
          setDone(false);
          setOauthState("idle");
          return;
        }
        const mcpName = typeof pack.payload.mcpName === "string" ? pack.payload.mcpName : pack.slug;
        const resultId =
          (typeof res.receipt?.result?.resourceId === "string" ? res.receipt.result.resourceId : null) ??
          hostStore
            .getState()
            .library.find((e) => e.resource.kind === "mcp" && e.resource.name.toLowerCase() === mcpName.toLowerCase())
            ?.id ??
          pack.entryId ??
          null;
        setInstalledEntryId(resultId);
        onAdopted?.(pack, target);
        if (resultId && !pack.oauthConnected && hostStore.client.libraryMcpOAuthStart) {
          await startOAuthSignIn(resultId);
        } else {
          setOauthState(pack.oauthConnected ? "connected" : "idle");
        }
      } catch (err) {
        setError(formatUserError(err, t));
        setDone(false);
        setOauthState("idle");
      } finally {
        setBusy(false);
      }
    })();
  }, [autoInstallOAuth, hostStore, installFn, onAdopted, pack, startOAuthSignIn, t, target]);

  const reusedItems = preflightData ? normalizePreflightReused(preflightData.reused) : [];
  const createdItems = preflightData ? normalizePreflightCreated(preflightData.created) : [];
  const conflicts = preflightData?.conflicts ?? [];
  const canInstall = (preflightData?.canInstall ?? true) && conflicts.length === 0;
  const requiredEnvVars = pack.requiredEnv ?? [];

  const handleConfirm = async () => {
    if (busy || !canInstall) return;
    setBusy(true);
    setError(null);
    try {
      const options: Record<string, unknown> = {};
      if (pack.category === "petTemplate") {
        if (templateName.trim()) options.name = templateName.trim();
        options.createNew = createNewPet;
      }
      if (pack.category === "triggerPreset" && triggerSlug.trim()) {
        options.slug = triggerSlug.trim();
      }
      if (pack.category === "mcp" && requiredEnvVars.length > 0 && pack.payload.server) {
        const baseServer = pack.payload.server as LibraryMcp;
        const credByEnv = new Map<string, string>();
        for (const envName of requiredEnvVars) {
          const val = (secretValues[envName] ?? "").trim();
          if (val && hostStore.client.vault?.create) {
            const created = await hostStore.client.vault.create({
              label: `${title} (${envName})`,
              kind: "mcp_secret",
              provider: pack.slug,
              secrets: { apiKey: val },
            });
            credByEnv.set(envName, created.id);
          }
        }
        if (credByEnv.size > 0) {
          if (baseServer.transport === "stdio") {
            const nextEnv = requiredEnvVars.map((envName) => {
              const cid = credByEnv.get(envName);
              return cid
                ? { name: envName, variable: envName, credentialId: cid }
                : { name: envName, variable: envName };
            });
            options.server = { ...baseServer, env: nextEnv };
          } else if (baseServer.bearerTokenEnv && credByEnv.has(baseServer.bearerTokenEnv)) {
            options.server = {
              ...baseServer,
              bearerTokenEnv: null,
              bearerCredentialId: credByEnv.get(baseServer.bearerTokenEnv),
            };
          }
        }
      }
      const res = await installFn(pack.id, target, Object.keys(options).length ? options : undefined);
      if (res.error) {
        setError(res.error);
        return;
      }
      const mcpName = typeof pack.payload.mcpName === "string" ? pack.payload.mcpName : pack.slug;
      const resultId =
        (typeof res.receipt?.result?.resourceId === "string" ? res.receipt.result.resourceId : null) ??
        hostStore
          .getState()
          .library.find((e) => e.resource.kind === "mcp" && e.resource.name.toLowerCase() === mcpName.toLowerCase())
          ?.id ??
        pack.entryId ??
        null;
      setInstalledEntryId(resultId);
      setDone(true);
      api.overlays.toast(t("pet.market.installedToast", { title }), { kind: "ok" });
      onAdopted?.(pack, target);
      if (pack.authKind === "oauth" && !pack.oauthConnected && resultId && hostStore.client.libraryMcpOAuthStart) {
        void startOAuthSignIn(resultId);
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    const needsOAuthSignIn =
      pack.authKind === "oauth" &&
      oauthState !== "connected" &&
      Boolean(installedEntryId && hostStore.client.libraryMcpOAuthStart);
    const canOpenTalk = Boolean(onOpenTalk && !needsOAuthSignIn);
    return (
      <WizardStep stepKey="done">
        <WizardDone
          icon={oauthState === "waiting" ? "externalLink" : "check"}
          title={
            oauthState === "waiting"
              ? oauthBusy && !oauthUrl
                ? t("library.connectors.openingBrowser")
                : t("library.connectors.waitingTitle")
              : oauthState === "connected" && pack.authKind === "oauth"
                ? t("library.market.oauthConnectedTitle", { name: title })
                : t("pet.market.installedToast", { title })
          }
          sub={
            oauthState === "waiting"
              ? t("library.connectors.waitingDesc")
              : oauthState === "connected" && oauthToolCount != null && oauthToolCount > 0
                ? t("library.connectors.toolsReady", { count: oauthToolCount })
                : target === "host_shared"
                  ? t("pet.market.installed.host_shared")
                  : `${t("pet.market.installed.pet_scoped")} · ${petName}`
          }
          detail={error ? <div className="notice err">{error}</div> : null}
          actions={
            <>
              {needsOAuthSignIn && oauthState === "idle" ? (
                <button
                  type="button"
                  className="btn primary"
                  disabled={oauthBusy}
                  onClick={() => void startOAuthSignIn()}
                >
                  {oauthBusy ? <span className="spin" /> : <Icon name="externalLink" cls="xs" />}
                  <span>{t("library.market.signInOAuth")}</span>
                </button>
              ) : null}
              {oauthState === "waiting" && oauthUrl ? (
                <>
                  <button type="button" className="btn primary" onClick={() => openExternalUrl(oauthUrl, api.platform)}>
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("library.connectors.openAgain")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={async () => {
                      await copyClientText(oauthUrl, api.platform);
                      api.overlays.toast(t("library.connectors.linkCopied"), { kind: "ok" });
                    }}
                  >
                    <Icon name="copy" cls="xs" />
                    <span>{t("library.connectors.copyLink")}</span>
                  </button>
                </>
              ) : null}
              {canOpenTalk && onOpenTalk ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    close();
                    onOpenTalk();
                  }}
                >
                  <Icon name="pet" cls="xs" />
                  <span>{t("pet.market.chatWithPet", { pet: petName })}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={needsOAuthSignIn || canOpenTalk ? "btn ghost" : "btn primary"}
                onClick={close}
              >
                {t("wizard.done")}
              </button>
            </>
          }
        />
      </WizardStep>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void handleConfirm();
      }}
    >
      <WizardStep stepKey="preflight">
        <WizardHead title={title} sub={description} />

        {supportsHostShared && supportsPetScoped ? (
          <WizardSection title={t("plans.target")}>
            <WizardOptionGroup mode="radio" layout="grid" label={t("plans.target")}>
              <WizardOptionCard
                compact
                icon="pet"
                title={`${t("pet.market.target.pet_scoped")} (${petName})`}
                selected={target === "pet_scoped"}
                onSelect={() => setTarget("pet_scoped")}
              />
              <WizardOptionCard
                compact
                icon="server"
                title={t("pet.market.target.host_shared")}
                selected={target === "host_shared"}
                onSelect={() => setTarget("host_shared")}
              />
            </WizardOptionGroup>
          </WizardSection>
        ) : null}

        {pack.category === "petTemplate" ? (
          <WizardSection title={t("pet.create.stepIdentity")}>
            <label className="ext-wiz-field">
              <span>
                <b>{t("pet.create.name")}</b>
              </span>
              <input
                type="text"
                className="input"
                maxLength={40}
                value={templateName}
                onChange={(e) => setTemplateName(e.currentTarget.value)}
                required
              />
            </label>
            {petId ? (
              <WizardToggleList>
                <WizardToggleRow
                  icon="plus"
                  title={t("pet.market.createNewPetTitle" as Parameters<typeof t>[0])}
                  description={(t as (key: string, values?: Record<string, string | number>) => string)(
                    "pet.market.createNewPetDesc",
                    { petName },
                  )}
                  checked={createNewPet}
                  onChange={setCreateNewPet}
                />
              </WizardToggleList>
            ) : null}
          </WizardSection>
        ) : null}

        {pack.category === "triggerPreset" ? (
          <WizardSection title={t("pet.trigger.new")}>
            <label className="ext-wiz-field">
              <span>
                <b>{t("pet.create.slug")}</b>
              </span>
              <input
                type="text"
                className="input mono"
                value={triggerSlug}
                onChange={(e) => setTriggerSlug(e.currentTarget.value)}
                required
              />
            </label>
          </WizardSection>
        ) : null}

        {pack.category === "mcp" && requiredEnvVars.length > 0 ? (
          <WizardSection title={t("library.market.envVarsTitle")}>
            <p className="dim" style={{ margin: "0 0 8px", fontSize: "var(--text-caption)" }}>
              {t("pet.market.vaultEnvHint")}
            </p>
            {requiredEnvVars.map((envName) => (
              <label key={envName} className="ext-wiz-field">
                <span>
                  <b className="mono">{envName}</b>
                </span>
                <input
                  type="password"
                  autoComplete="off"
                  className="input mono"
                  value={secretValues[envName] ?? ""}
                  placeholder={t("library.market.pasteSecretPlaceholder")}
                  onChange={(e) => setSecretValues((prev) => ({ ...prev, [envName]: e.currentTarget.value }))}
                />
              </label>
            ))}
          </WizardSection>
        ) : null}

        {loadingPreflight ? (
          <div className="notice" role="status">
            <span className="spin" />
            <span>{t("plans.loading")}</span>
          </div>
        ) : preflightData ? (
          <>
            {reusedItems.length > 0 ? (
              <WizardSection title={t("pet.market.preflight.reused")}>
                <div className="mkt-preflight-list">
                  {(() => {
                    const seen = new Map<string, number>();
                    return reusedItems.map((item) => {
                      const base = `${item.id}:${item.name}`;
                      const occ = (seen.get(base) ?? 0) + 1;
                      seen.set(base, occ);
                      return (
                        <div key={`${base}#${occ}`} className="mkt-preflight-item is-reused">
                          <Icon name="check" cls="xs" />
                          <div>
                            <strong>{item.name}</strong>
                            {item.reason && item.reason !== item.name ? <div className="dim">{item.reason}</div> : null}
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </WizardSection>
            ) : null}

            {createdItems.length > 0 ? (
              <WizardSection title={t("pet.market.preflight.created")}>
                <div className="mkt-preflight-list">
                  {(() => {
                    const seen = new Map<string, number>();
                    return createdItems.map((item) => {
                      const base = `${item.name}:${item.detail ?? ""}`;
                      const occ = (seen.get(base) ?? 0) + 1;
                      seen.set(base, occ);
                      return (
                        <div key={`${base}#${occ}`} className="mkt-preflight-item">
                          <Icon name="plus" cls="xs" />
                          <div>
                            <strong>{item.name}</strong>
                            {item.detail && item.detail !== item.name ? <div className="dim">{item.detail}</div> : null}
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </WizardSection>
            ) : null}

            {conflicts.length > 0 ? (
              <WizardSection title={t("pet.market.preflight.conflicts")}>
                <div className="mkt-preflight-list">
                  {(() => {
                    const seen = new Map<string, number>();
                    return conflicts.map((c) => {
                      const base = `${c.name}:${c.reason}`;
                      const occ = (seen.get(base) ?? 0) + 1;
                      seen.set(base, occ);
                      return (
                        <div key={`${base}#${occ}`} className="mkt-preflight-item is-conflict" role="alert">
                          <Icon name="info" cls="xs" />
                          <div>
                            <strong>{c.name}</strong>
                            <div className="dim">{c.reason}</div>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
                <p className="dim" style={{ marginTop: 6 }}>
                  {t("pet.market.preflight.cannotInstall")}
                </p>
              </WizardSection>
            ) : null}

            {preflightData.requiredCapabilities.length > 0 || preflightData.warnings.length > 0 ? (
              <WizardFacts
                items={[
                  ...(preflightData.requiredCapabilities.length > 0
                    ? [
                        {
                          label: t("pet.market.preflight.capabilities"),
                          value: preflightData.requiredCapabilities.join(", "),
                          mono: true,
                        },
                      ]
                    : []),
                  ...(preflightData.warnings.length > 0
                    ? [
                        {
                          label: t("pet.market.preflight.warnings"),
                          value: preflightData.warnings.join(" · "),
                        },
                      ]
                    : []),
                ]}
              />
            ) : null}
          </>
        ) : null}

        {error ? (
          <div className="notice err" role="alert">
            {error}
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("pet.market.install")}
        primaryDisabled={busy || loadingPreflight || !canInstall}
      />
    </form>
  );
}

// ── Local Drag-Drop Preflight Modal ──────────────────────────────────────────

function LocalDropPreflightWizardBody({
  drop,
  petId,
  petName,
  existingPacks,
  installFn,
  onDone,
  close,
}: {
  drop: LocalDropPack;
  petId: string | null;
  petName: string;
  existingPacks: readonly PetMarketPack[];
  installFn: (
    packId: string,
    target: "host_shared" | "pet_scoped",
    options?: Record<string, unknown>,
  ) => Promise<{ error: string | null }>;
  onDone: () => void;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const [target, setTarget] = useState<"host_shared" | "pet_scoped">(petId ? "pet_scoped" : "host_shared");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const canInstall = drop.conflicts.length === 0;

  const handleInstall = async () => {
    if (busy || !canInstall) return;
    setBusy(true);
    setError(null);
    try {
      const matched = existingPacks.find((p) => p.id === drop.pack.id || p.slug === drop.pack.slug);
      if (matched) {
        const res = await installFn(matched.id, target);
        if (res.error) {
          setError(res.error);
          return;
        }
      } else {
        const execCheckedCommand = async (
          ...args: Parameters<typeof api.host.command>
        ): ReturnType<typeof api.host.command> => {
          const receipt = await api.host.command(...args);
          if (receipt.status === "rejected") {
            throw new Error(receipt.error?.message || receipt.error?.code || t("pet.market.commandRejected"));
          }
          return receipt;
        };
        const upsertLibraryBinding = (list: readonly PetLibraryBinding[], entryId: string): PetLibraryBinding[] => [
          ...list.filter((b) => b.entryId !== entryId),
          { entryId, mode: "enable", pinnedRevision: null },
        ];
        const bindLibraryEntry = async (entryId: string) => {
          if (target === "host_shared") {
            const existingDefaults = api.host.getState().petDefaults?.libraryBindings ?? [];
            await execCheckedCommand("pet.defaults.update", {
              patch: { libraryBindings: upsertLibraryBinding(existingDefaults, entryId) },
            });
          } else if (petId) {
            const cfg = (await api.host.loadPetConfig?.(petId)) ?? api.host.getState().petConfigs?.[petId];
            const existingBindings = cfg?.libraryBindings ?? [];
            await execCheckedCommand("pet.configure", {
              petId,
              patch: { libraryBindings: upsertLibraryBinding(existingBindings, entryId) },
            });
          }
        };
        const effectivePetId = petId ?? api.host.getState().primaryPetId ?? null;

        if (drop.kind === "skill" || drop.pack.category === "skill") {
          const skillName =
            typeof drop.pack.payload.name === "string" && drop.pack.payload.name.trim()
              ? drop.pack.payload.name.trim()
              : drop.pack.slug;
          const existingSkill = api.host
            .getState()
            .library.find((e) => e.resource.kind === "skill" && e.resource.name === skillName);
          let entryId = existingSkill?.id ?? null;
          if (!entryId) {
            const receipt = await execCheckedCommand("library.add", {
              resource: {
                kind: "skill",
                name: skillName,
                description: drop.pack.description,
                text:
                  drop.skillText ??
                  (typeof drop.pack.payload.text === "string" && drop.pack.payload.text.trim()
                    ? drop.pack.payload.text
                    : `# ${drop.pack.title}\n\n${drop.pack.description}\n`),
                source: "library",
              },
              note: t("pet.market.importedFromFile", { file: drop.fileName }),
            });
            entryId =
              (typeof receipt.result?.entryId === "string" ? receipt.result.entryId : null) ??
              api.host.getState().library.find((e) => e.resource.kind === "skill" && e.resource.name === skillName)
                ?.id ??
              null;
          }
          if (entryId) {
            await bindLibraryEntry(entryId);
          }
        } else if (drop.pack.category === "mcp") {
          const mcpName =
            typeof drop.pack.payload.name === "string" && drop.pack.payload.name.trim()
              ? drop.pack.payload.name.trim()
              : drop.pack.slug;
          const existingMcp = api.host
            .getState()
            .library.find((e) => e.resource.kind === "mcp" && e.resource.name === mcpName);
          let entryId = existingMcp?.id ?? null;
          if (!entryId && drop.pack.payload.server && typeof drop.pack.payload.server === "object") {
            const receipt = await execCheckedCommand("library.add", {
              resource: {
                kind: "mcp",
                name: mcpName,
                server: drop.pack.payload.server as never,
              },
              note: t("pet.market.importedFromFile", { file: drop.fileName }),
            });
            entryId =
              (typeof receipt.result?.entryId === "string" ? receipt.result.entryId : null) ??
              api.host.getState().library.find((e) => e.resource.kind === "mcp" && e.resource.name === mcpName)?.id ??
              null;
          }
          if (entryId) {
            await bindLibraryEntry(entryId);
          }
        } else if (drop.pack.category === "triggerPreset") {
          if (effectivePetId) {
            const trigInput =
              drop.pack.payload.trigger && typeof drop.pack.payload.trigger === "object"
                ? (drop.pack.payload.trigger as Record<string, unknown>)
                : {
                    slug: drop.pack.slug,
                    title: drop.pack.title,
                    enabled: true,
                    source: {
                      type: "schedule",
                      scheduleId: null,
                      cadence: { kind: "daily", hour: 9, minute: 0 },
                      timeZone: "UTC",
                      missedPolicy: "skip",
                    },
                    instructionBrief: drop.pack.description || drop.pack.title,
                  };
            await execCheckedCommand("pet.trigger.upsert", {
              petId: effectivePetId,
              trigger: trigInput as never,
            });
          }
        } else if (drop.pack.category === "notificationPreset") {
          await execCheckedCommand("pet.notify.rule.update", {
            petId: target === "host_shared" ? null : effectivePetId,
            mode:
              drop.pack.payload.mode === "inherit" ||
              drop.pack.payload.mode === "always" ||
              drop.pack.payload.mode === "silent_inbox" ||
              drop.pack.payload.mode === "custom"
                ? drop.pack.payload.mode
                : "custom",
            ...(typeof drop.pack.payload.desktopLocal === "boolean"
              ? { desktopLocal: drop.pack.payload.desktopLocal }
              : {}),
            ...(typeof drop.pack.payload.mobileRedactedPush === "boolean"
              ? { mobileRedactedPush: drop.pack.payload.mobileRedactedPush }
              : {}),
          });
        } else if (drop.pack.category === "petSkin" || drop.pack.category === "preview") {
          const appearance = drop.pack.previewAppearance ?? (drop.pack.payload.appearance as PetAppearance | undefined);
          if (effectivePetId && appearance) {
            await execCheckedCommand("pet.configure", {
              petId: effectivePetId,
              patch: { appearance },
            });
          }
        } else if (drop.pack.category === "petTemplate") {
          const appearance = drop.pack.previewAppearance ?? (drop.pack.payload.appearance as PetAppearance | undefined);
          const persona =
            drop.pack.payload.persona && typeof drop.pack.payload.persona === "object"
              ? (drop.pack.payload.persona as Record<string, unknown>)
              : undefined;
          const paceOverride =
            drop.pack.payload.paceOverride === "urgent" ||
            drop.pack.payload.paceOverride === "normal" ||
            drop.pack.payload.paceOverride === "all"
              ? drop.pack.payload.paceOverride
              : undefined;
          const skillNames = Array.isArray(drop.pack.payload.librarySkillNames)
            ? drop.pack.payload.librarySkillNames.filter((s): s is string => typeof s === "string")
            : [];
          const matchedBindings: PetLibraryBinding[] = api.host
            .getState()
            .library.filter((e) => e.resource.kind === "skill" && skillNames.includes(e.resource.name))
            .map((e) => ({ entryId: e.id, mode: "enable" as const, pinnedRevision: null }));

          let appliedPetId = effectivePetId;
          if (target === "pet_scoped" && petId) {
            await execCheckedCommand("pet.configure", {
              petId,
              patch: {
                ...(appearance ? { appearance } : {}),
                ...(persona ? { persona: persona as never } : {}),
                ...(paceOverride !== undefined ? { paceOverride } : {}),
                ...(matchedBindings.length > 0 ? { libraryBindings: matchedBindings } : {}),
              },
            });
            appliedPetId = petId;
          } else {
            const createRes = await execCheckedCommand("pet.create", {
              name: drop.pack.title.slice(0, 40),
              ...(appearance ? { appearance } : {}),
              ...(persona ? { persona: persona as never } : {}),
              ...(paceOverride !== undefined ? { paceOverride } : {}),
              ...(matchedBindings.length > 0 ? { libraryBindings: matchedBindings } : {}),
              fromMarketPackId: drop.pack.id,
            });
            if (typeof createRes.result?.petId === "string") {
              appliedPetId = createRes.result.petId;
            }
          }
          const sanitizedTriggers = Array.isArray(drop.pack.payload.sanitizedTriggers)
            ? drop.pack.payload.sanitizedTriggers
            : [];
          if (appliedPetId && sanitizedTriggers.length > 0) {
            for (const rawTrig of sanitizedTriggers) {
              if (rawTrig && typeof rawTrig === "object") {
                await execCheckedCommand("pet.trigger.upsert", {
                  petId: appliedPetId,
                  trigger: rawTrig as never,
                });
              }
            }
          }
        }
      }
      setDone(true);
      api.overlays.toast(t("pet.market.installedToast", { title: drop.pack.title }), { kind: "ok" });
      onDone();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <WizardStep stepKey="done">
        <WizardDone
          icon="check"
          title={t("pet.market.installedToast", { title: drop.pack.title })}
          actions={
            <button type="button" className="btn primary" onClick={close}>
              {t("wizard.done")}
            </button>
          }
        />
      </WizardStep>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void handleInstall();
      }}
    >
      <WizardStep stepKey="drop-preflight">
        <WizardHead title={drop.pack.title} sub={drop.fileName} />
        <WizardFacts
          items={[
            { label: t("pet.market.dropFactFile"), value: drop.fileName, mono: true },
            { label: t("pet.market.cat.all"), value: t(`pet.market.cat.${drop.pack.category}` as never) },
          ]}
        />

        {petId ? (
          <WizardSection title={t("plans.target")}>
            <WizardOptionGroup mode="radio" layout="grid" label={t("plans.target")}>
              <WizardOptionCard
                compact
                icon="pet"
                title={`${t("pet.market.target.pet_scoped")} (${petName})`}
                selected={target === "pet_scoped"}
                onSelect={() => setTarget("pet_scoped")}
              />
              <WizardOptionCard
                compact
                icon="server"
                title={t("pet.market.target.host_shared")}
                selected={target === "host_shared"}
                onSelect={() => setTarget("host_shared")}
              />
            </WizardOptionGroup>
          </WizardSection>
        ) : null}

        {drop.reused.length > 0 ? (
          <WizardSection title={t("pet.market.preflight.reused")}>
            <div className="mkt-preflight-list">
              {drop.reused.map((r) => (
                <div key={r.id} className="mkt-preflight-item is-reused">
                  <Icon name="check" cls="xs" />
                  <div>
                    <strong>{r.name}</strong>
                    <div className="dim">{r.reason}</div>
                  </div>
                </div>
              ))}
            </div>
          </WizardSection>
        ) : null}

        {drop.created.length > 0 ? (
          <WizardSection title={t("pet.market.preflight.created")}>
            <div className="mkt-preflight-list">
              {drop.created.map((c) => (
                <div key={c.name} className="mkt-preflight-item">
                  <Icon name="plus" cls="xs" />
                  <div>
                    <strong>{c.name}</strong>
                    <div className="dim">{c.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </WizardSection>
        ) : null}

        {drop.conflicts.length > 0 ? (
          <WizardSection title={t("pet.market.preflight.conflicts")}>
            <div className="mkt-preflight-list">
              {drop.conflicts.map((c) => (
                <div key={c.name} className="mkt-preflight-item is-conflict" role="alert">
                  <Icon name="info" cls="xs" />
                  <div>
                    <strong>{c.name}</strong>
                    <div className="dim">{c.reason}</div>
                  </div>
                </div>
              ))}
            </div>
            <p className="dim" style={{ marginTop: 6 }}>
              {t("pet.market.preflight.cannotInstall")}
            </p>
          </WizardSection>
        ) : null}

        {error ? (
          <div className="notice err" role="alert">
            {error}
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("pet.market.install")}
        primaryDisabled={busy || !canInstall}
      />
    </form>
  );
}

// ── Sanitized Pet Template Export Wizard ─────────────────────────────────────

function ExportTemplateWizardBody({
  petId,
  petName,
  previewAppearance,
  exportFn,
  onExported,
  close,
}: {
  petId: string;
  petName: string;
  previewAppearance: PetAppearance;
  exportFn: (input?: { title?: string; description?: string }) => Promise<{
    receipt: { result?: Record<string, unknown> | null } | null;
    error: string | null;
  }>;
  onExported: (packId: string) => void;
  close: () => void;
}) {
  const t = useT();
  const tMarket = t as (key: string, values?: Record<string, string | number>) => string;
  const api = useShell();
  const [title, setTitle] = useState(`${petName} Template`);
  const [description, setDescription] = useState(tMarket("pet.market.exportDefaultDesc", { petName }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exportedPack, setExportedPack] = useState<PetMarketPack | null>(null);
  const [exportedId, setExportedId] = useState<string | null>(null);

  const handleExport = async () => {
    if (busy || !petId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await exportFn({
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      if (res.error) {
        setError(res.error);
        return;
      }
      const rawResult = res.receipt?.result ?? null;
      const maybePack =
        rawResult && typeof rawResult === "object" && "pack" in rawResult
          ? PetMarketPackSchema.safeParse(rawResult.pack)
          : PetMarketPackSchema.safeParse(rawResult);
      const packId =
        (maybePack.success ? maybePack.data.id : null) ??
        (rawResult && typeof rawResult.packId === "string" ? rawResult.packId : null) ??
        `mkt_exp_${Date.now().toString(36)}`;
      const slug =
        (maybePack.success ? maybePack.data.slug : null) ??
        (rawResult && typeof rawResult.slug === "string" ? rawResult.slug : null) ??
        `${
          petName
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-|-$/g, "") || "pet"
        }-template`;

      let resolvedPack: PetMarketPack | null = maybePack.success ? maybePack.data : null;
      if (!resolvedPack && api.host.client.pet?.market) {
        try {
          const freshPacks = await api.host.client.pet.market({ petId });
          resolvedPack = freshPacks.find((p) => p.id === packId || p.slug === slug) ?? null;
        } catch {
          // Fall back to sanitized preview JSON below when offline or unavailable.
        }
      }
      if (!resolvedPack) {
        resolvedPack = {
          id: packId,
          category: "petTemplate",
          slug,
          title: title.trim() || `${petName} Template`,
          description: description.trim() || tMarket("pet.market.exportDefaultDesc", { petName }),
          author: petName,
          version: "1.0.0",
          tags: ["pet-template", "sanitized"],
          iconKind: "pet_avatar",
          iconRef: previewAppearance.speciesId,
          previewAppearance,
          installedTarget: "none",
          hasUpdate: false,
          payload: {
            appearance: previewAppearance,
            sanitized: true,
          },
        };
      }
      setExportedPack(resolvedPack);
      setExportedId(packId);
      api.overlays.toast(t("pet.market.exportDone"), { kind: "ok" });
      onExported(packId);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  if (exportedId) {
    return (
      <WizardStep stepKey="export-done">
        <WizardDone
          icon="check"
          title={t("pet.market.exportDone")}
          sub={title}
          detail={
            <WizardFacts
              items={[
                { label: t("pet.market.packIdLabel"), value: exportedId, mono: true },
                {
                  label: tMarket("pet.market.exportSanitizationLabel"),
                  value: tMarket("pet.market.exportSanitizationValue"),
                },
              ]}
            />
          }
          actions={
            <>
              {exportedPack ? (
                <button type="button" className="btn" onClick={() => downloadPackJson(exportedPack)}>
                  <Icon name="download" cls="xs" />
                  .ramulus-pet-pack.json
                </button>
              ) : null}
              <button type="button" className="btn primary" onClick={close}>
                {t("wizard.done")}
              </button>
            </>
          }
        />
      </WizardStep>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void handleExport();
      }}
    >
      <WizardStep stepKey="export">
        <WizardHead title={t("pet.market.exportTitle")} sub={tMarket("pet.market.exportSub")} />
        <WizardSection>
          <label className="ext-wiz-field">
            <span>
              <b>{t("plans.name")}</b>
            </span>
            <input
              type="text"
              className="input"
              value={title}
              maxLength={120}
              onChange={(e) => setTitle(e.currentTarget.value)}
              required
            />
          </label>
          <label className="ext-wiz-field" style={{ marginTop: 10 }}>
            <span>
              <b>{t("library.note")}</b>
            </span>
            <textarea
              className="input"
              rows={2}
              maxLength={500}
              value={description}
              onChange={(e) => setDescription(e.currentTarget.value)}
            />
          </label>
        </WizardSection>
        {error ? (
          <div className="notice err" role="alert">
            {error}
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("pet.market.exportBtn")}
        primaryDisabled={busy || !title.trim()}
      />
    </form>
  );
}
