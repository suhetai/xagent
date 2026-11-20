#!/usr/bin/env bash
# 在 macOS 上把 XAgent 控制服务注册为登录自启（launchd LaunchAgent）。
#   ./scripts/install-macos.sh            安装/更新并启动
#   ./scripts/install-macos.sh uninstall  停止并移除
set -euo pipefail

LABEL="com.xagent.server"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

if [[ "${1:-}" == "uninstall" ]]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  [[ -f "$PLIST" ]] && mv "$PLIST" "$PLIST.removed"
  echo "已停止并移除（plist 备份为 $PLIST.removed）"
  exit 0
fi

NODE="$(command -v node || true)"
[[ -z "$NODE" ]] && { echo "找不到 node，请先安装 Node.js >= 20.11"; exit 1; }
mkdir -p "$ROOT/data" "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$ROOT/server/index.js</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$ROOT/data/server.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/server.log</string>
</dict>
</plist>
EOF

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "已安装并启动：http://127.0.0.1:7777"
echo "日志：$ROOT/data/server.log"
