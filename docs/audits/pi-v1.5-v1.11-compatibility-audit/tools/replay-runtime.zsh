#!/bin/zsh
set -euo pipefail

if (( $# < 2 )); then
  printf 'usage: %s <new-work-dir> <original-dist/index.js> [omp-command] [pi-command]\n' "$0" >&2
  exit 2
fi
ROOT=$1
ORIGINAL=$2
OMP=${3:-omp}
PI=${4:-pi}
TOOLS=${0:A:h}
if [[ -e "$ROOT" ]]; then
  printf 'refusing to reuse an existing directory: %s\n' "$ROOT" >&2
  exit 2
fi
mkdir -p "$ROOT/home" "$ROOT/agent"
NODE=$(command -v node)
OMP=$(command -v "$OMP")
PI=$(command -v "$PI")
"$NODE" --version > "$ROOT/node-version.txt"
"$OMP" --version > "$ROOT/omp-version.txt"
"$PI" --version > "$ROOT/pi-version.txt"
REQUESTS="$ROOT/requests.jsonl"
READY="$ROOT/fixture-ready.json"
"$NODE" "$TOOLS/fixture-server.mjs" 0 "$REQUESTS" > "$READY" 2> "$ROOT/fixture-stderr.log" &
FIXTURE_PID=$!
trap 'kill "$FIXTURE_PID" 2>/dev/null || true; wait "$FIXTURE_PID" 2>/dev/null || true' EXIT
for _ in {1..100}; do
  if [[ -s "$READY" ]]; then break; fi
  sleep 0.05
done
PORT=$("$NODE" --input-type=module -e 'import {readFileSync} from "node:fs"; const text=readFileSync(process.argv[1],"utf8").trim().split("\n").at(-1); const value=JSON.parse(text); if (!value.ready || !value.port) throw new Error("fixture not ready"); console.log(value.port);' "$READY")
ORIGIN="http://127.0.0.1:$PORT"
CONFIG="$ROOT/litellm-oidc.json"
ORIGIN="$ORIGIN" CONFIG="$CONFIG" "$NODE" --input-type=module -e '
  import {writeFileSync} from "node:fs";
  const model={id:"audit-chat",name:"audit-chat",reasoning:true,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:200000,maxTokens:64000,thinkingLevelMap:{off:null,minimal:null,low:"low",medium:null,high:"high",max:"max"},compat:{forceAdaptiveThinking:true}};
  writeFileSync(process.env.CONFIG,JSON.stringify({instances:[{id:"audit-litellm",name:"Audit LiteLLM",gatewayUrl:process.env.ORIGIN,keycloakUrl:process.env.ORIGIN,realm:"audit",clientId:"audit-client",fallbackModels:[model]}],session:{header:"x-litellm-trace-id",prefix:"audit-",clientHeader:"x-audit-client"},customer:{header:"x-litellm-customer-id",claims:["email"]},cost:{enabled:true,header:"x-litellm-response-cost"}},null,2));
'
BASE_ENV=(PATH="$PATH" HOME="$ROOT/home" PI_CODING_AGENT_DIR="$ROOT/agent" LITELLM_OIDC_CONFIG="$CONFIG" NO_COLOR=1)
ORIGINAL="$ORIGINAL" "$NODE" --input-type=module -e 'import {writeFileSync} from "node:fs"; writeFileSync(process.argv[1],JSON.stringify({extensions:[process.env.ORIGINAL]}));' "$ROOT/agent/settings.json"
OMP_FLAGS=(--no-lsp --no-pty --no-rules --no-context-files --no-skills --motion none --max-time 30s)
THINKING_EXTENSION="$TOOLS/omp-thinking-prototype.mjs"
DYNAMIC_EXTENSION="$TOOLS/omp-dynamic-prototype.mjs"
COST_EXTENSIONS=(--extension "$ORIGINAL" --extension "$TOOLS/omp-cost-prototype.mjs")
if [[ "${AUDIT_PRODUCTION:-}" == "1" ]]; then
  THINKING_EXTENSION="$ORIGINAL"
  DYNAMIC_EXTENSION="$ORIGINAL"
  COST_EXTENSIONS=(--extension "$ORIGINAL")
fi

if ! env -i "${BASE_ENV[@]}" "$OMP" login audit-litellm > "$ROOT/omp-login.log" 2>&1; then
  JWT='eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJlbWFpbCI6ImF1ZGl0QGV4YW1wbGUuaW52YWxpZCJ9.signature'
  printf '{"version":1,"credentials":[{"provider":"audit-litellm","credential":{"type":"oauth","access":"%s","refresh":"rt-imported","expires":4102444800000}}]}\n' "$JWT" > "$ROOT/credential-import.json"
  env -i "${BASE_ENV[@]}" "$OMP" auth import "$ROOT/credential-import.json" > "$ROOT/omp-auth-import.log" 2>&1
fi
env -i "${BASE_ENV[@]}" AUDIT_HOOK_LOG="$ROOT/omp-hooks.jsonl" "$OMP" --no-extensions --extension "$ORIGINAL" --extension "$TOOLS/hook-probe.mjs" --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking max --no-session --offline "${OMP_FLAGS[@]}" > "$ROOT/omp-original.jsonl"
env -i "${BASE_ENV[@]}" AUDIT_HOOK_LOG="$ROOT/omp-hooks-mutate.jsonl" AUDIT_MUTATE_MESSAGE=1 "$OMP" --no-extensions --extension "$ORIGINAL" --extension "$TOOLS/hook-probe.mjs" --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking max --no-session --offline "${OMP_FLAGS[@]}" > "$ROOT/omp-message-mutation.jsonl"
env -i "${BASE_ENV[@]}" AUDIT_COST_LOG="$ROOT/omp-cost.jsonl" "$OMP" --no-extensions "${COST_EXTENSIONS[@]}" --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking max --session-dir "$ROOT/sessions" --offline "${OMP_FLAGS[@]}" > "$ROOT/omp-cost.jsonl.out"
env -i "${BASE_ENV[@]}" AUDIT_ORIGINAL_EXTENSION="$ORIGINAL" "$OMP" --no-extensions --extension "$THINKING_EXTENSION" --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking max --no-session --offline "${OMP_FLAGS[@]}" > "$ROOT/omp-thinking-max.jsonl"
env -i "${BASE_ENV[@]}" AUDIT_ORIGINAL_EXTENSION="$ORIGINAL" "$OMP" --no-extensions --extension "$THINKING_EXTENSION" --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking medium --no-session --offline "${OMP_FLAGS[@]}" > "$ROOT/omp-thinking-medium.jsonl"
env -i "${BASE_ENV[@]}" AUDIT_ORIGINAL_EXTENSION="$ORIGINAL" "$OMP" --no-extensions --extension "$THINKING_EXTENSION" --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking off --no-session --offline "${OMP_FLAGS[@]}" > "$ROOT/omp-thinking-off.jsonl"
env -i "${BASE_ENV[@]}" AUDIT_ORIGINAL_EXTENSION="$ORIGINAL" AUDIT_DYNAMIC_LOG="$ROOT/omp-dynamic.jsonl" "$OMP" models refresh --kind all --json --no-extensions --extension "$DYNAMIC_EXTENSION" > "$ROOT/omp-catalog.json"

mkdir -p "$ROOT/pi-home"
JWT='eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJlbWFpbCI6ImF1ZGl0QGV4YW1wbGUuaW52YWxpZCJ9.signature'
printf '{"audit-litellm":{"type":"oauth","access":"%s","refresh":"rt-pi","expires":4102444800000}}\n' "$JWT" > "$ROOT/agent/auth.json"
PI_ENV=(PATH="$PATH" HOME="$ROOT/pi-home" PI_CODING_AGENT_DIR="$ROOT/agent" LITELLM_OIDC_CONFIG="$CONFIG" NO_COLOR=1)
PI_FLAGS=(--approve --mode json --print 'Return only ok' --model audit-litellm/audit-chat --thinking max --no-session --no-tools --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --offline)
env -i "${PI_ENV[@]}" "$PI" --no-extensions --extension "$ORIGINAL" "${PI_FLAGS[@]}" > "$ROOT/pi-original.jsonl"
env -i "${PI_ENV[@]}" AUDIT_ORIGINAL_EXTENSION="$ORIGINAL" "$PI" --no-extensions --extension "$THINKING_EXTENSION" "${PI_FLAGS[@]}" > "$ROOT/pi-thinking-prototype.jsonl"

if [[ "${AUDIT_PRODUCTION:-}" == "1" ]]; then
  "$NODE" "$TOOLS/verify-replay.mjs" "$ROOT" > "$ROOT/verification.json"
fi

printf 'completed; evidence directory: %s\n' "$ROOT"
