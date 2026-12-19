// 帖子配图：用 DomoAI Image 2.5（1K，3 积分/张）按帖子里的 image.prompt 生成写实「手机随手拍」照片，
// 下载到 data/media/，发帖时插件从服务端取图上传。用户 2026-12-19 选定此模型和分辨率。
// 生成走 domoai CLI（与 domoai-d MCP 同一份登录：~/.domoai-test），先 dry-run 核对价格再 --confirm。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { store, DATA_DIR } from './store.js';
import * as core from './core.js';

const run = promisify(execFile);
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
const CLI = process.env.DOMOAI_CLI || '/ethan/devops/domoai-d-mcp/install/node_modules/@domoai/cli/dist/cli/bin.js';
const ENV = {
  ...process.env,
  XDG_CONFIG_HOME: process.env.DOMOAI_XDG_CONFIG || path.join(process.env.HOME, '.domoai-test/config'),
  XDG_CACHE_HOME: process.env.DOMOAI_XDG_CACHE || path.join(process.env.HOME, '.domoai-test/cache'),
};
const MODEL = 10045; // DomoAI Image 2.5
const RES = '1K';
const MAX_PRICE = 3; // 价格变了就不生成，避免悄悄多花积分

export const IMAGE_DEFAULTS = { dailyMax: 15 }; // 全部账号合计每天最多生成张数

const STYLE =
  '，用手机随手拍的真实生活照片，普通人的视角，自然光，构图不刻意，轻微噪点，不要文字、不要水印、不要人脸特写';

async function cli(args, timeout = 120_000) {
  const { stdout } = await run(process.execPath, [CLI, ...args], { env: ENV, timeout, maxBuffer: 8 * 1024 * 1024 });
  const j = JSON.parse(stdout);
  if (!j.ok) throw new Error(j.error?.interpretation?.summary || j.error?.message || 'DomoAI 调用失败');
  return j.data;
}

function todayCount() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return store.data.posts.filter((p) => p.image?.generatedAt >= d.getTime()).length;
}

async function generate(p) {
  const img = p.image;
  const limit = store.data.config.imageDailyMax ?? IMAGE_DEFAULTS.dailyMax;
  if (todayCount() >= limit) throw Object.assign(new Error(`今天配图已达上限 ${limit} 张`), { retryLater: true });
  const args = [
    'image-editing',
    '--model-version', String(MODEL),
    '--resolution', RES,
    '--orientation', img.orientation || 'PORTRAIT_3X4',
    '--disable-watermark', 'true',
    '--prompt', img.prompt + STYLE,
  ];
  // 已经下过单（上次轮询中断）：只继续查结果，不重复扣积分
  let plan = { price: { credits: img.credits ?? MAX_PRICE } };
  if (!img.postId) {
  plan = await cli([...args, '--dry-run']);
  if (!plan.ready) throw new Error('DomoAI 计划不可用：' + JSON.stringify(plan.validation?.issues || plan.missing_fields).slice(0, 150));
  if ((plan.price?.credits ?? 99) > MAX_PRICE) throw new Error(`价格变成了 ${plan.price?.credits} 积分，超过 ${MAX_PRICE}，未生成`);
  const created = await cli([...args, '--confirm', '--plan-digest', plan.plan_digest]);
  img.postId = created.post_id;
  img.credits = plan.price.credits;
  }
  img.status = 'generating';
  store.save();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, i ? 15000 : 25000));
    const s = await cli(['status', '--post-id', img.postId], 60_000);
    if (s.outcome === 'succeeded') {
      const url = s.generated_assets?.[0]?.url;
      if (!url) throw new Error('DomoAI 没返回图片');
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('下载图片失败 HTTP ' + r.status);
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      const file = `${p.id}.png`;
      fs.writeFileSync(path.join(MEDIA_DIR, file), Buffer.from(await r.arrayBuffer()));
      img.file = file;
      img.status = 'ready';
      img.generatedAt = Date.now();
      img.credits = plan.price.credits;
      return;
    }
    if (/fail|cancel|reject|error/i.test(s.outcome || '') || /FAIL|CANCEL/.test(s.status || '')) throw new Error(`DomoAI 生成失败（${s.outcome}${s.refunded ? '，已退积分' : ''}）`);
  }
  throw new Error('DomoAI 生成超时');
}

// 串行队列：一次只生成一张
let busy = false;
export function tick() {
  if (busy) return;
  const now = Date.now();
  const p = store.data.posts
    .filter((x) => x.status === 'queued' && x.image && ['pending', 'retry'].includes(x.image.status) && (x.image.retryAt || 0) <= now)
    .sort((a, b) => (a.scheduleAt || a.createdAt) - (b.scheduleAt || b.createdAt))[0];
  if (!p) return;
  busy = true;
  generate(p)
    .then(() => core.log('info', `配图已生成（${p.image.credits} 积分）：${p.image.prompt.slice(0, 30)}`, p.account))
    .catch((e) => {
      p.image.error = String(e.message || e).slice(0, 200);
      if (e.retryLater) {
        p.image.status = 'retry';
        p.image.retryAt = now + 60 * 60_000;
      } else {
        p.image.status = 'failed';
        core.log('warn', `配图失败：${p.image.error}（这条帖子会不带图发出）`, p.account);
      }
    })
    .finally(() => {
      busy = false;
      store.save();
    });
}
