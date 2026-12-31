// 调度核心：把「规则 / 发帖计划」拆成原子任务，按账号限频、限额后分发给插件 Agent。
import fs from 'node:fs';
import path from 'node:path';
import { store, DATA_DIR } from './store.js';
import { genReply, looksLikeInstruction } from './llm.js';

const MIN = 60_000;
export const ONLINE_MS = 150_000; // 插件每 30 秒轮询一次（执行任务时每一步也会报到），2.5 分钟没消息视为离线

export const rand = (a, b) => a + Math.random() * (b - a);
// 其他模块注册的回调（避免循环 import）：quote.js 设置 quoteQuery / quoteResult
export const hooks = {};
// X 的加权字数：链接固定 23，CJK/emoji/全角算 2，其余算 1
export function xLength(text) {
  const t = String(text || '').replace(/https?:\/\/\S+/g, 'x'.repeat(23));
  return [...t].reduce((n, ch) => n + (/[\u0000-\u10FF\u2000-\u200D\u2010-\u201F\u2032-\u2037]/.test(ch) ? 1 : 2), 0);
}
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
export const norm = (h) => String(h || '').trim().replace(/^@/, '').toLowerCase();
const ACTIVE = new Set(['queued', 'running']);

// ---------- 日志 ----------
export function log(level, msg, account = null) {
  const d = store.data;
  d.logs.push({ ts: Date.now(), level, msg, account });
  if (d.logs.length > 2000) d.logs.splice(0, d.logs.length - 2000);
  store.save();
  console.log(`[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${level.toUpperCase()} ${account ? '@' + account + ' ' : ''}${msg}`);
}

// ---------- 默认值 ----------
export function newAccount(handle) {
  return {
    handle: norm(handle),
    displayHandle: handle,
    enabled: true,
    createdAt: Date.now(),
    lastSeen: 0,
    pausedUntil: 0,
    pauseReason: '',
    activeHours: [9, 23], // 本地时间 [开始, 结束)，开始=结束 表示全天
    limits: { follow: 20, like: 40, reply: 10, post: 6 }, // 每日上限
    postPlan: { enabled: false, minGapMin: 180, maxGapMin: 300, nextAt: 0 },
    autoPost: defaultAutoPost(),
  };
}

// 自动排期：Claude 批量写好的帖子加入时带 auto，服务端按这里的间隔给每条排一个随机发送时间
export function defaultAutoPost() {
  return {
    minGapMin: 150, // 两条帖子之间的随机间隔（分钟）
    maxGapMin: 300,
    startDate: '', // 开始玩 X 的日期 YYYY-MM-DD；帖子里的 {day} 在发送时替换成「第几天」
    lowWater: 5, // 待发帖子少于这个数，控制台提示让 Claude 补
  };
}

// 发送当天是玩 X 的第几天（开始日期当天算第 1 天）
export function dayNumber(a, ts = Date.now()) {
  const sd = a.autoPost?.startDate;
  if (!sd || !/^\d{4}-\d{2}-\d{2}$/.test(sd)) return null;
  const start = new Date(sd + 'T00:00:00').getTime();
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return Math.round((d.getTime() - start) / (24 * 60 * MIN)) + 1;
}

export function renderText(a, text, ts) {
  const n = dayNumber(a, ts);
  return n === null ? text : text.replace(/\{day\}/g, String(n));
}

// 老数据补字段
export function upgradeAccounts() {
  const keep = Object.keys(defaultAutoPost());
  for (const a of Object.values(store.data.accounts)) {
    const merged = { ...defaultAutoPost(), ...(a.autoPost || {}) };
    a.autoPost = Object.fromEntries(keep.map((k) => [k, merged[k]]));
  }
  store.data.topics ||= [];
  // 规则从单账号 account 迁移到多账号 accounts + 每账号状态 state
  for (const r of store.data.rules) {
    r.type ||= 'search';
    if (!Array.isArray(r.accounts)) r.accounts = r.account ? [r.account] : [];
    r.allAccounts ||= false;
    r.state ||= {};
    if (r.account && !r.state[r.account]) r.state[r.account] = { nextRunAt: r.nextRunAt || 0, lastRunAt: r.lastRunAt || 0, lastResult: r.lastResult || '' };
    delete r.account;
    delete r.nextRunAt;
    delete r.lastRunAt;
    delete r.lastResult;
    // 评论方式迁移：旧规则只有模板；模板内容像「给 AI 的要求」的，转成 AI 模式
    if (!r.replyMode) {
      const t = (r.replyTemplates || []).filter((x) => x.trim());
      if (t.some(looksLikeInstruction)) {
        r.replyMode = 'ai';
        r.replyPrompt = t.join('\n');
        r.replyTemplates = [];
      } else r.replyMode = 'template';
    }
    r.replyPrompt ??= '';
    r.replyMaxChars ??= 30;
  }
}

// 规则作用的账号：勾了「全部账号」就是当前所有账号（包括以后新增的）
export function ruleAccounts(rule) {
  const all = store.data.accounts;
  return (rule.allAccounts ? Object.keys(all) : rule.accounts).filter((h) => all[h]);
}

// 每个账号各自的运行状态；新加入的账号第一轮随机延后 1~30 分钟，避免几个号同时开跑
export function ruleState(rule, handle) {
  rule.state ||= {};
  rule.state[handle] ||= { nextRunAt: Date.now() + rand(1, Math.min(30, rule.everyMinMin)) * MIN, lastRunAt: 0, lastResult: '' };
  return rule.state[handle];
}

// 跨账号去重：自己的号永远不当目标；其他号 14 天内（任务保留期）互动过（关注/点赞/评论）或正在排队的人，本号不再去打扰
function crossAccountBlock(handle) {
  const d = store.data;
  const own = new Set(Object.keys(d.accounts));
  const other = new Set();
  const cutoff = Date.now() - 72 * 60 * MIN;
  for (const [acc, h] of Object.entries(d.history)) {
    if (acc === handle) continue;
    for (const [who, ts] of Object.entries(h.followed || {})) if (ts >= cutoff) other.add(who);
  }
  for (const t of d.tasks) if (t.account !== handle && t.type === 'engage' && (ACTIVE.has(t.status) || t.status === 'done')) other.add(norm(t.payload.handle));
  return { own, other };
}

export const RULE_DEFAULTS = {
  type: 'search', // search = 搜标签互动；followback = 回关粉丝
  name: '互关',
  accounts: [], // 作用的账号
  allAccounts: false, // true = 所有账号（包括以后新增的）
  enabled: false,
  query: '#蓝v互关',
  searchMode: 'live', // live=最新, top=热门
  everyMinMin: 60, // 每轮间隔（分钟）
  everyMaxMin: 90,
  followsPerRun: 3, // 每轮处理几个发帖人
  follow: true,
  like: true,
  reply: false,
  replyProb: 1, // 0~1
  replyMode: 'ai', // ai = 按要求让 AI 针对每条帖子生成；template = 从固定模板里随机选，原样发出
  replyPrompt: '', // AI 模式下给 AI 的要求
  replyMaxChars: 30, // AI 评论最长字数（超过 2 倍直接丢弃）
  replyTemplates: [],
  gapMinSec: 60, // 同一轮里两个发帖人之间的间隔（秒）
  gapMaxSec: 180,
  state: {}, // handle -> { nextRunAt, lastRunAt, lastResult }
};

// ---------- 账号状态 ----------
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function hist(handle) {
  const d = store.data;
  d.history[handle] ||= {};
  const h = d.history[handle];
  for (const k of ['followed', 'seen', 'liked', 'replied']) h[k] ||= {};
  return h;
}

export function todayCounts(handle) {
  const h = hist(handle);
  const s = startOfToday();
  const c = (k) => Object.values(h[k]).filter((ts) => ts >= s).length;
  const post = store.data.posts.filter((p) => p.account === handle && p.status === 'done' && p.postedAt >= s).length;
  return { follow: c('followed'), like: c('liked'), reply: c('replied'), post };
}

export const isOnline = (a) => Date.now() - (a.lastSeen || 0) < ONLINE_MS;
export const isPaused = (a) => (a.pausedUntil || 0) > Date.now();
// 把时间推到账号活跃时段内；被推迟的话加一点随机抖动，避免总在整点
export function fitActive(a, t) {
  const [s, e] = a.activeHours || [0, 0];
  if (s === e) return t;
  const ok = (ts) => {
    const h = new Date(ts).getHours();
    return s < e ? h >= s && h < e : h >= s || h < e;
  };
  if (ok(t)) return t;
  for (let i = 0; i < 48; i++) {
    const d = new Date(t);
    d.setMinutes(0, 0, 0);
    d.setHours(d.getHours() + 1);
    t = d.getTime();
    if (ok(t)) return t + rand(3, 50) * MIN;
  }
  return t;
}

// 该账号下一条自动帖子的发送时间：排在已排好的帖子之后，随机间隔，落在活跃时段
export function nextSlot(a, excludeId = null) {
  const now = Date.now();
  const ap = a.autoPost || defaultAutoPost();
  const mine = store.data.posts.filter((p) => p.account === a.handle && p.id !== excludeId);
  const lastScheduled = Math.max(0, ...mine.filter((p) => ['queued', 'sending'].includes(p.status) && p.scheduleAt).map((p) => p.scheduleAt));
  const lastPosted = Math.max(0, ...mine.filter((p) => p.status === 'done').map((p) => p.postedAt || 0));
  const gap = () => rand(ap.minGapMin, Math.max(ap.minGapMin, ap.maxGapMin)) * MIN;
  let t;
  if (lastScheduled > now) t = lastScheduled + gap();
  else if (lastPosted && lastPosted + ap.minGapMin * MIN > now) t = lastPosted + gap();
  else t = now + rand(10, 40) * MIN;
  t = fitActive(a, t);
  // 和其他账号的帖子错开至少 SPREAD_MIN 分钟，避免几个号总在同一时刻发帖被关联
  const others = store.data.posts
    .filter((p) => p.account !== a.handle && ['queued', 'sending'].includes(p.status) && p.scheduleAt)
    .map((p) => p.scheduleAt);
  for (let i = 0; i < 20; i++) {
    const hit = others.find((o) => Math.abs(o - t) < SPREAD_MIN * MIN);
    if (!hit) break;
    t = fitActive(a, hit + rand(SPREAD_MIN, SPREAD_MIN + 10) * MIN);
  }
  return Math.round(t);
}
const SPREAD_MIN = 15;

export function inActiveHours(a) {
  const [s, e] = a.activeHours || [0, 0];
  if (s === e) return true;
  const h = new Date().getHours();
  return s < e ? h >= s && h < e : h >= s || h < e;
}
const canRun = (a) => a.enabled && isOnline(a) && !isPaused(a) && inActiveHours(a);

// ---------- 任务 ----------
function addTask(account, type, payload, notBefore, extra = {}) {
  const t = {
    id: store.id('t'),
    account,
    type,
    payload,
    notBefore,
    status: 'queued',
    createdAt: Date.now(),
    attempts: 0,
    ...extra,
  };
  store.data.tasks.push(t);
  return t;
}

function closeTask(t, status, error = '') {
  const wasRunning = t.status === 'running';
  t.status = status;
  t.error = error;
  t.doneAt = Date.now();
  if (t.type === 'post') {
    const p = store.data.posts.find((x) => x.id === t.postId);
    if (p && p.status === 'sending') {
      // 没被执行就过期/取消的帖子放回队列；执行中超时的可能已经发出，标记失败让人工确认
      if (!wasRunning && (status === 'expired' || status === 'cancelled')) p.status = 'queued';
      else if (wasRunning && status === 'cancelled') {
        p.status = 'failed';
        p.error = '执行中被停止，可能已经发出，请到 X 上确认后再决定是否重试';
      } else {
        p.status = 'failed';
        p.error = error;
      }
    }
  }
}

// 取消排队任务；执行中的任务直接在服务端关闭，插件在下一个检查点（每一步之间）发现后中止
export function cancelTask(id, reason = '手动取消') {
  const t = store.data.tasks.find((x) => x.id === id);
  if (!t || !ACTIVE.has(t.status)) return false;
  closeTask(t, 'cancelled', t.status === 'running' ? `${reason}（执行中停止）` : reason);
  store.save();
  return true;
}

export function cancelTasksWhere(pred, reason) {
  let n = 0;
  for (const t of store.data.tasks) if (ACTIVE.has(t.status) && pred(t) && cancelTask(t.id, reason)) n++;
  return n;
}

// 紧急停止：停用账号（不传 handle 则全部账号）+ 取消所有排队/执行中任务
export function stopAll(handle = null) {
  const d = store.data;
  const accts = handle ? [d.accounts[handle]].filter(Boolean) : Object.values(d.accounts);
  for (const a of accts) a.enabled = false;
  const set = new Set(accts.map((a) => a.handle));
  const n = cancelTasksWhere((t) => set.has(t.account), '紧急停止');
  log('warn', `紧急停止：停用 ${accts.length} 个账号，取消 ${n} 个任务`, handle);
  store.save();
  return { accounts: accts.length, cancelled: n };
}

// 插件在每一步之间调用：任务已不在执行中（被停止/超时/账号停用）就中止
export function agentCheck(body) {
  const t = store.data.tasks.find((x) => x.id === body.taskId);
  const acct = t && store.data.accounts[t.account];
  // 执行任务期间每一步都会来问，顺便算作报到，长任务期间不会显示离线
  const now = Date.now();
  if (acct) acct.lastSeen = now;
  const g = body.agentId && store.data.agents[body.agentId];
  if (g) g.lastSeen = now;
  return { abort: !t || t.status !== 'running' || !acct || (!acct.enabled && t.type !== 'dump') };
}

// ---------- 周期调度 ----------
function runRuleFor(rule, acct, now) {
  const d = store.data;
  if (!acct || !canRun(acct)) return;
  const st = ruleState(rule, acct.handle);
  if (st.nextRunAt > now) return;
  if (d.tasks.some((t) => t.ruleId === rule.id && t.account === acct.handle && ACTIVE.has(t.status))) return;
  // 同一账号同一时间只跑一个互动轮次：别的规则这一轮还没跑完就往后推，避免关注频率叠加
  const busy = d.tasks.some((t) => t.account === acct.handle && t.ruleId && t.ruleId !== rule.id && ACTIVE.has(t.status));
  if (busy) {
    st.nextRunAt = now + rand(5, 12) * MIN;
    st.lastResult = '等待同账号其他规则这一轮结束';
    st.lastResultAt = now;
    return;
  }
  if (rule.type === 'quote') {
    // 引用热帖：队列里还有没发的引用帖就先不找新的；今天发帖额度满了也不找
    if (d.posts.some((p) => p.account === acct.handle && p.source === 'quote' && ['queued', 'sending'].includes(p.status)) || todayCounts(acct.handle).post >= acct.limits.post) {
      st.nextRunAt = now + 30 * MIN;
      st.lastResult = '队列里还有没发的引用帖或今天发帖已满，稍后再找';
      st.lastResultAt = now;
      return;
    }
    addTask(acct.handle, 'search', { query: hooks.quoteQuery ? hooks.quoteQuery(rule) : rule.query, mode: 'top', limit: 20 }, now, { ruleId: rule.id });
    log('info', `规则「${rule.name}」开始一轮：搜索热门帖子准备引用`, acct.handle);
    st.lastRunAt = now;
    st.nextRunAt = now + rand(rule.everyMinMin, Math.max(rule.everyMinMin, rule.everyMaxMin)) * MIN;
    return;
  }
  const c = todayCounts(acct.handle);
  const followFull = !rule.follow || c.follow >= acct.limits.follow;
  const likeFull = !rule.like || c.like >= acct.limits.like;
  const replyFull = !rule.reply || c.reply >= acct.limits.reply;
  // 互关规则以关注为主：关注满了就收工，不再继续搜索和补点赞
  if ((rule.follow && followFull) || (followFull && likeFull && replyFull)) {
    st.nextRunAt = now + 30 * MIN;
    st.lastResult = '今日上限已满，跳过';
    st.lastResultAt = now;
    return;
  }
  if (rule.type === 'followback') {
    addTask(acct.handle, 'followers', { handle: acct.displayHandle || acct.handle, limit: Math.max(20, rule.followsPerRun * 4) }, now, { ruleId: rule.id });
    log('info', `规则「${rule.name}」开始一轮：查看粉丝列表找未回关的`, acct.handle);
  } else {
    addTask(acct.handle, 'search', { query: rule.query, mode: rule.searchMode, limit: Math.max(20, rule.followsPerRun * 5) }, now, { ruleId: rule.id });
    log('info', `规则「${rule.name}」开始一轮：搜索 ${rule.query}`, acct.handle);
  }
  st.lastRunAt = now;
  st.nextRunAt = now + rand(rule.everyMinMin, Math.max(rule.everyMinMin, rule.everyMaxMin)) * MIN;
}

export function tick() {
  const d = store.data;
  const now = Date.now();
  const expireMs = (d.config.taskExpireMinutes || 180) * MIN;

  for (const t of d.tasks) {
    if (t.status === 'queued' && now - t.notBefore > expireMs) closeTask(t, 'expired', '超时未执行（电脑/浏览器未开？）');
    else if (t.status === 'running' && now - t.startedAt > 10 * MIN) closeTask(t, 'failed', 'TIMEOUT: 插件 10 分钟未回报');
  }

  // 互动规则 → 搜索任务
  for (const rule of d.rules) {
    if (!rule.enabled) continue;
    if (rule.type === 'hn') continue; // HN 总结规则由 hn.js 处理
    for (const handle of ruleAccounts(rule)) runRuleFor(rule, d.accounts[handle], now);
  }

  // 自动帖子错过了时间（电脑没开/隧道断了）：顺延到下一个随机时间，不在上线后集中补发
  const overdue = d.posts
    .filter((p) => p.autoSchedule && p.status === 'queued' && p.scheduleAt && p.scheduleAt < now - 30 * MIN)
    .sort((a, b) => a.scheduleAt - b.scheduleAt);
  for (const p of overdue) {
    const a = d.accounts[p.account];
    if (!a) continue;
    p.scheduleAt = nextSlot(a, p.id);
    log('info', `自动帖子错过发送时间，顺延到 ${new Date(p.scheduleAt).toLocaleString('zh-CN', { hour12: false })}`, p.account);
  }

  // 发帖队列 → 发帖任务
  for (const acct of Object.values(d.accounts)) {
    if (!acct.enabled || !isOnline(acct) || isPaused(acct)) continue;
    // 活跃时段外：只发手动指定了准确时间的帖子（不是自动排期的）
    const offHours = !inActiveHours(acct);
    if (d.tasks.some((t) => t.account === acct.handle && t.type === 'post' && ACTIVE.has(t.status))) continue;
    if (todayCounts(acct.handle).post >= acct.limits.post) continue;
    // 配图还在生成的帖子先不发（生成失败或今天额度满了就不带图发）
    const imgWaiting = (p) => p.image && ['pending', 'generating'].includes(p.image.status);
    const queued = d.posts.filter((p) => p.account === acct.handle && p.status === 'queued' && !imgWaiting(p) && !(p.video && !canPostVideo(acct.handle)) && (!offHours || (p.scheduleAt && !p.autoSchedule)));
    let p = queued.filter((x) => x.scheduleAt && x.scheduleAt <= now).sort((a, b) => a.scheduleAt - b.scheduleAt)[0];
    const plan = acct.postPlan;
    if (!p && plan.enabled && !offHours) {
      if (!plan.nextAt) plan.nextAt = now + rand(1, 5) * MIN;
      else if (plan.nextAt <= now) {
        p = queued.filter((x) => !x.scheduleAt).sort((a, b) => a.createdAt - b.createdAt)[0];
        if (p) plan.nextAt = now + rand(plan.minGapMin, Math.max(plan.minGapMin, plan.maxGapMin)) * MIN;
      }
    }
    if (p) {
      p.status = 'sending';
      p.sentText = renderText(acct, p.text, now); // {day} 等占位符在发送时才替换
      addTask(acct.handle, 'post', { text: p.sentText, postId: p.id, image: p.image?.status === 'ready' ? `/media/${p.image.file}` : null, video: p.video ? `/video/${p.video}` : null }, now, { postId: p.id });
    }
  }

  prune();
  store.save();
}

// 上传视频要插件 0.6.0 以上；旧插件会忽略视频只发文字，所以没更新前先不派发
function canPostVideo(handle) {
  const gs = Object.values(store.data.agents).filter((g) => g.handle === handle && Date.now() - (g.lastSeen || 0) < 5 * MIN);
  return gs.length > 0 && gs.every((g) => {
    const [a, b] = String(g.version || '0').split('.').map(Number);
    return a > 0 || b >= 6;
  });
}

// data/videos 里的视频文件；文件名只允许字母数字下划线和短横线
export function videoFile(name) {
  if (!/^[\w-]+\.mp4$/.test(name || '')) return null;
  const f = path.join(DATA_DIR, 'videos', name);
  return fs.existsSync(f) ? f : null;
}

function prune() {
  const d = store.data;
  // 3 天没报到的插件记录（重装插件后留下的旧记录）不再显示
  for (const [id, g] of Object.entries(d.agents)) if (Date.now() - (g.lastSeen || 0) > 3 * 24 * 60 * MIN) delete d.agents[id];
  const cutoff = Date.now() - 14 * 24 * 60 * MIN;
  d.tasks = d.tasks.filter((t) => ACTIVE.has(t.status) || (t.doneAt || t.createdAt) > cutoff);
  if (d.tasks.length > 5000) {
    const closed = d.tasks.filter((t) => !ACTIVE.has(t.status));
    const drop = new Set(closed.slice(0, d.tasks.length - 5000).map((t) => t.id));
    d.tasks = d.tasks.filter((t) => !drop.has(t.id));
  }
}

// ---------- 插件接口 ----------
const EXT_MANIFEST = path.join(import.meta.dirname, '..', 'extension', 'manifest.json');
function latestExtVersion() {
  try {
    return JSON.parse(fs.readFileSync(EXT_MANIFEST, 'utf8')).version;
  } catch {
    return '';
  }
}

export function createDump(handle, url) {
  const t = addTask(handle, 'dump', { url, maxLines: 2500 }, Date.now(), { priority: 9 });
  log('info', `诊断：导出页面结构 ${url}`, handle);
  store.save();
  return t;
}

export function requestReload() {
  const agents = Object.values(store.data.agents);
  for (const g of agents) g.reloadPending = true;
  log('info', `已请求 ${agents.length} 个插件重载，下次轮询（30 秒内）生效`);
  store.save();
  return { agents: agents.length };
}

export function agentPoll(body) {
  const d = store.data;
  const now = Date.now();
  const agentId = String(body.agentId || 'unknown').slice(0, 64);
  const handle = norm(body.handle);
  const prev = d.agents[agentId] || {};
  const env = body.env && typeof body.env === 'object' ? body.env : {};
  d.agents[agentId] = {
    agentId,
    handle: handle || null,
    problem: body.problem || '',
    version: body.version || '',
    lastSeen: now,
    env: { windowState: String(env.windowState || ''), tabActive: env.tabActive !== false, tabFrozen: !!env.tabFrozen, tabDiscarded: !!env.tabDiscarded },
    offlineCount: prev.offlineCount || 0,
  };
  // 记录掉线：两次报到间隔超过离线阈值，说明这段时间插件没在工作，连同窗口状态写进日志方便排查
  if (prev.lastSeen && now - prev.lastSeen > ONLINE_MS) {
    d.agents[agentId].offlineCount++;
    const mins = Math.round((now - prev.lastSeen) / 60000);
    const was = prev.env?.windowState ? `，掉线前窗口状态：${prev.env.windowState}${prev.env.tabFrozen ? '，标签被冻结' : ''}` : '';
    log('warn', `插件 ${mins} 分钟没有报到，现在恢复${was}`, handle || null);
  }
  // 控制台点了「重载插件」：下次轮询时让插件重载自己（用户已在 Mac 上 git pull）。
  // 已经是最新版的（比如用户刚手动刷新过）就不用再重载了
  if (prev.reloadPending && body.version && body.version === latestExtVersion()) {
    log('info', `插件已是最新版 ${body.version}，跳过重载`, handle || null);
  } else if (prev.reloadPending) {
    log('info', `插件重载（${body.version || '?'} → 磁盘上的新版本）`, handle || null);
    d.agents[agentId].reloadedFrom = body.version || '?';
    store.save();
    return { task: null, reload: true };
  }
  // 重载过但版本没变：插件加载的那份代码不是最新的（Mac 上没 pull 成功，或加载的不是仓库目录）
  if (prev.reloadedFrom) {
    const latest = latestExtVersion();
    if (body.version && body.version !== latest && body.version === prev.reloadedFrom) {
      d.agents[agentId].staleAfterReload = true;
      log('warn', `重载后版本还是 ${body.version}（最新 ${latest}）：Mac 上插件加载的目录里不是最新代码，请检查 git pull 是否成功、插件「来源」路径是否是仓库的 extension 目录`, handle || null);
    }
  } else if (prev.staleAfterReload && body.version !== latestExtVersion()) d.agents[agentId].staleAfterReload = true;
  if (!handle) {
    store.save();
    return { task: null };
  }
  let acct = d.accounts[handle];
  if (!acct) {
    acct = d.accounts[handle] = newAccount(body.handle);
    log('info', '新账号接入', handle);
  }
  acct.lastSeen = now;
  acct.displayHandle = String(body.handle).replace(/^@/, '');
  tick();
  return { task: nextTaskFor(handle) };
}

function nextTaskFor(handle) {
  const d = store.data;
  const now = Date.now();
  const acct = d.accounts[handle];
  if (!acct) return null;
  if (d.tasks.some((t) => t.account === handle && t.status === 'running')) return null;
  // 诊断任务（导出页面结构）不受停用/暂停/活跃时段限制，只读不操作
  const dump = d.tasks.find((t) => t.account === handle && t.type === 'dump' && t.status === 'queued');
  if (dump) {
    dump.status = 'running';
    dump.startedAt = now;
    dump.attempts++;
    store.save();
    return dump;
  }
  if (!acct.enabled || isPaused(acct)) return null;
  if (!inActiveHours(acct)) {
    // 活跃时段外只放行手动定时的发帖任务
    const t = d.tasks.find((x) => x.account === handle && x.type === 'post' && x.status === 'queued' && x.notBefore <= now && !d.posts.find((p) => p.id === x.postId)?.autoSchedule);
    if (!t) return null;
    t.status = 'running';
    t.startedAt = now;
    t.attempts++;
    store.save();
    return t;
  }
  const cands = d.tasks
    .filter((t) => t.account === handle && t.status === 'queued' && t.notBefore <= now)
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.notBefore - b.notBefore); // 回关优先
  for (const t of cands) {
    if (t.type === 'engage') {
      // 分发前再核对一次上限，防止排队期间已经用满
      const c = todayCounts(handle);
      const p = t.payload;
      if (store.data.accounts[norm(p.handle)]) {
        closeTask(t, 'skipped', '目标是自己的账号');
        continue;
      }
      // 评论按规则「当前」设置决定：规则后来开了评论，排队中的任务也补上；关了评论，没发的也不发
      const rule = t.ruleId && d.rules.find((r) => r.id === t.ruleId);
      if (rule && rule.type !== 'followback') {
        if (!rule.reply) {
          p.replyText = null;
          p.replyAI = false;
          p.replyDecided = false;
        } else if (!p.replyDecided) decideReply(t, rule);
      }
      if (c.reply >= acct.limits.reply || hist(handle).replied[p.tweetId]) {
        p.replyText = null;
        p.replyAI = false;
      }
      if (p.replyAI && !p.replyText) {
        // AI 评论还在生成：先不发这个任务；等太久就放弃评论
        if (now - (p.replyRequestedAt || t.createdAt) < 90_000) continue;
        p.replyAI = false;
        p.replyError = 'AI 评论生成超时';
      }
      if (c.follow >= acct.limits.follow || hist(handle).seen[norm(p.handle)]) p.doFollow = false;
      if (c.like >= acct.limits.like || hist(handle).liked[p.tweetId] !== undefined) p.doLike = false;
      if (!p.doFollow && !p.doLike && !p.replyText) {
        closeTask(t, 'skipped', '已达上限或已处理过');
        continue;
      }
    }
    t.status = 'running';
    t.startedAt = now;
    t.attempts++;
    store.save();
    return t;
  }
  store.save();
  return null;
}

export function agentResult(body) {
  const d = store.data;
  const now = Date.now();
  const t = d.tasks.find((x) => x.id === body.taskId);
  if (!t) return { ok: false, error: 'task not found' };
  const handle = t.account;
  const acct = d.accounts[handle];
  const data = body.data || {};
  if (t.status !== 'running') {
    // 已被停止/超时的任务迟到的回报：只记录实际做过的动作，避免以后重复关注/点赞
    if (t.type === 'engage') recordEngage(handle, t, data, true, '');
    t.result = data;
    store.save();
    return { ok: true, late: true };
  }
  t.result = data;
  closeTask(t, body.ok ? 'done' : body.aborted ? 'cancelled' : 'failed', String(body.error || '').slice(0, 500));

  if (t.type === 'search') {
    const rule = d.rules.find((r) => r.id === t.ruleId);
    if (body.ok && rule && rule.type === 'quote' && hooks.quoteResult) hooks.quoteResult(rule, handle, Array.isArray(data.tweets) ? data.tweets : []);
    else if (body.ok && rule) scheduleEngage(rule, handle, Array.isArray(data.tweets) ? data.tweets : []);
    else if (rule) Object.assign(ruleState(rule, handle), { lastResult: '搜索失败：' + t.error, lastResultAt: now });
    t.result = { count: (data.tweets || []).length }; // 不存整份搜索结果
  }

  if (t.type === 'followers') {
    const rule = d.rules.find((r) => r.id === t.ruleId);
    const users = Array.isArray(data.users) ? data.users : [];
    if (body.ok && rule) scheduleFollowBack(rule, handle, users);
    else if (rule) Object.assign(ruleState(rule, handle), { lastResult: '读取粉丝列表失败：' + t.error, lastResultAt: now });
    t.result = { count: users.length };
  }

  if (t.type === 'engage') recordEngage(handle, t, data, body.ok, t.error);

  if (t.type === 'post') {
    const p = d.posts.find((x) => x.id === t.postId);
    if (p) {
      if (body.ok) {
        p.status = 'done';
        p.postedAt = now;
        const topic = p.topicId && d.topics.find((x) => x.id === p.topicId);
        if (topic) {
          topic.usedCount = (topic.usedCount || 0) + 1;
          topic.lastUsedAt = now;
        }
        p.url = data.url || null;
        p.error = '';
        log('info', `发帖成功：${p.text.slice(0, 40)}`, handle);
      } else {
        p.status = 'failed';
        p.error = t.error;
        log('error', `发帖失败：${t.error}`, handle);
      }
    }
  }

  if (body.fatal && acct) {
    acct.pausedUntil = now + (d.config.pauseHoursOnFatal || 6) * 60 * MIN;
    acct.pauseReason = t.error;
    log('error', `检测到异常（${t.error}），账号暂停 ${d.config.pauseHoursOnFatal} 小时`, handle);
  }
  store.save();
  return { ok: true };
}

function recordEngage(handle, t, data, ok, error) {
  const now = Date.now();
  const h = hist(handle);
  const p = t.payload;
  const who = norm(p.handle);
  if (data.followed) h.followed[who] = now;
  if (data.followed || data.alreadyFollowing) h.seen[who] = now;
  if (data.liked) h.liked[p.tweetId] = now;
  if (data.alreadyLiked) h.liked[p.tweetId] ||= 0; // 记为处理过，但不计入今日次数
  if (data.replied) h.replied[p.tweetId] = now;
  const did = [data.followed && '关注', data.alreadyFollowing && '(已关注)', data.liked && '点赞', data.replied && `评论「${p.replyText}」`].filter(Boolean).join('+');
  log(ok ? 'info' : 'warn', `@${p.handle}：${did || '无动作'}${error ? '，' + error : ''}`, handle);
}

// 回关：粉丝列表里还没关注回去的人，逐个关注（只关注，不点赞不评论），任务带优先级
function scheduleFollowBack(rule, handle, users) {
  const d = store.data;
  const h = hist(handle);
  const pending = new Set(
    d.tasks.filter((x) => x.account === handle && x.type === 'engage' && ACTIVE.has(x.status)).map((x) => norm(x.payload.handle)),
  );
  const acct = d.accounts[handle];
  const left = Math.max(0, acct.limits.follow - todayCounts(handle).follow);
  const { own } = crossAccountBlock(handle);
  const picked = [];
  for (const u of users) {
    const who = norm(u.handle);
    // 自己的其他号不回关（避免自家账号互关被关联）
    if (!who || own.has(who) || pending.has(who) || h.seen[who] || picked.some((x) => norm(x.handle) === who)) continue;
    picked.push(u);
    if (picked.length >= Math.min(rule.followsPerRun, left)) break;
  }
  let at = Date.now();
  picked.forEach((u, i) => {
    if (i > 0) at += rand(rule.gapMinSec, Math.max(rule.gapMinSec, rule.gapMaxSec)) * 1000;
    addTask(handle, 'engage', { handle: String(u.handle), tweetId: null, url: null, text: '', doFollow: true, doLike: false, replyText: null }, at, { ruleId: rule.id, priority: 1 });
  });
  const st = ruleState(rule, handle);
  st.lastResultAt = Date.now();
  st.lastResult = `未回关 ${users.length} 人，本轮回关 ${picked.length} 人${left === 0 ? '（今日关注已满）' : ''}`;
  log('info', `规则「${rule.name}」${st.lastResult}`, handle);
}

// AI 评论生成队列：串行调用，失败就放弃这条评论（点赞/关注照常）
let genChain = Promise.resolve();
// 决定这条互动任务要不要评论、评论什么（用规则当前设置）；AI 评论异步生成
function decideReply(t, rule) {
  const p = t.payload;
  p.replyDecided = true;
  p.replyText = null;
  p.replyAI = false;
  delete p.replyError;
  if (!rule || rule.type === 'followback' || !rule.reply || !p.tweetId) return;
  if (Math.random() >= rule.replyProb) return;
  if (rule.replyMode === 'ai') {
    if (!String(rule.replyPrompt || '').trim()) return;
    p.replyAI = true;
    p.replyRequestedAt = Date.now();
    queueReplyGeneration(t, rule);
  } else {
    const templates = (rule.replyTemplates || []).filter((x) => x.trim());
    if (templates.length) p.replyText = pick(templates).trim();
  }
}

function queueReplyGeneration(t, rule) {
  genChain = genChain.then(async () => {
    if (t.status !== 'queued' || !t.payload.replyAI) return;
    try {
      t.payload.replyText = await genReply({ prompt: rule.replyPrompt, tweetText: t.payload.text, maxChars: rule.replyMaxChars || 30 });
    } catch (e) {
      t.payload.replyAI = false;
      t.payload.replyError = String(e.message || e).slice(0, 200);
      log('warn', `AI 评论生成失败（@${t.payload.handle}，只点赞/关注）：${t.payload.replyError}`, t.account);
    }
    store.save();
  });
}

function scheduleEngage(rule, handle, tweets) {
  const d = store.data;
  const h = hist(handle);
  const pending = new Set(
    d.tasks.filter((x) => x.account === handle && x.type === 'engage' && ACTIVE.has(x.status)).map((x) => norm(x.payload.handle)),
  );
  const picked = [];
  const used = new Set();
  const { own, other } = crossAccountBlock(handle);
  // 试过但失败的（对方限制互动、帖子没了等）14 天内不再重试，免得对同一条帖子反复点赞
  const tried = new Set(d.tasks.filter((x) => x.account === handle && x.type === 'engage' && x.status === 'failed').map((x) => norm(x.payload.handle)));
  let skippedCross = 0;
  for (const tw of tweets) {
    const who = norm(tw.handle);
    if (!who || !/^\d+$/.test(String(tw.tweetId))) continue;
    if (own.has(who) || used.has(who) || pending.has(who) || tried.has(who)) continue;
    if (other.has(who)) {
      skippedCross++; // 别的号最近关注过/正要关注这个人
      continue;
    }
    if (rule.follow ? h.seen[who] : h.liked[tw.tweetId] !== undefined) continue;
    used.add(who);
    picked.push(tw);
    if (picked.length >= rule.followsPerRun) break;
  }
  let at = Date.now();
  picked.forEach((tw, i) => {
    if (i > 0) at += rand(rule.gapMinSec, Math.max(rule.gapMinSec, rule.gapMaxSec)) * 1000;
    const t = addTask(
      handle,
      'engage',
      {
        handle: String(tw.handle),
        tweetId: String(tw.tweetId),
        url: `https://x.com/${encodeURIComponent(tw.handle)}/status/${tw.tweetId}`,
        text: String(tw.text || '').slice(0, 500),
        doFollow: !!rule.follow,
        doLike: !!rule.like,
        replyText: null,
        replyAI: false, // decideReply 决定；AI 评论生成好之前这个任务不会被下发
      },
      at,
      { ruleId: rule.id },
    );
    decideReply(t, rule);
  });
  const st = ruleState(rule, handle);
  st.lastResultAt = Date.now();
  st.lastResult = `搜到 ${tweets.length} 条，新安排 ${picked.length} 人${skippedCross ? `（${skippedCross} 人其他号已处理，跳过）` : ''}`;
  log('info', `规则「${rule.name}」${st.lastResult}`, handle);
}
