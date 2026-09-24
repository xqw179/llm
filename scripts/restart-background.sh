#!/usr/bin/env bash
# Restart local-llm-gateway: stop the running instance, then start a fresh one.
# Mirrors scripts/restart-background.ps1 (synchronous variant): stop.sh is
# expected to return before we start, so the fixed gateway port is free.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
STOP_SCRIPT="$SCRIPT_DIR/stop.sh"
START_SCRIPT="$SCRIPT_DIR/start-background.sh"

echo "[restart] 停止当前 local-llm-gateway ..."
"$STOP_SCRIPT"

echo "[restart] 启动新的 local-llm-gateway ..."
"$START_SCRIPT"
