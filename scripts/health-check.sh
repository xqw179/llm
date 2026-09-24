#!/usr/bin/env bash
# Health check for local-llm-gateway: probes /api/ping and reports online/offline
# status with the gateway PID. Exit 0 when online, 1 when offline.
# Mirrors scripts/health-check.ps1 (-WaitSeconds single-shot mode).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_DIR="$ROOT/logs"
HEALTH_LOG="$LOG_DIR/health.log"
PID_FILE="$LOG_DIR/gateway.pid"
RUNTIME_FILE="$LOG_DIR/gateway.runtime.json"
CONFIG_FILE="$ROOT/config/providers.json"
GATEWAY_PORT=17888
WAIT_SECONDS=30
SINGLE_SHOT=0

while (( $# > 0 )); do
  case "$1" in
    -w)
      WAIT_SECONDS="${2:?health-check.sh: -w 需要一个参数}"
      SINGLE_SHOT=0
      shift 2
      ;;
    --wait=*)
      WAIT_SECONDS="${1#*=}"
      SINGLE_SHOT=0
      shift
      ;;
    --once)
      SINGLE_SHOT=1
      shift
      ;;
    *)
      echo "用法: health-check.sh [-w <秒> | --wait=<秒> | --once]" >&2
      exit 2
      ;;
  esac
done

read_gateway_port() {
  local port="$GATEWAY_PORT"
  if [[ -f "$CONFIG_FILE" ]] && command -v node >/dev/null 2>&1; then
    local configured
    configured=$(node -e '
      let raw = "";
      try { raw = require("fs").readFileSync(process.argv[1], "utf8"); } catch (e) { process.exit(0); }
      try { const p = JSON.parse(raw).gateway?.port; if (Number.isInteger(p) && p > 0 && p <= 65535) { process.stdout.write(String(p)); } } catch (e) {}
    ' "$CONFIG_FILE" 2>/dev/null || true)
    if [[ "$configured" =~ ^[0-9]+$ ]] && (( configured > 0 && configured <= 65535 )); then
      port="$configured"
    fi
  fi
  printf '%s\n' "$port"
}

resolve_gateway_pid() {
  local pid=""
  if [[ -f "$PID_FILE" ]]; then
    pid=$(tr -dc '0-9' < "$PID_FILE" 2>/dev/null || true)
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      printf '%s' "$pid"
      return 0
    fi
  fi
  if [[ -f "$RUNTIME_FILE" ]]; then
    pid=$(grep -o '"pid"[[:space:]]*:[[:space:]]*[0-9]*' "$RUNTIME_FILE" 2>/dev/null | head -n 1 | grep -o '[0-9]*$' || true)
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      printf '%s' "$pid"
      return 0
    fi
  fi
  printf ''
}

GATEWAY_PORT=$(read_gateway_port)
GATEWAY_PID=""

probe_gateway() {
  # curl with --noproxy '*' so a system-wide proxy never intercepts loopback.
  local body status
  body=$(curl -sS --noproxy '*' --max-time 3 -w $'\n%{http_code}' \
    "http://127.0.0.1:${GATEWAY_PORT}/api/ping" 2>/dev/null || true)
  status="${body##*$'\n'}"
  if [[ "$status" == "200" ]]; then
    printf '%s\n' "$body"
    return 0
  fi
  return 1
}

render() {
  local ok="$1" detail="$2"
  local stamp
  stamp=$(date '+%Y-%m-%d %H:%M:%S')
  local mark
  if (( ok == 1 )); then mark='OK  '; else mark='FAIL'; fi
  printf '[health] %s\n' "$stamp"
  printf '[health]   %s  gateway    (127.0.0.1:%s /api/ping)  %s\n' "$mark" "$GATEWAY_PORT" "$detail"
  if (( ok == 1 )); then
    printf '[health] RESULT: 在线 (pid %s)\n' "${GATEWAY_PID:-未知}"
  else
    printf '[health] RESULT: 离线\n'
  fi
}

mkdir -p "$LOG_DIR" 2>/dev/null || true

attempt=0
deadline=$(( SECONDS + WAIT_SECONDS ))
online=0
detail=''
while true; do
  attempt=$(( attempt + 1 ))
  GATEWAY_PID=$(resolve_gateway_pid)
  if probe_gateway >/dev/null; then
    online=1
    detail="online; pid ${GATEWAY_PID:-未知}"
    break
  fi
  if (( SINGLE_SHOT == 1 )) || (( SECONDS >= deadline )); then
    if [[ -z "$GATEWAY_PID" ]]; then
      detail='no pid file / no live process'
    else
      detail="pid ${GATEWAY_PID} 但 /api/ping 无响应"
    fi
    break
  fi
  sleep 1
done

render "$online" "$detail" | tee -a "$HEALTH_LOG" 2>/dev/null || render "$online" "$detail"

(( online == 0 )) && exit 1
exit 0
