// HN 科技总结规则：定期从 Hacker News 挑热门 AI/科技新闻，抓原文，用 AI 按账号人设写成总结帖，放进发帖队列。
// 同一条新闻全局只用一次（d.hnUsed）。生成在服务端完成，不需要插件参与；发帖仍走正常的队列和插件。
import { store } from './store.js';
import * as core from './core.js';
import { chat } from './llm.js';

const MIN = 60_000;
const HN = 'https://hacker-news.firebaseio.com/v0';

export const HN_DEFAULTS = {
  hnMinScore: 100, // 最低 HN 分数
  hnExclude: 'FBI|probe|lawsuit|sue|sued|court|senator|congress|Trump|Biden|Lutnick|election|police|surveillance|war|military|sanction|arrest|fraud|scam|death|killed|abuse|wife|husband|affair', // 标题出现就跳过：政治、官司、指控个人等
  hnMaxAgeHours: 72, // 只看多新的帖子
  hnKeywords: 'AI|LLM|GPT|Claude|Gemini|Qwen|DeepSeek|Kimi|OpenAI|Anthropic|DeepMind|Llama|Mistral|model|models|agent|agents|robot|GPU|Nvidia|chip|neural|inference',
  hnPrompt:
    '用大白话把这条科技新闻讲给普通人听，先说发生了什么，再说一两句你自己的看法。\n' +
    '自然地分成一到两段，不要一句一行。不要 emoji，不要话题标签，不要 @ 人。\n' +
    '必须故意带 1~2 处手打的小错（这是硬性要求）：比如中文句子里混一个英文逗号或句号、「的地得」用错一个、「在/再」写反、结尾不加句号。别超过 2 处。不要用书名号和引号。\n' +
    '只用文章里有的事实和数字，不要编。文章里是推测或没被验证的，要说清楚。\n' +
    '中文控制在 110 个字左右，最多不超过 125 个字。\n' +
    '如果这条新闻主要是政治、官司、调查、对具体个人的指控或私生活，只输出 SKIP 四个字母。',
};

// ---------- HN 数据（缓存 20 分钟） ----------
let cache = { at: 0, items: [] };
async function hnItems() {
  if (Date.now() - cache.at < 20 * MIN && cache.items.length) return cache.items;
  const ids = new Set();
  for (const f of ['topstories', 'beststories']) {
    const r = await fetch(`${HN}/${f}.json`, { signal: AbortSignal.timeout(15000) });
    for (const id of (await r.json()).slice(0, 150)) ids.add(id);
  }
  const items = [];
  const list = [...ids];
  for (let i = 0; i < list.length; i += 25) {
    const part = await Promise.all(
      list.slice(i, i + 25).map((id) =>
        fetch(`${HN}/item/${id}.json`, { signal: AbortSignal.timeout(15000) })
          .then((r) => r.json())
          .catch(() => null),
      ),
    );
    for (const it of part) if (it && it.title && it.type === 'story') items.push(it);
  }
  cache = { at: Date.now(), items };
  return items;
}

// 抓原文，粗略转纯文本
async function articleText(url) {
  const r = await fetch(url, {
    signal: AbortSignal.timeout(20000),
    redirect: 'follow',
    headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36', accept: 'text/html,*/*' },
  });
  if (!r.ok) throw new Error(`原文 HTTP ${r.status}`);
  const type = r.headers.get('content-type') || '';
  if (!/html|text|json/.test(type)) throw new Error(`原文不是网页（${type.split(';')[0]}）`);
  const html = (await r.text()).slice(0, 800_000);
  const text = html
    .replace(/<(script|style|noscript|svg|nav|footer|header|form)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  if (text.length < 400) throw new Error('原文太短或需要登录/脚本渲染');
  return text.slice(0, 7000);
}

// 挑一条：关键词 + 分数 + 新鲜度，排除已用过/抓不了的，在前 5 条里随机一条（不同号不会总挑同一条）
async function pickStory(rule) {
  const d = store.data;
  d.hnUsed ||= {};
  let re;
  try {
    re = new RegExp(`\\b(${rule.hnKeywords || HN_DEFAULTS.hnKeywords})\\b`, 'i');
  } catch {
    re = new RegExp(`\\b(${HN_DEFAULTS.hnKeywords})\\b`, 'i');
  }
  let ex = null;
  try {
    const src = rule.hnExclude ?? HN_DEFAULTS.hnExclude;
    if (src) ex = new RegExp(`\\b(${src})\\b`, 'i');
  } catch {}
  const now = Date.now() / 1000;
  const cands = (await hnItems())
    .filter((it) => it.url && !d.hnUsed[it.id] && re.test(it.title) && !(ex && ex.test(it.title)))
    .filter((it) => it.score >= (rule.hnMinScore ?? 100) && now - it.time < (rule.hnMaxAgeHours ?? 72) * 3600)
    .sort((a, b) => b.score - a.score);
  return cands.slice(0, 5).sort(() => Math.random() - 0.5);
}

function clean(s) {
  return String(s || '')
    .replace(/^["'“”「」]+|["'“”「」]+$/g, '')
    .replace(/[#＃][^\s#＃]+/g, '')
    .replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}/gu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 手打感：随机加 1~2 处小错（模型自己不太会犯），每种最多一次
export function humanize(s) {
  const ops = [
    (t) => { const idx = [...t.matchAll(/，/g)].map((m) => m.index); if (!idx.length) return null; const i = idx[Math.floor(Math.random() * idx.length)]; return t.slice(0, i) + ',' + t.slice(i + 1); },
    (t) => (/[。！]$/.test(t) ? t.slice(0, -1) : null),
    (t) => (t.includes('再') ? t.replace('再', '在') : null),
    (t) => { const m = t.match(/。(?=[^\n])/); return m ? t.slice(0, m.index) + '. ' + t.slice(m.index + 1) : null; },
  ].sort(() => Math.random() - 0.5);
  let n = 1 + (Math.random() < 0.5 ? 1 : 0);
  let out = s;
  for (const op of ops) {
    if (!n) break;
    const r = op(out);
    if (r && r !== out) { out = r; n--; }
  }
  return out;
}


// ---------- 防机械化：避开这个号最近的开头/句式，长度随机 ----------
function recentTexts(acct, n = 12) {
  return store.data.posts
    .filter((p) => p.account === acct.handle && ['done', 'queued', 'sending'].includes(p.status))
    .sort((a, b) => (b.postedAt || b.scheduleAt || 0) - (a.postedAt || a.scheduleAt || 0))
    .slice(0, n)
    .map((p) => (p.sentText || p.text).replace(/https?:\/\/\S+/g, '').trim());
}
const opening = (t) => t.replace(/\s+/g, '').slice(0, 4);
// 返回加在 system 里的提示：最近帖子的开头不许再用 + 这次的长度档位
export function varietyHints(acct) {
  const recent = recentTexts(acct);
  const opens = [...new Set(recent.map((t) => t.replace(/\s+/g, ' ').slice(0, 8)))].slice(0, 10);
  const lens = [
    ['很短', '一两句话，30 个字以内'],
    ['短', '50 个字左右'],
    ['中等', '80 个字左右'],
    ['稍长', '110 个字左右'],
  ];
  const [name, desc] = lens[Math.floor(Math.random() * lens.length)];
  return (
    `\n这次的长度：${name}（${desc}），但不能超过字数上限。` +
    '\n像真人随手发的，不要固定的口头禅、称呼或套路开头（比如每次都用「兄弟们」「哈哈」「说实话」开头）。' +
    (opens.length ? `\n这个号最近的帖子是这样开头的，这次的开头和句式要明显不一样：\n${opens.map((o) => '- ' + o).join('\n')}` : '')
  );
}
// 开头和最近帖子撞了（前 4 个字相同）就算太像
export function tooSimilar(acct, text) {
  const o = opening(text);
  return recentTexts(acct, 15).some((t) => opening(t) === o);
}

async function write(rule, acct, story, text) {
  const persona = (acct.persona || '').trim();
  const sys =
    '你在 X（推特）上用中文发帖，把一条 Hacker News 上的科技新闻讲给普通人听。\n' +
    (persona ? `你的人设和说话口吻：${persona}\n` : '') +
    varietyHints(acct) + '\n' +
    `写作要求：\n${rule.hnPrompt || HN_DEFAULTS.hnPrompt}\n\n只输出帖子正文，不要标题、不要解释、不要链接。`;
  const user = `新闻标题：${story.title}\n来源：${new URL(story.url).hostname}\nHN 热度：${story.score} 分，${story.descendants || 0} 条评论\n\n原文（节选）：\n${text}`;
  const limit = acct.maxChars || 280;
  let out = clean(await chat([{ role: 'system', content: sys }, { role: 'user', content: user }]));
  for (let i = 0; i < 2 && core.xLength(out) > limit; i++) {
    out = clean(
      await chat([
        { role: 'system', content: sys },
        { role: 'user', content: user },
        { role: 'assistant', content: out },
        { role: 'user', content: `太长了（按 X 计算 ${core.xLength(out)}，上限 ${limit}，中文算 2）。保持口吻和小错误，压缩到 100 个汉字以内重写。只输出正文。` },
      ]),
    );
  }
  if (out && !/^\s*SKIP\s*$/i.test(out) && tooSimilar(acct, out)) {
    out = clean(await chat([{ role: 'system', content: sys }, { role: 'user', content: user }, { role: 'assistant', content: out }, { role: 'user', content: '开头和你最近发的帖子太像了，换一种完全不同的开头和句式重写。只输出正文。' }]));
  }
  if (/^\s*SKIP\s*$/i.test(out)) throw Object.assign(new Error('AI 判断是政治/争议类新闻，跳过'), { skip: true });
  if (!out) throw new Error('AI 返回为空');
  out = humanize(out);
  if (core.xLength(out) > limit) throw new Error(`AI 写出来还是超长（${core.xLength(out)}/${limit}）`);
  return out;
}

// ---------- 一轮：给一个账号生成一条 ----------
const running = new Set();
export async function runFor(rule, acct) {
  const key = rule.id + ':' + acct.handle;
  if (running.has(key)) return;
  running.add(key);
  const st = core.ruleState(rule, acct.handle);
  try {
    const stories = await pickStory(rule);
    if (!stories.length) {
      st.lastResult = '没有符合条件的新新闻';
      st.lastResultAt = Date.now();
      return;
    }
    let lastErr = '';
    for (const story of stories) {
      store.data.hnUsed[story.id] = { account: acct.handle, at: Date.now(), title: story.title, failed: true };
      let text;
      try {
        text = await articleText(story.url);
      } catch (e) {
        lastErr = `抓不到原文（${e.message}）`;
        continue; // 换下一条
      }
      let body;
      try {
        body = await write(rule, acct, story, text);
      } catch (e) {
        if (e.skip) {
          lastErr = e.message;
          continue;
        }
        throw e;
      }
      const p = {
        id: store.id('p'),
        account: acct.handle,
        text: body,
        topicId: null,
        topicText: `HN ${story.score}分：${story.title}`,
        style: 'hn',
        hn: { id: story.id, title: story.title, url: story.url, score: story.score },
        scheduleAt: null,
        autoSchedule: true,
        status: 'queued',
        createdAt: Date.now(),
        source: 'hn',
        postedAt: 0,
        url: null,
        error: '',
      };
      store.data.posts.push(p);
      p.scheduleAt = core.nextSlot(acct, p.id);
      store.data.hnUsed[story.id].failed = false;
      st.lastResult = `已生成：${story.title.slice(0, 50)}（排到 ${new Date(p.scheduleAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}）`;
      st.lastResultAt = Date.now();
      core.log('info', `HN 总结：${story.title}（${story.score} 分）→ 已加入发帖队列`, acct.handle);
      store.save();
      return;
    }
    st.lastResult = '候选新闻都抓不到原文：' + lastErr;
    st.lastResultAt = Date.now();
  } catch (e) {
    st.lastResult = 'HN 总结失败：' + String(e.message || e).slice(0, 150);
    st.lastResultAt = Date.now();
    core.log('warn', st.lastResult, acct.handle);
  } finally {
    running.delete(key);
    store.save();
  }
}

// 每 15 秒由 index.js 调用：到点的账号各生成一条（不要求插件在线，生成好的帖子等插件上线再发）
export function tick() {
  const d = store.data;
  const now = Date.now();
  for (const rule of d.rules) {
    if (rule.type !== 'hn' || !rule.enabled) continue;
    for (const h of core.ruleAccounts(rule)) {
      const acct = d.accounts[h];
      if (!acct || !acct.enabled) continue;
      const st = core.ruleState(rule, h);
      if (st.nextRunAt > now) continue;
      // 队列里还有没发出去的 HN 帖子就先不生成，避免堆积
      if (d.posts.some((p) => p.account === h && p.source === 'hn' && ['queued', 'sending'].includes(p.status))) {
        st.nextRunAt = now + 20 * MIN;
        continue;
      }
      st.lastRunAt = now;
      st.nextRunAt = now + core.rand(rule.everyMinMin, Math.max(rule.everyMinMin, rule.everyMaxMin)) * MIN;
      runFor(rule, acct);
    }
  }
}
