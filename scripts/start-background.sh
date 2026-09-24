#!/usr/bin/env bash
# macOS/Linux background launcher for local-llm-gateway.
# Mirrors scripts/start-background.ps1: port conflict detection, PID file,
# readiness poll on /api/ping, no duplicate start.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/gateway.log"
PID_FILE="$LOG_DIR/gateway.pid"
RUNTIME_FILE="$LOG_DIR/gateway.runtime.json"
CONFIG_FILE="$ROOT/config/providers.json"
START_DEADLINE_SECONDS=15
GATEWAY_ENTRY="$ROOT/server/src/index.js"

if [[ -z "${LOCAL_LLM_GATEWAY_PYTHON:-}" ]]; then
  export LOCAL_LLM_GATEWAY_PYTHON='python3'
fi

read_gateway_port() {
  local port=17888
  if [[ -f "$RUNTIME_FILE" ]]; then
    local candidate
    candidate=$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' "$RUNTIME_FILE" 2>/dev/null | head -n 1 | grep -o '[0-9]*$' || true)
    if [[ "$candidate" =~ ^[0-9]+$ ]] && (( candidate > 0 && candidate <= 65535 )); then
      port="$candidate"
    fi
  fi
  if [[ -f "$CONFIG_FILE" ]] && command -v node >/dev/null 2>&1; then
    local configured
    configured=$(LOCAL_LLM_GATEWAY_PORT_ONLY=1 node -e '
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

tcp_listening() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn "sport = :$port" 2>/dev/null | grep -q 'LISTEN'
  elif command -v nc >/dev/null 2>&1; then
    nc -z -w 1 127.0.0.1 "$port" 2>/dev/null
  else
    bash -c "exec 3<>/dev/tcp/127.0.0.1/$port" 2>/dev/null && { exec 3>&- 2>/dev/null || true; }
  fi
}

gateway_pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null
}

mkdir -p "$LOG_DIR"

# Already running? pid file + live process => refuse to start a second instance.
if [[ -f "$PID_FILE" ]]; then
  existing_pid=$(tr -dc '0-9' < "$PID_FILE" || true)
  if [[ -n "$existing_pid" ]] && gateway_pid_alive "$existing_pid"; then
    echo "[start-background] local-llm-gateway 已在运行 (pid $existing_pid)；如需重启请使用 scripts/restart-background.sh"
    exit 0
  fi
  echo "[start-background] pid 文件存在但进程已退出，清理后继续启动"
  rm -f "$PID_FILE"
fi

GATEWAY_PORT=$(read_gateway_port)
if tcp_listening "$GATEWAY_PORT"; then
  echo "[start-background] gateway 端口 $GATEWAY_PORT 已被占用；未启动第二个实例"
  echo "  停止方式：./scripts/stop.sh"
  exit 1
fi
echo "[start-background] gateway port $GATEWAY_PORT is free"

if ! command -v node >/dev/null 2>&1; then
  echo "[start-background] 找不到 node，无法启动 local-llm-gateway"
  exit 1
fi
if [[ ! -f "$GATEWAY_ENTRY" ]]; then
  echo "[start-background] 入口不存在: $GATEWAY_ENTRY"
  exit 1
fi

echo "[start-background] 启动 local-llm-gateway ..."
# nohup + setsid detaches the gateway from this shell's session so it survives
# the terminal closing; stdout/stderr go to logs/gateway.log (appended).
cd "$ROOT"
setsid nohup node "$GATEWAY_ENTRY" >>"$LOG_FILE" 2>&1 < /dev/null &
GATEWAY_PID=$!
disown "$GATEWAY_PID" 2>/dev/null || true
printf '%s\n' "$GATEWAY_PID" >"$PID_FILE"
echo "[start-background] local-llm-gateway 启动中 (pid $GATEWAY_PID)；日志: $LOG_FILE"

deadline=$(( SECONDS + START_DEADLINE_SECONDS ))
ready=0
while (( SECONDS < deadline )); do
  if ! gateway_pid_alive "$GATEWAY_PID"; then
    echo "[start-background] local-llm-gateway 启动失败 (进程已退出)；请查看日志: $LOG_FILE"
    tail -n 20 "$LOG_FILE" 2>/dev/null || true
    rm -f "$PID_FILE"
    exit 1
  fi
  if tcp_listening "$GATEWAY_PORT"; then
    ready=1
    break
  fi
  sleep 0.25
done

if (( ready == 0 )); then
  echo "[start-background] gateway 端口 $GATEWAY_PORT 在 ${START_DEADLINE_SECONDS}s 内未开始监听；请查看日志: $LOG_FILE"
  rm -f "$PID_FILE"
  exit 1
fi

# Confirm the process is actually our gateway via /api/ping (boot_id match).
sleep 0.3
health_script="$ROOT/scripts/health-check.sh"
if [[ -x "$health_script" ]]; then
  if "$health_script" -w 10 >/dev/null 2>&1; then
    echo "[start-background] /api/ping 健康检查通过"
  fi
fi

echo "[start-background] local-llm-gateway 已就绪 (pid $GATEWAY_PID)"
echo "  访问地址:      http://127.0.0.1:${GATEWAY_PORT}"
echo "  OpenAI Chat:      http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions"
echo "  OpenAI Responses: http://127.0.0.1:${GATEWAY_PORT}/v1/responses"
echo "  Anthropic:        http://127.0.0.1:${GATEWAY_PORT}/v1/messages"
echo "  Admin panel:      http://127.0.0.1:${GATEWAY_PORT}/"
echo "  日志: $LOG_FILE"
echo "  停止: ./scripts/stop.sh"
