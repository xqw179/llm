# AI生成
#!/usr/bin/env bash
# 前台运行网关，供 launchd KeepAlive 使用。
# launchd 需要被管理的进程在前台运行（不要 nohup/setsid/后台 &），
# 这样进程退出时 launchd 才能感知并按 KeepAlive 策略决定是否重启。
#
# 本脚本在启动前会清理 8788 端口残留的 python_egress 孤儿进程，
# 避免身份校验失败导致网关拒绝启动。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GATEWAY_ENTRY="$ROOT/server/src/index.js"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/gateway.log"
EGRESS_PORT=8788

export LOCAL_LLM_GATEWAY_PYTHON="${LOCAL_LLM_GATEWAY_PYTHON:-python3}"

mkdir -p "$LOG_DIR"

# 清理 8788 端口残留进程
if command -v lsof >/dev/null 2>&1; then
  stale_pid=$(lsof -ti :"$EGRESS_PORT" 2>/dev/null || true)
  if [[ -n "$stale_pid" ]]; then
    echo "[gateway-foreground] 清理 8788 端口残留进程 (pid $stale_pid)" >>"$LOG_FILE"
    kill -TERM "$stale_pid" 2>/dev/null || true
    sleep 1
    kill -KILL "$stale_pid" 2>/dev/null || true
    sleep 0.5
  fi
fi

# 前台运行网关，stdout/stderr 写入日志文件
cd "$ROOT"
exec node "$GATEWAY_ENTRY" >>"$LOG_FILE" 2>&1