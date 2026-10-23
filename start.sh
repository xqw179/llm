# AI生成
#!/usr/bin/env bash
# 便捷启动入口：支持 start / stop / restart / status 四个子命令。
# 用法：
#   ./start.sh          # 启动（默认）
#   ./start.sh start    # 启动
#   ./start.sh stop     # 停止
#   ./start.sh restart  # 重启
#   ./start.sh status   # 查看状态
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_DIR="$ROOT/scripts"

cmd="${1:-start}"

case "$cmd" in
  start)
    bash "$SCRIPT_DIR/start-background.sh"
    ;;
  stop)
    bash "$SCRIPT_DIR/stop.sh"
    ;;
  restart)
    bash "$SCRIPT_DIR/restart-background.sh"
    ;;
  status)
    port=17888
    if [[ -f "$ROOT/config/providers.json" ]]; then
      configured=$(node -e '
        try { const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).gateway?.port;
        if (Number.isInteger(p)) process.stdout.write(String(p)); } catch(e) {}
      ' "$ROOT/config/providers.json" 2>/dev/null || true)
      [[ -n "$configured" ]] && port="$configured"
    fi
    if curl -s --noproxy '*' --max-time 2 -o /dev/null "http://127.0.0.1:$port/api/ping" 2>/dev/null; then
      pid=""
      [[ -f "$ROOT/logs/gateway.pid" ]] && pid=$(tr -dc '0-9' < "$ROOT/logs/gateway.pid" || true)
      echo "✅ 网关运行中 (pid ${pid:-未知}, port $port)"
      echo "   地址: http://127.0.0.1:$port"
    else
      echo "❌ 网关未运行"
      exit 1
    fi
    ;;
  *)
    echo "用法: $0 {start|stop|restart|status}"
    exit 1
    ;;
esac