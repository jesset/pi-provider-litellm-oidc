import { pathToFileURL } from "node:url";

if (!process.env.AUDIT_ORIGINAL_EXTENSION) throw new Error("AUDIT_ORIGINAL_EXTENSION must name the original dist/index.js");
const original = (await import(pathToFileURL(process.env.AUDIT_ORIGINAL_EXTENSION).href)).default;

const ordered = ["minimal", "low", "medium", "high", "xhigh", "max"];
const defaults = ["minimal", "low", "medium", "high", "max"];

function withOmpThinking(model) {
  if (model.type !== undefined && model.type !== "chat") return model;
  if (!model.reasoning) return model;
  const map = model.thinkingLevelMap ?? {};
  const exact = ["off", "minimal", "low", "medium", "high"].some((key) => Object.hasOwn(map, key));
  const efforts = (exact ? ordered.filter((level) => typeof map[level] === "string") : defaults)
    .filter((level) => map[level] !== null);
  return {
    ...model,
    thinking: {
      mode: "anthropic-adaptive",
      efforts,
      effortMap: Object.fromEntries(efforts.map((level) => [level, map[level] ?? level])),
      supportsDisplay: true,
      requiresEffort: exact && map.off === null,
    },
  };
}

export default async function (pi) {
  const wrapped = Object.create(pi);
  wrapped.registerProvider = (id, config) => pi.registerProvider(id, {
    ...config,
    models: config.models?.map(withOmpThinking),
    refreshModels: config.refreshModels
      ? async (context) => (await config.refreshModels(context)).map(withOmpThinking)
      : undefined,
  });
  await original(wrapped);
}
