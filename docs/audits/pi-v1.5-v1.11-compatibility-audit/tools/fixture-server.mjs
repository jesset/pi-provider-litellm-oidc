import http from "node:http";
import { appendFileSync } from "node:fs";

const port = Number(process.argv[2] ?? 0);
const logPath = process.argv[3];
if (!Number.isInteger(port) || port < 0 || !logPath) {
  console.error("usage: node fixture-server.mjs <port> <request-log.jsonl>");
  process.exit(2);
}
let refreshCalls = 0;
const jwt = () => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ email: "audit@example.invalid" })}.signature`;
};
const json = (res, status, value, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(value));
};
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  appendFileSync(logPath, JSON.stringify({ time: new Date().toISOString(), method: req.method, url: req.url, headers: req.headers, body }) + "\n");
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/model/info") {
    return json(res, 200, { data: [
      { model_name: "audit-chat", model_info: { mode: "chat", supports_reasoning: true, max_input_tokens: 200000, max_output_tokens: 64000, reasoning_effort_levels: ["low", "high", "max"] } },
      { model_name: "audit-image", model_info: { mode: "image_generation" } },
      { model_name: "audit-decision", model_info: { mode: "evaluation", max_input_tokens: 65536 } },
    ] });
  }
  if (req.method === "POST" && url.pathname === "/realms/audit/protocol/openid-connect/auth/device") {
    return json(res, 200, { device_code: "device-fixture", user_code: "AUDIT-CODE", verification_uri: "https://keycloak.example.invalid/device", interval: 0, expires_in: 60 });
  }
  if (req.method === "POST" && url.pathname === "/realms/audit/protocol/openid-connect/token") {
    const form = new URLSearchParams(body);
    if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
      return json(res, 200, { access_token: jwt(), refresh_token: "rt-login", expires_in: 3600 });
    }
    refreshCalls += 1;
    return json(res, 200, { access_token: jwt(), refresh_token: `rt-rotated-${refreshCalls}`, expires_in: 3600 });
  }
  if (req.method === "POST" && url.pathname === "/v1/messages") {
    res.writeHead(200, { "content-type": "text/event-stream", "x-litellm-response-cost": "0.4" });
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
    return json(res, 200, { answers: { approved: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 5, output_tokens: 2 } });
  }
  return json(res, 404, { error: `unhandled fixture route: ${req.method} ${url.pathname}` });
});
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  console.log(JSON.stringify({ ready: true, port: actualPort }));
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
