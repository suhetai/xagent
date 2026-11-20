#!/usr/bin/env node
// XAgent 命令行：给人和 Claude 用来操作管理端。
//   node cli.js status
//   node cli.js posts [--status queued] [--account h]
//   node cli.js post add --account h --text "..." [--at "2026-11-21 10:00"]
//   node cli.js post add --account h --file posts.txt        # 用单独一行 --- 分隔多条
//   node cli.js post edit <id> [--text "..."] [--at "..."|--at none]
//   node cli.js post rm <id> | post retry <id>
//   node cli.js rules | rule run <id> | rule on <id> | rule off <id>
//   node cli.js tasks [-n 30] | logs [-n 30]
// 连接：环境变量 XAGENT_URL（默认 http://127.0.0.1:7777），XAGENT_TOKEN（默认读 data/token）
import fs from 'node:fs';
import path from 'node:path';

const URL_BASE = (process.env.XAGENT_URL || `http://127.0.0.1:${process.env.XAGENT_PORT || 7777}`).replace(/\/$/, '');
const TOKEN =
  process.env.XAGENT_TOKEN ||
  (() => {
    const f = path.join(process.env.XAGENT_DATA || path.join(import.meta.dirname, 'data'), 'token');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '';
  })();

function parse(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) opt[a.slice(2)] = argv[i + 1]?.startsWith('-') || argv[i + 1] === undefined ? true : argv[++i];
    else if (a === '-n') opt.n = argv[++i];
    else pos.push(a);
  }
  return { pos, opt };
}

async function api(method, p, body) {
  const r = await fetch(URL_BASE + p, {
    method,
    headers: { 'content-type': 'application/json', 'x-token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  }).catch((e) => {
    throw new Error(`连不上 ${URL_BASE}（服务没启动？）: ${e.message}`);
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

const fmt = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-');
const one = (s, n = 70) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
function parseAt(v) {
  if (v === undefined) return undefined;
  if (v === 'none' || v === '') return null;
  const ts = Date.parse(String(v).replace(' ', 'T'));
  if (!Number.isFinite(ts)) throw new Error('--at 格式应为 "YYYY-MM-DD HH:mm"');
  return ts;
}

const { pos, opt } = parse(process.argv.slice(2));
const [cmd, sub, arg] = pos;

try {
  if (!TOKEN) throw new Error('没有 token：设置 XAGENT_TOKEN 或先启动一次服务生成 data/token');
  if (!cmd || cmd === 'status') {
    const s = await api('GET', '/api/state');
    console.log(`服务时间 ${fmt(s.now)}`);
    for (const a of s.accounts) {
      const st = !a.enabled ? '停用' : a.paused ? `暂停至 ${fmt(a.pausedUntil)}（${a.pauseReason}）` : a.online ? (a.inActiveHours ? '在线' : '非活跃时段') : `离线（${fmt(a.lastSeen)}）`;
      const c = a.today;
      const l = a.limits;
      console.log(
        `@${a.handle}  ${st}  今日 关注${c.follow}/${l.follow} 赞${c.like}/${l.like} 评${c.reply}/${l.reply} 帖${c.post}/${l.post}  ` +
          `待发帖子 ${a.queuedPosts}  定时发帖 ${a.postPlan.enabled ? `开 每${a.postPlan.minGapMin}~${a.postPlan.maxGapMin}分 下次${fmt(a.postPlan.nextAt)}` : '关'}`,
      );
    }
    if (!s.accounts.length) console.log('（还没有账号接入）');
    for (const r of s.rules) console.log(`规则 ${r.id} 「${r.name}」@${r.account} ${r.enabled ? '启用' : '停用'} 下一轮 ${fmt(r.nextRunAt)} ${r.lastResult}`);
  } else if (cmd === 'posts') {
    const q = new URLSearchParams();
    if (opt.status) q.set('status', opt.status);
    if (opt.account) q.set('account', opt.account);
    for (const p of await api('GET', '/api/posts?' + q)) {
      const when = p.status === 'done' ? `发于 ${fmt(p.postedAt)} ${p.url || ''}` : p.scheduleAt ? `定时 ${fmt(p.scheduleAt)}` : '排队';
      console.log(`${p.id}\t${p.status}\t@${p.account}\t${when}\t${one(p.text)}${p.error ? '\t错误:' + p.error : ''}`);
    }
  } else if (cmd === 'post' && sub === 'add') {
    let texts;
    if (opt.file) texts = fs.readFileSync(opt.file, 'utf8').split(/^\s*---\s*$/m);
    else if (typeof opt.text === 'string') texts = [opt.text];
    else throw new Error('需要 --text 或 --file');
    texts = texts.map((t) => t.trim()).filter(Boolean);
    const out = await api('POST', '/api/posts', { account: opt.account, texts, scheduleAt: parseAt(opt.at) ?? null, source: opt.source || 'cli' });
    for (const p of out) console.log(`已加入 ${p.id}  ${one(p.text)}`);
  } else if (cmd === 'post' && sub === 'edit') {
    const body = {};
    if (typeof opt.text === 'string') body.text = opt.text;
    if (opt.at !== undefined) body.scheduleAt = parseAt(opt.at);
    const p = await api('PATCH', `/api/posts/${arg}`, body);
    console.log(`已更新 ${p.id}  ${one(p.text)}`);
  } else if (cmd === 'post' && sub === 'rm') {
    await api('DELETE', `/api/posts/${arg}`);
    console.log('已删除', arg);
  } else if (cmd === 'post' && sub === 'retry') {
    await api('POST', `/api/posts/${arg}/retry`);
    console.log('已重新排队', arg);
  } else if (cmd === 'rules') {
    const s = await api('GET', '/api/state');
    for (const r of s.rules) console.log(JSON.stringify(r, null, 2));
  } else if (cmd === 'rule' && ['run', 'on', 'off'].includes(sub)) {
    if (sub === 'run') await api('POST', `/api/rules/${arg}/run`);
    else await api('PATCH', `/api/rules/${arg}`, { enabled: sub === 'on' });
    console.log('ok');
  } else if (cmd === 'tasks') {
    const s = await api('GET', '/api/state');
    for (const t of s.tasks.slice(0, +opt.n || 30)) {
      const p = t.payload || {};
      const d = t.type === 'search' ? p.query : t.type === 'post' ? one(p.text, 40) : `@${p.handle}`;
      console.log(`${fmt(t.doneAt || t.startedAt || t.notBefore)}\t${t.status}\t@${t.account}\t${t.type}\t${d}${t.error ? '\t' + t.error : ''}`);
    }
  } else if (cmd === 'logs') {
    const s = await api('GET', '/api/state');
    for (const l of s.logs.slice(0, +opt.n || 30)) console.log(`${fmt(l.ts)}\t${l.level}\t${l.account ? '@' + l.account : ''}\t${l.msg}`);
  } else {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 12).join('\n'));
    process.exitCode = 1;
  }
} catch (e) {
  console.error('错误：' + e.message);
  process.exitCode = 1;
}
