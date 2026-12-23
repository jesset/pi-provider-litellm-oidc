import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseConfigFile } from "../extension/config.ts";
import { setupExtension } from "../extension/index.ts";
import type { OmpProviderConfig } from "../extension/omp.ts";
import { withOmpThinking } from "../extension/omp.ts";
import { mockFetch } from "./helpers.ts";

const model = {
  id: "chat",
  name: "chat",
  reasoning: true,
  input: ["text"] as ("text" | "image")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" },
  compat: { forceAdaptiveThinking: true },
};

function register(fallbackModels: any[] = [model]): OmpProviderConfig {
  const providers = new Map<string, OmpProviderConfig>();
  const pi = {
    registerProvider(id: string, config: OmpProviderConfig) {
      providers.set(id, config);
    },
    on() {},
    registerCommand() {},
  } as unknown as ExtensionAPI;
  setupExtension(pi, parseConfigFile({
    instances: [{
      id: "litellm-oidc",
      name: "LiteLLM OIDC",
      gatewayUrl: "https://litellm.example.com",
      keycloakUrl: "https://keycloak.example.com",
      realm: "example",
      clientId: "client",
      fallbackModels,
    }],
  }, "file:test", {}));
  return providers.get("litellm-oidc")!;
}

describe("omp 兼容模型与动态目录", () => {
  it("静态 chat 同时携带 pi map 和 omp adaptive 能力", () => {
    const config = register();
    expect(config.models?.[0].thinkingLevelMap).toEqual(model.thinkingLevelMap);
    expect((config.models?.[0] as any).thinking).toEqual({
      mode: "anthropic-adaptive",
      efforts: ["low", "high", "max"],
      effortMap: { low: "low", high: "high", max: "max" },
      supportsDisplay: true,
      requiresEffort: true,
    });
  });

  it("动态目录携带 Bearer，只向 omp 发布已支持的 chat，并从同一档集生成 thinking", async () => {
    const config = register([]);
    const fetchMock = mockFetch(() => new Response(JSON.stringify({ data: [
      { model_name: "chat-live", model_info: { supports_reasoning: true, reasoning_effort_levels: ["low", "high", "max"] } },
      { model_name: "image-live", model_info: { mode: "image_generation" } },
      { model_name: "judge-live", model_info: { mode: "evaluation" } },
    ] }), { status: 200 }));
    try {
      const result = await config.fetchDynamicModels!("token");
      expect(fetchMock.requests).toHaveLength(1);
      expect(fetchMock.requests[0].init?.headers).toMatchObject({ authorization: "Bearer token" });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("chat-live");
      expect((result[0] as any).thinking).toMatchObject({
        mode: "anthropic-adaptive",
        efforts: ["low", "high", "max"],
        requiresEffort: true,
      });
    } finally {
      fetchMock.restore();
    }
  });

  it("无凭据时不访问网络", async () => {
    const config = register([]);
    const fetchMock = mockFetch(() => new Response("unexpected", { status: 500 }));
    try {
      expect(await config.fetchDynamicModels!(undefined)).toEqual([]);
      expect(fetchMock.requests).toHaveLength(0);
    } finally {
      fetchMock.restore();
    }
  });

  it("网络失败抛错，让 omp 保留缓存并重试", async () => {
    const config = register([]);
    const fetchMock = mockFetch(() => new Response("failure", { status: 502 }));
    try {
      await expect(config.fetchDynamicModels!("token")).rejects.toThrow(/model catalog/);
    } finally {
      fetchMock.restore();
    }
  });

  it("无精确档集时保留已声明的默认能力，非推理模型不增加 thinking", () => {
    const fallback = withOmpThinking({ ...model, thinkingLevelMap: { max: "max" } });
    expect((fallback as any).thinking.efforts).toEqual(["low", "medium", "high", "max"]);
    expect((fallback as any).thinking.requiresEffort).toBe(false);
    const nonReasoning = withOmpThinking({ ...model, reasoning: false });
    expect((nonReasoning as any).thinking).toBeUndefined();
  });

  it("不越过 pi 的 adaptive 和部分 map 语义，也不生成空档集", () => {
    const noAdaptive = withOmpThinking({ ...model, compat: {} });
    expect((noAdaptive as any).thinking).toBeUndefined();

    const noMap = withOmpThinking({ ...model, thinkingLevelMap: undefined });
    expect((noMap as any).thinking.efforts).toEqual(["low", "medium", "high"]);

    const partialMap = withOmpThinking({ ...model, thinkingLevelMap: { low: "low" } });
    expect((partialMap as any).thinking.efforts).toEqual(["low", "medium", "high"]);

    const offOnly = withOmpThinking({
      ...model,
      thinkingLevelMap: { off: "off", minimal: null, low: null, medium: null, high: null },
    });
    expect((offOnly as any).thinking).toBeUndefined();
  });
});
