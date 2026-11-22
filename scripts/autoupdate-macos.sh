#!/usr/bin/env bash
# Mac 上让 XAgent 插件自动更新：
#   1. launchd 每 5 分钟在本仓库执行 git pull（只快进，不会覆盖本地改动）
#   2. 通过 SSH 从服务器取 token，写入 extension/local-config.json（不进 git），
#      新 Chrome Profile 加载插件后无需手动填 token
# 插件发现磁盘上的代码变了会在空闲时自己重载，不用再去 chrome://extensions 点刷新。
#
#   ./scripts/autoupdate-macos.sh install [ssh主机=cc] [服务器上的项目目录=/ethan/devops/xagent]
#   ./scripts/autoupdate-macos.sh token   [ssh主机] [目录]   只刷新 token
#   ./scripts/autoupdate-macos.sh status | uninstall | run
set -euo pipefail

LABEL="com.xagent.autoupdate"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
LOG="$HOME/Library/Logs/xagent-autoupdate.log"
HOST="${2:-cc}"
REMOTE="${3:-/ethan/devops/xagent}"
CONF="$ROOT/extension/local-config.json"

write_token() {
  echo "从 $HOST:$REMOTE/data/token 读取 token ..."
  local tok
  tok="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" cat "$REMOTE/data/token")" \
    || { echo "读取失败：确认 'ssh $HOST' 免密可用、服务器上服务启动过"; exit 1; }
  [[ -z "$tok" ]] && { echo "token 为空"; exit 1; }
  umask 077
  printf '{\n  "serverUrl": "http://127.0.0.1:7777",\n  "token": "%s"\n}\n' "$tok" > "$CONF"
  echo "已写入 $CONF"
}

case "${1:-}" in
  install)
    GIT="$(command -v git || true)"
    [[ -z "$GIT" ]] && { echo "找不到 git"; exit 1; }
    git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null || { echo "$ROOT 不是 git 仓库"; exit 1; }
    echo "测试 git pull ..."
    git -C "$ROOT" pull --ff-only || { echo "git pull 失败（本地有改动或认证问题），先手动解决"; exit 1; }
    write_token
    mkdir -p "$HOME/Library/LaunchAgents" "$(dirname "$LOG")"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string><string>-c</string>
    <string>echo "[\$(date '+%F %T')]"; "$GIT" -C "$ROOT" pull --ff-only -q &amp;&amp; "$GIT" -C "$ROOT" log -1 --format='  at %h %s'</string>
  </array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo
    echo "已安装：每 5 分钟自动 git pull，日志 $LOG"
    echo "最后一次需要手动：在每个 Chrome Profile 的 chrome://extensions 里点一次 XAgent 的刷新（升级到能自动重载的版本）。"
    echo "以后新号：新建 Profile → 登录 X → 加载已解压的扩展程序选 $ROOT/extension → 完成（不用填 token）。"
    ;;
  token)
    write_token
    ;;
  run)
    git -C "$ROOT" pull --ff-only && git -C "$ROOT" log -1 --format='%h %s'
    ;;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|last exit" || echo "未安装"
    echo "--- 最近日志"; tail -n 6 "$LOG" 2>/dev/null || true
    echo "--- 本地版本"; git -C "$ROOT" log -1 --format='%h %s (%cr)'
    [[ -f "$CONF" ]] && echo "local-config.json: 有" || echo "local-config.json: 没有（运行 token 子命令生成）"
    ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    [[ -f "$PLIST" ]] && mv "$PLIST" "$PLIST.removed"
    echo "已停止自动更新"
    ;;
  *)
    echo "用法: $0 install [ssh主机] [服务器目录] | token | run | status | uninstall"
    exit 1
    ;;
esac
