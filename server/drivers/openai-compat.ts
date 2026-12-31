// Transcript-replay driver for OpenRouter, Groq, Together, llama.cpp, and
// other endpoints that speak the OpenAI chat-completions contract.
import type { ModelCatalog, ProviderDriver } from "../contracts.ts";
import { fetchCerebrasCatalog } from "./cerebras.ts";
import { fetchGrokCatalog } from "./grok.ts";
import { fetchGroqCatalog } from "./groq.ts";
import { fetchMetaCatalog } from "./meta.ts";
import { fetchMistralCatalog } from "./mistral.ts";
import { createOpenAIChatRuntime } from "./openai-chat.ts";
import {
  freeDefault, freeFallbackCatalog, freeLabel, freeToolModels, freeToolsFirst, isOpenRouterOrigin, openRouterFreeTier,
  withOpenRouterTurns, type OpenRouterModelRow,
} from "./openrouter-free.ts";

const DRIVER_KIND = "openai-compat";
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const idleTimeoutMs = () => {
  const raw = process.env.OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS;
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= 2_147_483_647 ? value : DEFAULT_IDLE_TIMEOUT_MS;
};
const DEFAULT_MODELS: ModelCatalog = {
  default: "meta-llama/llama-3.3-70b-instruct",
  options: [
    { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B (OpenRouter)", custom: true },
    { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B (Groq)", custom: true },
  ],
};

const DEFAULT_KEY_ENV = "OPENAI_COMPAT_API_KEY";
/** A provider's own key: such an instance never falls back to the workspace OpenAI-compatible key, URL,
 * model or routing. */
const OWN_KEY_ENVS = new Set(["OMB_OPENAI_API_KEY", "OMB_OPENROUTER_API_KEY", "OMB_GEMINI_API_KEY"]);

const OPENAI_MODELS: ModelCatalog = {
  default: "gpt-5",
  options: [
    { id: "gpt-5", label: "gpt-5" },
    { id: "gpt-5-mini", label: "gpt-5-mini" },
  ],
};

const GEMINI_MODELS: ModelCatalog = {
  default: "gemini-3.5-flash",
  options: [
    { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  ],
};

/** OpenAI's /models also lists embeddings, speech, images, moderation and Responses-only models. */
export function isOpenAIChatModel(id: string): boolean {
  if (!/^(gpt-|chatgpt-|o\d)/i.test(id)) return false;
  return !/(audio|realtime|tts|transcribe|search|image|embedding|moderation|instruct|codex|computer-use|deep-research|-pro\b)/i.test(id);
}

/** Google Gemini's OpenAI-compatible /models includes embeddings, Imagen, Veo, and audio-only models. */
export function isGeminiChatModel(id: string): boolean {
  const clean = id.replace(/^models\//, "");
  if (!/^gemini-/i.test(clean)) return false;
  return !/(embedding|imagen|veo|aqa|tts|native-audio|robotics|computer-use|image-preview|-image\b|deep-research)/i.test(clean);
}

function geminiRank(id: string): number {
  const match = id.match(/^gemini-(\d+)(?:\.(\d+))?/i);
  const version = match ? Number(match[1]) * 100 + Number(match[2] ?? 0) : (/-latest$/i.test(id) ? 299 : 0);
  const previewPenalty = /-preview\b|-exp\b/i.test(id) ? -2 : 0;
  const variantBonus = /\bflash\b/i.test(id) && !/\blite\b/i.test(id) ? 1 : /\blite\b/i.test(id) ? 0.5 : 0;
  return version * 10 + previewPenalty + variantBonus;
}

function formatGeminiLabel(id: string): string {
  return id
    .split("-")
    .map((part) => (/^\d+(?:\.\d+)?$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ")
    .replace(/\bFlash Lite\b/, "Flash-Lite");
}

export async function fetchOpenAICompatCatalog(input: {
  url: string;
  apiKey: string;
  catalog?: "openai" | "gemini";
  model?: string;
  openRouterFreeTier?: boolean;
  timeoutMs?: number;
}): Promise<ModelCatalog | null> {
  if (!input.apiKey) return null;
  try {
    const response = await fetch(`${input.url.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${input.apiKey}` },
      signal: AbortSignal.timeout(input.timeoutMs ?? 8_000),
    });
    if (!response.ok) return null;
    type Row = OpenRouterModelRow & { name?: unknown; display_name?: unknown; created?: unknown };
    const json = await response.json() as { data?: Row[] } | Row[];
    let rows = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
    // OpenAI lists its catalog unordered and mixed with non-chat models.
    if (input.catalog === "openai") {
      rows = rows
        .filter((row) => typeof row.id === "string" && isOpenAIChatModel(row.id))
        .sort((a, b) => (typeof b.created === "number" ? b.created : 0) - (typeof a.created === "number" ? a.created : 0));
    } else if (input.catalog === "gemini") {
      rows = rows
        .flatMap((row) =>
          typeof row.id === "string" && isGeminiChatModel(row.id)
            ? [{ ...row, id: row.id.replace(/^models\//, "") }]
            : [],
        )
        .sort((a, b) => geminiRank(String(b.id)) - geminiRank(String(a.id)));
    }
    const openRouter = isOpenRouterOrigin(input.url);
    const seen = new Set<string>();
    const options: ModelCatalog["options"] = [];
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rawLabel = typeof row.display_name === "string" && row.display_name.trim() ? row.display_name : row.name;
      const defaultLabel = input.catalog === "gemini" ? formatGeminiLabel(id) : id;
      const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel : defaultLabel;
      options.push({
        id,
        label: openRouter ? freeLabel(label, row) : label,
        ...(input.catalog ? {} : { custom: true }),
      });
    }
    if (!options.length) return null;
    const freeTools = input.openRouterFreeTier ? freeToolModels(rows) : [];
    const ordered = freeToolsFirst(options, freeTools);
    if (input.model && !ordered.some((model) => model.id === input.model)) {
      ordered.unshift({ id: input.model, label: input.model, custom: true });
    }
    return { default: input.model ?? freeDefault(freeTools) ?? ordered[0].id, options: ordered };
  } catch {
    return null;
  }
}

function formatAnthropicLabel(id: string): string {
  return id
    .replace(/-\d{8}$/, "")
    .split("-")
    .map((part) => (/^\d+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

export async function fetchAnthropicCatalog(url: string, apiKey: string): Promise<ModelCatalog | null> {
  if (!apiKey) return null;
  const root = url.replace(/\/+$/, "");
  const modelsUrl = root.endsWith("/v1") ? `${root}/models` : `${root}/v1/models`;
  try {
    const response = await fetch(modelsUrl, {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { data?: Array<{ id?: unknown; display_name?: unknown }> };
    const rows = Array.isArray(json?.data) ? json.data : [];
    const options: ModelCatalog["options"] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const id = typeof row?.id === "string" ? row.id.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof row.display_name === "string" && row.display_name.trim()
        ? row.display_name.trim()
        : formatAnthropicLabel(id);
      options.push({ id, label });
    }
    if (!options.length) return null;
    const preferred = options.find((option) => /^claude-sonnet-/i.test(option.id))?.id ?? options[0].id;
    return { default: preferred, options };
  } catch {
    return null;
  }
}

export async function fetchPersonalCatalog(input: {
  provider: string;
  key: string;
  url: string;
}): Promise<ModelCatalog | null> {
  switch (input.provider) {
    case "gemini": return fetchOpenAICompatCatalog({ url: input.url, apiKey: input.key, catalog: "gemini" });
    case "openai": return fetchOpenAICompatCatalog({ url: input.url, apiKey: input.key, catalog: "openai" });
    case "openrouter":
    case "openaiCompat": return fetchOpenAICompatCatalog({ url: input.url, apiKey: input.key });
    case "anthropic": return fetchAnthropicCatalog(input.url, input.key);
    case "xai": return fetchGrokCatalog(input.url, input.key);
    case "mistral": return fetchMistralCatalog(input.url, input.key);
    case "cerebras": return fetchCerebrasCatalog(input.url, input.key);
    case "groq": return fetchGroqCatalog(input.url, input.key);
    case "meta": return fetchMetaCatalog(input.url, input.key);
    default: return null;
  }
}

export interface OpenAICompatConfig {
  tools?: boolean;
  url: string;
  apiKeyEnv: string;
  catalog?: "openai" | "gemini";
  key?: string;
  model?: string;
  provider?: string;
  managedModels?: string[];
}

function isOpenRouterUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

function decodeConfig(raw: unknown): OpenAICompatConfig {
  const config = (raw ?? {}) as Record<string, unknown>;
  if (config.tools !== undefined && typeof config.tools !== "boolean") throw new Error("tools must be a boolean");
  if (config.managedModels !== undefined && (!Array.isArray(config.managedModels) || !config.managedModels.length || config.managedModels.some(model => typeof model !== "string" || !model.trim()))) throw new Error("Invalid managed models.");
  const ownKey = typeof config.apiKeyEnv === "string" && OWN_KEY_ENVS.has(config.apiKeyEnv);
  if (config.catalog !== undefined && config.catalog !== "openai" && config.catalog !== "gemini") throw new Error("catalog must be \"openai\" or \"gemini\"");
  const envUrl = ownKey ? undefined : process.env.OPENAI_COMPAT_URL;
  return {
    ...(config.tools !== undefined ? { tools: config.tools as boolean } : {}),
    ...(config.managedModels ? { managedModels: config.managedModels as string[] } : {}),
    url: (typeof config.url === "string" && config.url ? config.url : envUrl || "https://openrouter.ai/api/v1")
      .replace(/\/+$/, ""),
    apiKeyEnv: typeof config.apiKeyEnv === "string" && config.apiKeyEnv
      ? config.apiKeyEnv
      : DEFAULT_KEY_ENV,
    ...(config.catalog === "openai" || config.catalog === "gemini" ? { catalog: config.catalog } : {}),
    key: typeof config.key === "string" && config.key ? config.key : undefined,
    model: typeof config.model === "string" && config.model
      ? config.model
      : ownKey ? undefined : process.env.OPENAI_COMPAT_MODEL || undefined,
    // An explicit empty override disables inherited routing; absent still inherits the global pin.
    provider: typeof config.provider === "string"
      ? config.provider || undefined
      : ownKey ? undefined : process.env.OPENAI_COMPAT_PROVIDER || undefined,
  };
}

export const OpenAICompatDriver: ProviderDriver<OpenAICompatConfig> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Other (OpenAI-compatible)",
    supportsMultipleInstances: true,
    access: "api",
  },
  models: DEFAULT_MODELS,
  install: {
    docsUrl: "https://openrouter.ai/keys",
    settings: "connections",
    signInCommand: "Save an OpenAI-compatible API key in Settings → API keys, or set OPENAI_COMPAT_API_KEY on the server.",
  },
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input) {
    const { config } = input;
    // An instance naming its own key variable reads only that one: the workspace key must not reach its host.
    const ownKeyVariable = config.apiKeyEnv !== DEFAULT_KEY_ENV;
    const apiKey =
      config.key ??
      input.environment[config.apiKeyEnv] ??
      (ownKeyVariable ? undefined : input.environment[DEFAULT_KEY_ENV]) ??
      process.env[config.apiKeyEnv] ??
      (ownKeyVariable ? undefined : process.env[DEFAULT_KEY_ENV]) ??
      "";
    const missingKey = !ownKeyVariable || OWN_KEY_ENVS.has(config.apiKeyEnv)
      ? "No API key — open Settings → API keys."
      : `no API key — set ${config.apiKeyEnv} or add it to the instance config`;
    const seeded = config.catalog === "openai" ? OPENAI_MODELS : config.catalog === "gemini" ? GEMINI_MODELS : DEFAULT_MODELS;
    let catalog: ModelCatalog = config.managedModels
      ? { default: config.managedModels[0], options: config.managedModels.map(id => ({ id, label: id })) }
      : config.model
      ? {
          default: config.model,
          options: seeded.options.some((model) => model.id === config.model)
            ? seeded.options
            : [{ id: config.model, label: config.model, custom: true }, ...seeded.options],
        }
      : seeded;
    const openRouter = Boolean(apiKey) && !config.managedModels && isOpenRouterOrigin(config.url);
    const freeTier = () => openRouter ? openRouterFreeTier(apiKey, config.url) : Promise.resolve(null);

    const fetchModels = async () => {
      if (config.managedModels) return;
      const next = await fetchOpenAICompatCatalog({
        url: config.url,
        apiKey,
        catalog: config.catalog,
        model: config.model,
        openRouterFreeTier: Boolean(await freeTier()),
      });
      if (next) catalog = next;
    };
    const loading = apiKey ? Promise.all([
      config.model ? null : freeTier().then((free) => {
        if (free && catalog === seeded) catalog = freeFallbackCatalog(seeded);
      }),
      fetchModels(),
    ]) : null;

    const runtime = createOpenAIChatRuntime({
      input,
      driverKind: DRIVER_KIND,
      apiKey,
      apiUrl: config.url,
      tools: config.tools,
      computerUse: true,
      nudgeAnnouncedAction: true,
      models: () => catalog,
      refreshModels: fetchModels,
      requestBody: (model, messages, stream) => ({
        model,
        messages,
        stream,
        stream_options: stream ? { include_usage: true } : undefined,
        ...(config.provider && isOpenRouterUrl(config.url)
          ? { provider: { order: [config.provider], allow_fallbacks: false } }
          : {}),
      }),
      httpErrorLabel: "upstream",
      missingKeyError: missingKey,
      unavailableReason: missingKey,
      timeoutMs: idleTimeoutMs(),
      reasoning: true,
      billing: "metered",
      includeUsageInCompleted: true,
      nativeLog: {
        source: "openai-compat.chat.completions",
        outgoing: (_turn, messages, model, tools) => ({
          model,
          messageCount: messages.length,
          tools: tools.map(tool => tool.function.name),
        }),
        incoming: ({ text, reasoning, usage }) => ({
          textLength: text.length,
          reasoningLength: reasoning.length,
          usage,
        }),
      },
    });
    return openRouter && loading ? withOpenRouterTurns(runtime, loading) : runtime;
  },
};
