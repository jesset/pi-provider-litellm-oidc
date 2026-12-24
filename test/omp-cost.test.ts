import { describe, expect, it } from "bun:test";
import { setupLiteLLMCostTracking } from "../extension/cost.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function fakePi() {
  const handlers: Record<string, Array<(event: any, ctx: any) => any>> = {};
  const pi = {
    on(event: string, handler: any) {
      (handlers[event] ??= []).push(handler);
    },
  } as unknown as ExtensionAPI;
  return {
    pi,
    async emit(event: string, payload: any, ctx: any) {
      let result: any;
      for (const handler of handlers[event] ?? []) result = await handler(payload, ctx);
      return result;
    },
  };
}

describe("omp model_usage 成本通道", () => {
  it("追加纯成本记录且保留 pi 的消息替换结果", async () => {
    const { pi, emit } = fakePi();
    setupLiteLLMCostTracking(pi, ["litellm-oidc"]);
    const appended: Array<{ record: any; owner: any }> = [];
    const sessionManager = {
      getSessionId: () => "session-1",
      getLeafId: () => "leaf-1",
      appendModelUsage(record: any, owner: any) {
        appended.push({ record, owner });
        return "usage-1";
      },
    };
    await emit("after_provider_response", {
      status: 200,
      headers: { "x-litellm-response-cost": "0.4" },
    }, { model: { provider: "litellm-oidc" } });
    const result = await emit("message_end", {
      message: {
        role: "assistant",
        provider: "litellm-oidc",
        api: "anthropic-messages",
        model: "model-1",
        stopReason: "stop",
        usage: { input: 10, output: 30 },
      },
    }, { sessionManager });

    expect(result.message.usage.cost.total).toBe(0.4);
    expect(result.message.usage.cost.totalFromProvider).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0].owner).toEqual({ sessionId: "session-1", parentId: "leaf-1" });
    expect(appended[0].record).toMatchObject({
      purpose: "litellm-response-cost",
      provider: "litellm-oidc",
      model: "model-1",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { total: 0.4, totalFromProvider: true },
      },
    });
  });

  it("没有 omp 写入能力时只返回消息替换", async () => {
    const { pi, emit } = fakePi();
    setupLiteLLMCostTracking(pi, ["litellm-oidc"]);
    await emit("after_provider_response", {
      status: 200,
      headers: { "x-litellm-response-cost": "0.4" },
    }, { model: { provider: "litellm-oidc" } });
    const result = await emit("message_end", {
      message: {
        role: "assistant",
        provider: "litellm-oidc",
        api: "anthropic-messages",
        model: "model-1",
        stopReason: "stop",
        usage: { input: 10, output: 30 },
      },
    }, { sessionManager: {} });
    expect(result.message.usage.cost.total).toBe(0.4);
  });
});
