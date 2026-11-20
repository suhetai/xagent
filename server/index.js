// 本地控制服务：Web 控制台 + 管理 API + 插件 Agent 接口。只用 Node 标准库。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { store } from './store.js';
import * as core from './core.js';

store.load();
const PORT = Number(process.env.XAGENT_PORT) || 7777;
const HOST = process.env.XAGENT_HOST || '127.0.0.1';
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', ...(process.env.XAGENT_ALLOWED_HOSTS || '').split(',').filter(Boolean)]);
const UI_FILE = path.join(import.meta.dirname, 'ui', 'index.html');

class HttpError extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
  }
}
const bad = (msg) => {
  throw new HttpError(400, msg);
};

// ---------- 输入清洗 ----------
const num = (v, def, min = -Infinity, max = Infinity) => {
  const n = Number(v);
  return v !== '' && v !== null && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const bool = (v, def) => (typeof v === 'boolean' ? v : def);
const str = (v, def, max = 500) => (typeof v === 'string' ? v.slice(0, max) : def);

function cleanRule(i, base) {
  const r = { ...base };
  r.name = str(i.name, r.name, 60).trim() || '未命名';
  if (i.account !== undefined) r.account = core.norm(i.account);
  r.enabled = bool(i.enabled, r.enabled);
  r.query = str(i.query, r.query, 200).trim();
  r.searchMode = i.searchMode === 'top' ? 'top' : i.searchMode === 'live' ? 'live' : r.searchMode;
  r.everyMinMin = num(i.everyMinMin, r.everyMinMin, 5, 7 * 24 * 60);
  r.everyMaxMin = num(i.everyMaxMin, r.everyMaxMin, r.everyMinMin, 7 * 24 * 60);
  r.followsPerRun = Math.round(num(i.followsPerRun, r.followsPerRun, 1, 50));
  r.follow = bool(i.follow, r.follow);
  r.like = bool(i.like, r.like);
  r.reply = bool(i.reply, r.reply);
  r.replyProb = num(i.replyProb, r.replyProb, 0, 1);
  if (Array.isArray(i.replyTemplates)) r.replyTemplates = i.replyTemplates.map((s) => str(s, '', 1000).trim()).filter(Boolean).slice(0, 200);
  r.gapMinSec = num(i.gapMinSec, r.gapMinSec, 10, 24 * 3600);
  r.gapMaxSec = num(i.gapMaxSec, r.gapMaxSec, r.gapMinSec, 24 * 3600);
  if (!r.query) bad('搜索词不能为空');
  if (!r.account) bad('请选择账号');
  if (!store.data.accounts[r.account]) bad(`账号 ${r.account} 不存在（先让插件接入）`);
  return r;
}

function patchAccount(a, i) {
  a.enabled = bool(i.enabled, a.enabled);
  if (Array.isArray(i.activeHours) && i.activeHours.length === 2) a.activeHours = i.activeHours.map((h, k) => Math.round(num(h, a.activeHours[k], 0, 24)));
  if (i.limits && typeof i.limits === 'object') {
    for (const k of ['follow', 'like', 'reply', 'post']) a.limits[k] = Math.round(num(i.limits[k], a.limits[k], 0, 1000));
  }
  if (i.postPlan && typeof i.postPlan === 'object') {
    const p = a.postPlan;
    const wasOn = p.enabled;
    p.enabled = bool(i.postPlan.enabled, p.enabled);
    p.minGapMin = num(i.postPlan.minGapMin, p.minGapMin, 5, 7 * 24 * 60);
    p.maxGapMin = num(i.postPlan.maxGapMin, p.maxGapMin, p.minGapMin, 7 * 24 * 60);
    if (p.enabled && !wasOn) p.nextAt = 0;
  }
}

function addPosts(i) {
  const account = core.norm(i.account);
  if (!store.data.accounts[account]) bad(`账号 ${account || '(空)'} 不存在`);
  const texts = (Array.isArray(i.texts) ? i.texts : [i.text]).map((t) => str(t, '', 25000).trim()).filter(Boolean);
  if (!texts.length) bad('帖子内容为空');
  let scheduleAt = null;
  if (i.scheduleAt) {
    scheduleAt = typeof i.scheduleAt === 'number' ? i.scheduleAt : Date.parse(i.scheduleAt);
    if (!Number.isFinite(scheduleAt)) bad('scheduleAt 无法解析');
  }
  const out = texts.map((text) => ({
    id: store.id('p'),
    account,
    text,
    scheduleAt,
    status: 'queued',
    createdAt: Date.now(),
    source: str(i.source, 'ui', 40),
    postedAt: 0,
    url: null,
    error: '',
  }));
  store.data.posts.push(...out);
  core.log('info', `新增 ${out.length} 条帖子到队列（来源：${out[0].source}）`, account);
  return out;
}

// ---------- 状态快照 ----------
function snapshot() {
  const d = store.data;
  const accounts = Object.values(d.accounts).map((a) => ({
    ...a,
    online: core.isOnline(a),
    paused: core.isPaused(a),
    inActiveHours: core.inActiveHours(a),
    today: core.todayCounts(a.handle),
    queuedTasks: d.tasks.filter((t) => t.account === a.handle && t.status === 'queued').length,
    queuedPosts: d.posts.filter((p) => p.account === a.handle && p.status === 'queued').length,
  }));
  const posts = [...d.posts].sort((a, b) => {
    const rank = (p) => ({ sending: 0, queued: 1, failed: 2, done: 3 })[p.status] ?? 4;
    return rank(a) - rank(b) || (a.status === 'done' ? b.postedAt - a.postedAt : (a.scheduleAt || a.createdAt) - (b.scheduleAt || b.createdAt));
  });
  return {
    now: Date.now(),
    config: { taskExpireMinutes: d.config.taskExpireMinutes, pauseHoursOnFatal: d.config.pauseHoursOnFatal },
    agents: Object.values(d.agents).map((g) => ({ ...g, online: Date.now() - g.lastSeen < core.ONLINE_MS })),
    accounts,
    rules: d.rules,
    posts: posts.slice(0, 500),
    tasks: [...d.tasks].sort((a, b) => (b.startedAt || b.notBefore) - (a.startedAt || a.notBefore)).slice(0, 300),
    logs: d.logs.slice(-300).reverse(),
  };
}

// ---------- 路由 ----------
const routes = [];
const route = (method, pattern, fn) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

route('GET', '/api/state', () => snapshot());

route('POST', '/api/agent/poll', ({ body }) => core.agentPoll(body));
route('POST', '/api/agent/result', ({ body }) => core.agentResult(body));

route('PATCH', '/api/config', ({ body }) => {
  const c = store.data.config;
  c.taskExpireMinutes = num(body.taskExpireMinutes, c.taskExpireMinutes, 10, 7 * 24 * 60);
  c.pauseHoursOnFatal = num(body.pauseHoursOnFatal, c.pauseHoursOnFatal, 0, 24 * 7);
  return { ok: true };
});

const acct = (p) => store.data.accounts[core.norm(decodeURIComponent(p.handle))] || bad('账号不存在');
route('PATCH', '/api/accounts/:handle', ({ params, body }) => {
  patchAccount(acct(params), body);
  return { ok: true };
});
route('POST', '/api/accounts/:handle/resume', ({ params }) => {
  const a = acct(params);
  a.pausedUntil = 0;
  a.pauseReason = '';
  core.log('info', '手动解除暂停', a.handle);
  return { ok: true };
});
route('DELETE', '/api/accounts/:handle', ({ params }) => {
  const a = acct(params);
  const d = store.data;
  delete d.accounts[a.handle];
  d.rules = d.rules.filter((r) => r.account !== a.handle);
  for (const t of d.tasks) if (t.account === a.handle && t.status === 'queued') core.cancelTask(t.id);
  return { ok: true };
});

const rule = (p) => store.data.rules.find((r) => r.id === p.id) || bad('规则不存在');
route('POST', '/api/rules', ({ body }) => {
  const r = cleanRule(body, { ...core.RULE_DEFAULTS, id: store.id('r'), createdAt: Date.now() });
  store.data.rules.push(r);
  return r;
});
route('PATCH', '/api/rules/:id', ({ params, body }) => {
  const r = rule(params);
  Object.assign(r, cleanRule(body, r));
  return r;
});
route('POST', '/api/rules/:id/run', ({ params }) => {
  const r = rule(params);
  r.nextRunAt = 0;
  core.tick();
  return { ok: true };
});
route('DELETE', '/api/rules/:id', ({ params }) => {
  const r = rule(params);
  store.data.rules = store.data.rules.filter((x) => x !== r);
  for (const t of store.data.tasks) if (t.ruleId === r.id && t.status === 'queued') core.cancelTask(t.id);
  return { ok: true };
});

const post = (p) => store.data.posts.find((x) => x.id === p.id) || bad('帖子不存在');
route('GET', '/api/posts', ({ query }) => {
  let list = snapshot().posts;
  if (query.get('status')) list = list.filter((p) => p.status === query.get('status'));
  if (query.get('account')) list = list.filter((p) => p.account === core.norm(query.get('account')));
  return list;
});
route('POST', '/api/posts', ({ body }) => addPosts(body));
route('PATCH', '/api/posts/:id', ({ params, body }) => {
  const p = post(params);
  if (p.status === 'sending' || p.status === 'done') bad('发送中/已发送的帖子不能修改');
  if (typeof body.text === 'string' && body.text.trim()) p.text = body.text.trim().slice(0, 25000);
  if (body.scheduleAt === null || body.scheduleAt === '') p.scheduleAt = null;
  else if (body.scheduleAt !== undefined) {
    const ts = typeof body.scheduleAt === 'number' ? body.scheduleAt : Date.parse(body.scheduleAt);
    if (!Number.isFinite(ts)) bad('scheduleAt 无法解析');
    p.scheduleAt = ts;
  }
  return p;
});
route('POST', '/api/posts/:id/retry', ({ params }) => {
  const p = post(params);
  if (p.status !== 'failed') bad('只有失败的帖子可以重试');
  p.status = 'queued';
  p.error = '';
  return p;
});
route('DELETE', '/api/posts/:id', ({ params }) => {
  const p = post(params);
  if (p.status === 'sending') bad('发送中，不能删除');
  store.data.posts = store.data.posts.filter((x) => x !== p);
  return { ok: true };
});

route('POST', '/api/tasks/:id/cancel', ({ params }) => ({ ok: core.cancelTask(params.id) }));

// ---------- HTTP ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2_000_000) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  try {
    // 防 DNS rebinding / 跨站请求：只接受本机 Host，Origin 只能是本页或 Chrome 插件
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!ALLOWED_HOSTS.has(host)) throw new HttpError(403, 'host not allowed');
    const origin = req.headers.origin;
    if (origin && !origin.startsWith('chrome-extension://') && origin !== `http://${req.headers.host}`) throw new HttpError(403, 'origin not allowed');

    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(UI_FILE, 'utf8').replace('__TOKEN_JSON__', JSON.stringify(store.data.config.token));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
      return res.end(html);
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not found');
    if (!safeEqual(req.headers['x-token'] || '', store.data.config.token)) throw new HttpError(401, 'bad token');

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      const out = await r.fn({ params: m.groups || {}, body, query: url.searchParams });
      store.save();
      return send(res, 200, out);
    }
    throw new HttpError(404, 'no route');
  } catch (e) {
    const code = e instanceof HttpError ? e.code : 500;
    if (code === 500) console.error(e);
    send(res, code, { error: e.message });
  }
});

setInterval(() => {
  try {
    core.tick();
  } catch (e) {
    console.error('tick error', e);
  }
}, 15_000);

server.listen(PORT, HOST, () => {
  console.log(`XAgent 控制台: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  console.log(`插件 token 见 data/token 或 控制台「设置」页`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    store.flush();
    process.exit(0);
  });
}
