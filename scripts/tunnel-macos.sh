#!/usr/bin/env bash
# 在 Mac 上建立常驻 SSH 隧道：Mac 的 127.0.0.1:7777 → Linux 服务器上的 127.0.0.1:7777。
# 断线后 launchd 会自动重连；Mac 登录后自动启动。需要已配置好 SSH 密钥登录（不能要密码）。
#
#   ./tunnel-macos.sh install user@host [ssh端口]   安装并启动
#   ./tunnel-macos.sh uninstall                     停止并移除
#   ./tunnel-macos.sh status
set -euo pipefail

LABEL="com.xagent.tunnel"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
LOCAL_PORT="${XAGENT_LOCAL_PORT:-7777}"
REMOTE_PORT="${XAGENT_REMOTE_PORT:-7777}"
LOG="$HOME/Library/Logs/xagent-tunnel.log"

case "${1:-}" in
  install)
    TARGET="${2:?用法: $0 install user@host [ssh端口]}"
    SSH_PORT="${3:-22}"
    echo "测试 SSH 免密登录 $TARGET ..."
    ssh -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=10 "$TARGET" true \
      || { echo "SSH 免密登录失败。先确认 'ssh -p $SSH_PORT $TARGET' 不需要输入密码。"; exit 1; }
    mkdir -p "$HOME/Library/LaunchAgents" "$(dirname "$LOG")"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/ssh</string>
    <string>-N</string>
    <string>-p</string><string>$SSH_PORT</string>
    <string>-o</string><string>BatchMode=yes</string>
    <string>-o</string><string>ExitOnForwardFailure=yes</string>
    <string>-o</string><string>ServerAliveInterval=30</string>
    <string>-o</string><string>ServerAliveCountMax=3</string>
    <string>-L</string><string>127.0.0.1:$LOCAL_PORT:127.0.0.1:$REMOTE_PORT</string>
    <string>$TARGET</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    sleep 3
    if curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$LOCAL_PORT/" | grep -q 200; then
      echo "隧道已建立：在 Mac 上打开 http://127.0.0.1:$LOCAL_PORT 就是 Linux 上的控制台"
    else
      echo "隧道已安装，但暂时连不上控制台。检查服务器上服务是否在跑，以及日志 $LOG"
    fi
    ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    [[ -f "$PLIST" ]] && mv "$PLIST" "$PLIST.removed"
    echo "已停止并移除"
    ;;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|pid" || echo "未安装"
    curl -s -o /dev/null -w "控制台 HTTP %{http_code}\n" "http://127.0.0.1:$LOCAL_PORT/" || echo "控制台不可达"
    ;;
  *)
    echo "用法: $0 install user@host [ssh端口] | uninstall | status"
    exit 1
    ;;
esac
