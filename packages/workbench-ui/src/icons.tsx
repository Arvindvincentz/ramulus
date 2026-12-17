// Icons, the 9-state glyph and executor identity marks.
import type { HostStore } from "@ramulus/client";
import type { Agent, AgentState, ExecutorInfo } from "@ramulus/core";
import { type Context, createContext, useContext, useEffect, useId, useState, useSyncExternalStore } from "react";
import { agentLogo, fileIconSources, providerLogo } from "./assets.ts";
import {
  BRAND_EMBLEM_VIEWBOX,
  BRAND_MARK_BRANCH_PATH,
  BRAND_MARK_RIM_PATH,
  BRAND_MARK_SQUIRCLE_PATH,
  BRAND_MARK_VIEWBOX,
} from "./brand-mark.ts";
import { renderIconAnatomy } from "./icon-anatomy.tsx";
import { ICON_PATHS, type IconName } from "./icon-paths.ts";
import { formatChordText, isMacPlatform, parseKbdParts } from "./state/shortcuts.ts";
import { trackMotionVisibility } from "./ui/motion-visibility.ts";

export type { IconName };

/** Theme-adaptive Ramulus brand mark driven by --brand-mark-bg / --brand-mark-fg tokens with subtle glazed depth. */
export function BrandMark({
  size,
  className = "",
  nightly = false,
}: {
  size?: number;
  className?: string;
  nightly?: boolean;
}) {
  const uid = useId();
  if (nightly)
    return (
      <img
        className={`brand-mark ${className}`.trim()}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        src={new URL("../../../design/assets/brand/ramulus-app-nightly.svg", import.meta.url).href}
      />
    );
  const glazeId = `${uid}-g`;
  const rimId = `${uid}-r`;
  return (
    <svg
      className={`brand-mark ${className}`.trim()}
      viewBox={BRAND_MARK_VIEWBOX}
      width={size}
      height={size}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={glazeId} x1="18%" y1="4%" x2="82%" y2="96%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.18" />
          <stop offset="48%" stopColor="#ffffff" stopOpacity="0" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.22" />
        </linearGradient>
        <linearGradient id={rimId} x1="50%" y1="0%" x2="50%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.30" />
          <stop offset="52%" stopColor="#ffffff" stopOpacity="0" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.16" />
        </linearGradient>
      </defs>
      <path
        className="brand-mark-bg"
        fill="var(--brand-mark-bg, var(--brand-accent, #2f6b55))"
        d={BRAND_MARK_SQUIRCLE_PATH}
      />
      <path className="brand-mark-glaze" fill={`url(#${glazeId})`} d={BRAND_MARK_SQUIRCLE_PATH} />
      <path
        className="brand-mark-rim"
        fill="none"
        stroke={`url(#${rimId})`}
        strokeWidth="1.4"
        d={BRAND_MARK_RIM_PATH}
      />
      <path className="brand-mark-fg" fill="var(--brand-mark-fg, var(--surface, #fcfcf9))" d={BRAND_MARK_BRANCH_PATH} />
    </svg>
  );
}

/**
 * Borderless sculpted Ramulus branch emblem with zero opaque backing plate so it blends organically
 * into any translucent rail, glass bar, soft radial aura or card surface across all Light/Dark palettes.
 * - `variant="nav"`: renders in `currentColor`, matching sibling monochrome icons in rails and tab bars.
 * - `variant="hero"`: renders in `--brand-accent` with subtle internal specular depth directly over ambient surfaces.
 */
export function BrandEmblem({
  size,
  variant = "hero",
  glow = false,
  className = "",
}: {
  size?: number;
  variant?: "nav" | "hero";
  glow?: boolean;
  className?: string;
}) {
  const uid = useId();
  const sheenId = `${uid}-s`;
  const isHero = variant === "hero";
  return (
    <svg
      className={`brand-emblem is-${variant}${glow ? " has-glow" : ""}${className ? ` ${className}` : ""}`}
      viewBox={BRAND_EMBLEM_VIEWBOX}
      width={size}
      height={size}
      aria-hidden="true"
    >
      {isHero ? (
        <>
          <defs>
            <linearGradient id={sheenId} x1="18%" y1="6%" x2="82%" y2="96%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
              <stop offset="48%" stopColor="#ffffff" stopOpacity="0" />
              <stop offset="100%" stopColor="#000000" stopOpacity="0.16" />
            </linearGradient>
          </defs>
          <path className="brand-emblem-shape" fill="var(--brand-accent, #2f6b55)" d={BRAND_MARK_BRANCH_PATH} />
          <path className="brand-emblem-sheen" fill={`url(#${sheenId})`} d={BRAND_MARK_BRANCH_PATH} />
        </>
      ) : (
        <path className="brand-emblem-shape" fill="currentColor" d={BRAND_MARK_BRANCH_PATH} />
      )}
    </svg>
  );
}

export function Icon({ name, cls = "" }: { name: IconName; cls?: string }) {
  const anatomy = renderIconAnatomy(name);
  return (
    <svg className={`i ${cls}`.trim()} data-ic={name} viewBox="0 0 24 24" aria-hidden="true">
      {anatomy ?? <path d={ICON_PATHS[name]} />}
    </svg>
  );
}

/* Grammar: a filled disc needs a decision or is settled; an outlined ring is still moving or unresolved. */
function GlyphShape({ state }: { state: AgentState }) {
  switch (state) {
    case "running":
      return (
        <>
          <circle className="tr" cx="5" cy="5" r="3.7" />
          <circle className="arc" cx="5" cy="5" r="3.7" />
        </>
      );
    case "idle":
      return <circle className="ring" cx="5" cy="5" r="3.9" />;
    case "unknown":
      return <circle className="ring dash" cx="5" cy="5" r="3.8" />;
    case "pending":
      return (
        <>
          <circle className="ring" cx="5" cy="5" r="3.9" />
          <path className="hand" d="M5 2.9V5l1.4.9" />
        </>
      );
    case "waiting":
      return (
        <>
          <circle className="d" cx="5" cy="5" r="4.4" />
          <path className="ink" d="M5 2.6v2.7" />
          <circle className="inkf" cx="5" cy="7.2" r=".75" />
        </>
      );
    case "interrupted":
      return (
        <>
          <circle className="d" cx="5" cy="5" r="4.4" />
          <rect className="inkf" x="3.5" y="3.5" width="3" height="3" rx=".7" />
        </>
      );
    case "paused":
      return (
        <>
          <circle className="d" cx="5" cy="5" r="4.4" />
          <path className="ink" d="M3.9 3.4v3.2M6.1 3.4v3.2" />
        </>
      );
    case "failed":
      return (
        <>
          <circle className="d" cx="5" cy="5" r="4.4" />
          <path className="ink" d="M3.6 3.6l2.8 2.8M6.4 3.6L3.6 6.4" />
        </>
      );
    case "done":
      return (
        <>
          <circle className="d" cx="5" cy="5" r="4.4" />
          <path className="ink chk" d="M3.1 5.2l1.35 1.45L6.9 3.6" />
        </>
      );
  }
}

export function Glyph({ state, label }: { state: AgentState; label: string }) {
  return (
    <span
      ref={state === "running" ? trackMotionVisibility : undefined}
      className="st"
      data-s={state}
      role="img"
      aria-label={label}
    >
      <svg viewBox="0 0 10 10" aria-hidden="true">
        <GlyphShape state={state} />
      </svg>
      {state === "running" ? (
        <span className="arc-tail" aria-hidden="true">
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <circle className="arc" cx="5" cy="5" r="3.7" />
          </svg>
        </span>
      ) : null}
    </span>
  );
}

const HOST_CTX_KEY = Symbol.for("@ramulus/workbench-ui/HostContext");
const globalHostCtx = globalThis as Record<symbol, Context<HostStore | null> | undefined>;
if (!globalHostCtx[HOST_CTX_KEY]) {
  globalHostCtx[HOST_CTX_KEY] = createContext<HostStore | null>(null);
}
const SharedHostContext: Context<HostStore | null> = globalHostCtx[HOST_CTX_KEY];

function rawExecutorIconKey(executor: string): string {
  const sep = executor.indexOf("~");
  const raw = sep >= 0 ? executor.slice(sep + 1) : executor;
  try {
    return decodeURIComponent(raw).trim().toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

const customExecutorIconsByScope = new Map<string, Map<string, string>>();
const customExecutorIconCache = new Map<string, string>();
const customExecutorIconListeners = new Set<() => void>();
const storeIconSyncRefs = new WeakMap<HostStore, { count: number; unsub: () => void }>();

function subscribeCustomExecutorIcons(listener: () => void): () => void {
  customExecutorIconListeners.add(listener);
  return () => {
    customExecutorIconListeners.delete(listener);
  };
}

function rebuildCustomExecutorIconCache(): boolean {
  const next = new Map<string, string>();
  for (const [scope, map] of customExecutorIconsByScope) {
    if (scope === "default") continue;
    for (const [k, v] of map) next.set(k, v);
  }
  const primary = customExecutorIconsByScope.get("default");
  if (primary) {
    for (const [k, v] of primary) next.set(k, v);
  }
  let changed = next.size !== customExecutorIconCache.size;
  if (!changed) {
    for (const [k, v] of next) {
      if (customExecutorIconCache.get(k) !== v) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return false;
  customExecutorIconCache.clear();
  for (const [k, v] of next) customExecutorIconCache.set(k, v);
  return true;
}

/** Caches custom/registry icon hints from an executors list so ExecLogo and AgentMark resolve them everywhere. */
export function syncCustomExecutorIcons(
  executors: readonly Pick<ExecutorInfo, "id" | "manifest">[],
  scope = "default",
): void {
  const scopeMap = new Map<string, string>();
  for (const exec of executors) {
    const hint = exec.manifest?.icon ?? exec.manifest?.registryId ?? null;
    if (!hint) continue;
    const exactKey = exec.id.trim().toLowerCase();
    const rawKey = rawExecutorIconKey(exec.id);
    if (exactKey) scopeMap.set(exactKey, hint);
    if (rawKey && !scopeMap.has(rawKey)) scopeMap.set(rawKey, hint);
  }
  if (scopeMap.size === 0) {
    customExecutorIconsByScope.delete(scope);
  } else {
    customExecutorIconsByScope.set(scope, scopeMap);
  }
  if (rebuildCustomExecutorIconCache()) {
    for (const listener of customExecutorIconListeners) listener();
  }
}

function getRegisteredExecutorIcon(executorId: string): string | null {
  const exactKey = executorId.trim().toLowerCase();
  const direct = customExecutorIconCache.get(exactKey);
  if (direct) return direct;
  const rawKey = rawExecutorIconKey(executorId);
  return customExecutorIconCache.get(rawKey) ?? null;
}

function findExecutorIconInList(
  executors: readonly Pick<ExecutorInfo, "id" | "manifest">[],
  executorId: string,
): string | null {
  const exactKey = executorId.trim().toLowerCase();
  const rawKey = rawExecutorIconKey(executorId);
  let rawMatch: string | null = null;
  for (const exec of executors) {
    const hint = exec.manifest?.icon ?? exec.manifest?.registryId ?? null;
    if (!hint) continue;
    const execExact = exec.id.trim().toLowerCase();
    if (execExact === exactKey) return hint;
    if (!rawMatch && rawExecutorIconKey(exec.id) === rawKey) rawMatch = hint;
  }
  return rawMatch;
}

function collectStoreExecutors(store: HostStore): Pick<ExecutorInfo, "id" | "manifest">[] {
  const state = store.getState();
  const out: Pick<ExecutorInfo, "id" | "manifest">[] = [...state.executors];
  if (state.hostSources && store.directory?.hostState) {
    for (const src of state.hostSources) {
      const hs = store.directory.hostState(src.key);
      if (hs?.executors?.length) out.push(...hs.executors);
    }
  }
  return out;
}

function retainStoreIconSync(store: HostStore): () => void {
  let entry = storeIconSyncRefs.get(store);
  if (!entry) {
    let lastExecutors = store.getState().executors;
    let lastSources = store.getState().hostSources;
    syncCustomExecutorIcons(collectStoreExecutors(store));
    const sub = store.subscribeTree ?? store.subscribe;
    const unsub = sub(() => {
      const next = store.getState();
      if (next.executors === lastExecutors && next.hostSources === lastSources) return;
      lastExecutors = next.executors;
      lastSources = next.hostSources;
      syncCustomExecutorIcons(collectStoreExecutors(store));
    });
    entry = { count: 0, unsub };
    storeIconSyncRefs.set(store, entry);
  }
  entry.count += 1;
  return () => {
    const current = storeIconSyncRefs.get(store);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      current.unsub();
      storeIconSyncRefs.delete(store);
    }
  };
}

export function ExecLogo({ executor, icon }: { executor: string; icon?: string | null | undefined }) {
  const hostStore = useContext(SharedHostContext);
  useEffect(() => (hostStore ? retainStoreIconSync(hostStore) : undefined), [hostStore]);

  const registeredIcon = useSyncExternalStore(
    subscribeCustomExecutorIcons,
    () => (icon === undefined ? getRegisteredExecutorIcon(executor) : null),
    () => (icon === undefined ? getRegisteredExecutorIcon(executor) : null),
  );
  const storeFallbackIcon =
    icon === undefined && !registeredIcon && hostStore
      ? findExecutorIconInList(hostStore.getState().executors, executor)
      : null;
  const resolvedIcon = icon !== undefined ? icon : (registeredIcon ?? storeFallbackIcon);

  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const direct = agentLogo(executor);
  const hintSlug = !direct && resolvedIcon && !/^https?:\/\//i.test(resolvedIcon) ? agentLogo(resolvedIcon) : null;
  const logo = direct ?? hintSlug;
  if (logo?.ramulus)
    return (
      <span className="logo ramulus">
        <BrandMark />
      </span>
    );
  if (logo) {
    return (
      <span className={`logo ext${logo.mono ? " mono" : ""}`}>
        <img src={logo.src} alt="" draggable={false} />
      </span>
    );
  }
  if (resolvedIcon && resolvedIcon in ICON_PATHS) {
    return (
      <span className="logo ext mono">
        <Icon name={resolvedIcon as IconName} />
      </span>
    );
  }
  if (resolvedIcon && /^https:\/\//i.test(resolvedIcon) && failedSrc !== resolvedIcon) {
    let isRegistrySvg = false;
    try {
      const parsedIconUrl = new URL(resolvedIcon);
      isRegistrySvg =
        parsedIconUrl.protocol === "https:" &&
        parsedIconUrl.hostname.toLowerCase() === "cdn.agentclientprotocol.com" &&
        parsedIconUrl.pathname.endsWith(".svg");
    } catch {
      isRegistrySvg = false;
    }
    return (
      <span className={`logo ext${isRegistrySvg ? " mono" : ""}`}>
        <img src={resolvedIcon} alt="" draggable={false} onError={() => setFailedSrc(resolvedIcon)} />
      </span>
    );
  }
  return (
    <span className="logo ext mono">
      <Icon name="agent" />
    </span>
  );
}

/** Provider brand emblem for Vault credentials, local AI gateways, and model provider pickers. */
export function ProviderLogo({
  provider,
  kind,
}: {
  provider: string | null | undefined;
  kind?: "api_key" | "custom_gateway" | "mcp_secret" | "cloud_iam" | string;
}) {
  const logo = providerLogo(provider);
  if (logo?.ramulus) {
    return (
      <span className="logo ramulus">
        <BrandMark />
      </span>
    );
  }
  if (!logo) {
    return (
      <span className="logo ext mono">
        <Icon name={kind === "custom_gateway" ? "server" : "key"} cls="sm" />
      </span>
    );
  }
  return (
    <span className={`logo ext${logo.mono ? " mono" : ""}`}>
      <img src={logo.src} alt="" draggable={false} />
    </span>
  );
}

/** Theme-aware file-type icon matching the `.ftree .fi img.dk` / `.lt` convention. */
export function FileIcon({ name }: { name: string }) {
  const { dark, light } = fileIconSources(name);
  if (!light) return <img className="rm-ficon" src={dark} alt="" draggable={false} />;
  return (
    <>
      <img className="rm-ficon dk" src={dark} alt="" draggable={false} />
      <img className="rm-ficon lt" src={light} alt="" draggable={false} />
    </>
  );
}

/** Executor identity with a state overlay (idle shows no badge). */
export function AgentMark({
  agent,
  label,
  stateLabel,
  lg,
  icon,
}: {
  agent: Pick<Agent, "executor" | "state" | "unread"> & { attention?: Agent["attention"] };
  label: string;
  stateLabel: string;
  lg?: boolean;
  icon?: string | null | undefined;
}) {
  const badge = agent.state !== "idle";
  return (
    <span
      className={`amark${lg ? " lg" : ""}`}
      data-badge={String(badge)}
      data-state={agent.state}
      data-attention={agent.attention ? "true" : undefined}
      data-unread={String(agent.unread)}
      role="img"
      aria-label={label}
    >
      <ExecLogo executor={agent.executor} icon={icon} />
      {badge ? (
        <span className="ov">
          <Glyph state={agent.state} label={stateLabel} />
        </span>
      ) : null}
    </span>
  );
}

export function ExecMark({ executor, icon }: { executor: string; icon?: string | null | undefined }) {
  return (
    <span className="amark">
      <ExecLogo executor={executor} icon={icon} />
    </span>
  );
}

export function Kbd({ k, size }: { k: string; size?: "sm" | "md" }) {
  const mac = isMacPlatform();
  const parts = parseKbdParts(k, mac);
  if (!parts.length) return null;
  const srText = formatChordText(k, mac);
  const seen = new Map<string, number>();
  return (
    <span className={size ? `kbd kbd-${size}` : "kbd"}>
      <span className="kbd-sr">{srText}</span>
      <span className="kbd-caps" aria-hidden="true">
        {parts.map((part) => {
          const base = `${part.kind}:${part.text}`;
          const occ = (seen.get(base) ?? 0) + 1;
          seen.set(base, occ);
          const partKey = `${base}#${occ}`;
          return part.kind === "key" ? (
            <kbd
              key={partKey}
              className="kbd-k"
              data-mod={part.mod ? "" : undefined}
              data-sym={part.symbol ? "" : undefined}
              data-wide={part.text.length > 1 ? "" : undefined}
            >
              {part.text}
            </kbd>
          ) : part.kind === "sep" ? (
            <span key={partKey} className="kbd-sep">
              {part.text}
            </span>
          ) : (
            <span key={partKey} className="kbd-lbl">
              {part.text}
            </span>
          );
        })}
      </span>
    </span>
  );
}

/** Favicon `<img>` with URL-keyed `onError` fallback to an outline `<Icon>` (auto-recovers when `src` changes). */
export function SafeFavicon({
  src,
  fallback = "globe",
  iconCls = "sm",
  size,
  className,
}: {
  src: string | null | undefined;
  fallback?: IconName;
  iconCls?: string;
  size?: number;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (src && failedSrc !== src) {
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        className={className}
        draggable={false}
        onError={() => setFailedSrc(src)}
      />
    );
  }
  return <Icon name={fallback} cls={iconCls} />;
}
