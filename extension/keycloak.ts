import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { assertSecureUrl, trimTrailingSlash } from "./config.ts";
import type { InstanceConfig } from "./config.ts";

/** 新 AuthInteraction 通道的 device_code 通知事件；legacy 通道无 notify 字段 */
interface DeviceCodeNotifyEvent {
  type: "device_code";
  userCode: string;
  verificationUri: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
}

/**
 * 扩展 login 回调的运行时形状。pi 与 omp 当前都传 legacy OAuthLoginCallbacks
 * （pi 完整、omp 缺 onDeviceCode）；未来框架若把扩展通道切到 AuthInteraction，
 * 对象上会出现 notify/prompt——字段按可选探测，见 loginDeviceFlow 内三级展示。
 */
type LoginCallbacks = OAuthLoginCallbacks & {
  notify?: (event: DeviceCodeNotifyEvent) => void;
};

interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  interval?: number;
  expires_in?: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  error?: string;
  error_description?: string;
}

/**
 * Keycloak 按 RFC 8628 对 authorization_pending / slow_down / access_denied /
 * expired_token 等返回 4xx + JSON error body；限流（429）或服务端故障（5xx）
 * 则可能返回 JSON 或非 JSON 响应体。postForm 保留 HTTP 状态码与解析出的 body，
 * 由调用方区分可恢复的瞬态故障（429 / 5xx / 网络与解析异常）与 OAuth 语义拒绝。
 */
class OAuthHttpError extends Error {
  readonly status: number;
  readonly payload: TokenResponse;

  constructor(url: string, status: number, payload: TokenResponse) {
    const detail = payload.error_description ?? payload.error ?? `HTTP ${status}`;
    super(`Keycloak ${url.split("/").pop()}: ${detail}`);
    this.name = "OAuthHttpError";
    this.status = status;
    this.payload = payload;
  }

  /** HTTP 429 与 5xx 属于可恢复的服务端瞬态故障，区别于 4xx OAuth 语义拒绝。 */
  get isTransient(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

async function postForm(url: string, params: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal,
  });
  let payload: TokenResponse;
  try {
    const parsed: unknown = await response.json();
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("OAuth token response is not a JSON object");
    }
    payload = parsed as TokenResponse;
  } catch (err) {
    if (!response.ok) {
      throw new OAuthHttpError(url, response.status, { access_token: "", expires_in: 0 });
    }
    throw err;
  }
  if (!response.ok) throw new OAuthHttpError(url, response.status, payload);
  return payload;
}

/**
 * RFC 7636 PKCE：Keycloak 26 起 admin console 对 public client 默认将 PKCE method
 * 设为 S256（client 属性 `pkceCodeChallengeMethod`，Capability config 的 "PKCE method"），
 * device 授权端点对 PKCE-enforced client 校验 code_challenge/code_challenge_method
 * （DeviceEndpoint.handleDeviceRequest → AuthorizationEndpointChecker.checkPKCEParams），
 * 缺参报 "Missing parameter: code_challenge_method"。OAuth 2.1 对 public client 全
 * grant 强制 PKCE，属正确安全基线，不应在服务端关闭——扩展自 0.9.1 起实现 PKCE：
 * device 授权请求带 code_challenge（S256），token 轮询带 code_verifier。旧版
 * Keycloak 忽略这些参数，向后兼容（LiteLLM 当前部署同样可用）。
 */

/** RFC 7636 §4.2 S256：challenge = BASE64URL(SHA256(ASCII(verifier)))。 */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

/** RFC 7636 §4.1：verifier 用高熵随机生成，43 字符（32 字节 base64url）。 */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

function keycloakEndpoints(instance: InstanceConfig): { device: string; token: string } {
  const realmBase = `${trimTrailingSlash(instance.keycloakBaseUrl)}/realms/${instance.keycloakRealm}/protocol/openid-connect`;
  return { device: `${realmBase}/auth/device`, token: `${realmBase}/token` };
}

const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_DEVICE_EXPIRES_SECONDS = 600;
const SLOW_DOWN_INCREMENT_MS = 5_000;

export interface DeviceFlowOptions {
  /** 可注入等待函数（默认 node:timers/promises sleep），用于测试精确断言退避间隔。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 可注入时钟函数（默认 Date.now），用于测试确定性验证过期边界。 */
  now?: () => number;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === "AbortError");
}

/** RFC 8628 Device Authorization Flow against Keycloak. */
export async function loginDeviceFlow(
  instance: InstanceConfig,
  callbacks: LoginCallbacks,
  options?: DeviceFlowOptions,
): Promise<OAuthCredentials> {
  const signal = callbacks.signal;
  const now = options?.now ?? Date.now;
  const wait = options?.sleep ?? ((ms: number, abortSignal?: AbortSignal) => sleep(ms, undefined, { signal: abortSignal }));
  const endpoints = keycloakEndpoints(instance);

  // PKCE（见上文）：每个 device flow 会话独立 verifier，challenge 随授权请求发出，
  // verifier 在 token 轮询时兑现——窃取 device_code 无法单独兑换 token
  const codeVerifier = generateCodeVerifier();

  const deviceRes = await fetch(endpoints.device, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: instance.keycloakClientId,
      scope: instance.keycloakScope,
      code_challenge: pkceChallenge(codeVerifier),
      code_challenge_method: "S256",
    }).toString(),
    signal,
  });
  let rawDevice: unknown;
  try {
    rawDevice = await deviceRes.json();
  } catch {
    if (!deviceRes.ok) {
      throw new Error(`Keycloak device authorization failed: HTTP ${deviceRes.status}`);
    }
    throw new Error("Keycloak device authorization failed: invalid JSON response");
  }
  const device = (typeof rawDevice === "object" && rawDevice !== null ? rawDevice : {}) as Partial<DeviceAuthorizationResponse> & {
    error?: string;
    error_description?: string;
  };
  if (!deviceRes.ok) {
    const detail = device.error_description ?? device.error ?? `HTTP ${deviceRes.status}`;
    throw new Error(`Keycloak device authorization failed: ${detail}`);
  }
  if (
    typeof device.device_code !== "string" || !device.device_code.trim() ||
    typeof device.user_code !== "string" || !device.user_code.trim() ||
    typeof device.verification_uri !== "string" || !device.verification_uri.trim()
  ) {
    throw new Error("Keycloak device authorization failed: response missing device_code, user_code, or verification_uri");
  }

  // 防钓鱼（RFC 8628 §5.4）：始终展示纯 verification_uri，不使用预填 user_code 的
  // verification_uri_complete，迫使用户把本机 CLI 显示的设备码与浏览器页面逐字核对；
  // 同时校验其为 https（或本地 loopback http），避免响应被篡改到明文或非 HTTP 协议。
  const verificationUri = device.verification_uri.trim();
  assertSecureUrl("Keycloak verification_uri", verificationUri);

  let expiresInSeconds = DEFAULT_DEVICE_EXPIRES_SECONDS;
  if (device.expires_in !== undefined) {
    if (typeof device.expires_in !== "number" || !Number.isFinite(device.expires_in) || device.expires_in <= 0) {
      throw new Error("Keycloak device authorization failed: invalid expires_in");
    }
    expiresInSeconds = device.expires_in;
  }

  // RFC 8628 §3.2 将 interval 定义为最小等待秒数且不设上限，按 IdP 声明原样遵守；
  // 非法/缺失值回落默认 5s（保留 0 以兼容本地回环 fixture 测试）。
  const intervalSeconds =
    typeof device.interval === "number" && Number.isFinite(device.interval) && device.interval >= 0
      ? device.interval
      : DEFAULT_POLL_INTERVAL_SECONDS;

  // 设备码展示按运行时传入的回调能力三级探测：
  // 1) onDeviceCode —— pi（adaptOAuth 适配器）构造的 legacy 回调完整提供，
  //    走原生设备码对话框；
  // 2) onAuth —— omp（compiled binary）的 legacy 回调省略了 onDeviceCode，
  //    回退到 onAuth：verificationUri 作可点击 URL、userCode 写入 instructions，
  //    omp 的 LoginDialog 渲染等价登录对话框（实测 omp 18.0.0）；
  // 3) notify({type:"device_code"}) —— 新 AuthInteraction 通道（pi-ai 内置
  //    provider 已用此形状；扩展通道未来若切换，此处自动生效，无需发版）。
  if (typeof callbacks.onDeviceCode === "function") {
    callbacks.onDeviceCode({
      userCode: device.user_code,
      verificationUri,
      intervalSeconds,
      expiresInSeconds,
    });
  } else if (typeof callbacks.onAuth === "function") {
    callbacks.onAuth({
      url: verificationUri,
      instructions: `Enter code ${device.user_code} at the URL above to verify`,
    });
  } else if (typeof callbacks.notify === "function") {
    callbacks.notify({
      type: "device_code",
      userCode: device.user_code,
      verificationUri,
      intervalSeconds,
      expiresInSeconds,
    });
  }

  let intervalMs = intervalSeconds * 1000;
  const deadline = now() + expiresInSeconds * 1000;

  while (now() + intervalMs < deadline) {
    await wait(intervalMs, signal);
    signal?.throwIfAborted();

    let poll: TokenResponse;
    let oauthErrorMessage: string | undefined;
    try {
      poll = await postForm(
        endpoints.token,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: instance.keycloakClientId,
          device_code: device.device_code,
          code_verifier: codeVerifier,
        },
        signal,
      );
    } catch (err: unknown) {
      if (isAbortError(err, signal)) throw err;
      // HTTP 4xx（非 429）的 OAuth 语义错误（authorization_pending / slow_down /
      // access_denied / expired_token 等）交给下方分类逻辑，避免 fail-slow；
      // 网络异常、非 JSON 响应体及 429 / 5xx 均视作瞬态故障，按 RFC 8628 §3.5 指数退避（2x）。
      if (err instanceof OAuthHttpError && !err.isTransient) {
        poll = err.payload;
        oauthErrorMessage = err.message;
      } else {
        intervalMs = intervalMs > 0 ? intervalMs * 2 : DEFAULT_POLL_INTERVAL_SECONDS * 1000;
        continue;
      }
    }

    if (poll.access_token) {
      return toCredentials(poll, now);
    }
    if (poll.error === "authorization_pending") continue;
    if (poll.error === "slow_down") {
      intervalMs += SLOW_DOWN_INCREMENT_MS;
      continue;
    }
    throw new Error(`Keycloak device flow ended: ${poll.error_description ?? poll.error ?? oauthErrorMessage ?? "unknown error"}`);
  }

  throw new Error("Device code expired before verification completed. Run /login again.");
}

/**
 * refresh 瞬态失败 backoff。Keycloak 瞬断 / 限流时，
 * pi credential lock 后排队的刷新调用会形成惊群（每次都再打一次 token
 * endpoint）——5s 窗口内直接返回未过期的旧 credentials 避免惊群。按实例 + refresh
 * token keyed（一个凭证的失败不拖累另一个）；仅 transient（网络/解析异常及
 * HTTP 429 / 5xx）记录，4xx OAuth 语义错误（如 invalid_grant）照抛
 * 强制重登；旧 token 已过期时也不 backoff（返回过期凭证无意义，宁可立刻重试）。
 */
const TRANSIENT_REFRESH_BACKOFF_MS = 5_000;
/** refreshToken → backoff 截止时刻（epoch ms） */
const transientRefreshBackoffUntil = new Map<string, number>();

/** RFC 6749 refresh_token grant. Keycloak rotates refresh tokens; the new one must be persisted. */
export async function refreshAccessToken(instance: InstanceConfig, credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials> {
  signal.throwIfAborted();
  const backoffKey = `${instance.providerId}\0${credentials.refresh}`;
  const holdUntil = transientRefreshBackoffUntil.get(backoffKey);
  if (holdUntil !== undefined && Date.now() < holdUntil && Date.now() < credentials.expires) {
    return credentials;
  }
  const endpoints = keycloakEndpoints(instance);
  try {
    const tokens = await postForm(
      endpoints.token,
      {
        grant_type: "refresh_token",
        client_id: instance.keycloakClientId,
        refresh_token: credentials.refresh,
        scope: instance.keycloakScope,
      },
      signal,
    );
    transientRefreshBackoffUntil.delete(backoffKey);
    return toCredentials(tokens);
  } catch (err) {
    if ((!(err instanceof OAuthHttpError) || err.isTransient) && Date.now() < credentials.expires) {
      transientRefreshBackoffUntil.set(backoffKey, Date.now() + TRANSIENT_REFRESH_BACKOFF_MS);
    }
    throw err;
  }
}

/**
 * 从 JWT 中提取第一个命中的非空字符串 claim（不验签）。
 * token 直接来自我们配置的 Keycloak（TLS 通道），且同一 token 本就作为 bearer
 * 发往网关——这里只是把它的 payload claim 镜像成 header，供网关归因，无伪造面。
 * 非 JWT / claim 缺失时返回 undefined。
 */
export function extractJwtClaim(token: string, claims: string[]): string | undefined {
  const payloadSeg = token.split(".")[1];
  if (!payloadSeg) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(payloadSeg, "base64url").toString("utf8")) as Record<string, unknown>;
    for (const claim of claims) {
      const value = payload[claim];
      if (typeof value === "string" && value) return value;
    }
  } catch {
    // 非 JWT（opaque token）等场景：静默跳过，不注入
  }
  return undefined;
}

function toCredentials(tokens: TokenResponse, now: () => number = Date.now): OAuthCredentials {
  if (!tokens.refresh_token) {
    // Keycloak only issues refresh tokens when offline_access scope is granted.
    throw new Error("Keycloak response missing refresh_token — check that the client scope offline_access is enabled");
  }
  return {
    refresh: tokens.refresh_token,
    access: tokens.access_token,
    expires: now() + tokens.expires_in * 1000,
  };
}
