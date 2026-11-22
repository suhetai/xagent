# XAgent

在自己的 Mac 上统一管理多个 X 账号：定时发帖、按标签搜索后自动 关注 / 点赞 / 评论。

```
Mac
├─ 控制服务 (node server/index.js, 127.0.0.1:7777)  ← Web 控制台 / CLI / 调度
├─ Chrome Profile A ─ XAgent 插件 ─┐
├─ Chrome Profile B ─ XAgent 插件 ─┼─ 每 30 秒轮询领取任务，在专用窗口里执行
└─ ...                             ┘
```

- 服务端负责：规则调度、间隔随机化、每日上限、活跃时段、异常暂停。插件只执行单个动作。
- 电脑或浏览器没开时什么都不做；积压超过「任务过期」时间的任务直接作废，不补做。
- 零依赖，只需要 Node.js ≥ 20.11。数据都在 `data/db.json`。

## 安装

1. **启动服务**
   ```bash
   cd xagent
   node server/index.js                # 前台运行试一下
   ./scripts/install-macos.sh          # 或：注册为登录自启（launchd）
   ```
   打开 http://127.0.0.1:7777 ，在「设置」页复制 token。

2. **每个账号一个 Chrome Profile**：Chrome 右上角头像 → 添加 → 新建 Profile，在里面登录对应的 X 账号。

3. **在每个 Profile 里装插件**：`chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选 `xagent/extension` 目录。点插件图标，填 token，保存。
   插件会打开一个专用的 X 窗口来执行任务（**不要关掉它，可以挪到一边**），几秒后账号就会出现在控制台。

4. **在控制台配置**：
   - 账号 → 设置：活跃时段、每日上限、定时发帖间隔
   - 互动规则 → 新建：搜索词（如 `#蓝v互关`）、每轮间隔、每轮处理几个人、人与人间隔、关注/点赞/评论
   - 发帖队列：手动添加、定时，或让 Claude 通过 CLI 添加

## 部署方式 B：服务放在 Linux 服务器，Mac 通过 SSH 隧道连接（当前使用）

```
Linux 服务器                               Mac
node server/index.js  127.0.0.1:7777  ◀── ssh -L 7777:127.0.0.1:7777 ──  Chrome 插件 → http://127.0.0.1:7777
（tmux 常驻，Claude 用 cli.js 操作）                                       浏览器 → 控制台
```

- 服务只监听服务器的 127.0.0.1，不对外开放端口；访问全部走 SSH 加密隧道。
- 插件里的服务地址保持 `http://127.0.0.1:7777`，不用改。
- 服务器端：`./scripts/run-linux.sh start|stop|restart|status|log`（tmux 会话 `xagent`，时区默认 Asia/Shanghai，可用 `XAGENT_TZ` 改）。
- Mac 端：把 `scripts/tunnel-macos.sh` 拷到 Mac，执行
  `./tunnel-macos.sh install 用户名@服务器地址 [ssh端口]`
  装成 launchd 常驻：登录后自动连、断线自动重连。需要 SSH 免密（密钥）登录。
  临时测试也可以直接：`ssh -N -L 7777:127.0.0.1:7777 用户名@服务器地址`
- 隧道断开 = Agent 离线：服务端不会下发任务，规则不会累积，过期任务作废，和关机效果一样。

## 停止

| 方式 | 效果 |
|---|---|
| 控制台右上角「紧急停止」/ `node cli.js stop` | 停用所有账号，取消全部排队和执行中的任务 |
| 账号行「停止」/ `node cli.js stop --account h` | 只停这个账号 |
| 任务页「取消 / 停止」/ `node cli.js task stop <id>` | 停单个任务 |
| 停用 / 删除规则 | 该规则已排队的任务一起取消 |
| 插件弹窗「停止」 | 不经过服务器，本地立即中止当前任务并暂停插件 |

执行中的任务会在**下一步之前**中止（每次打开页面、每次点击之前都会检查），最多再完成正在进行的那一下点击。发帖一旦点了发送就无法撤回；被停止的发帖标为失败，提示你去 X 上确认是否已发出。恢复：账号页点「启用」，插件弹窗重新勾选「启用 Agent」并保存。

## 更新插件 / 新增账号

**更新插件**：在 Mac 上 `git pull`，然后点控制台「账号」页的 **重载所有插件**，所有号的插件 30 秒内重载为新版本。
（不点也行：插件发现自己的文件变了，空闲时会自己重载，大约 1 分钟。）Agent 列表里版本号标红 = 还没更新到最新。

**新增账号免填 token**：在 Mac 上运行一次
```bash
./scripts/mac-token.sh cc /ethan/devops/xagent
```
它通过 SSH 从服务器取 token，写到 `extension/local-config.json`（不进 git）。之后新号只要：新建 Chrome Profile → 登录 X → 加载已解压的扩展程序选 `extension/` 目录。

## 保持在线（重要）

插件直接用你在这个 Profile 里已经登录的 x.com 标签干活（没有才新开一个标签），插件重载也不会再多开窗口。

Chrome 默认会给后台页面限速：**最小化的窗口、被挡住的窗口、不是当前显示的标签**，里面的页面定时器约 1 分钟才跑一次，开了节能模式还会被冻结。插件在这样的页面里执行任务会很慢，甚至卡住显示离线。

**推荐：用防限速方式启动 Chrome**（以后都用它打开 Chrome）：
```bash
./scripts/mac-chrome.sh          # 退出并用防限速参数重开 Chrome，恢复原来的窗口
./scripts/mac-chrome.sh check    # 检查当前 Chrome 有没有带参数
```
这样窗口最小化、切到别的标签都不影响插件。

不想用脚本的话：X 标签保持为窗口当前显示的标签，窗口别最小化。另外 `chrome://settings/performance` 关闭「节能模式」，或在「内存节省」里把 `x.com` 加到「始终保持活跃」。

控制台 Agent 列表会显示「窗口最小化」「X 标签在后台」「标签被冻结」和掉线次数，日志里记录每次掉线多久、掉线前状态。

## 规则是怎么跑的

- 一条规则可以选多个账号，或勾「全部账号」（以后新接入的号自动加入）。每个号独立运行、各自随机时间，控制台规则卡片里逐个号显示下一轮和上次结果。
- 规则类型：**搜标签互动**（搜索 → 点赞/评论/关注发帖人）、**回关粉丝**（粉丝列表里没关注回去的逐个关注，优先执行，和互关共用每日关注上限）。
- 同一个号同一时间只跑一个互动轮次；不同号 72 小时内不会关注同一个人；自己的号之间永远不会互相关注/互动。

```
每 N~M 分钟一轮（账号在线且在活跃时段）
  搜索标签（最新）→ 选出 K 个没处理过的发帖人（跳过自己、已关注、已排队的）
  → 每人一个互动任务，间隔 X~Y 秒：打开该帖 → 点赞 →（按概率评论）→ 打开主页 → 关注
每个动作执行前再检查一次每日上限；遇到限流/未登录/锁号提示 → 账号自动暂停 N 小时
```

## CLI

```bash
node cli.js status
node cli.js post add --account myhandle --text "内容" [--at "2026-11-21 10:00"]
node cli.js post add --account myhandle --file posts.txt     # 多条用单独一行 --- 分隔
node cli.js posts --status queued
node cli.js post edit <id> --text "..." | post rm <id> | post retry <id>
node cli.js rules | rule run <id> | rule on <id> | rule off <id>
node cli.js tasks -n 30 | logs -n 30
```
默认连 `http://127.0.0.1:7777`，token 自动读 `data/token`。远程操作时设 `XAGENT_URL` 和 `XAGENT_TOKEN`。

## 风险说明（请读）

- 这是浏览器内脚本自动化：点击是 JS 触发的（`isTrusted=false`），技术上可以被 X 识别。本项目**不做任何反检测**。
- X 的平台操纵与垃圾信息政策明确禁止"互关/follow train"类行为和自动批量关注，执行这类规则的账号有被限流、要求验证、锁定的风险。默认上限已经设得很保守，调高前请想清楚。
- 不要让自己的多个账号互相关注/点赞/评论，也不要让多个账号同一时间跑同样的规则。
- 同样内容重复发、模板化评论，都容易被内容风控和用户举报。
- X 页面结构变化会导致选择器失效；失败会在「任务」「日志」里看到具体错误码。

## 错误码

| 错误码 | 含义 |
|---|---|
| NOT_LOGGED_IN / ACCOUNT_LOCKED / RATE_LIMITED | 致命，账号自动暂停 |
| *_NOT_FOUND | 页面元素没找到（页面改版、帖子被删、用户不存在） |
| *_NOT_CONFIRMED | 点了但没看到成功状态，附带 X 的 toast 提示 |
| POST_BUTTON_DISABLED | 发帖按钮不可点，通常是超字数（普通账号 280，中文算 2） |
| TIMEOUT | 插件 10 分钟没回报（浏览器关了/卡住）；发帖任务会标失败，需人工确认是否已发 |
