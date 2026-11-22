#!/usr/bin/env bash
# 用「不限速后台页」的方式重启 Chrome（macOS）。
# 默认情况下，最小化窗口、被挡住的窗口、后台标签里的页面都会被 Chrome 限速（定时器约 1 分钟才跑一次），
# XAgent 插件在这些页面里执行任务就会很慢甚至卡住显示离线。加上这些启动参数后就不会了。
#
#   ./scripts/mac-chrome.sh          退出 Chrome 并用防限速参数重新打开（会恢复之前的窗口和 Profile）
#   ./scripts/mac-chrome.sh check    看当前 Chrome 是否带了这些参数
#
# 注意：参数只对用这个脚本启动的那次 Chrome 生效；从 Dock 直接点开的 Chrome 不带参数。
# 想以后一直生效，就每次都用这个脚本打开 Chrome。
set -euo pipefail

APP="Google Chrome"
FLAGS=(
  --disable-background-timer-throttling      # 后台页定时器不限速
  --disable-renderer-backgrounding           # 后台标签的渲染进程不降优先级
  --disable-backgrounding-occluded-windows   # 被挡住/最小化的窗口不当后台处理
  --disable-features=IntensiveWakeUpThrottling # 关掉「隐藏 5 分钟后每分钟只唤醒一次」
)

if [[ "${1:-}" == "check" ]]; then
  if ps -ax -o command | grep -F "$APP.app/Contents/MacOS/$APP" | grep -v grep | grep -q -- "--disable-background-timer-throttling"; then
    echo "✓ 当前 Chrome 已带防限速参数"
  else
    echo "✗ 当前 Chrome 没带防限速参数（或没在运行）"
  fi
  exit 0
fi

if pgrep -x "$APP" >/dev/null; then
  echo "正在退出 Chrome（会恢复窗口，前提是设置里开了「继续浏览上次打开的网页」）..."
  osascript -e "quit app \"$APP\""
  for _ in $(seq 1 30); do pgrep -x "$APP" >/dev/null || break; sleep 1; done
  pgrep -x "$APP" >/dev/null && { echo "Chrome 没能退出，请手动退出后再运行"; exit 1; }
fi

open -na "$APP" --args "${FLAGS[@]}" --restore-last-session
sleep 3
"$0" check
