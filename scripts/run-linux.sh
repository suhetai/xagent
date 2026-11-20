#!/usr/bin/env bash
# 在 Linux 上用 tmux 常驻运行控制服务（只监听 127.0.0.1，靠 SSH 隧道访问）。
#   ./scripts/run-linux.sh start|stop|restart|status|log
# 时区：活跃时段/定时发帖按服务端时区计算，默认 Asia/Shanghai，可用 XAGENT_TZ 覆盖。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SESSION=xagent
TZ_NAME="${XAGENT_TZ:-Asia/Shanghai}"
mkdir -p "$ROOT/data"

running() { tmux has-session -t "$SESSION" 2>/dev/null; }

case "${1:-status}" in
  start)
    if running; then echo "已在运行"; exit 0; fi
    tmux new-session -d -s "$SESSION" \
      "cd '$ROOT' && while true; do TZ='$TZ_NAME' node server/index.js >> data/server.log 2>&1; echo \"[\$(date)] 服务退出，5 秒后重启\" >> data/server.log; sleep 5; done"
    sleep 1
    echo "已启动（tmux 会话 $SESSION，时区 $TZ_NAME）"
    ;;
  stop)
    running && tmux kill-session -t "$SESSION" && echo "已停止" || echo "没在运行"
    ;;
  restart)
    "$0" stop || true
    "$0" start
    ;;
  status)
    running && echo "运行中" || echo "未运行"
    ;;
  log)
    tail -n 50 "$ROOT/data/server.log"
    ;;
  *)
    echo "用法: $0 start|stop|restart|status|log"
    exit 1
    ;;
esac
