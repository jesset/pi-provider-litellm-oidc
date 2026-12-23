import { appendFileSync } from "node:fs";

export default function (pi) {
  let pending;
  pi.on("after_provider_response", async (event, ctx) => {
    if (ctx.model?.provider !== "audit-litellm") return;
    const raw = event.headers?.["x-litellm-response-cost"];
    const cost = raw === undefined ? undefined : Number.parseFloat(raw);
    pending = cost !== undefined && Number.isFinite(cost) ? cost : undefined;
  });
  pi.on("message_end", async (event, ctx) => {
    if (pending === undefined || event.message?.role !== "assistant" || event.message.provider !== "audit-litellm") return;
    const manager = ctx.sessionManager;
    if (typeof manager?.appendModelUsage !== "function") return;
    const cost = pending;
    pending = undefined;
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    };
    const entryId = manager.appendModelUsage({
      purpose: "litellm-response-cost",
      api: event.message.api,
      provider: event.message.provider,
      model: event.message.model,
      usage,
      stopReason: event.message.stopReason,
    }, { sessionId: manager.getSessionId(), parentId: manager.getLeafId() });
    appendFileSync(process.env.AUDIT_COST_LOG, JSON.stringify({ entryId, cost, sessionCost: manager.getUsageStatistics?.().cost }) + "\n");
  });
}
