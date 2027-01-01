import type { ApiKeyAuth, Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  createModels,
  createProvider,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import type { ModelRef } from "@earendil-works/pi-durable";
import { getHostSecret, type GetHostSecretOptions } from "./secrets.ts";
import {
  getHostUnslothToken,
  UNSLOTH_HOST_URL,
  UNSLOTH_PROVIDER,
  type UnslothModelInfo,
} from "./unsloth.ts";

export const DEFAULT_MODEL = "deepseek/deepseek-flash";
export const DEFAULT_MODEL_REF: ModelRef = {
  provider: "deepseek",
  modelId: "deepseek-flash",
};

export function parseModelSpec(spec: string | null | undefined): ModelRef | null {
  if (!spec || typeof spec !== "string") return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    // Bare model ID: assume deepseek if it matches a DeepSeek model
    if (trimmed.startsWith("deepseek")) {
      return { provider: "deepseek", modelId: trimmed };
    }
    return null;
  }
  const provider = trimmed.slice(0, slash).trim();
  const modelId = trimmed.slice(slash + 1).trim();
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

export function formatModelRef(ref: ModelRef | null | undefined): string | null {
  if (!ref || !ref.provider || !ref.modelId) return null;
  return `${ref.provider}/${ref.modelId}`;
}

export interface CreateHostModelsOptions {
  secretOpts?: GetHostSecretOptions;
  unslothBaseUrl?: string;
  unslothModels?: readonly UnslothModelInfo[];
  getUnslothToken?: () => Promise<string | null>;
}

function buildDeepSeekProvider(secretOpts?: GetHostSecretOptions): Provider<"openai-completions"> {
  const auth: ApiKeyAuth = {
    name: "DeepSeek API key (Host Keychain / env)",
    async check() {
      const key = await getHostSecret("DEEPSEEK_API_KEY", secretOpts);
      if (!key) return undefined;
      return { type: "api_key", source: "DEEPSEEK_API_KEY" };
    },
    async resolve() {
      const key = await getHostSecret("DEEPSEEK_API_KEY", secretOpts);
      if (!key) return undefined;
      return {
        auth: { apiKey: key },
        source: "DEEPSEEK_API_KEY",
      };
    },
  };

  return createProvider({
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    auth: { apiKey: auth },
    models: Object.values(DEEPSEEK_MODELS),
    api: openAICompletionsApi(),
  });
}

function buildUnslothModelsList(
  unslothModels: readonly UnslothModelInfo[],
  baseUrlV1: string
): Model<"openai-completions">[] {
  return unslothModels.map((m) => ({
    id: m.id,
    name: m.displayName || m.id.split("/").pop() || m.id,
    api: "openai-completions",
    provider: UNSLOTH_PROVIDER,
    baseUrl: baseUrlV1,
    reasoning: m.reasoning !== false,
    input: m.vision === false ? ["text"] : ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow > 0 ? m.contextWindow : 131_072,
    maxTokens: 32_768,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  }));
}

function buildUnslothProvider(
  unslothModels: readonly UnslothModelInfo[],
  opts?: {
    baseUrl?: string;
    getToken?: () => Promise<string | null>;
  }
): Provider<"openai-completions"> {
  const baseUrlV1 = `${(opts?.baseUrl || UNSLOTH_HOST_URL).replace(/\/+$/, "")}/v1`;
  const resolveToken = opts?.getToken ?? (() => getHostUnslothToken());

  const auth: ApiKeyAuth = {
    name: "Unsloth Studio (Local)",
    async check() {
      return { type: "api_key", source: "Unsloth Studio" };
    },
    async resolve() {
      const token = await resolveToken();
      return {
        auth: {
          apiKey: token || "unsloth-local",
          baseUrl: baseUrlV1,
        },
        source: token ? "UNSLOTH_API_KEY" : "Unsloth Studio (local)",
      };
    },
  };

  return createProvider({
    id: UNSLOTH_PROVIDER,
    name: "Unsloth Studio",
    baseUrl: baseUrlV1,
    auth: { apiKey: auth },
    models: buildUnslothModelsList(unslothModels, baseUrlV1),
    api: openAICompletionsApi(),
  });
}

export function createHostModels(opts?: CreateHostModelsOptions): MutableModels {
  const models = createModels();
  models.setProvider(buildDeepSeekProvider(opts?.secretOpts));
  models.setProvider(
    buildUnslothProvider(opts?.unslothModels ?? [], {
      baseUrl: opts?.unslothBaseUrl,
      getToken: opts?.getUnslothToken,
    })
  );
  return models;
}

export function refreshUnslothProvider(
  models: MutableModels,
  unslothModels: readonly UnslothModelInfo[],
  opts?: {
    baseUrl?: string;
    getToken?: () => Promise<string | null>;
  }
): void {
  models.setProvider(buildUnslothProvider(unslothModels, opts));
}
