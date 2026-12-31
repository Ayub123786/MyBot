// xAI API driver over the OpenAI chat-completions contract, with the shared retry policy.
import type { ModelCatalog, ProviderDriver } from "../contracts.ts";
import { createOpenAIChatRuntime } from "./openai-chat.ts";

const DRIVER_KIND = "grok";
const DEFAULT_URL = "https://api.x.ai/v1";
const MODELS: ModelCatalog = {
  default: "grok-4.7",
  options: [
    { id: "grok-4.7", label: "Grok 4.7", contextWindow: 500_000 },
    { id: "grok-4", label: "Grok 4" },
    { id: "grok-4-fast", label: "Grok 4 Fast" },
    { id: "grok-3-mini", label: "Grok 3 Mini" },
  ],
};
const KNOWN_GROK_MODELS = new Map(MODELS.options.map((option) => [option.id, option]));
const NON_CHAT_GROK_MODELS = /(?:imagine|image|video|tts|audio|embedding|moderation)/i;

function formatGrokLabel(id: string): string {
  return id
    .split("-")
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

export async function fetchGrokCatalog(url: string, apiKey: string): Promise<ModelCatalog | null> {
  if (!apiKey) return null;
  try {
    const response = await fetch(`${url.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { data?: Array<{ id?: unknown }> } | Array<{ id?: unknown }>;
    const rows = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
    const options: ModelCatalog["options"] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const id = typeof row?.id === "string" ? row.id.trim() : "";
      if (!id || NON_CHAT_GROK_MODELS.test(id) || seen.has(id)) continue;
      seen.add(id);
      options.push(KNOWN_GROK_MODELS.get(id) ?? { id, label: formatGrokLabel(id) });
    }
    if (!options.length) return null;
    return {
      default: options.some((option) => option.id === MODELS.default) ? MODELS.default : options[0].id,
      options,
    };
  } catch {
    return null;
  }
}

export interface GrokConfig {
  tools?: boolean;
  url: string;
  apiKeyEnv: string;
}

function decodeConfig(raw: unknown): GrokConfig {
  const config = (raw ?? {}) as Record<string, unknown>;
  if (config.tools !== undefined && typeof config.tools !== "boolean") throw new Error("tools must be a boolean");
  return {
    ...(config.tools !== undefined ? { tools: config.tools as boolean } : {}),
    url: typeof config.url === "string" ? config.url : DEFAULT_URL,
    apiKeyEnv: typeof config.apiKeyEnv === "string" ? config.apiKeyEnv : "XAI_API_KEY",
  };
}

export const GrokDriver: ProviderDriver<GrokConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Grok (API)", supportsMultipleInstances: true },
  models: MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input) {
    const { config } = input;
    const apiKey = input.environment[config.apiKeyEnv] ?? process.env[config.apiKeyEnv] ?? "";
    let catalog: ModelCatalog = MODELS;
    const refreshModels = async () => {
      const next = await fetchGrokCatalog(config.url, apiKey);
      if (next) catalog = next;
    };
    return createOpenAIChatRuntime({
      input,
      driverKind: DRIVER_KIND,
      apiKey,
      apiUrl: config.url,
      tools: config.tools,
      models: () => catalog,
      refreshModels,
      requestBody: (model, messages, stream) => ({ model, messages, stream }),
      httpErrorLabel: "xAI",
      missingKeyError: `Save an xAI API key in Settings → API keys, or set ${config.apiKeyEnv}.`,
      unavailableReason: "No xAI API key — open Settings → API keys.",
      timeoutMs: 120_000,
      retryScale: Number(process.env.FAKE_GROK_RETRY_SCALE ?? "1"),
      generateModel: () => "grok-3-mini",
      nativeLog: {
        source: "xai.chat.completions",
        outgoing: (_turn, messages, model) => ({ model, messageCount: messages.length }),
        incoming: ({ text, usage }) => ({ text, usage }),
      },
    });
  },
};
