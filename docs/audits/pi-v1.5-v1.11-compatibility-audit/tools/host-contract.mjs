import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const [workspace, extensionPath] = process.argv.slice(2);
if (!workspace || !extensionPath) {
  console.error("usage: node host-contract.mjs <workspace> <extension-dist/index.js>");
  process.exit(2);
}

const importFile = (path) => import(pathToFileURL(path).href);
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const aiPackage = join(workspace, "node_modules", "@earendil-works", "pi-ai");
const codingPackage = join(workspace, "node_modules", "@earendil-works", "pi-coding-agent");
const [ai, coding, aiManifest, codingManifest] = await Promise.all([
  importFile(join(aiPackage, "dist", "index.js")),
  importFile(join(codingPackage, "dist", "index.js")),
  readJson(join(aiPackage, "package.json")),
  readJson(join(codingPackage, "package.json")),
]);

const providerId = "audit-litellm";
const requests = [];
const observations = { versions: { piAi: aiManifest.version, piCodingAgent: codingManifest.version }, checks: {} };
let failCatalog = false;
let refreshMode = "success";
let refreshCalls = 0;
let deviceCalls = 0;
let failChatRemaining = Number(process.env.AUDIT_FAIL_CHAT ?? 0);
globalThis.__auditHooks = [];

function jwt(email = "audit@example.invalid") {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ email })}.signature`;
}

async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res, status, value, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(value));
}

const server = http.createServer(async (req, res) => {
  const body = await bodyOf(req);
  requests.push({ method: req.method, url: req.url, headers: req.headers, body });
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/model/info") {
    if (failCatalog) return json(res, 502, { error: "fixture catalog failure" });
    return json(res, 200, {
      data: [
        {
          model_name: "audit-chat",
          model_info: {
            mode: "chat",
            supports_reasoning: true,
            supports_vision: true,
            max_input_tokens: 200000,
            max_output_tokens: 64000,
            reasoning_effort_levels: ["low", "high", "max"],
          },
        },
        { model_name: "audit-image", model_info: { mode: "image_generation" } },
        { model_name: "audit-decision", model_info: { mode: "evaluation", max_input_tokens: 65536 } },
      ],
    });
  }
  if (req.method === "POST" && url.pathname === "/realms/audit/protocol/openid-connect/auth/device") {
    deviceCalls += 1;
    return json(res, 200, {
      device_code: "device-fixture",
      user_code: "AUDIT-CODE",
      verification_uri: "https://keycloak.example.invalid/device",
      interval: 0,
      expires_in: 60,
    });
  }
  if (req.method === "POST" && url.pathname === "/realms/audit/protocol/openid-connect/token") {
    const form = new URLSearchParams(body);
    if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
      return json(res, 200, { access_token: jwt(), refresh_token: "rt-login", expires_in: 3600 });
    }
    refreshCalls += 1;
    if (refreshMode === "invalid_grant") {
      return json(res, 400, { error: "invalid_grant", error_description: "fixture invalid grant" });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    return json(res, 200, {
      access_token: jwt(),
      refresh_token: `rt-rotated-${refreshCalls}`,
      expires_in: 3600,
    });
  }
  if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/messages")) {
    if (failChatRemaining > 0) {
      failChatRemaining -= 1;
      return json(res, 500, { error: { message: "fixture retry" } }, {
        "retry-after": "0",
        "x-litellm-response-cost": "0.1",
      });
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "x-litellm-response-cost": "0.4",
    });
    res.end([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_audit","type":"message","role":"assistant","model":"audit-chat","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":30}}\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n',
    ].join("\n"));
    return;
  }
  if (req.method === "POST" && url.pathname === "/images/generations") {
    return json(res, 200, { data: [{ b64_json: Buffer.from("fixture-image").toString("base64") }] });
  }
  if (req.method === "POST" && url.pathname === "/systemone") {
    return json(res, 200, {
      answers: { approved: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 5, output_tokens: 2 },
    });
  }
  return json(res, 404, { error: `unhandled fixture route: ${req.method} ${url.pathname}` });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("fixture server did not bind a TCP port");
const origin = `http://127.0.0.1:${address.port}`;
const scratch = await mkdtemp(join(tmpdir(), "pi-oidc-host-contract-"));
const configPath = join(scratch, "litellm-oidc.json");
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const fallbackChat = {
  id: "fallback-chat",
  name: "fallback-chat",
  reasoning: false,
  input: ["text"],
  cost: zeroCost,
  contextWindow: 128000,
  maxTokens: 4096,
};
const cliChat = {
  id: "audit-chat",
  name: "audit-chat",
  reasoning: true,
  input: ["text", "image"],
  cost: zeroCost,
  contextWindow: 200000,
  maxTokens: 64000,
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" },
  compat: { forceAdaptiveThinking: true },
};
await writeFile(configPath, JSON.stringify({
  instances: [{
    id: providerId,
    name: "Audit LiteLLM",
    gatewayUrl: origin,
    keycloakUrl: origin,
    realm: "audit",
    clientId: "audit-client",
    fallbackModels: [fallbackChat, cliChat],
  }],
  session: { header: "x-litellm-trace-id", prefix: "audit-", clientHeader: "x-audit-client" },
  customer: { header: "x-litellm-customer-id", claims: ["email"] },
  cost: { enabled: true, header: "x-litellm-response-cost" },
}));
process.env.LITELLM_OIDC_CONFIG = configPath;
process.env.PI_OFFLINE = "1";

function assertHostContract(checks) {
  assert.deepEqual(checks.extensionLoadErrors, [], "extension load errors");
  assert.equal(checks.providerRegistered, true, "provider registration");
  assert.deepEqual(checks.offlineRefresh.errors, [], "offline refresh errors");
  assert.equal(checks.offlineRefresh.networkRequests, 0, "offline refresh must not use the network");
  assert.ok(checks.offlineRefresh.modelIds.includes("stored-chat"), "offline stored catalog");

  assert.deepEqual(checks.networkRefresh.errors, [], "network refresh errors");
  for (const id of ["audit-chat", "audit-image", "audit-decision"]) {
    assert.ok(checks.networkRefresh.modelIds.includes(id), `network catalog contains ${id}`);
    assert.ok(checks.networkRefresh.persistedIds.includes(id), `persisted catalog contains ${id}`);
  }
  assert.equal(checks.networkRefresh.persistedSource, origin, "persisted catalog source");
  assert.match(checks.networkRefresh.modelInfoAuth, /^Bearer /, "catalog bearer token");
  assert.deepEqual(checks.failedNetworkFallback.errors, [], "failed refresh fallback errors");
  assert.ok(checks.failedNetworkFallback.modelIds.includes("audit-chat"), "failed refresh keeps the stored catalog");

  assert.deepEqual(checks.thinking.supported, ["low", "high", "max"], "thinking level set");
  assert.equal(checks.thinking.stampedCustomerHeader, "audit@example.invalid", "model customer header");
  const chat = checks.realSessionRequest;
  assert.equal(chat.assistantStopReason, "stop", "chat completion");
  assert.equal(chat.assistantCost.total, 0.4, "chat provider cost");
  assert.equal(chat.assistantCost.totalFromProvider, true, "chat provider cost marker");
  assert.match(chat.sessionHeader, /^audit-/, "chat session header");
  assert.equal(chat.clientHeader, "pi", "chat client header");
  assert.equal(chat.customerHeader, "audit@example.invalid", "chat customer header");
  assert.equal(chat.requestThinking.type, "adaptive", "chat adaptive thinking");
  assert.equal(chat.requestOutputConfig.effort, "max", "chat max effort");

  for (const [name, operation] of [["image", checks.imageOperation], ["classifier", checks.classifierOperation]]) {
    assert.equal(operation.stopReason, "stop", `${name} completion`);
    assert.match(operation.authorization, /^Bearer /, `${name} bearer token`);
    assert.equal(operation.customerHeader, "audit@example.invalid", `${name} customer header`);
    assert.equal(operation.explicitRequestHeader, "present", `${name} explicit request header`);
  }

  assert.equal(checks.login.credentialType, "oauth", "device login credential");
  assert.equal(checks.login.deviceCalls, 1, "device authorization calls");
  assert.equal(checks.login.tokenRequestHadVerifier, true, "device login PKCE verifier");
  assert.equal(checks.concurrentRefresh.refreshCalls, 1, "concurrent refresh coalescing");
  assert.equal(new Set(checks.concurrentRefresh.apiKeys).size, 1, "concurrent refresh credentials");
  assert.equal(checks.concurrentRefresh.stored.refresh, "rt-rotated-1", "refresh token rotation persistence");
  assert.ok(checks.refreshError.error, "invalid_grant must reject the refresh");
}

let session;
try {
  const credentials = new ai.InMemoryCredentialStore();
  const modelsStore = new ai.InMemoryModelsStore();
  await credentials.modify(providerId, async () => ({
    type: "oauth",
    access: jwt(),
    refresh: "rt-initial",
    expires: Date.now() + 3_600_000,
  }));
  const storedChat = { ...fallbackChat, id: "stored-chat", name: "stored-chat" };
  await modelsStore.write(providerId, { models: [storedChat], checkedAt: 1 });

  const modelRuntime = await coding.ModelRuntime.create({
    credentials,
    modelsStore,
    modelsPath: null,
    refreshOnCreate: false,
  });
  const settingsManager = coding.SettingsManager.inMemory({ cacheWarmingMode: "off" });
  const resourceLoader = new coding.DefaultResourceLoader({
    cwd: scratch,
    agentDir: scratch,
    settingsManager,
    additionalExtensionPaths: [
      extensionPath,
      fileURLToPath(new URL("hook-probe.mjs", import.meta.url)),
    ],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const initialModel = {
    ...fallbackChat,
    type: "chat",
    provider: providerId,
    api: "anthropic-messages",
    baseUrl: origin,
  };
  ({ session } = await coding.createAgentSession({
    cwd: scratch,
    agentDir: scratch,
    modelRuntime,
    model: initialModel,
    thinkingLevel: "off",
    noTools: "all",
    sessionManager: coding.SessionManager.inMemory(),
    settingsManager,
    resourceLoader,
  }));

  observations.checks.extensionLoadErrors = resourceLoader.getExtensions().errors.map((entry) => entry.error);
  observations.checks.providerRegistered = modelRuntime.getRegisteredProviderIds().includes(providerId);

  const beforeOffline = requests.length;
  const offlineResult = await modelRuntime.refresh({ allowNetwork: false, providers: [providerId] });
  observations.checks.offlineRefresh = {
    errors: [...offlineResult.errors].map(([id, error]) => ({ id, message: error.message })),
    networkRequests: requests.length - beforeOffline,
    modelIds: modelRuntime.getAllModels(providerId).map((model) => model.id),
  };

  const networkResult = await modelRuntime.refresh({ allowNetwork: true, providers: [providerId], force: true });
  const persisted = await modelsStore.read(providerId);
  observations.checks.networkRefresh = {
    errors: [...networkResult.errors].map(([id, error]) => ({ id, message: error.message })),
    modelIds: modelRuntime.getAllModels(providerId).map((model) => model.id),
    persistedIds: persisted?.models.map((model) => model.id),
    persistedSource: persisted?.source,
    modelInfoAuth: requests.findLast((request) => request.url === "/model/info")?.headers.authorization,
  };

  failCatalog = true;
  const failedResult = await modelRuntime.refresh({ allowNetwork: true, providers: [providerId], force: true });
  observations.checks.failedNetworkFallback = {
    errors: [...failedResult.errors].map(([id, error]) => ({ id, message: error.message })),
    modelIds: modelRuntime.getAllModels(providerId).map((model) => model.id),
  };
  failCatalog = false;

  const chat = modelRuntime.getModel(providerId, "audit-chat");
  observations.checks.thinking = chat ? {
    supported: ai.getSupportedThinkingLevels(chat),
    map: chat.thinkingLevelMap,
    compat: chat.compat,
    stampedCustomerHeader: chat.headers?.["x-litellm-customer-id"],
  } : { missing: true };

  if (chat) {
    await session.setModel(chat);
    session.setThinkingLevel("max");
    await session.prompt("Return only ok", { expandPromptTemplates: false });
    const chatRequest = requests.findLast((request) => request.url?.startsWith("/v1/messages") || request.url === "/messages");
    let chatBody;
    try { chatBody = JSON.parse(chatRequest?.body ?? "null"); } catch { chatBody = { parseError: true }; }
    const assistant = session.messages.filter((message) => message.role === "assistant").at(-1);
    observations.checks.realSessionRequest = {
      selectedThinkingLevel: session.thinkingLevel,
      authorization: chatRequest?.headers.authorization,
      sessionHeader: chatRequest?.headers["x-litellm-trace-id"],
      clientHeader: chatRequest?.headers["x-audit-client"],
      customerHeader: chatRequest?.headers["x-litellm-customer-id"],
      requestThinking: chatBody?.thinking,
      requestOutputConfig: chatBody?.output_config,
      assistantStopReason: assistant?.stopReason,
      assistantCost: assistant?.usage?.cost,
    };
  }

  const image = modelRuntime.getModelOfType("image", providerId, "audit-image");
  if (image) {
    const result = await modelRuntime.generateImages(image, { input: [{ type: "text", text: "fixture" }] }, {
      headers: { "x-explicit-request-header": "present" },
    });
    const request = requests.findLast((entry) => entry.url === "/images/generations");
    observations.checks.imageOperation = {
      stopReason: result.stopReason,
      errorMessage: result.errorMessage,
      modelCustomerHeader: image.headers?.["x-litellm-customer-id"],
      authorization: request?.headers.authorization,
      customerHeader: request?.headers["x-litellm-customer-id"],
      explicitRequestHeader: request?.headers["x-explicit-request-header"],
    };
  } else {
    observations.checks.imageOperation = { missing: true };
  }

  const classifier = modelRuntime.getModelOfType("classifier", providerId, "audit-decision");
  if (classifier) {
    const result = await modelRuntime.classify(classifier, {
      state: { text: "fixture" },
      questions: { approved: { type: "bool", instructions: "approve?", criteria: { true: "yes", false: "no" } } },
    }, { headers: { "x-explicit-request-header": "present" } });
    const request = requests.findLast((entry) => entry.url === "/systemone");
    observations.checks.classifierOperation = {
      stopReason: result.stopReason,
      errorMessage: result.errorMessage,
      modelCustomerHeader: classifier.headers?.["x-litellm-customer-id"],
      authorization: request?.headers.authorization,
      customerHeader: request?.headers["x-litellm-customer-id"],
      explicitRequestHeader: request?.headers["x-explicit-request-header"],
    };
  } else {
    observations.checks.classifierOperation = { missing: true };
  }

  const notifications = [];
  const loginCredential = await modelRuntime.login(providerId, "oauth", {
    notify: (event) => notifications.push(event),
    prompt: async () => { throw new Error("fixture login unexpectedly prompted"); },
  });
  observations.checks.login = {
    credentialType: loginCredential.type,
    refresh: loginCredential.refresh,
    deviceCalls,
    notifications,
    stored: await credentials.read(providerId),
    tokenRequestHadVerifier: requests
      .filter((request) => request.url === "/realms/audit/protocol/openid-connect/token")
      .some((request) => new URLSearchParams(request.body).has("code_verifier")),
  };

  await credentials.modify(providerId, async () => ({
    type: "oauth", access: "expired-access", refresh: "rt-expired", expires: Date.now() - 1000,
  }));
  refreshCalls = 0;
  const concurrent = await Promise.all([
    modelRuntime.getAuth(providerId),
    modelRuntime.getAuth(providerId),
    modelRuntime.getAuth(providerId),
  ]);
  observations.checks.concurrentRefresh = {
    refreshCalls,
    apiKeys: concurrent.map((result) => result?.auth.apiKey),
    stored: await credentials.read(providerId),
  };

  refreshMode = "invalid_grant";
  await credentials.modify(providerId, async () => ({
    type: "oauth", access: "expired-access-2", refresh: "rt-invalid", expires: Date.now() - 1000,
  }));
  let refreshError;
  try { await modelRuntime.getAuth(providerId); } catch (error) {
    refreshError = {
      name: error?.name,
      message: error?.message,
      code: error?.code,
      cause: error?.cause instanceof Error ? error.cause.message : String(error?.cause ?? ""),
    };
  }
  observations.checks.refreshError = {
    error: refreshError,
    stored: await credentials.read(providerId),
  };
  observations.checks.hookEvents = globalThis.__auditHooks;

  assertHostContract(observations.checks);
  observations.requests = requests;
  console.log(JSON.stringify(observations, null, 2));
} catch (error) {
  observations.fatal = {
    name: error?.name,
    message: error?.message,
    stack: error?.stack,
  };
  observations.requests = requests;
  console.log(JSON.stringify(observations, null, 2));
  process.exitCode = 1;
} finally {
  session?.dispose();
  await new Promise((resolve) => server.close(resolve));
}
