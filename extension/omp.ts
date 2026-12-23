import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { InstanceConfig } from "./config.ts";
import { fetchGatewayModels } from "./models.ts";

export interface OmpThinkingConfig {
  mode: "anthropic-adaptive";
  efforts: string[];
  effortMap: Record<string, string>;
  supportsDisplay: boolean;
  requiresEffort: boolean;
}

export type OmpProviderModelConfig = ProviderModelConfig & {
  thinking?: OmpThinkingConfig;
};

export interface OmpProviderConfig extends ProviderConfig {
  models?: OmpProviderModelConfig[];
  fetchDynamicModels?: (apiKey: string | undefined) => Promise<readonly OmpProviderModelConfig[]>;
}

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_LEVELS = ["low", "medium", "high"] as const;
const EDGE_LEVELS = ["xhigh", "max"] as const;
const EXACT_LEVEL_KEYS = ["off", "minimal", "low", "medium", "high"] as const;

export function withOmpThinking(model: ProviderModelConfig): OmpProviderModelConfig {
  if (model.type === "image" || model.type === "classifier" || !model.reasoning) return model;
  const compat = model.compat as { forceAdaptiveThinking?: boolean } | undefined;
  if (compat?.forceAdaptiveThinking !== true) return model;
  const map = model.thinkingLevelMap ?? {};
  const exact = EXACT_LEVEL_KEYS.every((level) => Object.hasOwn(map, level));
  const fallbackLevels = [
    ...DEFAULT_LEVELS,
    ...EDGE_LEVELS.filter((level) => typeof map[level] === "string"),
  ];
  const efforts = (exact ? LEVELS.filter((level) => typeof map[level] === "string") : fallbackLevels)
    .filter((level) => map[level] !== null);
  if (efforts.length === 0) return model;
  const thinking: OmpThinkingConfig = {
    mode: "anthropic-adaptive",
    efforts,
    effortMap: Object.fromEntries(efforts.map((level) => [level, map[level] ?? level])),
    supportsDisplay: true,
    requiresEffort: exact && map.off === null,
  };
  return { ...model, thinking };
}

export function withOmpSupport(instance: InstanceConfig, config: ProviderConfig): OmpProviderConfig {
  const refreshModels = config.refreshModels;
  return {
    ...config,
    models: config.models?.map(withOmpThinking),
    refreshModels: refreshModels
      ? async (context) => (await refreshModels(context)).map(withOmpThinking)
      : undefined,
    fetchDynamicModels: async (apiKey) => {
      if (!apiKey) return [];
      const models = await fetchGatewayModels(instance, apiKey);
      if (!models) throw new Error(`Failed to fetch the model catalog for ${instance.providerId}`);
      return models
        .filter((model) => model.type !== "image" && model.type !== "classifier")
        .map(withOmpThinking);
    },
  };
}
