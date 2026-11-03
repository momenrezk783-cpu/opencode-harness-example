import { createAI } from "agents/models/opencode";
import type { Plugin } from "@opencode/plugin";

export type ProviderAuthType = "bearer" | "api-key" | "none";
export type ModelBilling = "free" | "paid";
export type ModelSelectionPolicy = "free-first" | "best-available-free" | "manual";

export interface ModelDefinition {
  id: string;
  label: string;
  billing: ModelBilling;
  contextWindow?: number;
  outputLimit?: number;
  priority?: number;
  reasoningEffort?: "low" | "medium" | "high";
}

export interface ProviderDefinition {
  id: string;
  name: string;
  baseUrl?: string;
  authType: ProviderAuthType;
  models: ModelDefinition[];
  enabled: boolean;
}

export interface ModelSelection {
  providerId: string;
  modelId: string;
}

export interface ModelRouterConfig {
  policy: ModelSelectionPolicy;
  selected: ModelSelection;
  providers: ProviderDefinition[];
  paidModelsApproved: boolean;
}

export interface ModelProviderAdapter {
  readonly providerId: string;
  readonly openCodeProviderId: string;
  readonly plugin: Plugin.Plugin;
  model(modelId: string, options?: { reasoningEffort?: "low" | "medium" | "high" }): {
    providerID: string;
    id: string;
  };
}

export interface ModelRouter {
  readonly config: ModelRouterConfig;
  readonly plugins: readonly Plugin.Plugin[];
  readonly activeSelection: ModelSelection;
  readonly defaultModel: { providerID: string; id: string };
  resolve(selection: ModelSelection): { providerID: string; id: string };
}

export const MODEL_ROUTER_STORAGE_KEY = "mizan:model-router-config";

export interface ModelRouterPatch {
  readonly policy?: ModelSelectionPolicy;
  readonly selected?: ModelSelection;
  readonly paidModelsApproved?: boolean;
}

export function createWorkersAIAdapter(binding: Ai): ModelProviderAdapter {
  const ai = createAI({ binding });
  return {
    providerId: "workers-ai",
    openCodeProviderId: "cloudflare",
    plugin: ai.plugin,
    model: (modelId, options) => ai(modelId as Parameters<typeof ai>[0], options)
  };
}

export const DEFAULT_MODEL_ROUTER_CONFIG: ModelRouterConfig = {
  policy: "free-first",
  selected: {
    providerId: "workers-ai",
    modelId: "@cf/zai-org/glm-4.7-flash"
  },
  paidModelsApproved: false,
  providers: [
    {
      id: "workers-ai",
      name: "Cloudflare Workers AI",
      authType: "none",
      enabled: true,
      baseUrl: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run",
      models: [
        {
          id: "@cf/zai-org/glm-4.7-flash",
          label: "GLM 4.7 Flash",
          billing: "free",
          contextWindow: 131072,
          reasoningEffort: "low"
        },
        {
          id: "@cf/moonshotai/kimi-k2.7-code",
          label: "Kimi K2.7 Code",
          billing: "paid",
          contextWindow: 262144,
          reasoningEffort: "low"
        }
      ]
    }
  ]
};

function cloneConfig(config: ModelRouterConfig): ModelRouterConfig {
  return {
    ...config,
    selected: { ...config.selected },
    providers: config.providers.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => ({ ...model }))
    }))
  };
}

function validateConfig(config: ModelRouterConfig): void {
  if (!["free-first", "best-available-free", "manual"].includes(config.policy)) {
    throw new Error("Unsupported model selection policy");
  }
  if (!Array.isArray(config.providers) || config.providers.length === 0) {
    throw new Error("At least one model provider must be configured");
  }
  const providerIds = new Set<string>();
  for (const provider of config.providers) {
    if (!provider.id.trim() || providerIds.has(provider.id)) {
      throw new Error("Provider IDs must be non-empty and unique");
    }
    providerIds.add(provider.id);
    if (!["bearer", "api-key", "none"].includes(provider.authType)) {
      throw new Error(`Unsupported auth type for provider ${provider.id}`);
    }
    const modelIds = new Set<string>();
    for (const model of provider.models) {
      if (!model.id.trim() || modelIds.has(model.id)) {
        throw new Error(`Model IDs must be non-empty and unique within ${provider.id}`);
      }
      modelIds.add(model.id);
    }
  }
}

export function createModelRouter(
  binding: Ai,
  config: ModelRouterConfig = DEFAULT_MODEL_ROUTER_CONFIG,
  adapters: readonly ModelProviderAdapter[] = [createWorkersAIAdapter(binding)]
): ModelRouter {
  const safeConfig = cloneConfig(config);
  validateConfig(safeConfig);
  const adapterMap = new Map(adapters.map((adapter) => [adapter.providerId, adapter]));

  for (const provider of safeConfig.providers) {
    if (provider.enabled && !adapterMap.has(provider.id)) {
      throw new Error(`Provider adapter "${provider.id}" is not installed`);
    }
  }

  const resolve = (selection: ModelSelection) => {
    const provider = safeConfig.providers.find(
      (item) => item.id === selection.providerId && item.enabled
    );
    const model = provider?.models.find((item) => item.id === selection.modelId);
    if (!provider || !model) throw new Error("Requested model is not configured");
    if (model.billing === "paid" && !safeConfig.paidModelsApproved) {
      throw new Error("Paid model selection requires explicit approval");
    }
    const adapter = adapterMap.get(provider.id);
    if (!adapter) throw new Error(`No adapter registered for provider "${provider.id}"`);
    return adapter.model(model.id, { reasoningEffort: model.reasoningEffort });
  };

  const available = safeConfig.providers
    .filter((provider) => provider.enabled)
    .flatMap((provider) =>
      provider.models.map((model) => ({ providerId: provider.id, model }))
    );
  const configuredSelection = available.find(
    (entry) => entry.providerId === safeConfig.selected.providerId &&
      entry.model.id === safeConfig.selected.modelId
  );
  const freeModels = available.filter((entry) => entry.model.billing === "free");
  const bestFree = [...freeModels].sort(
    (left, right) => (right.model.priority ?? 0) - (left.model.priority ?? 0)
  )[0];
  const firstFree = freeModels[0];
  const selected = safeConfig.policy === "manual"
    ? safeConfig.selected
    : safeConfig.policy === "best-available-free"
      ? bestFree
        ? { providerId: bestFree.providerId, modelId: bestFree.model.id }
        : safeConfig.selected
      : configuredSelection?.model.billing === "free"
        ? safeConfig.selected
        : firstFree
          ? { providerId: firstFree.providerId, modelId: firstFree.model.id }
          : safeConfig.selected;

  const plugins = [...new Set(
    safeConfig.providers
      .filter((provider) => provider.enabled)
      .map((provider) => adapterMap.get(provider.id)?.plugin)
      .filter((plugin): plugin is Plugin.Plugin => plugin !== undefined)
  )];

  return {
    config: safeConfig,
    plugins,
    activeSelection: selected,
    defaultModel: resolve(selected),
    resolve
  };
}

export async function loadModelRouterConfig(
  storage: Pick<DurableObjectStorage, "get">
): Promise<ModelRouterConfig> {
  try {
    const stored = await storage.get<ModelRouterConfig>(MODEL_ROUTER_STORAGE_KEY);
    if (!stored) return cloneConfig(DEFAULT_MODEL_ROUTER_CONFIG);
    const merged: ModelRouterConfig = {
      ...DEFAULT_MODEL_ROUTER_CONFIG,
      ...stored,
      selected: stored.selected ?? DEFAULT_MODEL_ROUTER_CONFIG.selected,
      providers:
        Array.isArray(stored.providers) && stored.providers.length > 0
          ? stored.providers
          : DEFAULT_MODEL_ROUTER_CONFIG.providers
    };
    validateConfig(merged);
    return cloneConfig(merged);
  } catch {
    return cloneConfig(DEFAULT_MODEL_ROUTER_CONFIG);
  }
}

export async function saveModelRouterConfig(
  storage: Pick<DurableObjectStorage, "put">,
  current: ModelRouterConfig,
  patch: ModelRouterPatch
): Promise<ModelRouterConfig> {
  const next: ModelRouterConfig = cloneConfig({
    ...current,
    ...(patch.policy !== undefined ? { policy: patch.policy } : {}),
    ...(patch.selected !== undefined ? { selected: patch.selected } : {}),
    ...(patch.paidModelsApproved !== undefined
      ? { paidModelsApproved: patch.paidModelsApproved }
      : {})
  });
  validateConfig(next);
  await storage.put(MODEL_ROUTER_STORAGE_KEY, next);
  return next;
}
