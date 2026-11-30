#!/usr/bin/env node
// XAgent 命令行：给人和 Claude 用来操作管理端。
//   node cli.js status
//   node cli.js posts [--status queued] [--account h]
//   node cli.js post add --account h --text "..." [--at "2026-11-21 10:00"]
//   node cli.js post add --account h --file posts.txt        # 用单独一行 --- 分隔多条
//   node cli.js post add --account h --json batch.json --auto # [{text, topicId, style}]，--auto 自动随机排期
//   node cli.js topics | topic add --text "..." [--style ask] [--account h] | topic rm <id> | topic off/on <id>
//   node cli.js reschedule --account h    # 按账号当前间隔把自动排期的帖子重排
//   node cli.js post edit <id> [--text "..."] [--at "..."|--at none]
//   node cli.js post rm <id> | post retry <id>
//   node cli.js rules | rule run <id> | rule on <id> | rule off <id>
//   node cli.js tasks [-n 30] | logs [-n 30]
//   node cli.js stop [--account h]       # 紧急停止（不带 account = 全部）| task stop <id>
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
          `待发帖子 ${a.queuedPosts}${a.queuedPosts < a.autoPost.lowWater ? '（不足，需要补）' : ''}  排到 ${fmt(a.lastScheduledAt)}  ` +
          `间隔 ${a.autoPost.minGapMin}~${a.autoPost.maxGapMin}分  ${a.dayToday ? '今天第' + a.dayToday + '天' : '未设开始日期'}`,
      );
    }
    if (!s.accounts.length) console.log('（还没有账号接入）');
    for (const r of s.rules) {
      console.log(`规则 ${r.id} 「${r.name}」${r.type === 'followback' ? '[回关]' : '[' + r.query + ']'} ${r.enabled ? '启用' : '停用'} ${r.allAccounts ? '全部账号' : ''}`);
      for (const h of r.activeAccounts) {
        const st = r.state[h] || {};
        console.log(`    @${h}  下一轮 ${fmt(st.nextRunAt)}  ${st.lastResult || ''}`);
      }
    }
  } else if (cmd === 'posts') {
    const q = new URLSearchParams();
    if (opt.status) q.set('status', opt.status);
    if (opt.account) q.set('account', opt.account);
    for (const p of await api('GET', '/api/posts?' + q)) {
      const when = p.status === 'done' ? `发于 ${fmt(p.postedAt)} ${p.url || ''}` : p.scheduleAt ? `定时 ${fmt(p.scheduleAt)}` : '排队';
      const tp = p.topicId ? `\t[${p.topicId}${p.style ? ' ' + p.style : ''}]` : '';
      console.log(`${p.id}\t${p.status}\t@${p.account}\t${when}${tp}\t${opt.full ? '\n' + p.text + '\n' : one(p.text)}${p.error ? '\t错误:' + p.error : ''}`);
    }
  } else if (cmd === 'post' && sub === 'add') {
    let items;
    if (opt.json) items = JSON.parse(fs.readFileSync(opt.json, 'utf8'));
    else if (opt.file) items = fs.readFileSync(opt.file, 'utf8').split(/^\s*---\s*$/m).map((text) => ({ text }));
    else if (typeof opt.text === 'string') items = [{ text: opt.text, topicId: opt.topic, style: opt.style }];
    else throw new Error('需要 --text / --file / --json');
    items = items.map((x) => ({ ...x, text: String(x.text || '').trim() })).filter((x) => x.text);
    const out = await api('POST', '/api/posts', { account: opt.account, items, auto: !!opt.auto, scheduleAt: parseAt(opt.at) ?? null, source: opt.source || 'cli' });
    for (const p of out) console.log(`已加入 ${p.id}  ${p.scheduleAt ? fmt(p.scheduleAt) : '排队'}  ${one(p.text)}`);
  } else if (cmd === 'topics') {
    for (const t of await api('GET', '/api/topics'))
      console.log(`${t.id}\t${t.enabled ? '启用' : '停用'}\t${t.style || '-'}\t${t.accounts.length ? t.accounts.map((h) => '@' + h).join(',') : '全部账号'}\t已发${t.usedCount || 0}\t${t.text}${t.note ? '\t备注:' + t.note : ''}`);
  } else if (cmd === 'topic' && sub === 'add') {
    if (typeof opt.text !== 'string') throw new Error('需要 --text');
    const out = await api('POST', '/api/topics', { text: opt.text, style: typeof opt.style === 'string' ? opt.style : '', accounts: typeof opt.account === 'string' ? opt.account.split(',') : [], note: opt.note || '' });
    for (const t of out) console.log(`已添加话题 ${t.id}  ${t.text}`);
  } else if (cmd === 'topic' && sub === 'rm') {
    await api('DELETE', `/api/topics/${arg}`);
    console.log('已删除', arg);
  } else if (cmd === 'topic' && (sub === 'on' || sub === 'off')) {
    await api('PATCH', `/api/topics/${arg}`, { enabled: sub === 'on' });
    console.log('ok');
  } else if (cmd === 'reschedule') {
    const r = await api('POST', `/api/accounts/${encodeURIComponent(opt.account)}/reschedule`);
    console.log(`已重排 ${r.count} 条`);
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
  } else if (cmd === 'dump') {
    // 诊断：node cli.js dump --account h --url https://x.com/compose/post  → 等插件导出页面结构，存到 /tmp
    const t = await api('POST', '/api/debug/dump', { account: opt.account, url: opt.url || 'https://x.com/home' });
    process.stdout.write(`已下发 ${t.id}，等待插件执行`);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const r = await api('GET', `/api/debug/dump/${t.id}`);
      if (!['queued', 'running'].includes(r.status)) {
        console.log();
        if (!r.result?.dump) throw new Error(`诊断失败：${r.status} ${r.error}`);
        const f = `/tmp/xagent-dump-${opt.account}-${t.id}.txt`;
        fs.writeFileSync(f, `URL: ${r.result.url}\n\n${r.result.dump}`);
        console.log(`完成：${r.result.lines} 行 → ${f}`);
        break;
      }
      process.stdout.write('.');
      if (i === 59) console.log('\n超时（插件不在线？）');
    }
  } else if (cmd === 'stop') {
    const r = await api('POST', '/api/stop', { account: opt.account || null });
    console.log(`已停用 ${r.accounts} 个账号，取消 ${r.cancelled} 个任务`);
  } else if (cmd === 'task' && sub === 'stop') {
    const r = await api('POST', `/api/tasks/${arg}/cancel`);
    console.log(r.ok ? '已停止' : '任务不在排队/执行中');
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
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 16).join('\n'));
    process.exitCode = 1;
  }
} catch (e) {
  console.error('错误：' + e.message);
  process.exitCode = 1;
}
