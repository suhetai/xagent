# XAgent — Claude 操作说明

本地多账号 X 定时发帖/互动工具。结构见 README.md：`server/`（控制服务 + Web 控制台）、`extension/`（Chrome 插件 Agent）、`cli.js`（命令行）。

## 帮用户写帖子并加入队列

1. 先读 `STYLE.md`，严格按里面的风格写；风格没写清楚的地方先问用户。
2. 先 `node cli.js status` 确认账号名、待发数量、今日已发数。
3. 把写好的帖子**先给用户看**，用户确认后再加入队列：
   - 单条：`node cli.js post add --account <handle> --text "..." --source claude [--at "YYYY-MM-DD HH:mm"]`
   - 多条：写到临时文件，用单独一行 `---` 分隔，`node cli.js post add --account <handle> --file <file> --source claude`
4. 不带 `--at` 的帖子按账号「定时发帖」间隔依次发出（需在控制台开启）。带 `--at` 的到点就发。
5. 加完后 `node cli.js posts --status queued` 给用户看结果。

## 写帖子的硬性要求

- 普通账号 280 字符上限，中文/emoji 按 2 算（约 140 个汉字）；用户是蓝 V 可以更长，但一般短帖互动更好。
- 同一批帖子之间不要重复或只改几个字（X 会拒绝重复内容，也容易被判为垃圾信息）。
- 不写虚假信息、不冒充他人、不@陌生人刷存在感。

## 其他

- 部署：服务跑在这台 Linux 上（tmux 会话 `xagent`，`./scripts/run-linux.sh status|start|restart|log`），用户 Mac 上的 Chrome 插件通过 SSH 本地端口转发连过来。所以 `node cli.js` 在这里直接可用。账号显示「离线」= 用户 Mac/Chrome/隧道没开，不是服务问题。
- 服务地址 `http://127.0.0.1:7777`，token 在 `data/token`（不要输出或外传）。连不上就先 `./scripts/run-linux.sh status`。
- 改了 server/ 代码后要 `./scripts/run-linux.sh restart` 才生效；改了 extension/ 要让用户在 Mac 上同步文件并在 chrome://extensions 点刷新。
- 不要擅自调高每日上限、启用规则或改评论模板；这些涉及账号风险，由用户决定。
- 改代码后：`node --check` 检查语法；服务端逻辑可以用临时 `XAGENT_DATA` / `XAGENT_PORT` 启一个实例，用 curl 模拟插件 `/api/agent/poll`、`/api/agent/result` 测试。
