import { afterEach, describe, expect, it } from "bun:test";
import { loginDeviceFlow, pkceChallenge } from "../extension/keycloak.ts";
import { testInstance } from "./helpers.ts";

/**
 * RFC 8628 Device Flow 安全加固与边界测试：
 * 1) 防钓鱼：始终展示纯 verification_uri，忽略预填 user_code 的 verification_uri_complete，
 *    并对 verification_uri 强制 HTTPS 校验（loopback 例外）；
 * 2) 轮询退避：遵循 IdP 声明的 interval（不私自截断上限），slow_down 增加 5s，
 *    网络错误 / 非 JSON 响应 / HTTP 429 / 5xx 按 2x 指数退避，下次等待越过 deadline 时
 *    直接过期不再发无效请求；
 * 3) OAuth 4xx 语义拒绝（如 access_denied）与 AbortSignal 立即 fail-fast。
 */

const instance = testInstance();
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function createClock(start = Date.parse("2026-12-24T10:00:00Z")) {
  let current = start;
  const waits: number[] = [];
  return {
    now: () => current,
    waits,
    sleep: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      waits.push(ms);
      current += ms;
    },
  };
}

function deviceResponse(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      device_code: "dev-code-1",
      user_code: "WDJB-MJHT",
      verification_uri: "https://keycloak.example.com/device",
      verification_uri_complete: "https://keycloak.example.com/device?user_code=WDJB-MJHT",
      interval: 5,
      expires_in: 600,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function tokenSuccess(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      access_token: "access-jwt",
      refresh_token: "refresh-tok",
      expires_in: 300,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("loginDeviceFlow — 防钓鱼 verification_uri 与响应校验", () => {
  it("忽略 verification_uri_complete，在三级回调中均仅展示纯 verification_uri", async () => {
    const scenarios = ["onDeviceCode", "onAuth", "notify"] as const;
    for (const channel of scenarios) {
      let step = 0;
      globalThis.fetch = (async () => {
        step += 1;
        return step === 1 ? deviceResponse() : tokenSuccess();
      }) as typeof fetch;

      const clock = createClock();
      let shownUri = "";
      let shownCode = "";
      const callbacks: any = { signal: new AbortController().signal };
      if (channel === "onDeviceCode") {
        callbacks.onDeviceCode = (info: { verificationUri: string; userCode: string }) => {
          shownUri = info.verificationUri;
          shownCode = info.userCode;
        };
      } else if (channel === "onAuth") {
        callbacks.onAuth = (info: { url: string; instructions?: string }) => {
          shownUri = info.url;
          shownCode = info.instructions ?? "";
        };
      } else {
        callbacks.notify = (event: { type: string; verificationUri: string; userCode: string }) => {
          expect(event.type).toBe("device_code");
          shownUri = event.verificationUri;
          shownCode = event.userCode;
        };
      }

      const creds = await loginDeviceFlow(instance, callbacks, clock);
      expect(creds.access).toBe("access-jwt");
      expect(shownUri).toBe("https://keycloak.example.com/device");
      expect(shownUri).not.toContain("user_code");
      expect(shownCode).toContain("WDJB-MJHT");
    }
  });

  it("拒绝明文非回环 verification_uri 与非 HTTP 协议，允许回环 http 调试地址", async () => {
    for (const badUri of [
      "http://keycloak.example.com/device",
      "http://127.evil.example.com/device",
      "javascript:alert(1)",
      "file:///etc/passwd",
    ]) {
      globalThis.fetch = (async () => deviceResponse({ verification_uri: badUri })) as typeof fetch;
      await expect(
        loginDeviceFlow(instance, { signal: new AbortController().signal } as any, createClock()),
      ).rejects.toThrow(/Keycloak verification_uri/);
    }

    // loopback http 豁免（与 gateway/keycloak URL 规则一致）
    let step = 0;
    globalThis.fetch = (async () => {
      step += 1;
      return step === 1
        ? deviceResponse({ verification_uri: "http://127.0.0.1:8080/device", interval: 1 })
        : tokenSuccess();
    }) as typeof fetch;
    let shownUri = "";
    await loginDeviceFlow(
      instance,
      { onDeviceCode: (info: any) => { shownUri = info.verificationUri; }, signal: new AbortController().signal } as any,
      createClock(),
    );
    expect(shownUri).toBe("http://127.0.0.1:8080/device");
  });

  it("拒绝缺少必填字段或非法 expires_in 的 device 授权响应", async () => {
    for (const patch of [
      { verification_uri: "" },
      { verification_uri: undefined },
      { device_code: "" },
      { user_code: "" },
      { expires_in: 0 },
      { expires_in: -10 },
      { expires_in: "600" },
    ]) {
      globalThis.fetch = (async () => deviceResponse(patch)) as typeof fetch;
      await expect(
        loginDeviceFlow(instance, { signal: new AbortController().signal } as any, createClock()),
      ).rejects.toThrow(/Keycloak device authorization failed/);
    }

    // 非 JSON 502 错误也能给出可读 HTTP 状态信息
    globalThis.fetch = (async () => new Response("<html>Bad Gateway</html>", { status: 502 })) as typeof fetch;
    await expect(
      loginDeviceFlow(instance, { signal: new AbortController().signal } as any, createClock()),
    ).rejects.toThrow(/HTTP 502/);
  });

  it("设备授权请求与 token 轮询携带匹配的 PKCE S256 参数", async () => {
    const bodies: URLSearchParams[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(new URLSearchParams(String(init?.body ?? "")));
      return bodies.length === 1 ? deviceResponse({ interval: 1 }) : tokenSuccess();
    }) as typeof fetch;

    await loginDeviceFlow(instance, { signal: new AbortController().signal } as any, createClock());
    expect(bodies).toHaveLength(2);
    expect(bodies[0].get("code_challenge_method")).toBe("S256");
    const verifier = bodies[1].get("code_verifier")!;
    expect(pkceChallenge(verifier)).toBe(bodies[0].get("code_challenge"));
  });
});

describe("loginDeviceFlow — RFC 8628 轮询间隔与瞬态失败指数退避", () => {
  it("瞬态故障（网络错误 / HTTP 503 / HTTP 429 / 非 JSON 200）按 2x 指数退避，恢复后可成功登录", async () => {
    const responses: Array<() => Promise<Response>> = [
      () => Promise.resolve(deviceResponse({ interval: 5, expires_in: 600 })),
      // 1) authorization_pending：保持 5s
      () => Promise.resolve(new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 })),
      // 2) 网络故障：5s -> 10s
      () => Promise.reject(new TypeError("connect ETIMEDOUT")),
      // 3) HTTP 503 JSON 响应：10s -> 20s（不把服务端 503 当终态 OAuth 错误终止登录）
      () => Promise.resolve(new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 })),
      // 4) HTTP 429 限流：20s -> 40s
      () => Promise.resolve(new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 })),
      // 5) HTTP 200 但响应体不是 JSON：40s -> 80s
      () => Promise.resolve(new Response("<html>proxy glitch</html>", { status: 200 })),
      // 6) slow_down：80s + 5s = 85s
      () => Promise.resolve(new Response(JSON.stringify({ error: "slow_down" }), { status: 400 })),
      // 7) 最终批准成功
      () => Promise.resolve(tokenSuccess()),
    ];
    let index = 0;
    globalThis.fetch = (async () => responses[index++]()) as typeof fetch;

    const clock = createClock();
    const creds = await loginDeviceFlow(instance, { signal: new AbortController().signal } as any, clock);
    expect(creds).toMatchObject({ access: "access-jwt", refresh: "refresh-tok" });
    expect(clock.waits).toEqual([5_000, 5_000, 10_000, 20_000, 40_000, 80_000, 85_000]);
  });

  it("严格遵守 IdP 声明的大 interval（不私自截断上限）；超过 deadline 不再发送无效轮询", async () => {
    let tokenCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/device")) {
        return deviceResponse({ interval: 120, expires_in: 60 });
      }
      tokenCalls += 1;
      return tokenSuccess();
    }) as typeof fetch;

    const clock = createClock();
    await expect(
      loginDeviceFlow(instance, { signal: new AbortController().signal } as any, clock),
    ).rejects.toThrow(/Device code expired/);
    expect(tokenCalls).toBe(0);
    expect(clock.waits).toEqual([]);
  });

  it("瞬态 503 翻倍后的下一次等待越过 deadline 时直接过期退出，不再多打一次网络", async () => {
    let tokenCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/device")) {
        return deviceResponse({ interval: 1, expires_in: 3 });
      }
      tokenCalls += 1;
      return new Response(JSON.stringify({}), { status: 503 });
    }) as typeof fetch;

    const clock = createClock();
    await expect(
      loginDeviceFlow(instance, { signal: new AbortController().signal } as any, clock),
    ).rejects.toThrow(/Device code expired/);
    // t=0 等 1s -> t=1s 打 1 次 503 -> interval 翻倍到 2s -> t+2s === deadline(3s) 不再轮询
    expect(tokenCalls).toBe(1);
    expect(clock.waits).toEqual([1_000]);
  });

  it("interval 为 0 的本地 fixture 遇到瞬态错误时从默认 5s 起步退避，避免 0ms 死循环", async () => {
    let step = 0;
    globalThis.fetch = (async () => {
      step += 1;
      if (step === 1) return deviceResponse({ interval: 0, expires_in: 30 });
      if (step === 2) return new Response("bad gateway", { status: 502 });
      return tokenSuccess();
    }) as typeof fetch;

    const clock = createClock();
    const creds = await loginDeviceFlow(instance, { signal: new AbortController().signal } as any, clock);
    expect(creds.access).toBe("access-jwt");
    expect(clock.waits).toEqual([0, 5_000]);
  });

  it("OAuth 4xx 语义错误（access_denied / expired_token / 400 非 JSON）立即失败，不退避空转", async () => {
    for (const [response, pattern] of [
      [new Response(JSON.stringify({ error: "access_denied", error_description: "User denied" }), { status: 400 }), /User denied/],
      [new Response(JSON.stringify({ error: "expired_token" }), { status: 400 }), /expired_token/],
      [new Response("Bad Request", { status: 400 }), /HTTP 400/],
    ] as const) {
      let tokenCalls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/auth/device")) return deviceResponse({ interval: 1, expires_in: 60 });
        tokenCalls += 1;
        return response;
      }) as typeof fetch;

      await expect(
        loginDeviceFlow(instance, { signal: new AbortController().signal } as any, createClock()),
      ).rejects.toThrow(pattern);
      expect(tokenCalls).toBe(1);
    }
  });

  it("自定义 AbortSignal reason 立即中止轮询，不被当作瞬态网络错误吞掉", async () => {
    const controller = new AbortController();
    let tokenCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/auth/device")) return deviceResponse({ interval: 1, expires_in: 60 });
      tokenCalls += 1;
      const reason = new Error("user cancelled login");
      controller.abort(reason);
      throw reason;
    }) as typeof fetch;

    await expect(
      loginDeviceFlow(instance, { signal: controller.signal } as any, createClock()),
    ).rejects.toThrow(/user cancelled login/);
    expect(tokenCalls).toBe(1);
  });
});
