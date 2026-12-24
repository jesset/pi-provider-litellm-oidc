import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { loadRuntimeConfig, trimTrailingSlash } from "./config.ts";
import type { InstanceConfig, RuntimeConfig } from "./config.ts";
import { setupLiteLLMCostTracking } from "./cost.ts";
import { createDecisionsClassifier } from "./decisions.ts";
import { createImagesApi } from "./images.ts";
import { extractJwtClaim, loginDeviceFlow, refreshAccessToken } from "./keycloak.ts";
import { completeModelsForStorage, fallbackModels, fetchGatewayModels, stampCustomerHeader, storedModels } from "./models.ts";
import { withOmpSupport } from "./omp.ts";
import type { SourcedModelsStoreEntry } from "./models.ts";

function createOAuth(instance: InstanceConfig): NonNullable<ProviderConfig["oauth"]> {
  return {
    name: `${instance.displayName} (Keycloak SSO)`,
    async login(callbacks: OAuthLoginCallbacks) {
      return loginDeviceFlow(instance, callbacks);
    },
    async refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials> {
      return refreshAccessToken(instance, credentials, signal);
    },
    getApiKey(credentials: OAuthCredentials): string {
      return credentials.access;
    },
    modifyModels(models, credentials) {
      return stampCustomerHeader(models, credentials?.access, instance.customer.header, instance.customer.claims);
    },
  };
}

function createProviderConfig(instance: InstanceConfig): ProviderConfig {
  const source = trimTrailingSlash(instance.gatewayBaseUrl);
  return withOmpSupport(instance, {
    name: instance.displayName,
    baseUrl: instance.gatewayBaseUrl,
    api: "anthropic-messages",
    authHeader: true,
    models: fallbackModels(instance),
    oauth: createOAuth(instance),
    images: { "litellm-images": createImagesApi(instance) },
    classifiers: { "litellm-decisions": createDecisionsClassifier(instance) },
    async refreshModels(context): Promise<ProviderModelConfig[]> {
      if (!context.allowNetwork) {
        return storedModels(context.stored, source) ?? fallbackModels(instance);
      }
      const credential = context.credential;
      const bearer = credential?.type === "oauth" ? credential.access : undefined;
      if (!bearer) return fallbackModels(instance);
      const fetched = await fetchGatewayModels(instance, bearer, context.signal);
      if (fetched) {
        const entry: SourcedModelsStoreEntry = {
          models: completeModelsForStorage(fetched, instance),
          checkedAt: Date.now(),
          source,
        };
        await context.publish({ persist: entry });
        return fetched;
      }
      return storedModels(context.stored, source) ?? fallbackModels(instance);
    },
  });
}

function bearerToken(headers: Record<string, string | null>): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "authorization" && value) {
      const token = value.trim().replace(/^Bearer\s+/i, "");
      return token || undefined;
    }
  }
  return undefined;
}

export function setupExtension(pi: ExtensionAPI, config: RuntimeConfig): void {
  for (const instance of config.instances) {
    pi.registerProvider(instance.providerId, createProviderConfig(instance));
  }
  const byProvider = new Map(config.instances.map((instance) => [instance.providerId, instance]));

  pi.on("before_provider_headers", async (event, ctx) => {
    const instance = byProvider.get(ctx.model?.provider ?? "");
    if (!instance) return;

    if (config.session.header) {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (sessionId) {
        event.headers[config.session.header] = `${config.session.prefix}${sessionId}`;
        if (config.session.clientHeader) {
          event.headers[config.session.clientHeader] = "pi";
        }
      }
    }

    if (instance.customer.header) {
      const bearer = bearerToken(event.headers);
      const customerId = bearer ? extractJwtClaim(bearer, instance.customer.claims) : undefined;
      if (customerId) {
        event.headers[instance.customer.header] = customerId;
      }
    }
  });

  if (config.cost.enabled) {
    setupLiteLLMCostTracking(pi, config.instances.map((instance) => instance.providerId), config.cost.header);
  }

  pi.registerCommand("session-header", {
    description: "Show session / customer injection and login state for each LiteLLM OIDC instance",
    handler: async (_args, ctx) => {
      const sessionId = ctx.sessionManager?.getSessionId?.() ?? "(none)";
      const lines = [
        `source      : ${config.source}`,
        `session id : ${sessionId}`,
        config.session.header
          ? `session hdr : ${config.session.header}: ${config.session.prefix}${sessionId} (all instances)`
          : "session hdr : disabled (empty header)",
        `client hdr  : ${config.session.clientHeader ? `${config.session.clientHeader}: pi` : "not enabled"}`,
      ];

      for (const instance of config.instances) {
        lines.push("", `[${instance.providerId}] ${instance.displayName}`);
        // 模态清单：getModelsOfType 防御性探测，兼容无此 API 的运行时
        const countOf = (type: string): number => {
          const registry = ctx.modelRegistry as unknown as {
            getModelsOfType?: (type: string, provider?: string) => readonly unknown[];
          };
          return typeof registry?.getModelsOfType === "function"
            ? (registry.getModelsOfType(type, instance.providerId) ?? []).length
            : -1;
        };
        const modality =
          countOf("image") < 0 || countOf("classifier") < 0
            ? "(runtime has no catalog lookup)"
            : `image × ${countOf("image")}, classifier × ${countOf("classifier")} (codemode: models.generateImages()/classify())`;
        lines.push(`modalities  : ${modality}`);
        const bearer = await ctx.modelRegistry.getApiKeyForProvider(instance.providerId);
        lines.push(`login       : ${bearer ? "signed in" : "signed out"}`);
        if (!instance.customer.header) {
          lines.push("customer hdr: disabled (empty header)");
          continue;
        }
        const customerId = bearer ? extractJwtClaim(bearer, instance.customer.claims) : undefined;
        lines.push(
          `customer hdr: ${instance.customer.header}: ${
            customerId ?? `(unresolved: ${bearer ? `token has no ${instance.customer.claims.join("/")} claim` : "signed out"})`
          }`,
        );
      }

      if (ctx.hasUI) {
        ctx.ui.notify(lines.join("\n"), "info");
      } else {
        console.error(`[litellm-oidc session-header]\n${lines.map((line) => `  ${line}`).join("\n")}`);
      }
    },
  });
}

export default async function (pi: ExtensionAPI): Promise<void> {
  setupExtension(pi, loadRuntimeConfig(process.env));
}
