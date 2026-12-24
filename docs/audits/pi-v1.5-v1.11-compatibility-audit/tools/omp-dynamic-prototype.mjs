import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

if (!process.env.AUDIT_ORIGINAL_EXTENSION) throw new Error("AUDIT_ORIGINAL_EXTENSION must name the original dist/index.js");
if (!process.env.AUDIT_DYNAMIC_LOG) throw new Error("AUDIT_DYNAMIC_LOG must name a new JSONL log file");
const original = (await import(pathToFileURL(process.env.AUDIT_ORIGINAL_EXTENSION).href)).default;

const log = (event) => appendFileSync(process.env.AUDIT_DYNAMIC_LOG, JSON.stringify(event) + "\n");

function toOmpModel(model) {
  const { type: _type, ...rest } = model;
  if (model.type === "image") {
    return { ...rest, kind: "image", api: "openai-images" };
  }
  if (model.type === "classifier") {
    return { ...rest, kind: "judge", api: "typesafe" };
  }
  return model;
}

export default async function (pi) {
  const wrapped = Object.create(pi);
  wrapped.registerProvider = (id, config) => {
    console.error(`prototype register ${id}`);
    log({ event: "register", id, hasRefreshModels: typeof config.refreshModels === "function" });
    const refreshModels = config.refreshModels;
    pi.registerProvider(id, {
      ...config,
      models: config.models?.map(toOmpModel),
      fetchDynamicModels: refreshModels
        ? async (apiKey) => {
            console.error(`prototype fetch ${id} auth=${Boolean(apiKey)}`);
            log({ event: "fetch", id, authenticated: Boolean(apiKey) });
            const models = await refreshModels({
              allowNetwork: true,
              credential: apiKey ? { type: "oauth", access: apiKey, refresh: "unused", expires: Date.now() + 3_600_000 } : undefined,
              stored: undefined,
              signal: new AbortController().signal,
              publish: async () => true,
            });
            log({ event: "fetched", id, models: models.map(model => ({ id: model.id, type: model.type })) });
            return models.map(toOmpModel);
          }
        : undefined,
    });
  };
  await original(wrapped);
}
