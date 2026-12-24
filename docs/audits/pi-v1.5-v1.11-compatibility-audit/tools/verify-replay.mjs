import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("usage: node verify-replay.mjs <replay-directory>");
const jsonl = (name) => readFileSync(join(root, name), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const assistantCost = (name) => jsonl(name).filter((entry) => entry.type === "message_end" && entry.message?.role === "assistant").at(-1)?.message?.usage?.cost;

assert.match(readFileSync(join(root, "omp-login.log"), "utf8"), /Logged in to audit-litellm/, "omp device login");
const catalog = JSON.parse(readFileSync(join(root, "omp-catalog.json"), "utf8"));
const dynamicModels = catalog.models.filter((model) => model.provider === "audit-litellm");
assert.deepEqual(dynamicModels.map((model) => model.id), ["audit-chat"], "omp publishes only verified chat models");
assert.deepEqual(dynamicModels[0].thinking, ["low", "high", "max"], "omp exact thinking levels");

const requests = jsonl("requests.jsonl").filter((entry) => entry.url?.startsWith("/v1/messages")).map((entry) => ({
  pi: entry.headers["user-agent"]?.startsWith("pi/"),
  customer: entry.headers["x-litellm-customer-id"],
  session: entry.headers["x-litellm-trace-id"],
  body: JSON.parse(entry.body),
}));
const ompRequests = requests.filter((entry) => !entry.pi);
const piRequests = requests.filter((entry) => entry.pi);
assert.equal(ompRequests.length, 6, "omp chat request count");
assert.equal(piRequests.length, 2, "pi chat request count");
assert.deepEqual(ompRequests.map((entry) => entry.body.output_config?.effort), ["max", "max", "max", "max", "low", "low"], "omp max and clamped effort wire values");
for (const request of ompRequests) {
  assert.equal(request.body.thinking.type, "adaptive", "omp adaptive thinking");
  assert.equal(request.customer, "audit@example.invalid", "omp customer header");
  assert.equal(request.session, undefined, "omp has no session-header channel");
}
for (const request of piRequests) {
  assert.equal(request.body.thinking.type, "adaptive", "pi adaptive thinking");
  assert.equal(request.body.output_config?.effort, "max", "pi max effort");
  assert.equal(request.customer, "audit@example.invalid", "pi customer header");
  assert.match(request.session, /^audit-/, "pi session header");
}
for (const name of ["pi-original.jsonl", "pi-thinking-prototype.jsonl"]) {
  assert.equal(assistantCost(name)?.total, 0.4, `${name} provider cost`);
  assert.equal(assistantCost(name)?.totalFromProvider, true, `${name} provider cost marker`);
}

const usageRecords = readdirSync(join(root, "sessions")).filter((name) => name.endsWith(".jsonl"))
  .flatMap((name) => jsonl(join("sessions", name)))
  .filter((entry) => entry.type === "model_usage" && entry.purpose === "litellm-response-cost");
assert.equal(usageRecords.length, 1, "omp provider cost record count");
const usage = usageRecords[0].usage;
assert.equal(usage.cost.total, 0.4, "omp provider cost");
assert.equal(usage.cost.totalFromProvider, true, "omp provider cost marker");
for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
  assert.equal(usage[field], 0, `omp cost-only record ${field}`);
}

console.log(JSON.stringify({ ompRequests: ompRequests.length, piRequests: piRequests.length, dynamicModels: dynamicModels.map((model) => model.id), ompCost: usage.cost.total }, null, 2));
