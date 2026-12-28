// 本地控制服务：Web 控制台 + 管理 API + 插件 Agent 接口。只用 Node 标准库。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { store } from './store.js';
import * as core from './core.js';
import * as llm from './llm.js';
import * as hn from './hn.js';
import * as quote from './quote.js';
import * as image from './image.js';

store.load();
core.upgradeAccounts();
const PORT = Number(process.env.XAGENT_PORT) || 7777;
const HOST = process.env.XAGENT_HOST || '127.0.0.1';
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', ...(process.env.XAGENT_ALLOWED_HOSTS || '').split(',').filter(Boolean)]);
const UI_FILE = path.join(import.meta.dirname, 'ui', 'index.html');
const EXT_MANIFEST = path.join(import.meta.dirname, '..', 'extension', 'manifest.json');
const extVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(EXT_MANIFEST, 'utf8')).version;
  } catch {
    return '';
  }
};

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
  if (['search', 'followback', 'hn', 'quote'].includes(i.type)) r.type = i.type;
  r.type ||= 'search';
  // 账号：accounts 数组（兼容旧的单个 account），或 allAccounts = 全部账号（含以后新增）
  if (Array.isArray(i.accounts)) r.accounts = [...new Set(i.accounts.map(core.norm).filter(Boolean))];
  else if (typeof i.account === 'string') r.accounts = [core.norm(i.account)].filter(Boolean);
  r.accounts ||= [];
  r.allAccounts = bool(i.allAccounts, r.allAccounts || false);
  r.state ||= {};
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
  if (i.replyMode === 'ai' || i.replyMode === 'template') r.replyMode = i.replyMode;
  r.replyMode ||= 'ai';
  r.replyPrompt = str(i.replyPrompt, r.replyPrompt || '', 2000).trim();
  r.replyMaxChars = Math.round(num(i.replyMaxChars, r.replyMaxChars || 30, 2, 280));
  if (r.reply && r.type !== 'followback') {
    if (r.replyMode === 'ai' && !r.replyPrompt) bad('AI 评论模式需要填写「给 AI 的要求」');
    if (r.replyMode === 'template') {
      if (!r.replyTemplates.length) bad('固定模板模式需要至少一条评论模板');
      const bad1 = r.replyTemplates.find(llm.looksLikeInstruction);
      if (bad1) bad(`模板「${bad1.slice(0, 20)}…」看起来是给 AI 的要求，固定模板会原样发出去。请改用「AI 生成」模式`);
    }
  }
  r.gapMinSec = num(i.gapMinSec, r.gapMinSec, 10, 24 * 3600);
  r.gapMaxSec = num(i.gapMaxSec, r.gapMaxSec, r.gapMinSec, 24 * 3600);
  if (r.type === 'quote') {
    r.quoteKeywords = str(i.quoteKeywords, r.quoteKeywords ?? quote.QUOTE_DEFAULTS.quoteKeywords, 500).trim() || quote.QUOTE_DEFAULTS.quoteKeywords;
    r.quoteMinLikes = Math.round(num(i.quoteMinLikes, r.quoteMinLikes ?? quote.QUOTE_DEFAULTS.quoteMinLikes, 50, 1e7));
    r.quoteDays = Math.round(num(i.quoteDays, r.quoteDays ?? quote.QUOTE_DEFAULTS.quoteDays, 1, 7));
    r.quoteLang = ['zh', 'en', ''].includes(i.quoteLang) ? i.quoteLang : (r.quoteLang ?? '');
    r.quoteExclude = str(i.quoteExclude, r.quoteExclude ?? quote.QUOTE_DEFAULTS.quoteExclude, 1000).trim();
    try { if (r.quoteExclude) new RegExp(r.quoteExclude); } catch { bad('排除词格式不对'); }
    r.quotePrompt = str(i.quotePrompt, r.quotePrompt ?? quote.QUOTE_DEFAULTS.quotePrompt, 3000).trim() || quote.QUOTE_DEFAULTS.quotePrompt;
    r.follow = r.like = r.reply = false;
  } else if (r.type === 'hn') {
    r.hnMinScore = Math.round(num(i.hnMinScore, r.hnMinScore ?? hn.HN_DEFAULTS.hnMinScore, 0, 5000));
    r.hnMaxAgeHours = Math.round(num(i.hnMaxAgeHours, r.hnMaxAgeHours ?? hn.HN_DEFAULTS.hnMaxAgeHours, 1, 24 * 14));
    r.hnKeywords = str(i.hnKeywords, r.hnKeywords ?? hn.HN_DEFAULTS.hnKeywords, 1000).trim() || hn.HN_DEFAULTS.hnKeywords;
    try { new RegExp(r.hnKeywords); } catch { bad('关键词格式不对（用 | 分隔）'); }
    r.hnExclude = str(i.hnExclude, r.hnExclude ?? hn.HN_DEFAULTS.hnExclude, 1000).trim();
    try { if (r.hnExclude) new RegExp(r.hnExclude); } catch { bad('排除词格式不对（用 | 分隔）'); }
    r.hnPrompt = str(i.hnPrompt, r.hnPrompt ?? hn.HN_DEFAULTS.hnPrompt, 3000).trim() || hn.HN_DEFAULTS.hnPrompt;
    r.follow = r.like = r.reply = false;
  } else if (r.type === 'followback') {
    r.like = false; // 回关只关注
    r.reply = false;
    r.follow = true;
  } else if (!r.query) bad('搜索词不能为空');
  if (!r.allAccounts) {
    if (!r.accounts.length) bad('请至少选择一个账号，或勾选「全部账号」');
    const missing = r.accounts.filter((h) => !store.data.accounts[h]);
    if (missing.length) bad(`账号 ${missing.join(', ')} 不存在（先让插件接入）`);
  }
  return r;
}

function patchAccount(a, i) {
  a.enabled = bool(i.enabled, a.enabled);
  if (typeof i.persona === 'string') a.persona = i.persona.trim().slice(0, 500); // 人设口吻，AI 写帖用
  a.premium = bool(i.premium, !!a.premium); // 蓝 V：只有标了的号能发超过 280 的长文
  if (i.maxChars !== undefined) a.maxChars = Math.round(num(i.maxChars, a.maxChars || 280, 50, 25000));
  if (!a.premium && a.maxChars > 280) a.maxChars = 280;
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
  if (i.autoPost && typeof i.autoPost === 'object') {
    const ap = a.autoPost;
    ap.minGapMin = num(i.autoPost.minGapMin, ap.minGapMin, 10, 7 * 24 * 60);
    ap.maxGapMin = num(i.autoPost.maxGapMin, ap.maxGapMin, ap.minGapMin, 7 * 24 * 60);
    ap.lowWater = Math.round(num(i.autoPost.lowWater, ap.lowWater, 0, 500));
    if (typeof i.autoPost.startDate === 'string') {
      const sd = i.autoPost.startDate.trim();
      if (sd && !/^\d{4}-\d{2}-\d{2}$/.test(sd)) bad('开始日期格式应为 YYYY-MM-DD');
      ap.startDate = sd;
    }
  }
}

// 把账号所有「自动排期」的待发帖子按当前间隔设置重新排一遍
function reschedule(a) {
  const list = store.data.posts.filter((p) => p.account === a.handle && p.autoSchedule && p.status === 'queued').sort((x, y) => (x.scheduleAt || 0) - (y.scheduleAt || 0));
  for (const p of list) p.scheduleAt = null;
  for (const p of list) p.scheduleAt = core.nextSlot(a, p.id);
  return list.length;
}

function cleanTopic(i, base) {
  const t = { ...base };
  t.text = str(i.text, t.text, 500).trim();
  if (!t.text) bad('话题内容为空');
  t.style = str(i.style, t.style, 20).trim();
  if (Array.isArray(i.accounts)) t.accounts = i.accounts.map(core.norm).filter(Boolean);
  t.enabled = bool(i.enabled, t.enabled);
  t.note = str(i.note, t.note, 500);
  return t;
}

function addPosts(i) {
  const account = core.norm(i.account);
  if (!store.data.accounts[account]) bad(`账号 ${account || '(空)'} 不存在`);
  // items: [{ text, topicId?, style? }]；兼容 texts: [...] / text
  const raw = Array.isArray(i.items) ? i.items : (Array.isArray(i.texts) ? i.texts : [i.text]).map((text) => ({ text }));
  const items = raw
    .map((x) => ({
      text: str(x?.text, '', 25000).trim(),
      topicId: str(x?.topicId, null, 40),
      style: str(x?.style, '', 20),
      // 配图：{ prompt, orientation }，服务端用 DomoAI 生成
      image: x?.image && typeof x.image.prompt === 'string' && x.image.prompt.trim()
        ? { prompt: x.image.prompt.trim().slice(0, 1000), orientation: ['PORTRAIT_3X4', 'SQUARE', 'LANDSCAPE_4X3', 'PORTRAIT', 'LANDSCAPE'].includes(x.image.orientation) ? x.image.orientation : 'PORTRAIT_3X4', status: 'pending' }
        : null,
      // 视频：data/videos 里的文件名，如 meter.mp4
      video: str(x?.video, null, 80),
      // 长文：这一条按蓝 V 长文算字数，不改账号默认上限（免得自动生成的帖子也跟着变长）
      long: !!x?.long,
    }))
    .filter((x) => x.text);
  if (!items.length) bad('帖子内容为空');
  // X 字数：中文/全角算 2，链接固定算 23；账号可设 maxChars（蓝 V 长文可调高），默认 280
  for (const [k, x] of items.entries()) {
    if (x.long && !store.data.accounts[account].premium) bad(`@${account} 没有标记蓝 V，不能发长文（上限 280），整批未添加`);
    const limit = x.long ? 25000 : store.data.accounts[account].maxChars || 280;
    if (x.video) {
      const f = core.videoFile(x.video);
      if (!f) bad(`第 ${k + 1} 条的视频 ${x.video} 不存在（要放在 data/videos/）`);
      if (fs.statSync(f).size > 30 * 1024 * 1024) bad(`第 ${k + 1} 条的视频超过 30MB，插件传不了`);
    }
    const n = core.xLength(x.text);
    if (n > limit) bad(`第 ${k + 1} 条超出字数：${n}/${limit}（中文算 2，链接算 23），整批未添加`);
  }
  let scheduleAt = null;
  if (i.scheduleAt) {
    scheduleAt = typeof i.scheduleAt === 'number' ? i.scheduleAt : Date.parse(i.scheduleAt);
    if (!Number.isFinite(scheduleAt)) bad('scheduleAt 无法解析');
  }
  for (const x of items) if (x.topicId && !store.data.topics.some((t) => t.id === x.topicId)) bad(`话题 ${x.topicId} 不存在，整批未添加`);
  const auto = !!i.auto && !scheduleAt;
  const acctObj = store.data.accounts[account];
  const out = [];
  for (const x of items) {
    const topic = x.topicId && store.data.topics.find((t) => t.id === x.topicId);
    const p = {
      id: store.id('p'),
      account,
      text: x.text,
      topicId: topic ? topic.id : null,
      topicText: topic ? topic.text : '',
      style: x.style,
      image: x.video ? null : x.image,
      video: x.video,
      long: x.long,
      scheduleAt,
      autoSchedule: auto,
      status: 'queued',
      createdAt: Date.now(),
      source: str(i.source, 'ui', 40),
      postedAt: 0,
      url: null,
      error: '',
    };
    store.data.posts.push(p); // 先放进去，下一条的 nextSlot 才会排在它后面
    if (auto) p.scheduleAt = core.nextSlot(acctObj, p.id);
    out.push(p);
  }
  core.log('info', `新增 ${out.length} 条帖子到队列（来源：${out[0].source}）`, account);
  return out;
}

// ---------- 状态快照 ----------
function snapshot(q = new URLSearchParams()) {
  const d = store.data;
  // 任务/日志筛选在服务端做：先筛再取最近 300 条，筛某个号时不会因为被别的号挤掉而看不全
  const tAcc = core.norm(q.get('taskAccount') || ''), tType = q.get('taskType') || '', tStatus = q.get('taskStatus') || '';
  const lAcc = core.norm(q.get('logAccount') || ''), lLevel = q.get('logLevel') || '';
  const accounts = Object.values(d.accounts).map((a) => ({
    ...a,
    online: core.isOnline(a),
    paused: core.isPaused(a),
    inActiveHours: core.inActiveHours(a),
    today: core.todayCounts(a.handle),
    queuedTasks: d.tasks.filter((t) => t.account === a.handle && t.status === 'queued').length,
    queuedPosts: d.posts.filter((p) => p.account === a.handle && p.status === 'queued').length,
    dayToday: core.dayNumber(a),
    nextPostAt: Math.min(...d.posts.filter((p) => p.account === a.handle && p.status === 'queued' && p.scheduleAt).map((p) => p.scheduleAt)) || null,
    lastScheduledAt: Math.max(0, ...d.posts.filter((p) => p.account === a.handle && p.status === 'queued' && p.scheduleAt).map((p) => p.scheduleAt)) || null,
  }));
  for (const a of accounts) if (!Number.isFinite(a.nextPostAt)) a.nextPostAt = null;
  const posts = [...d.posts].sort((a, b) => {
    const rank = (p) => ({ sending: 0, queued: 1, failed: 2, done: 3 })[p.status] ?? 4;
    return rank(a) - rank(b) || (a.status === 'done' ? b.postedAt - a.postedAt : (a.scheduleAt || a.createdAt) - (b.scheduleAt || b.createdAt));
  });
  return {
    now: Date.now(),
    extVersion: extVersion(), // 仓库里最新的插件版本，用来标出没更新的 Agent
    config: { taskExpireMinutes: d.config.taskExpireMinutes, pauseHoursOnFatal: d.config.pauseHoursOnFatal, imageDailyMax: d.config.imageDailyMax ?? image.IMAGE_DEFAULTS.dailyMax },
    agents: Object.values(d.agents).map((g) => ({ ...g, online: Date.now() - g.lastSeen < core.ONLINE_MS })),
    accounts,
    rules: d.rules.map((r) => ({ ...r, activeAccounts: core.ruleAccounts(r) })),
    posts: posts.slice(0, 500).map((p) => {
      const a = d.accounts[p.account];
      // 预览：{day} 按计划发送时间替换后的样子
      return { ...p, preview: a && p.status !== 'done' ? core.renderText(a, p.text, p.scheduleAt || Date.now()) : p.sentText || p.text };
    }),
    topics: d.topics,
    hnDefaults: hn.HN_DEFAULTS,
    quoteDefaults: quote.QUOTE_DEFAULTS,
    tasks: d.tasks
      .filter((t) => (!tAcc || t.account === tAcc) && (!tType || t.type === tType) && (!tStatus || t.status === tStatus))
      .sort((a, b) => (b.startedAt || b.notBefore) - (a.startedAt || a.notBefore))
      .slice(0, 300)
      .map((t) => (t.type === 'dump' && t.result ? { ...t, result: { url: t.result.url, lines: t.result.lines } } : t)), // 诊断结果很大，单独接口取
    logs: d.logs.filter((l) => (!lAcc || l.account === lAcc) && (!lLevel || l.level === lLevel)).slice(-300).reverse(),
  };
}

// ---------- 路由 ----------
const routes = [];
const route = (method, pattern, fn) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

route('GET', '/api/state', ({ query }) => snapshot(query));

route('POST', '/api/agent/poll', ({ body }) => core.agentPoll(body));
route('POST', '/api/agent/result', ({ body }) => core.agentResult(body));
route('POST', '/api/agent/check', ({ body }) => core.agentCheck(body));
route('POST', '/api/agents/reload', () => core.requestReload());

// 紧急停止：body.account 为空则停全部账号
route('POST', '/api/stop', ({ body }) => core.stopAll(body.account ? core.norm(body.account) : null));

route('PATCH', '/api/config', ({ body }) => {
  const c = store.data.config;
  c.taskExpireMinutes = num(body.taskExpireMinutes, c.taskExpireMinutes, 10, 7 * 24 * 60);
  c.pauseHoursOnFatal = num(body.pauseHoursOnFatal, c.pauseHoursOnFatal, 0, 24 * 7);
  if (body.imageDailyMax !== undefined) c.imageDailyMax = Math.round(num(body.imageDailyMax, c.imageDailyMax ?? image.IMAGE_DEFAULTS.dailyMax, 0, 500));
  return { ok: true };
});

const acct = (p) => store.data.accounts[core.norm(decodeURIComponent(p.handle))] || bad('账号不存在');
route('PATCH', '/api/accounts/:handle', ({ params, body }) => {
  const a = acct(params);
  const was = a.enabled;
  patchAccount(a, body);
  let cancelled = 0;
  if (was && !a.enabled) {
    cancelled = core.cancelTasksWhere((t) => t.account === a.handle, '账号已停用');
    core.log('warn', `账号停用，取消 ${cancelled} 个任务`, a.handle);
  }
  return { ok: true, cancelled };
});
route('POST', '/api/accounts/:handle/reschedule', ({ params }) => {
  const a = acct(params);
  const n = reschedule(a);
  core.log('info', `重新排期 ${n} 条帖子`, a.handle);
  return { ok: true, count: n };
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
  for (const r of d.rules) {
    r.accounts = (r.accounts || []).filter((h) => h !== a.handle);
    if (r.state) delete r.state[a.handle];
  }
  core.cancelTasksWhere((t) => t.account === a.handle, '账号已删除');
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
  const was = r.enabled;
  const before = new Set(core.ruleAccounts(r));
  Object.assign(r, cleanRule(body, r));
  if (was && !r.enabled) {
    const n = core.cancelTasksWhere((t) => t.ruleId === r.id, '规则已停用');
    core.log('info', `规则「${r.name}」停用，取消 ${n} 个任务`);
  } else {
    // 从规则里去掉的账号：取消它在这条规则下排队的任务
    const now = new Set(core.ruleAccounts(r));
    const removed = [...before].filter((h) => !now.has(h));
    if (removed.length) {
      const n = core.cancelTasksWhere((t) => t.ruleId === r.id && removed.includes(t.account), '已从规则中移除该账号');
      core.log('info', `规则「${r.name}」移除账号 ${removed.join(', ')}，取消 ${n} 个任务`);
    }
  }
  return r;
});
route('POST', '/api/rules/:id/run', ({ params }) => {
  const r = rule(params);
  // 立即跑一轮：每个账号错开 0~3 分钟开始，不让所有号同一秒开跑
  for (const h of core.ruleAccounts(r)) core.ruleState(r, h).nextRunAt = Date.now() + Math.random() * 3 * 60_000;
  core.tick();
  hn.tick();
  return { ok: true };
});
route('DELETE', '/api/rules/:id', ({ params }) => {
  const r = rule(params);
  store.data.rules = store.data.rules.filter((x) => x !== r);
  core.cancelTasksWhere((t) => t.ruleId === r.id, '规则已删除');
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
  if (typeof body.text === 'string' && body.text.trim()) {
    const lim = p.long ? 25000 : store.data.accounts[p.account]?.maxChars || 280;
    const n = core.xLength(body.text.trim());
    if (n > lim) bad(`超出字数：${n}/${lim}（中文算 2，链接算 23）`);
    p.text = body.text.trim().slice(0, 25000);
  }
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

const topic = (p) => store.data.topics.find((t) => t.id === p.id) || bad('话题不存在');
route('GET', '/api/topics', () => store.data.topics);
route('POST', '/api/topics', ({ body }) => {
  const list = Array.isArray(body.items) ? body.items : [body];
  const out = list.map((x) => cleanTopic(x, { id: store.id('tp'), text: '', style: '', accounts: [], enabled: true, note: '', usedCount: 0, lastUsedAt: 0, createdAt: Date.now() }));
  store.data.topics.push(...out);
  core.log('info', `新增 ${out.length} 个话题`);
  return out;
});
route('PATCH', '/api/topics/:id', ({ params, body }) => {
  const t = topic(params);
  Object.assign(t, cleanTopic({ text: t.text, ...body }, t));
  return t;
});
route('DELETE', '/api/topics/:id', ({ params }) => {
  const t = topic(params);
  store.data.topics = store.data.topics.filter((x) => x !== t);
  return { ok: true };
});

// AI 接口配置（key 不回传明文）+ 试生成
route('GET', '/api/llm', () => llm.publicConfig());
route('PATCH', '/api/llm', ({ body }) => llm.saveLlmConfig(body));
route('POST', '/api/llm/test', async ({ body }) => {
  const prompt = str(body.prompt, '', 2000).trim();
  if (!prompt) bad('要求为空');
  const text = str(body.text, '', 2000).trim() || '晚上好！出摊了！\n蓝V，活人！还在更推的，来交朋友。\n真诚浇友，有关必回。';
  const n = Math.round(num(body.n, 3, 1, 5));
  const out = [];
  for (let k = 0; k < n; k++) {
    try {
      out.push(await llm.genReply({ prompt, tweetText: text, maxChars: num(body.maxChars, 30, 2, 280) }));
    } catch (e) {
      out.push('（失败：' + e.message + '）');
    }
  }
  return { samples: out };
});

// 诊断：让某账号的插件导出指定页面的结构
route('POST', '/api/debug/dump', ({ body }) => {
  const h = core.norm(body.account);
  if (!store.data.accounts[h]) bad('账号不存在');
  const url = str(body.url, 'https://x.com/home', 500);
  if (!/^https:\/\/(x|twitter)\.com\//.test(url)) bad('只能导出 x.com 页面');
  return core.createDump(h, url);
});
route('GET', '/api/debug/dump/:id', ({ params }) => {
  const t = store.data.tasks.find((x) => x.id === params.id && x.type === 'dump');
  if (!t) bad('诊断任务不存在');
  return { id: t.id, status: t.status, error: t.error || '', result: t.result || null };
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
    // 配图文件：文件名只允许 <帖子id>.png（不需要 token，方便 <img> 预览和插件取图；服务只监听本机）
    const mm = req.method === 'GET' && url.pathname.match(/^\/media\/([a-z0-9]+\.png)$/);
    if (mm) {
      const f = path.join(image.MEDIA_DIR, mm[1]);
      if (!fs.existsSync(f)) throw new HttpError(404, 'no media');
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
      return res.end(fs.readFileSync(f));
    }
    const vm = req.method === 'GET' && url.pathname.match(/^\/video\/([\w-]+\.mp4)$/);
    if (vm) {
      const f = core.videoFile(vm[1]);
      if (!f) throw new HttpError(404, 'no video');
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': fs.statSync(f).size });
      return fs.createReadStream(f).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=86400' });
      return res.end(fs.readFileSync(path.join(import.meta.dirname, 'ui', 'favicon.svg')));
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
    hn.tick();
    image.tick();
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
