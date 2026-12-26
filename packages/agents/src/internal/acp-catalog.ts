import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { canonicalizeEffort, type ModelOption, normalizeCanonicalEfforts, splitFastEffortToken } from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { linkDirIfPresent, linkFileIfPresent, stageInputs } from "./isolation-links.ts";
import { arr, type JsonObject, obj, str } from "./json.ts";
import { clampCanonicalEffort } from "./model-match.ts";

export type SelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;
export type BooleanConfigOption = Extract<SessionConfigOption, { type: "boolean" }>;
export type ThoughtConfigOption = SelectConfigOption | BooleanConfigOption;

export function selectConfig(options: SessionConfigOption[], category: string): SelectConfigOption | undefined {
  const byCategory = options.find(
    (option): option is SelectConfigOption => option.type === "select" && option.category === category,
  );
  if (byCategory) return byCategory;
  if (category === "model") {
    return options.find(
      (option): option is SelectConfigOption => option.type === "select" && normalizeConfigId(option.id) === "model",
    );
  }
  return undefined;
}

export function selectChoices(option: SelectConfigOption) {
  return option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]));
}

function normalizeConfigId(id: string): string {
  return id
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

const THOUGHT_SELECT_IDS = new Set([
  "thought_level",
  "thinking",
  "thinking_level",
  "thinking_effort",
  "thinkingeffort",
  "reasoning",
  "reasoning_effort",
  "reasoning_level",
  "effort",
  "extended_thinking",
]);

const THOUGHT_BOOLEAN_IDS = new Set([
  "thought_level",
  "thinking",
  "extended_thinking",
  "reasoning",
  "enable_thinking",
  "thought_enabled",
]);

const RESERVED_NON_THOUGHT_CATEGORIES = new Set([
  "model",
  "mode",
  "permissions",
  "permission",
  "_permission",
  "_provider",
  "sandbox",
]);

/**
 * Locates an ACP reasoning/thinking configOption even when an Agent places it outside
 * `category: "thought_level"` (e.g. under `model_config`, uncategorized, or as a boolean toggle).
 */
export function findThoughtConfig(options: SessionConfigOption[]): ThoughtConfigOption | undefined {
  const controls = options.filter(
    (option): option is ThoughtConfigOption =>
      (option.type === "select" || option.type === "boolean") &&
      !RESERVED_NON_THOUGHT_CATEGORIES.has(normalizeConfigId(option.category ?? "")),
  );
  // Prefer the standard category over names. Keep the original ID for writes.
  return (
    controls.find(
      (option) => option.type === "select" && normalizeConfigId(option.category ?? "") === "thought_level",
    ) ??
    controls.find((option) => option.type === "select" && THOUGHT_SELECT_IDS.has(normalizeConfigId(option.id))) ??
    controls.find(
      (option) =>
        option.type === "boolean" &&
        (normalizeConfigId(option.category ?? "") === "thought_level" ||
          THOUGHT_BOOLEAN_IDS.has(normalizeConfigId(option.id))),
    )
  );
}

const FAST_SELECT_IDS = new Set([
  "speed",
  "service_tier",
  "servicetier",
  "fast",
  "fast_mode",
  "fastmode",
  "priority_tier",
]);

const FAST_BOOLEAN_IDS = new Set(["fast", "fast_mode", "fastmode", "ultrafast", "priority", "highspeed"]);
const STANDARD_SPEED_VALUES = new Set(["standard", "default", "normal", "regular", "off", "false", "auto"]);
const FAST_SPEED_VALUES = new Set(["fast", "ultrafast", "priority", "highspeed", "turbo", "lightning", "on", "true"]);

export interface FastConfigBinding {
  option: SelectConfigOption | BooleanConfigOption;
  fastValue: string | boolean;
  standardValue: string | boolean;
  isFast: boolean;
}

/**
 * Locates a dedicated ACP Fast/Speed service-tier configOption (e.g. Devin's `id: "speed"` with
 * `["standard", "ultrafast" | "fast"]`, or a boolean `fast_mode` option).
 */
export function findFastConfig(options: SessionConfigOption[]): FastConfigBinding | undefined {
  for (const option of options) {
    const normId = normalizeConfigId(option.id);
    if (option.type === "select") {
      if (RESERVED_NON_THOUGHT_CATEGORIES.has(option.category ?? "") || option.category === "thought_level") {
        continue;
      }
      const isSpeedOption =
        FAST_SELECT_IDS.has(normId) || option.category === "speed" || option.category === "service_tier";
      if (!isSpeedOption) continue;
      const choices = selectChoices(option);
      const fastChoices = choices.filter((c) => FAST_SPEED_VALUES.has(normalizeConfigId(c.value)));
      const activeFast = fastChoices.find((c) => c.value === option.currentValue);
      const fastChoice = activeFast ?? fastChoices.find((c) => normalizeConfigId(c.value) === "fast") ?? fastChoices[0];
      if (!fastChoice) continue;
      const standardChoice =
        choices.find((c) => STANDARD_SPEED_VALUES.has(normalizeConfigId(c.value))) ??
        choices.find((c) => !FAST_SPEED_VALUES.has(normalizeConfigId(c.value)));
      if (!standardChoice) continue;
      return {
        option,
        fastValue: fastChoice.value,
        standardValue: standardChoice.value,
        isFast: Boolean(activeFast),
      };
    }
    if (option.type === "boolean" && FAST_BOOLEAN_IDS.has(normId)) {
      return {
        option,
        fastValue: true,
        standardValue: false,
        isFast: option.currentValue === true,
      };
    }
  }
  return undefined;
}

function parseWireChoice(value: string): { raw: string; effort: string; fast: boolean } {
  if (value === "") return { raw: value, effort: "auto", fast: false };
  const split = splitFastEffortToken(value);
  return { raw: value, effort: split.effort, fast: split.fast };
}

/** True when a select `thought_level` option encodes Fast via combined `*-fast` choices (e.g. OpenCode). */
export function thoughtOptionHasFastVariants(option: SelectConfigOption): boolean {
  return selectChoices(option).some((choice) => splitFastEffortToken(choice.value).fast);
}

const GRADED_EFFORT_SET = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/**
 * Translates a canonical Ramulus `(effort, fast)` pair back into the exact native wire value
 * accepted by an ACP select `thought_level` option (e.g. `"off"` -> `"none"`/`"disabled"`,
 * `"auto"` -> `""`/`"default"`/`"enabled"`, `"on"` -> `"thinking"`, `("high", fast=true)` -> `"high-fast"`).
 */
export function nativeEffortValue(option: SelectConfigOption, effort: string, fast?: boolean): string {
  const rawChoices = selectChoices(option).map((entry) => parseWireChoice(entry.value));
  const hasGraded = rawChoices.some((c) => GRADED_EFFORT_SET.has(c.effort));
  const choices = rawChoices.map((c) => ({
    ...c,
    effort: hasGraded && c.effort === "on" ? "auto" : c.effort,
  }));
  const hasFastVariants = choices.some((c) => c.fast);
  const hasAuto = choices.some((c) => c.effort === "auto");
  const req = parseWireChoice(effort);
  const wantFast = fast !== undefined ? fast : req.fast;
  const wantEffort = hasGraded && hasAuto && req.effort === "on" ? "auto" : req.effort;

  if (wantFast && hasFastVariants) {
    const exactFast = choices.find((c) => c.effort === wantEffort && c.fast);
    if (exactFast) return exactFast.raw;
    if (wantEffort === "off") {
      const exactOff = choices.find((c) => c.effort === "off" && !c.fast);
      if (exactOff) return exactOff.raw;
    } else if (wantEffort === "auto" || !wantEffort) {
      const fastChoices = choices.filter((c) => c.fast);
      const preferred =
        fastChoices.find((c) => c.effort === "medium") ??
        fastChoices.find((c) => c.effort === "high") ??
        fastChoices[0];
      if (preferred) return preferred.raw;
    } else {
      const fastChoices = choices.filter((c) => c.fast);
      const clampedFastEffort = clampCanonicalEffort(
        wantEffort,
        fastChoices.map((c) => c.effort),
      );
      if (clampedFastEffort) {
        const hit = fastChoices.find((c) => c.effort === clampedFastEffort);
        if (hit) return hit.raw;
      }
    }
  }

  const exactBase = choices.find((c) => c.effort === wantEffort && !c.fast);
  if (exactBase) return exactBase.raw;

  const exactRaw = choices.find((c) => c.raw === effort);
  if (exactRaw) return exactRaw.raw;

  // Clamping: when an exact canonical effort isn't offered by this model's thinking selector,
  // clamp to the nearest supported canonical effort rank (or keep current default for `"auto"`).
  if (wantEffort === "auto") {
    if (choices.some((c) => c.raw === option.currentValue)) return option.currentValue;
    return (choices.find((c) => !c.fast) ?? choices[0])?.raw ?? effort;
  }

  const baseChoices = choices.filter((c) => !c.fast);
  const pool = baseChoices.length > 0 ? baseChoices : choices;
  const clampedEffort = clampCanonicalEffort(
    wantEffort,
    pool.map((c) => c.effort),
  );
  if (clampedEffort) {
    const hit = pool.find((c) => c.effort === clampedEffort);
    if (hit) return hit.raw;
  }

  return effort;
}

/** Deduplicates, canonicalizes, and sorts effort levels into Ramulus's standard ascending vocabulary. */
export function normalizeEffortOptions(
  rawEfforts: readonly string[],
  defaultEffort: string | null = null,
): { efforts: string[]; defaultEffort: string | null; supportsFast: boolean } {
  const normalized = normalizeCanonicalEfforts(rawEfforts, defaultEffort);
  return {
    efforts: normalized.efforts,
    defaultEffort: normalized.defaultEffort,
    supportsFast: normalized.supportsFast,
  };
}

/**
 * Extracts canonical reasoning efforts and Fast-tier support from ACP `configOptions`,
 * handling non-standard thinking locations, boolean thinking toggles, dedicated `speed` options,
 * and combined `*-fast` effort choices.
 */
export function extractThoughtLevelOptions(options: SessionConfigOption[]): {
  efforts: string[];
  defaultEffort: string | null;
  supportsFast: boolean;
} {
  const thought = findThoughtConfig(options);
  const fastBinding = findFastConfig(options);
  if (!thought) {
    return { efforts: [], defaultEffort: null, supportsFast: Boolean(fastBinding) };
  }
  if (thought.type === "boolean") {
    return {
      efforts: ["off", "on"],
      defaultEffort: thought.currentValue ? "on" : "off",
      supportsFast: Boolean(fastBinding),
    };
  }
  const effortIds = selectChoices(thought).map(({ value }) => value);
  const normalized = normalizeCanonicalEfforts(effortIds, thought.currentValue, { emptyIsAuto: true });
  return {
    efforts: normalized.efforts,
    defaultEffort: normalized.defaultEffort,
    supportsFast: normalized.supportsFast || Boolean(fastBinding),
  };
}

// --- Sibling model variant folding (thinking and fast sibling models) ---

const THINKING_SIBLING_CONTEXT_RE = /^(.+)-thinking(-(?:\d+[mk]))$/i;
const THINKING_SIBLING_TAIL_RE = /^(.+?)(?:-|[:])thinking$/i;

/** Returns the base model ID when `modelId` is a thinking-variant sibling (e.g. `claude-opus-4-6-thinking-1m`). */
export function thinkingSiblingBaseId(modelId: string): string | null {
  const ctxMatch = THINKING_SIBLING_CONTEXT_RE.exec(modelId);
  if (ctxMatch?.[1] && ctxMatch[2]) return `${ctxMatch[1]}${ctxMatch[2]}`;
  const tailMatch = THINKING_SIBLING_TAIL_RE.exec(modelId);
  if (tailMatch?.[1]) return tailMatch[1];
  return null;
}

const FAST_SIBLING_CONTEXT_RE = /^(.+)-(?:fast|highspeed|ultrafast|priority|turbo|lightning)(-(?:\d+[mk]))$/i;
const FAST_SIBLING_TAIL_RE = /^(.+?)[-:](?:fast|highspeed|ultrafast|priority|turbo|lightning)$/i;
const FAST_LABEL_TOKEN_RE =
  /\s*(?:[·(,-]\s*)?\b(?:fast|highspeed|high[\s-]?speed|ultrafast|ultra[\s-]?fast|priority|lightning)\b(?:\s+\d+x\s+usage\s+cost)?\s*\)?/gi;

/** Returns the base model ID when `modelId` is a fast-tier sibling (e.g. `claude-opus-5-5-fast`, `k3.1-pro-highspeed`). */
export function fastSiblingBaseId(modelId: string): string | null {
  const ctxMatch = FAST_SIBLING_CONTEXT_RE.exec(modelId);
  if (ctxMatch?.[1] && ctxMatch[2]) return `${ctxMatch[1]}${ctxMatch[2]}`;
  const tailMatch = FAST_SIBLING_TAIL_RE.exec(modelId);
  if (tailMatch?.[1]) return tailMatch[1];
  return null;
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Verifies that a `-fast` / `-highspeed` sibling shares the same underlying model identity as its base. */
export function labelsMatchFastSibling(baseLabel: string, fastLabel: string, fastId: string): boolean {
  if (!fastLabel || fastLabel === fastId) return true;
  const cleaned = fastLabel.replace(FAST_LABEL_TOKEN_RE, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return cleaned === normalizeLabel(baseLabel);
}

/** Locates the live wire thinking-sibling model ID for `baseModelId`, if advertised in `choices`. */
export function findThinkingSiblingModelId(
  choices: ReadonlyArray<{ value: string; name?: string }>,
  baseModelId: string,
): string | null {
  for (const choice of choices) {
    if (thinkingSiblingBaseId(choice.value) === baseModelId) return choice.value;
  }
  return null;
}

/** Locates the live wire fast-sibling model ID for `baseModelId`, if advertised in `choices`. */
export function findFastSiblingModelId(
  choices: ReadonlyArray<{ value: string; name?: string }>,
  baseModelId: string,
): string | null {
  const baseChoice = choices.find((c) => c.value === baseModelId);
  const baseLabel = baseChoice?.name || baseModelId;
  for (const choice of choices) {
    if (fastSiblingBaseId(choice.value) !== baseModelId) continue;
    if (labelsMatchFastSibling(baseLabel, choice.name || choice.value, choice.value)) {
      return choice.value;
    }
  }
  return null;
}

/**
 * Folds paired `<base>-thinking` (into `efforts: ["off", "on"]`) and paired `<base>-fast` /
 * `<base>-highspeed` (into `supportsFast: true`) sibling models onto their canonical base model.
 */
export function foldSiblingModelVariants(models: readonly ModelOption[]): {
  models: ModelOption[];
  foldedAnyFast: boolean;
} {
  if (models.length < 2) return { models: [...models], foldedAnyFast: false };
  const byId = new Map<string, ModelOption>(models.map((m) => [m.id, { ...m }]));
  const removed = new Set<string>();
  let foldedAnyFast = false;

  // Pass 1: fold `<base>-thinking` / `<base>-thinking-1m` onto `<base>` when base has no efforts.
  for (const m of models) {
    if (removed.has(m.id)) continue;
    const baseId = thinkingSiblingBaseId(m.id);
    if (!baseId || baseId === m.id) continue;
    const base = byId.get(baseId);
    if (!base) continue;
    // Only fold when neither entry already carries multi-level efforts from `thought_level`.
    if (base.efforts.length > 0 || m.efforts.length > 0) continue;
    base.efforts = ["off", "on"];
    base.defaultEffort = m.isDefault ? "on" : "off";
    base.effortsKnown = true;
    if (m.isDefault) base.isDefault = true;
    removed.add(m.id);
  }

  // Pass 2: fold verified `<base>-fast` / `<base>-highspeed` siblings onto `<base>` via `supportsFast: true`.
  for (const m of models) {
    if (removed.has(m.id)) continue;
    const baseId = fastSiblingBaseId(m.id);
    if (!baseId || baseId === m.id) continue;
    const base = byId.get(baseId);
    if (!base) continue;
    if (!labelsMatchFastSibling(base.label, m.label, m.id)) continue;
    base.supportsFast = true;
    foldedAnyFast = true;
    if (m.isDefault) base.isDefault = true;
    if (base.efforts.length === 0 && m.efforts.length > 0) {
      base.efforts = m.efforts;
      base.defaultEffort = m.defaultEffort;
    }
    removed.add(m.id);
  }

  const folded: ModelOption[] = [];
  for (const m of models) {
    if (removed.has(m.id)) continue;
    const entry = byId.get(m.id);
    if (entry) folded.push(entry);
  }
  return { models: folded, foldedAnyFast };
}

const DERIVED_FAMILY_EFFORT_SUFFIXES = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

/** Only IDs advertised behind a family are variants. Top-level models remain independent. */
export function familyEffortSuffixes(family: string, legacyIds: ReadonlySet<string>, choices: ReadonlySet<string>) {
  return DERIVED_FAMILY_EFFORT_SUFFIXES.filter(
    (level) => legacyIds.has(`${family}-${level}`) && !choices.has(`${family}-${level}`),
  );
}

export interface AcpCatalogResult {
  models: ModelOption[];
  /** True when per-model effort options were derived from `<family>-<level>` entries in `availableModels`. */
  derivedFamilyEfforts: boolean;
  /** True when ACP `configOptions` advertised a reasoning/thinking selector. */
  hasThoughtLevel: boolean;
  /** True when ACP `configOptions` or sibling folding discovered Fast-tier support. */
  hasFastTier: boolean;
  /** Session-level `thought_level` options (used when an Agent exposes `thought_level` without a `model` switcher). */
  sessionEfforts: { efforts: string[]; defaultEffort: string | null; supportsFast: boolean } | null;
}

export function acpCatalogWithDetails(options: SessionConfigOption[], legacy: JsonObject): AcpCatalogResult {
  const model = selectConfig(options, "model");
  const thought = findThoughtConfig(options);
  const fastBinding = findFastConfig(options);
  const extractedThought = extractThoughtLevelOptions(options);
  const normalizedEfforts = extractedThought.efforts;
  const sessionEfforts = thought ? extractedThought : null;
  const legacyModelsById = new Map<string, JsonObject>();
  for (const entry of arr(legacy.availableModels)) {
    const rec = obj(entry);
    const id = str(rec.modelId);
    if (id) legacyModelsById.set(id, rec);
  }
  const legacyModelIds = new Set(legacyModelsById.keys());
  const choices = model
    ? selectChoices(model)
    : arr(legacy.availableModels).map((entry) => ({ value: str(obj(entry).modelId), name: str(obj(entry).name) }));
  const current = model?.currentValue ?? str(legacy.currentModelId);
  if (current && !choices.some(({ value }) => value === current)) choices.unshift({ value: current, name: current });
  const choiceIds = new Set(choices.map(({ value }) => value).filter(Boolean));
  let derivedFamilyEfforts = false;
  const extractMetaEfforts = (
    modelId: string,
  ): { efforts: string[]; defaultEffort: string | null; supportsFast: boolean } | null => {
    const rec = legacyModelsById.get(modelId);
    if (!rec) return null;
    const meta = obj(rec._meta);
    const thinking = obj(obj(meta["minimax-code/model"]).thinking);
    const miniMaxEfforts = arr(thinking.effortOptions)
      .map((v) => str(v))
      .filter(Boolean);
    if (miniMaxEfforts.length) return normalizeEffortOptions(miniMaxEfforts, str(thinking.defaultEffort) || null);
    if (meta.supportsReasoningEffort === false) {
      return { efforts: [], defaultEffort: null, supportsFast: false };
    }
    const rawEfforts = arr(meta.reasoningEfforts);
    if (rawEfforts.length === 0) return null;
    const efforts: string[] = [];
    let defaultEffort: string | null = null;
    for (const item of rawEfforts) {
      const e = obj(item);
      const val = typeof item === "string" ? item : str(e.value) || str(e.id);
      if (!val || efforts.includes(val)) continue;
      efforts.push(val);
      if (e.default === true && defaultEffort === null) defaultEffort = val;
    }
    if (efforts.length === 0) return null;
    const metaDefault = str(meta.reasoningEffort);
    if (defaultEffort === null && metaDefault && efforts.includes(metaDefault)) {
      defaultEffort = metaDefault;
    }
    return normalizeEffortOptions(efforts, defaultEffort);
  };
  const rawModels = choices
    .filter(({ value }) => value)
    .map(({ value, name }): ModelOption => {
      const metaEfforts = extractMetaEfforts(value);
      if (metaEfforts) {
        derivedFamilyEfforts = true;
        const supportsFast = metaEfforts.supportsFast || (value === current && extractedThought.supportsFast);
        return {
          id: value,
          label: name || value,
          efforts: metaEfforts.efforts,
          defaultEffort: value === current && thought ? extractedThought.defaultEffort : metaEfforts.defaultEffort,
          ...(metaEfforts.efforts.length === 0 ? { effortsKnown: true } : {}),
          ...(supportsFast ? { supportsFast: true } : {}),
          isDefault: value === current,
        };
      }
      if (value === current) {
        if (normalizedEfforts.length > 0 || !model || legacyModelIds.size === 0) {
          return {
            id: value,
            label: name || value,
            efforts: normalizedEfforts,
            defaultEffort: thought ? extractedThought.defaultEffort : null,
            ...(extractedThought.supportsFast ? { supportsFast: true } : {}),
            isDefault: true,
          };
        }
      }
      // ACP agents such as Antigravity advertise model families in `configOptions[model]`
      // and enumerate every `<family>-<level>` combination only in `models.availableModels`
      // (not as standalone choices in `configOptions[model]`). Exclude sibling models that are
      // already top-level choices (e.g. `gpt-oss-120b` alongside `gpt-oss-120b-medium`).
      const rawDerived = model && legacyModelIds.size > 0 ? familyEffortSuffixes(value, legacyModelIds, choiceIds) : [];
      const active = rawDerived.find((level) => `${value}-${level}` === legacy.currentModelId);
      const derived = normalizeCanonicalEfforts(rawDerived, active ?? null);
      if (derived.efforts.length > 0) derivedFamilyEfforts = true;
      return {
        id: value,
        label: name || value,
        efforts: derived.efforts,
        defaultEffort: derived.defaultEffort,
        isDefault: value === current,
      };
    });

  const { models, foldedAnyFast } = foldSiblingModelVariants(rawModels);
  const hasFastTier =
    Boolean(fastBinding) || extractedThought.supportsFast || foldedAnyFast || models.some((m) => m.supportsFast);
  return {
    models,
    derivedFamilyEfforts,
    hasThoughtLevel: Boolean(thought),
    hasFastTier,
    sessionEfforts,
  };
}

async function readOptional(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function openCodeConfigLayers(env: NodeJS.ProcessEnv): Promise<JsonObject[]> {
  const home = env.HOME || env.USERPROFILE || homedir();
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const dir = env.OPENCODE_CONFIG_DIR?.trim() || join(configHome, "opencode");
  const paths = ["config.json", "opencode.json", "opencode.jsonc"].map((file) => join(dir, file));
  if (env.OPENCODE_CONFIG?.trim()) paths.push(env.OPENCODE_CONFIG.trim());
  const contents = await Promise.all(paths.map((file) => readOptional(file).catch(() => null)));
  const layers: JsonObject[] = [];
  for (const raw of [...contents, env.OPENCODE_CONFIG_CONTENT]) {
    if (!raw) continue;
    try {
      layers.push(obj(JSON.parse(stripJsonComments(raw, { trailingCommas: true }))));
    } catch {
      // Leave syntax diagnostics to the native CLI.
    }
  }
  return layers;
}

/** ACP's "default" variant does not always carry the model's configured reasoning effort. */
export async function openCodeDefaultEffort(
  env: NodeJS.ProcessEnv,
  model: string,
  efforts: readonly string[],
): Promise<string | null> {
  const slash = model.indexOf("/");
  if (slash <= 0 || !efforts.length) return null;
  const provider = model.slice(0, slash);
  const id = model.slice(slash + 1);
  let selected = "";
  let option = "";
  let variant = "";
  for (const layer of await openCodeConfigLayers(env)) {
    selected = str(layer.model).trim() || selected;
    const providerConfig = obj(obj(layer.provider ?? layer.providers)[provider]);
    const entry = obj(obj(providerConfig.models)[id]);
    option = str(obj(entry.options).reasoningEffort) || option;
    variant = str(obj(obj(entry.variants).default).reasoningEffort) || variant;
  }
  // Match the complete provider and model, including any nested routing path.
  const [base, suffix] = selected.split("#");
  if (base !== model) return null;
  const level = canonicalizeEffort(suffix || option || variant);
  return level && level !== "auto" && efforts.includes(level) ? level : null;
}

async function buildOpenCodeDiscoveryEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const baseEnv: NodeJS.ProcessEnv = { ...env, OPENCODE_DISABLE_AUTOUPDATE: "true" };
  const layers = await openCodeConfigLayers(env);
  const userMcpKeys = layers.flatMap((layer) => Object.keys(obj(layer.mcp))).filter(Boolean);
  if (userMcpKeys.length === 0) return baseEnv;
  let overrides: Record<string, unknown> = {};
  if (env.OPENCODE_CONFIG_CONTENT) {
    try {
      const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        overrides = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      return baseEnv;
    }
  }
  const disabledMcp: Record<string, unknown> = { ...obj(overrides.mcp) };
  for (const key of userMcpKeys) {
    disabledMcp[key] = { enabled: false };
  }
  overrides.mcp = disabledMcp;
  return {
    ...baseEnv,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(overrides),
  };
}

export async function acpCatalogEnvironment(
  id: string,
  directory: string,
  env: NodeJS.ProcessEnv,
  purpose: "catalog" | "commands" | "history" = "catalog",
) {
  if (id === "opencode") {
    // The native 1.x client cannot delete a probe session. Keep its catalog
    // database inside the disposable discovery directory, never in history.
    return buildOpenCodeDiscoveryEnv(
      purpose === "catalog" ? { ...env, OPENCODE_DB: join(directory, "catalog.db") } : env,
    );
  }
  if (id !== "gemini") return env;

  // Gemini has no session/delete in ACP. Its disposable 0o700 home owns session and login-cache writes.
  // Security invariant: NEVER copy plaintext credential files (oauth_creds.json, .env) into temp directories;
  // symlink them directly to the user's own config directory so secrets are never duplicated on disk.
  const sourceHome = env.GEMINI_CLI_HOME || env.HOME || env.USERPROFILE || homedir();
  const source = join(sourceHome, ".gemini");
  const target = join(directory, ".gemini");
  const [raw] = await stageInputs([
    readOptional(join(source, "settings.json")),
    mkdir(target, { recursive: true, mode: 0o700 }),
  ]);
  const settings = raw ? obj(JSON.parse(stripJsonComments(raw))) : {};
  const selectedType = str(obj(obj(settings.security).auth).selectedType);
  const model = str(obj(settings.model).name);
  await stageInputs([
    writeFile(
      join(target, "settings.json"),
      JSON.stringify({
        ...(selectedType ? { security: { auth: { selectedType } } } : {}),
        ...(model ? { model: { name: model } } : {}),
        hooksConfig: { enabled: false },
        mcpServers: {},
      }),
      { mode: 0o600 },
    ),
    ...[".env", "google_accounts.json", "oauth_creds.json"].map((name) =>
      linkFileIfPresent(join(source, name), join(target, name)),
    ),
    ...(purpose === "commands"
      ? [
          ...["commands", "skills", "extensions"].map((name) =>
            linkDirIfPresent(join(source, name), join(target, name)),
          ),
          linkDirIfPresent(join(sourceHome, ".agents"), join(directory, ".agents")),
        ]
      : purpose === "history"
        ? ["tmp", "history"].map((name) => linkDirIfPresent(join(source, name), join(target, name)))
        : []),
  ]);
  return {
    ...env,
    HOME: directory,
    USERPROFILE: directory,
    GEMINI_CLI_HOME: directory,
    GEMINI_TELEMETRY_ENABLED: "false",
  };
}
