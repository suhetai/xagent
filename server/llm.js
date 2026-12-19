// AI 评论生成：调用 OpenAI 兼容接口（当前是阿里云百炼 compatible-mode）。
// 配置存在 data/llm.json（不进 git）：{ baseURL, apiKey, model }
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.js';

const FILE = path.join(DATA_DIR, 'llm.json');
export const DEFAULT_MODEL = 'qwen3.8-max';

// 账号欠费/被拒时先停 30 分钟，不要每条评论都去撞一次、刷满日志
let blockedUntil = 0, blockedMsg = '';
function checkBlocked() {
  if (Date.now() < blockedUntil) throw new Error('AI 接口暂停中：' + blockedMsg);
}
function noteFailure(status, text) {
  if (/overdue|Access denied|Arrearage|insufficient|quota/i.test(text)) {
    blockedUntil = Date.now() + 30 * 60_000;
    blockedMsg = /overdue|Arrearage/i.test(text) ? '阿里云账号欠费（overdue-payment），请充值后恢复' : `HTTP ${status} 账号被拒绝`;
  }
}
export const aiStatus = () => ({ blocked: Date.now() < blockedUntil, until: blockedUntil, msg: blockedMsg });

export function llmConfig() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}

export function saveLlmConfig(patch) {
  const c = { ...llmConfig() };
  for (const k of ['baseURL', 'apiKey', 'model']) if (typeof patch[k] === 'string' && (k !== 'apiKey' || patch[k].trim())) c[k] = patch[k].trim();
  fs.writeFileSync(FILE, JSON.stringify(c, null, 2), { mode: 0o600 });
  return publicConfig();
}

// 给前端看的：不返回完整 key
export function publicConfig() {
  const c = llmConfig();
  return { baseURL: c.baseURL || '', model: c.model || DEFAULT_MODEL, hasKey: !!c.apiKey, keyTail: c.apiKey ? c.apiKey.slice(-4) : '' };
}

// 模型输出清洗：去引号/换行/@/话题/emoji；明显不像评论的直接判失败（宁可不评论，也不发奇怪的东西）
function clean(raw, prompt, maxChars) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^\s*(评论|回复)\s*[:：]\s*/, '')
    .replace(/[@＠][\w一-龥]+/g, '')
    .replace(/[#＃][^\s#＃]+/g, '')
    .replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}/gu, '')
    .trim()
    .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '')
    .trim();
  if (!s) throw new Error('AI 返回为空');
  if ([...s].length > maxChars * 2) throw new Error(`AI 返回太长（${[...s].length} 字）：${s.slice(0, 30)}`);
  // 防止把要求原文发出去：输出里出现要求里连续 8 个字以上的片段，视为泄漏
  const p = String(prompt || '').replace(/\s+/g, '');
  const flat = s.replace(/\s+/g, '');
  for (let i = 0; i + 8 <= flat.length; i++) if (p.includes(flat.slice(i, i + 8))) throw new Error('AI 输出疑似复述了要求，已丢弃');
  return s;
}

export async function genReply({ prompt, tweetText, maxChars = 30 }) {
  const c = llmConfig();
  if (!c.baseURL || !c.apiKey) throw new Error('未配置 AI 接口（控制台「设置」页）');
  checkBlocked();
  const r = await fetch(c.baseURL.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + c.apiKey, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({
      model: c.model || DEFAULT_MODEL,
      temperature: 1.0,
      max_tokens: 120,
      enable_thinking: false,
      messages: [
        {
          role: 'system',
          content:
            '你在 X（推特）上用中文给别人的帖子写一条评论。用户的要求：\n' +
            String(prompt || '').trim() +
            '\n\n只输出评论本身。不要引号、不要解释、不要 emoji、不要 @ 任何人、不要话题标签。',
        },
        { role: 'user', content: '帖子正文：\n' + String(tweetText || '（没有文字）').slice(0, 800) },
      ],
    }),
  });
  const text = await r.text();
  if (!r.ok) {
    noteFailure(r.status, text);
    throw new Error(`AI 接口 HTTP ${r.status}: ${text.slice(0, 200)}`);
  }
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('AI 接口返回不是 JSON');
  }
  return clean(j.choices?.[0]?.message?.content, prompt, maxChars);
}

// 文本像不像「给 AI 的要求」——用于阻止把要求当固定模板直接发出去
export function looksLikeInstruction(s) {
  return /不要|不超过|字以内|要求|结合|根据|随机|语气|风格|请(你|帮)|生成|回复.*(短|长)/.test(String(s || ''));
}

// 通用对话：给 HN 总结等长文生成用。返回原始文本
export async function chat(messages, { maxTokens = 600, temperature = 0.9, model } = {}) {
  const c = llmConfig();
  if (!c.baseURL || !c.apiKey) throw new Error('未配置 AI 接口（控制台「设置」页）');
  checkBlocked();
  const r = await fetch(c.baseURL.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + c.apiKey, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ model: model || c.model || DEFAULT_MODEL, temperature, max_tokens: maxTokens, enable_thinking: false, messages }),
  });
  const text = await r.text();
  if (!r.ok) {
    noteFailure(r.status, text);
    throw new Error(`AI 接口 HTTP ${r.status}: ${text.slice(0, 200)}`);
  }
  const j = JSON.parse(text);
  return String(j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}
