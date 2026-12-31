# XAgent — Claude 操作说明

本地多账号 X 定时发帖/互动工具。结构见 README.md：`server/`（控制服务 + Web 控制台）、`extension/`（Chrome 插件 Agent）、`cli.js`（命令行）。

## 写帖子 / 补货（用户说「补帖子」「按话题写一批」时）

帖子由 Claude 直接写（程序里没有调用模型）。用户在网页「发帖队列」里预览、修改、删除，所以**写完直接加入队列，不用逐条先问**；加完给用户一个简短汇总。

1. 读 `STYLE.md`（格式：一句一行、行间空一行；六种风格；不编数字）。
2. `node cli.js status` 看每个号的待发数、排到哪天、今天第几天、是否「不足，需要补」。
3. `node cli.js topics` 看话题（id、风格、适用账号、已发次数）。优先用已发少的话题；话题指定了风格就按那个写，没指定就挑最合适的。
4. `node cli.js posts --account <h> --full` 看这个号已排和最近发过的内容，避免重复。
5. 写一个 JSON 文件（放 /tmp），每条 `{ "text": "...", "topicId": "tpX", "style": "ask" }`，style 取 `daily|ask|report|congrats|emo|goal`。
   - 换行用 `\n\n`（一句一行、空一行）。
   - 标签按 STYLE.md：约 1/3 不带；其余从标签池挑 1~2 个放最后一行（前面空一行），同号相邻两条不重复组合。
   - 「玩X的第N天」写成 `玩X的第{day}天`，发送当天自动换成真实天数（账号需设置开始日期；没设就别写天数）。
   - 不要编粉丝数/转化/收益数字，话题里给了才用。
6. `node cli.js post add --account <h> --json /tmp/xxx.json --auto --source claude`
   `--auto` = 服务端按该账号的随机间隔，排在已有帖子之后、落在活跃时段内。一批里任何 topicId 不存在会整批拒绝。
7. 多个账号：**每个号写不同的内容**，同一话题在不同号上换说法，避免账号关联。
8. 补完后 `node cli.js status` 给用户看每个号排到什么时候。

数量参考：每号的待发数补到「待发提醒」阈值的 2~3 倍；间隔 150~300 分钟时一天约 4~5 条。

## 账号分工（2026-12-22 起）

- **@gu1jil、@elsieperki66070、@g_oi21（三个老号）：不再写交友帖**（不懂就问、出摊、互关招呼、涨粉/限流吐槽这类话题库里的帖子，以及带 #蓝V互关 等交友标签的帖子）。补帖时跳过这三个号的交友内容，只发自动的 HN 总结、引用热帖，以及用户点名要写的内容。
- **所有号都不发生活碎碎念**（用户 2026-12-31 要求）：吃了什么、喝咖啡、散步、天气、周末躺平这类只讲自己日常、没有信息量也没有话题的帖子，例如「晚饭懒得做，叫了份烧烤。一个人吃也挺好，不用分」。相关话题已停用，不要再启用。
- 两个新号 @faina8688120838、@magdaoliva43123 照常。

## 做解说视频（科技新闻配视频）

- `node video/render.mjs <deck> [--still]`，deck 在 `video/decks/`，成片在 `data/videos/`（不进 git）。先 `--still` 看排版，再出片。
- 16:9 横屏 1920×1080；配音固定用晓晓 `zh-CN-XiaoxiaoNeural`（免费），字幕自动按发音时间切。画面里的数字要和旁白念到的时间对齐。
- 当天刚发布的内容，视频第一句和推文都用「就在今天，XX 发布了……」开头；规则见 STYLE.md「时效性」。
- 每个数字都要对着原文核对，片尾写来源。
- 发带视频的帖子：JSON 里加 `"video": "meter.mp4"`（文件在 `data/videos/`，≤30MB），需要插件 0.6.0 以上，没更新的账号会先扣着不发；视频传不上去就报失败，不会只发文字。
- 配视频的推文写在 **280 加权字符以内，目标 240 左右**（用户 2026-12-29 定）：超过 280 时间线会折叠成 Show more。一句一段、中间空一行，3~5 段，第一句抓人；细节留给视频讲。不带交友标签。

## 写帖子的硬性要求

- 普通账号 280 字符上限，中文/emoji 按 2 算（约 140 个汉字）。
- **所有号默认都写 280 以内**，超过会被折叠。@gu1jil 有蓝 V，能发长文，但只有用户明确说要长文时才写，并给那一条加 `"long": true`。其他号没标「蓝V」，服务端会拒绝长文；用户说某个号开了蓝 V，再在控制台账号设置里勾上。
- 同一批、同一号最近的帖子之间不要重复或只改几个字。
- 不写虚假信息、不冒充他人、不@陌生人。

## 其他操作

- 改时间：`node cli.js post edit <id> --at "YYYY-MM-DD HH:mm"`；删除：`post rm <id>`；重排：`reschedule --account <h>`。
- 话题：`topic add --text "..." [--style ask] [--account h]`、`topic rm <id>`、`topic off|on <id>`。
- 紧急停止：`node cli.js stop [--account h]`。

## 部署与开发

- 服务跑在这台 Linux 上（tmux 会话 `xagent`，`./scripts/run-linux.sh status|start|restart|log`），用户 Mac 上的 Chrome 插件通过 SSH 本地端口转发连过来，所以 `node cli.js` 在这里直接可用。账号「离线」= 用户 Mac/Chrome/隧道没开。
- 机器重启后 tmux 不会自动恢复（没有 sudo/crontab），连不上就先 `./scripts/run-linux.sh status`，必要时 start。
- 服务地址 `http://127.0.0.1:7777`，token 在 `data/token`（不要输出或外传）。
- 改了 server/ 代码要 `./scripts/run-linux.sh restart`。改了 extension/：manifest 版本号 +1，push 后告诉用户在 Mac 上 `git pull` 再点控制台「重载所有插件」（用户不要定时自动 pull）。插件也会在检测到文件变化后自己重载。插件有语法错误会整个挂掉且无法自动恢复，push 前务必 `node --check`。
- **2026-12-31 按风控角度降量**（用户要求）：先降后按用户要求取中间值，现为：老号每天关注 14/赞 25/评 6，新号 6/20/5；互关 1.5~2.5 小时一轮、每轮 5 人、人与人隔 1.5~6 分钟、评论概率 25%；回关 4~6 小时一轮。原设置备份在 `data/settings-backup-20261231.json`。同一个人 14 天内只由一个号互动，失败的不重试，关注满了当天就停。
- 不要擅自调高每日上限、启用规则或改评论模板；这些涉及账号风险，由用户决定。
- **每次改完代码或配置文档，验证后直接 commit 并 push 到 origin main，不用问用户**（用户在 Mac 上 git pull 拿插件）。`data/` 已被 gitignore，不会提交。
- 测试：`node --check`；服务端逻辑用临时 `XAGENT_DATA` / `XAGENT_PORT` 起实例，curl 模拟 `/api/agent/poll`、`/api/agent/result`。停测试实例按端口找 pid 再 kill（不要 `pkill -f`，会匹配到自己的 shell）。
