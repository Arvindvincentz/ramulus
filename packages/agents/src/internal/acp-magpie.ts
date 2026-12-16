import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ModelOption, normalizeCanonicalEfforts } from "@ramulus/core";
import { AgentError } from "./errors.ts";
import { readBoundedText } from "./http-body.ts";
import { arr, obj, parseLine, str } from "./json.ts";
import { isLocalMagpieEndpoint } from "./native-gateways.ts";

// Only AuthResolver supplies these for an explicit Magpie binding. Strip them before spawning.
export const MAGPIE_ACP_URL_ENV = "RAMULUS_MAGPIE_ACP_URL";
export const MAGPIE_ACP_BINDING_ENV = "RAMULUS_MAGPIE_ACP_BINDING";
export const MAGPIE_ACP_KEY_ENV = "RAMULUS_MAGPIE_API_KEY";

interface Route {
  id: string;
  label: string;
  efforts: string[];
  context?: number;
  output?: number;
  image: boolean;
}

function positiveLimit(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function readRoutes(base: string, key: string, signal?: AbortSignal): Promise<Route[]> {
  const timeout = AbortSignal.timeout(4_000);
  const res = await fetch(`${base}/models`, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new AgentError(
      res.status === 401 || res.status === 403 ? "auth_required" : "internal",
      `Magpie model discovery returned HTTP ${res.status}`,
    );
  }
  const items = arr(parseLine(await readBoundedText(res, 2 * 1024 * 1024))?.data);
  const routes = new Map<string, Route>();
  for (const item of items) {
    const model = obj(item);
    const id = str(model.id).trim();
    // Config templates in native CLIs expand brace references. Keep model IDs literal.
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9/_.:@+~-]{0,254}$/.test(id) || routes.has(id)) continue;
    if (model.type && !["model", "chat", "text"].includes(str(model.type))) continue;
    const { efforts } = normalizeCanonicalEfforts(
      arr(model.reasoning_levels ?? model.supported_reasoning_levels).map((v) => str(v) || str(obj(v).effort)),
      null,
    );
    const context = positiveLimit(model.context_length ?? model.context_window);
    const output = positiveLimit(model.max_output_tokens);
    routes.set(id, {
      id,
      label: `Magpie · ${id}`,
      efforts,
      ...(context ? { context } : {}),
      ...(output ? { output } : {}),
      image: arr(obj(model.modalities).input).includes("image"),
    });
    if (routes.size >= 512) break;
  }
  return [...routes.values()];
}

async function writeConfig(dir: string, name: string, config: unknown) {
  const path = join(dir, name);
  const text = `${JSON.stringify(config, null, 2)}\n`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await readFile(path, "utf8").catch(() => null)) !== text) {
    const staging = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(staging, text, { flag: "wx", mode: 0o600 });
      await rename(staging, path);
    } finally {
      await rm(staging, { force: true }).catch(() => {});
    }
  }
  return path;
}

function localBase(raw: string) {
  if (!isLocalMagpieEndpoint(raw)) throw new AgentError("unsupported", "This Agent requires a local Magpie endpoint");
  const base = new URL(raw).href.replace(/\/+$/, "");
  return /\/v\d+$/i.test(base) ? base : `${base}/v1`;
}

/** Legacy local accounts may carry one of these public, non-credential sentinels. */
export function isAnonymousMagpieKey(secret?: string) {
  return !secret || ["local", "local-no-key", "magpie"].includes(secret);
}

/** Use the same bounded, non-redirecting model request during credential validation and launch. */
export async function verifyLocalMagpieModels(raw: string, secret: string, signal?: AbortSignal): Promise<string[]> {
  return (await readRoutes(localBase(raw), isAnonymousMagpieKey(secret) ? "" : secret, signal)).map((r) => r.id);
}

export function magpieProfileDirectory(root: string, executor: string, raw: string, credentialId: string | undefined) {
  if (!["kilo", "factory-droid", "minimax-code"].includes(executor))
    throw new AgentError("unsupported", "Unsupported gateway profile");
  const scope = createHash("sha256")
    .update(JSON.stringify([localBase(raw), credentialId]))
    .digest("hex");
  return join(root, executor, scope);
}

export function droidGatewayModels(settings: unknown): ModelOption[] {
  const doc = obj(settings);
  const selected = str(obj(doc.sessionDefaultSettings).model);
  return arr(doc.customModels).flatMap((raw) => {
    const m = obj(raw);
    const id = str(m.id);
    if (!id.startsWith("custom:magpie/") || !isLocalMagpieEndpoint(str(m.baseUrl)) || !str(m.model)) return [];
    return [
      {
        id,
        label: `Magpie · ${str(m.model)}`,
        provider: "magpie",
        efforts: [],
        defaultEffort: null,
        isDefault: id === selected,
      },
    ];
  });
}

export interface AcpLaunch {
  env: NodeJS.ProcessEnv;
  extraArgs: readonly string[];
  models?: ModelOption[];
  /** Non-secret generated settings, for merging approved per-Agent hooks on launch. */
  droidSettings?: Record<string, unknown>;
}

/** One bounded catalog per adapter and binding. Authorization and live capabilities still come from the CLI. */
export function createMagpieLaunch(executor: string, profileRoot?: string) {
  let cache: { scope: string; until: number; routes: Route[] } | null = null;
  return async (
    launch: AcpLaunch,
    purpose: "probe" | "open" | "commands" | "history" | "catalog",
    signal?: AbortSignal,
  ): Promise<AcpLaunch> => {
    const raw = launch.env[MAGPIE_ACP_URL_ENV];
    if (raw === undefined || !["kilo", "factory-droid", "minimax-code"].includes(executor)) return launch;
    if (!profileRoot) throw new AgentError("unsupported", "A Host gateway profile directory is required");
    const base = localBase(raw);
    const env = { ...launch.env };
    const secret = env[MAGPIE_ACP_KEY_ENV] ?? "";
    // Accounts and the CLI use these sentinels when a local service accepts anonymous requests.
    const key = isAnonymousMagpieKey(secret) ? "" : secret;
    const dir = magpieProfileDirectory(profileRoot, executor, base, env[MAGPIE_ACP_BINDING_ENV]);
    delete env[MAGPIE_ACP_URL_ENV];
    delete env[MAGPIE_ACP_BINDING_ENV];
    delete env[MAGPIE_ACP_KEY_ENV];
    if (executor === "minimax-code") {
      env.MINIMAX_DATA_DIR = dir;
      delete env.MCODE_PROVIDER_API_KEY;
    }
    // History is usable while the model gateway is disconnected.
    if (purpose === "history") return { ...launch, env };
    if (key && executor !== "kilo") {
      throw new AgentError(
        "unsupported",
        "This CLI stores provider keys on disk. Use a keyless local Magpie binding or native sign-in.",
      );
    }
    const cacheScope = createHash("sha256").update(dir).update(key).digest("hex");
    const routes =
      purpose !== "probe" && cache?.scope === cacheScope && cache.until > Date.now()
        ? cache.routes
        : await readRoutes(base, key, signal);
    signal?.throwIfAborted();
    const first = routes[0];
    if (!first) throw new AgentError("model_unavailable", "Magpie did not return any chat models");
    cache = { scope: cacheScope, until: Date.now() + 60_000, routes };
    // "magpie" is the non-secret loopback sentinel used by native configs.
    if (executor === "factory-droid") {
      const settings = {
        customModels: routes.map((r) => ({
          id: `custom:magpie/${r.id}`,
          model: r.id,
          displayName: r.label,
          baseUrl: base,
          provider: "openai",
          apiKey: "magpie",
          maxContextLimit: r.context,
          maxOutputTokens: r.output,
          noImageSupport: !r.image,
        })),
        sessionDefaultSettings: { model: `custom:magpie/${first.id}` },
      };
      const file = await writeConfig(dir, "settings.json", settings);
      return {
        env,
        extraArgs: [...launch.extraArgs, "--settings", file],
        models: droidGatewayModels(settings),
        droidSettings: settings,
      };
    }
    if (executor === "minimax-code") {
      const models = Object.fromEntries(
        routes.map((r) => [
          r.id,
          {
            ...(r.context && r.output ? { limit: { context: r.context, output: r.output } } : {}),
            ...(r.efforts.length
              ? {
                  reasoning: true,
                  thinking: { effortOptions: r.efforts },
                  thinking_config: { mode: "switchable", default_value: "true" },
                }
              : {}),
          },
        ]),
      );
      await writeConfig(dir, "config.yaml", {
        defaultModel: `custom_provider:magpie/${first.id}`,
        dataContribution: { enabled: false },
        custom_provider: {
          magpie: {
            name: "Magpie",
            kind: "custom",
            enabled: true,
            api: "openai-completions",
            options: { baseURL: base, apiKey: "magpie", authMode: "api-key" },
            models,
          },
        },
      });
      return { env, extraArgs: launch.extraArgs };
    }
    const models = Object.fromEntries(
      routes.map((r) => [
        r.id,
        {
          name: r.id,
          ...(r.context && r.output ? { limit: { context: r.context, output: r.output } } : {}),
          ...(r.efforts.length
            ? { reasoning: true, variants: Object.fromEntries(r.efforts.map((e) => [e, { reasoningEffort: e }])) }
            : {}),
        },
      ]),
    );
    if (key) env.KILO_MAGPIE_TOKEN = key;
    env.KILO_CONFIG = await writeConfig(dir, "kilo.json", {
      enabled_providers: ["magpie"],
      model: `magpie/${first.id}`,
      small_model: `magpie/${first.id}`,
      provider: {
        magpie: {
          name: "Magpie",
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: base, apiKey: key ? "{env:KILO_MAGPIE_TOKEN}" : "magpie" },
          models,
        },
      },
    });
    return { env, extraArgs: launch.extraArgs };
  };
}
