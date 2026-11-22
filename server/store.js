// 极简 JSON 持久化：所有状态放在 data/db.json，原子写入。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = process.env.XAGENT_DATA || path.join(import.meta.dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');
const TOKEN_FILE = path.join(DATA_DIR, 'token');

function defaults() {
  return {
    version: 1,
    seq: 1,
    config: {
      token: crypto.randomBytes(18).toString('base64url'),
      taskExpireMinutes: 180, // 排队任务超过这个时间还没执行（比如电脑关机）就作废
      pauseHoursOnFatal: 6, // 遇到限流/未登录/锁号时，该账号暂停多少小时
    },
    agents: {}, // agentId -> { handle, lastSeen, version, problem }
    accounts: {}, // handle(小写) -> 账号配置
    rules: [], // 互动规则
    topics: [], // 自动发帖话题
    posts: [], // 发帖队列
    tasks: [], // 原子任务：search / engage / post
    history: {}, // handle -> { followed, seen, liked, replied }  (key -> ts)
    logs: [],
  };
}

export const store = {
  data: null,
  _timer: null,

  load() {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const base = defaults();
    if (fs.existsSync(FILE)) {
      const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      this.data = { ...base, ...saved, config: { ...base.config, ...saved.config } };
    } else {
      this.data = base;
    }
    this.flush();
    fs.writeFileSync(TOKEN_FILE, this.data.config.token, { mode: 0o600 });
    return this.data;
  },

  id(prefix) {
    return prefix + (this.data.seq++).toString(36);
  },

  save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 300);
  },

  flush() {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  },
};
