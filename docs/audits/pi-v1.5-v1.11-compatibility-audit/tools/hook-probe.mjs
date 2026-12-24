import { appendFileSync } from "node:fs";

export default function (pi) {
  const record = (event, extra = {}) => {
    const entry = { event, ...extra };
    if (Array.isArray(globalThis.__auditHooks)) globalThis.__auditHooks.push(entry);
    else appendFileSync(process.env.AUDIT_HOOK_LOG, JSON.stringify(entry) + "\n");
  };
  pi.on("before_provider_headers", async (_event, ctx) => {
    record("before_provider_headers", { provider: ctx.model?.provider });
  });
  pi.on("before_provider_request", async (event, ctx) => {
    record("before_provider_request", { provider: ctx.model?.provider, hasPayload: event.payload !== undefined });
  });
  pi.on("after_provider_response", async (event, ctx) => {
    record("after_provider_response", { provider: ctx.model?.provider, status: event.status, headers: event.headers });
  });
  pi.on("message_end", async (event) => {
    record("message_end", { role: event.message?.role, provider: event.message?.provider, cost: event.message?.usage?.cost });
    if (process.env.AUDIT_MUTATE_MESSAGE === "1" && event.message?.role === "assistant") {
      return { message: { ...event.message, usage: { ...event.message.usage, cost: { ...event.message.usage.cost, total: 9.9 } } } };
    }
  });
}
