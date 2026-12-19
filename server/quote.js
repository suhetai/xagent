// 引用热帖规则：插件在 X 上搜「近两天高赞的 AI 帖子」→ 服务端取原帖全文和热度 → AI 按账号人设写看法
// → 帖子末尾放原帖链接（X 会显示成引用卡片）→ 进发帖队列自动排期。
// 同一条热帖全局只引用一次（d.quoteUsed），不引用自己的账号，政治/指控类跳过。
import { store } from './store.js';
import * as core from './core.js';
import { chat } from './llm.js';
import { humanize, varietyHints, tooSimilar } from './hn.js';

export const QUOTE_DEFAULTS = {
  quoteKeywords: '(AI OR LLM OR Claude OR OpenAI OR ChatGPT OR Gemini OR Qwen OR DeepSeek OR Anthropic OR 大模型 OR 人工智能)',
  quoteMinLikes: 2000,
  quoteDays: 2,
  quoteLang: '', // '' 不限；zh / en
  quoteExclude: 'Trump|Biden|election|war|military|police|lawsuit|court|FBI|arrest|scam|fraud|politic|总统|选举|战争|政府|起诉|诈骗',
  quotePrompt:
    '你要引用一条 X 上的热门帖子，写一段自己的看法发出去（原帖会以引用卡片显示在下面，所以不用复述全部内容）。\n' +
    '可以先点一下原帖在说什么，也可以直接说你的看法或感受（别用「原帖」两个字开头）；结构别每次一样：认同、补充、质疑或者联想到的事都行，要有自己的态度，别空泛夸。\n' +
    '自然地写成一到两段，口语化，不要 emoji，不要话题标签，不要 @ 人，不要链接。\n' +
    '只依据原帖内容，不要编造原帖没有的事实或数字。\n' +
    '中文控制在 80 个字左右，最多不超过 100 个字。\n' +
    '如果原帖主要是政治、官司、对具体个人的指控或人身批评、或者是广告推销，只输出 SKIP 四个字母。',
};

export function quoteQuery(rule) {
  const since = new Date(Date.now() - (rule.quoteDays ?? 2) * 86400e3).toISOString().slice(0, 10);
  const lang = rule.quoteLang ? ` lang:${rule.quoteLang}` : '';
  return `${rule.quoteKeywords || QUOTE_DEFAULTS.quoteKeywords} min_faves:${rule.quoteMinLikes ?? 2000} since:${since}${lang} -filter:replies -filter:nativeretweets`;
}

// 从公开接口取原帖全文和热度（插件搜到的文字可能被截断，也没有点赞数）
async function fetchTweet(handle, id) {
  const r = await fetch(`https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${id}`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`取原帖失败 HTTP ${r.status}`);
  const t = (await r.json()).tweet;
  if (!t) throw new Error('取原帖失败');
  return { text: t.text || '', likes: t.likes || 0, views: t.views || 0, author: t.author?.screen_name || handle, name: t.author?.name || '', created: t.created_timestamp ? t.created_timestamp * 1000 : 0, lang: t.lang || '' };
}

function clean(s) {
  return String(s || '')
    .replace(/^["'“”「」]+|["'“”「」]+$/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[#＃][^\s#＃]+/g, '')
    .replace(/[@＠][A-Za-z0-9_]+/g, '')
    .replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}/gu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function write(rule, acct, tw, url) {
  const persona = (acct.persona || '').trim();
  const sys =
    '你在 X（推特）上用中文发帖。\n' +
    (persona ? `你的人设和说话口吻：${persona}\n` : '') +
    varietyHints(acct) + '\n' +
    `写作要求：\n${rule.quotePrompt || QUOTE_DEFAULTS.quotePrompt}\n\n只输出帖子正文。`;
  const user = `要引用的原帖（作者 ${tw.name} @${tw.author}，${tw.likes} 赞，${tw.views} 浏览）：\n\n${tw.text.slice(0, 2000)}`;
  const limit = acct.maxChars || 280;
  const room = limit - 25; // 末尾链接算 23 + 两个换行
  let out = clean(await chat([{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 400 }));
  if (/^\s*SKIP\s*$/i.test(out)) return null;
  if (tooSimilar(acct, out)) {
    out = clean(await chat([{ role: 'system', content: sys }, { role: 'user', content: user }, { role: 'assistant', content: out }, { role: 'user', content: '开头和你最近发的帖子太像了，换一种完全不同的开头和句式重写。只输出正文。' }], { maxTokens: 400 }));
  }
  for (let i = 0; i < 2 && core.xLength(out) > room; i++) {
    out = clean(
      await chat([
        { role: 'system', content: sys },
        { role: 'user', content: user },
        { role: 'assistant', content: out },
        { role: 'user', content: `太长了，压缩到 70 个汉字以内重写，保持口吻。只输出正文。` },
      ]),
    );
  }
  if (!out) throw new Error('AI 返回为空');
  if (core.xLength(out) > room) throw new Error(`AI 写出来还是超长（${core.xLength(out)}/${room}）`);
  return humanize(out) + '\n\n' + url;
}

async function onSearch(rule, handle, tweets) {
  const d = store.data;
  d.quoteUsed ||= {};
  const acct = d.accounts[handle];
  const st = core.ruleState(rule, handle);
  let ex = null;
  try {
    const src = rule.quoteExclude ?? QUOTE_DEFAULTS.quoteExclude;
    if (src) ex = new RegExp(src, 'i');
  } catch {}
  const words = (rule.quoteKeywords || QUOTE_DEFAULTS.quoteKeywords).replace(/[()]/g, ' ').split(/\s+OR\s+|\s+/).map((w) => w.trim()).filter((w) => w && w !== 'OR' && !/^[-:]/.test(w) && !/:/.test(w));
  const kw = words.length ? new RegExp(words.map((w) => (/^[A-Za-z]+$/.test(w) ? `\\b${w}\\b` : w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('|'), 'i') : null;
  // 搜索结果已按热门排序；去掉用过的、自己的号、命中排除词的
  const cands = tweets.filter((t) => !d.quoteUsed[t.tweetId] && !d.accounts[core.norm(t.handle)] && !(ex && ex.test(t.text || ''))).slice(0, 6);
  let reason = cands.length ? '' : `搜到 ${tweets.length} 条，没有可引用的（都用过或被排除）`;
  for (const c of cands) {
    d.quoteUsed[c.tweetId] = { account: handle, at: Date.now(), failed: true };
    try {
      const tw = await fetchTweet(c.handle, c.tweetId);
      if (tw.likes < (rule.quoteMinLikes ?? 2000) * 0.8) { reason = `@${c.handle} 热度不够（${tw.likes} 赞）`; continue; }
      if (ex && ex.test(tw.text)) { reason = '命中排除词'; continue; }
      // X 搜索结果不一定真的提到关键词：原帖正文里必须出现至少一个关键词
      if (kw && !kw.test(tw.text)) { reason = `@${tw.author} 的帖子和关键词无关`; continue; }
      const url = `https://x.com/${tw.author}/status/${c.tweetId}`;
      const text = await write(rule, acct, tw, url);
      if (!text) { reason = `@${tw.author} 的帖子被 AI 判断为政治/广告类，跳过`; continue; }
      const p = {
        id: store.id('p'),
        account: handle,
        text,
        topicId: null,
        topicText: `引用 @${tw.author}（${tw.likes} 赞）：${tw.text.replace(/\s+/g, ' ').slice(0, 60)}`,
        style: 'quote',
        quote: { url, author: tw.author, likes: tw.likes, views: tw.views },
        scheduleAt: null,
        autoSchedule: true,
        status: 'queued',
        createdAt: Date.now(),
        source: 'quote',
        postedAt: 0,
        url: null,
        error: '',
      };
      d.posts.push(p);
      p.scheduleAt = core.nextSlot(acct, p.id);
      d.quoteUsed[c.tweetId].failed = false;
      st.lastResult = `已写引用 @${tw.author}（${tw.likes} 赞），排到 ${new Date(p.scheduleAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
      st.lastResultAt = Date.now();
      core.log('info', `引用热帖 @${tw.author}（${tw.likes} 赞）→ 已加入发帖队列`, handle);
      store.save();
      return;
    } catch (e) {
      reason = String(e.message || e).slice(0, 120);
    }
  }
  st.lastResult = '这轮没写成：' + reason;
  st.lastResultAt = Date.now();
  store.save();
}

core.hooks.quoteQuery = quoteQuery;
core.hooks.quoteResult = (rule, handle, tweets) => {
  onSearch(rule, handle, tweets).catch((e) => core.log('warn', '引用热帖失败：' + e.message, handle));
};
