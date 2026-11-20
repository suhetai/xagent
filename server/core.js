// 调度核心：把「规则 / 发帖计划」拆成原子任务，按账号限频、限额后分发给插件 Agent。
import { store } from './store.js';

const MIN = 60_000;
export const ONLINE_MS = 90_000; // 插件每 30 秒轮询一次，90 秒没消息视为离线

export const rand = (a, b) => a + Math.random() * (b - a);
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
  };
}

export const RULE_DEFAULTS = {
  name: '互关',
  account: '',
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
  replyTemplates: [],
  gapMinSec: 60, // 同一轮里两个发帖人之间的间隔（秒）
  gapMaxSec: 180,
  nextRunAt: 0,
  lastRunAt: 0,
  lastResult: '',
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
  t.status = status;
  t.error = error;
  t.doneAt = Date.now();
  if (t.type === 'post') {
    const p = store.data.posts.find((x) => x.id === t.postId);
    if (p && p.status === 'sending') {
      // 没被执行就过期/取消的帖子放回队列；执行中超时的可能已经发出，标记失败让人工确认
      if (status === 'expired' || status === 'cancelled') p.status = 'queued';
      else {
        p.status = 'failed';
        p.error = error;
      }
    }
  }
}

export function cancelTask(id) {
  const t = store.data.tasks.find((x) => x.id === id);
  if (!t || t.status !== 'queued') return false;
  closeTask(t, 'cancelled', '手动取消');
  store.save();
  return true;
}

// ---------- 周期调度 ----------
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
    const acct = d.accounts[rule.account];
    if (!acct || !canRun(acct)) continue;
    if (rule.nextRunAt > now) continue;
    if (d.tasks.some((t) => t.ruleId === rule.id && ACTIVE.has(t.status))) continue;
    const c = todayCounts(acct.handle);
    const followFull = !rule.follow || c.follow >= acct.limits.follow;
    const likeFull = !rule.like || c.like >= acct.limits.like;
    const replyFull = !rule.reply || c.reply >= acct.limits.reply;
    if (followFull && likeFull && replyFull) {
      rule.nextRunAt = now + 30 * MIN;
      rule.lastResult = '今日上限已满，跳过';
      continue;
    }
    addTask(acct.handle, 'search', { query: rule.query, mode: rule.searchMode, limit: Math.max(20, rule.followsPerRun * 5) }, now, { ruleId: rule.id });
    rule.lastRunAt = now;
    rule.nextRunAt = now + rand(rule.everyMinMin, Math.max(rule.everyMinMin, rule.everyMaxMin)) * MIN;
    log('info', `规则「${rule.name}」开始一轮：搜索 ${rule.query}`, acct.handle);
  }

  // 发帖队列 → 发帖任务
  for (const acct of Object.values(d.accounts)) {
    if (!canRun(acct)) continue;
    if (d.tasks.some((t) => t.account === acct.handle && t.type === 'post' && ACTIVE.has(t.status))) continue;
    if (todayCounts(acct.handle).post >= acct.limits.post) continue;
    const queued = d.posts.filter((p) => p.account === acct.handle && p.status === 'queued');
    let p = queued.filter((x) => x.scheduleAt && x.scheduleAt <= now).sort((a, b) => a.scheduleAt - b.scheduleAt)[0];
    const plan = acct.postPlan;
    if (!p && plan.enabled) {
      if (!plan.nextAt) plan.nextAt = now + rand(1, 5) * MIN;
      else if (plan.nextAt <= now) {
        p = queued.filter((x) => !x.scheduleAt).sort((a, b) => a.createdAt - b.createdAt)[0];
        if (p) plan.nextAt = now + rand(plan.minGapMin, Math.max(plan.minGapMin, plan.maxGapMin)) * MIN;
      }
    }
    if (p) {
      p.status = 'sending';
      addTask(acct.handle, 'post', { text: p.text, postId: p.id }, now, { postId: p.id });
    }
  }

  prune();
  store.save();
}

function prune() {
  const d = store.data;
  const cutoff = Date.now() - 14 * 24 * 60 * MIN;
  d.tasks = d.tasks.filter((t) => ACTIVE.has(t.status) || (t.doneAt || t.createdAt) > cutoff);
  if (d.tasks.length > 5000) {
    const closed = d.tasks.filter((t) => !ACTIVE.has(t.status));
    const drop = new Set(closed.slice(0, d.tasks.length - 5000).map((t) => t.id));
    d.tasks = d.tasks.filter((t) => !drop.has(t.id));
  }
}

// ---------- 插件接口 ----------
export function agentPoll(body) {
  const d = store.data;
  const now = Date.now();
  const agentId = String(body.agentId || 'unknown').slice(0, 64);
  const handle = norm(body.handle);
  d.agents[agentId] = {
    agentId,
    handle: handle || null,
    problem: body.problem || '',
    version: body.version || '',
    lastSeen: now,
  };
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
  if (!acct || !acct.enabled || isPaused(acct) || !inActiveHours(acct)) return null;
  if (d.tasks.some((t) => t.account === handle && t.status === 'running')) return null;
  const cands = d.tasks
    .filter((t) => t.account === handle && t.status === 'queued' && t.notBefore <= now)
    .sort((a, b) => a.notBefore - b.notBefore);
  for (const t of cands) {
    if (t.type === 'engage') {
      // 分发前再核对一次上限，防止排队期间已经用满
      const c = todayCounts(handle);
      const p = t.payload;
      if (c.follow >= acct.limits.follow || hist(handle).seen[norm(p.handle)]) p.doFollow = false;
      if (c.like >= acct.limits.like || hist(handle).liked[p.tweetId] !== undefined) p.doLike = false;
      if (c.reply >= acct.limits.reply || hist(handle).replied[p.tweetId]) p.replyText = null;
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
  if (!t || t.status !== 'running') return { ok: false, error: 'task not running' };
  const handle = t.account;
  const acct = d.accounts[handle];
  const data = body.data || {};
  t.result = data;
  closeTask(t, body.ok ? 'done' : 'failed', String(body.error || '').slice(0, 500));

  if (t.type === 'search') {
    const rule = d.rules.find((r) => r.id === t.ruleId);
    if (body.ok && rule) scheduleEngage(rule, handle, Array.isArray(data.tweets) ? data.tweets : []);
    else if (rule) rule.lastResult = '搜索失败：' + t.error;
    t.result = { count: (data.tweets || []).length }; // 不存整份搜索结果
  }

  if (t.type === 'engage') {
    const h = hist(handle);
    const p = t.payload;
    const who = norm(p.handle);
    if (data.followed) h.followed[who] = now;
    if (data.followed || data.alreadyFollowing) h.seen[who] = now;
    if (data.liked) h.liked[p.tweetId] = now;
    if (data.alreadyLiked) h.liked[p.tweetId] ||= 0; // 记为处理过，但不计入今日次数
    if (data.replied) h.replied[p.tweetId] = now;
    const did = [data.followed && '关注', data.alreadyFollowing && '(已关注)', data.liked && '点赞', data.replied && '评论'].filter(Boolean).join('+');
    log(body.ok ? 'info' : 'warn', `@${p.handle}：${did || '无动作'}${t.error ? '，错误：' + t.error : ''}`, handle);
  }

  if (t.type === 'post') {
    const p = d.posts.find((x) => x.id === t.postId);
    if (p) {
      if (body.ok) {
        p.status = 'done';
        p.postedAt = now;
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

function scheduleEngage(rule, handle, tweets) {
  const d = store.data;
  const h = hist(handle);
  const pending = new Set(
    d.tasks.filter((x) => x.account === handle && x.type === 'engage' && ACTIVE.has(x.status)).map((x) => norm(x.payload.handle)),
  );
  const picked = [];
  const used = new Set();
  for (const tw of tweets) {
    const who = norm(tw.handle);
    if (!who || !/^\d+$/.test(String(tw.tweetId))) continue;
    if (who === handle || used.has(who) || pending.has(who)) continue;
    if (rule.follow ? h.seen[who] : h.liked[tw.tweetId] !== undefined) continue;
    used.add(who);
    picked.push(tw);
    if (picked.length >= rule.followsPerRun) break;
  }
  let at = Date.now();
  const templates = (rule.replyTemplates || []).filter((s) => s.trim());
  picked.forEach((tw, i) => {
    if (i > 0) at += rand(rule.gapMinSec, Math.max(rule.gapMinSec, rule.gapMaxSec)) * 1000;
    const doReply = rule.reply && templates.length && Math.random() < rule.replyProb;
    addTask(
      handle,
      'engage',
      {
        handle: String(tw.handle),
        tweetId: String(tw.tweetId),
        url: `https://x.com/${encodeURIComponent(tw.handle)}/status/${tw.tweetId}`,
        text: String(tw.text || '').slice(0, 200),
        doFollow: !!rule.follow,
        doLike: !!rule.like,
        replyText: doReply ? pick(templates).trim() : null,
      },
      at,
      { ruleId: rule.id },
    );
  });
  rule.lastResult = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 搜到 ${tweets.length} 条，新安排 ${picked.length} 人`;
  log('info', `规则「${rule.name}」${rule.lastResult}`, handle);
}
