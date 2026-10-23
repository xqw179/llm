# AI生成
#!/usr/bin/env bash
# 安装/卸载 macOS launchd 开机自启服务。
# 用法：
#   ./scripts/install-launchd.sh install   # 安装并立即启动
#   ./scripts/install-launchd.sh uninstall # 卸载并停止
#   ./scripts/install-launchd.sh status    # 查看状态
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLIST_TEMPLATE="$ROOT/scripts/com.local-llm-gateway.plist"
PLIST_NAME="com.local-llm-gateway"
PLIST_DEST="$HOME/Library/LaunchAgents/${PLIST_NAME}.plist"

cmd="${1:-install}"

case "$cmd" in
  install)
    # 生成 plist，替换 __ROOT__ 占位符
    mkdir -p "$(dirname "$PLIST_DEST")"
    sed "s|__ROOT__|$ROOT|g" "$PLIST_TEMPLATE" > "$PLIST_DEST"
    echo "[launchd] 已生成 plist: $PLIST_DEST"

    # 先卸载旧的（如果存在），再加载新的
    launchctl unload "$PLIST_DEST" 2>/dev/null || true
    launchctl load "$PLIST_DEST"
    echo "[launchd] 已加载并启动服务"

    # 等待启动
    sleep 2
    if curl -s --noproxy '*' --max-time 3 -o /dev/null "http://127.0.0.1:17888/api/ping" 2>/dev/null; then
      echo "[launchd] ✅ 网关已启动并响应"
    else
      echo "[launchd] ⚠️ 网关尚未就绪，请查看日志: $ROOT/logs/gateway-launchd.log"
    fi
    echo ""
    echo "服务管理："
    echo "  启动: launchctl start $PLIST_NAME"
    echo "  停止: launchctl stop $PLIST_NAME"
    echo "  卸载: bash scripts/install-launchd.sh uninstall"
    ;;

  uninstall)
    if [[ -f "$PLIST_DEST" ]]; then
      launchctl unload "$PLIST_DEST" 2>/dev/null || true
      rm -f "$PLIST_DEST"
      echo "[launchd] 已卸载 launchd 服务"
    else
      echo "[launchd] 未安装，无需卸载"
    fi

    # 同时停止正在运行的网关
    bash "$ROOT/scripts/stop.sh" 2>/dev/null || true
    ;;

  status)
    loaded=$(launchctl list "$PLIST_NAME" 2>/dev/null || true)
    if [[ -n "$loaded" ]]; then
      pid=$(echo "$loaded" | grep -o '"PID"[[:space:]]*=[[:space:]]*[0-9]*' | grep -o '[0-9]*$' || true)
      echo "[launchd] ✅ 服务已加载 (pid ${pid:-未知})"
    else
      echo "[launchd] ❌ 服务未加载"
    fi
    ;;

  *)
    echo "用法: $0 {install|uninstall|status}"
    exit 1
    ;;
esac