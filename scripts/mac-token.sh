#!/usr/bin/env bash
# 在 Mac 上运行一次：通过 SSH 从服务器读取 token，写入 extension/local-config.json（不进 git）。
# 之后新的 Chrome Profile 加载插件就不用手动填 token。token 变了再运行一次即可。
#
#   ./scripts/mac-token.sh [ssh主机=cc] [服务器上的项目目录=/ethan/devops/xagent]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${1:-cc}"
REMOTE="${2:-/ethan/devops/xagent}"
CONF="$ROOT/extension/local-config.json"

echo "从 $HOST:$REMOTE/data/token 读取 token ..."
tok="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" cat "$REMOTE/data/token")" \
  || { echo "读取失败：确认 'ssh $HOST' 免密可用、服务器上服务启动过"; exit 1; }
[[ -z "$tok" ]] && { echo "token 为空"; exit 1; }
umask 077
printf '{\n  "serverUrl": "http://127.0.0.1:7777",\n  "token": "%s"\n}\n' "$tok" > "$CONF"
echo "已写入 $CONF"
echo "新号：新建 Chrome Profile → 登录 X → 加载已解压的扩展程序选 $ROOT/extension → 完成。"
