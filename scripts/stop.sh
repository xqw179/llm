# AI生成
#!/usr/bin/env bash
# Stop local-llm-gateway started by scripts/start-background.sh.
# Uses the PID file written at startup; SIGTERM first, SIGKILL as fallback.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_DIR="$ROOT/logs"
PID_FILE="$LOG_DIR/gateway.pid"
LOG_FILE="$LOG_DIR/gateway.log"
RUNTIME_FILE="$LOG_DIR/gateway.runtime.json"
TERM_WAIT_SECONDS=8

pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null
}

read_pid_file() {
  if [[ ! -f "$PID_FILE" ]]; then
    printf ''
    return 0
  fi
  tr -dc '0-9' < "$PID_FILE" || true
}

runtime_pid() {
  if [[ ! -f "$RUNTIME_FILE" ]]; then
    printf ''
    return 0
  fi
  grep -o '"pid"[[:space:]]*:[[:space:]]*[0-9]*' "$RUNTIME_FILE" 2>/dev/null | head -n 1 | grep -o '[0-9]*$' || true
}

runtime_mgw_pid() {
  if [[ ! -f "$RUNTIME_FILE" ]]; then
    printf ''
    return 0
  fi
  grep -o '"mgw_pid"[[:space:]]*:[[:space:]]*[0-9]*' "$RUNTIME_FILE" 2>/dev/null | head -n 1 | grep -o '[0-9]*$' || true
}

# 清理 8788 端口上残留的 mgw_proxy.py 进程（孤儿 sidecar）。
# 优先用 runtime 中的 mgw_pid；再扫 lsof 兜底找 mgw_proxy.py。
cleanup_mgw_proxy() {
  local mgw_pid=""
  mgw_pid=$(runtime_mgw_pid)
  if [[ -n "$mgw_pid" ]] && pid_alive "$mgw_pid"; then
    echo "[stop] 停止 mgw_proxy sidecar (pid $mgw_pid)"
    stop_pid "$mgw_pid" "mgw-proxy"
  fi
  # 兜底：扫描 8788 端口上仍残留的 mgw_proxy.py 进程
  if command -v lsof >/dev/null 2>&1; then
    local orphan_pid
    orphan_pid=$(lsof -ti :8788 2>/dev/null || true)
    if [[ -n "$orphan_pid" ]]; then
      echo "[stop] 发现 8788 端口残留进程 (pid $orphan_pid)，正在清理"
      kill -TERM "$orphan_pid" 2>/dev/null || true
      sleep 1
      kill -KILL "$orphan_pid" 2>/dev/null || true
    fi
  fi
}

stop_pid() {
  local pid="$1"
  local label="$2"
  kill -TERM "$pid" 2>/dev/null || true
  echo "[stop] 已发送 SIGTERM 给 $label (pid $pid)"
  local deadline=$(( SECONDS + TERM_WAIT_SECONDS ))
  while (( SECONDS < deadline )); do
    if ! pid_alive "$pid"; then
      echo "[stop] 已停止 $label (pid $pid)"
      return 0
    fi
    sleep 0.25
  done
  echo "[stop] pid $pid 在 ${TERM_WAIT_SECONDS}s 内未退出，发送 SIGKILL"
  kill -KILL "$pid" 2>/dev/null || true
  local kill_deadline=$(( SECONDS + 3 ))
  while (( SECONDS < kill_deadline )); do
    if ! pid_alive "$pid"; then
      echo "[stop] 已强制停止 $label (pid $pid)"
      return 0
    fi
    sleep 0.25
  done
  return 1
}

GATEWAY_PID=$(read_pid_file)
RUNTIME_PID=$(runtime_pid)
TARGET_PID=""

if [[ -n "$GATEWAY_PID" ]] && pid_alive "$GATEWAY_PID"; then
  TARGET_PID="$GATEWAY_PID"
elif [[ -n "$RUNTIME_PID" ]] && pid_alive "$RUNTIME_PID"; then
  # pid file missing/stale but the gateway's own runtime manifest is still live.
  TARGET_PID="$RUNTIME_PID"
  echo "[stop] pid 文件缺失，改用 runtime 清单中的 pid $RUNTIME_PID"
fi

if [[ -z "$TARGET_PID" ]]; then
  if [[ -f "$PID_FILE" ]]; then
    echo "[stop] pid 文件存在但进程已不在，清理 pid 文件"
    rm -f "$PID_FILE"
  fi
  if [[ -f "$RUNTIME_FILE" ]]; then
    echo "[stop] 清理残留的 runtime 清单"
    rm -f "$RUNTIME_FILE"
  fi
  echo "[stop] local-llm-gateway 未在运行"
  exit 0
fi

if stop_pid "$TARGET_PID" "gateway"; then
  :
else
  echo "[stop] 警告: pid $TARGET_PID 未能停止；请手动检查 (kill -0 $TARGET_PID)"
fi

# 清理 mgw_proxy sidecar（8788 端口），避免孤儿进程阻塞下次启动
cleanup_mgw_proxy

rm -f "$PID_FILE"
if [[ -f "$RUNTIME_FILE" ]]; then
  rm -f "$RUNTIME_FILE"
fi
echo "[stop] local-llm-gateway 已停止"
