#!/usr/bin/env node
// PPT 式解说视频：node video/render.mjs <deck名> [--still]
// deck: { voice, rate, css, scenes: [{ say, html, cap? }] }；输出 data/videos/<deck>.mp4
// --still 只出每页一张预览图，方便先看排版
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const HERE = import.meta.dirname;
const HOME = os.homedir();
const { chromium } = createRequire(path.join(HOME, '.local/share/web-shot/package.json'))('playwright-core');
const name = process.argv[2];
const still = process.argv.includes('--still');
const deck = (await import(path.join(HERE, 'decks', name + '.mjs'))).default;
const W = 1920, H = 1080, FPS = 30, GAP = 0.45;
const outDir = path.join(HERE, '..', 'data', 'videos');
const work = path.join(outDir, name);
fs.mkdirSync(work, { recursive: true });
const sh = (c, a) => execFileSync(c, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// ---------- 配音（旁白没变就复用） ----------
const req = JSON.stringify({ voice: deck.voice, rate: deck.rate, says: deck.scenes.map((s) => s.say) });
const reqFile = path.join(work, 'tts.json');
if (!fs.existsSync(path.join(work, 'words.json')) || fs.readFileSync(reqFile, 'utf8') !== req) {
  fs.rmSync(path.join(work, 'words.json'), { force: true });
  fs.writeFileSync(reqFile, req);
  sh('uv', ['run', '--with', 'edge-tts', 'python', path.join(HERE, 'tts.py'), reqFile, work]);
}
const words = JSON.parse(fs.readFileSync(path.join(work, 'words.json')));

// ---------- 时间线 + 字幕 ----------
const isP = (c) => /[，。？！；：、,.?!;:\s]/.test(c);
function captions(say, ws, end) {
  // 按标点切句，太长再在词边界断开；时间取自第一个词的真实发音时间
  let pos = 0;
  const marks = ws.map((w) => { const i = say.indexOf(w.w, pos); const at = i < 0 ? pos : i; pos = at + w.w.length; return { at, t: w.t }; });
  const parts = [];
  let s = 0;
  for (let i = 0; i < say.length; i++) if (/[，。？！；：]/.test(say[i])) { parts.push([s, i + 1]); s = i + 1; }
  if (s < say.length) parts.push([s, say.length]);
  const out = [];
  for (const [a, b] of parts) {
    const width = [...say.slice(a, b)].reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 0.5 : 1), 0); // 英文字母算半个字宽
    if (width <= 20) { out.push([a, b]); continue; }
    const mid = (a + b) / 2;
    const cut = marks.filter((m) => m.at > a + 4 && m.at < b - 4 && !/[了的地得着过吗呢]/.test(say[m.at])).sort((x, y) => Math.abs(x.at - mid) - Math.abs(y.at - mid))[0];
    if (cut) out.push([a, cut.at], [cut.at, b]); else out.push([a, b]);
  }
  const caps = out.map(([a, b]) => ({ text: say.slice(a, b).replace(/[，。；：]+$/, '').trim(), t: marks.find((m) => m.at >= a)?.t ?? 0 }));
  return caps.map((c, i) => ({ ...c, e: caps[i + 1]?.t ?? end }));
}
let T = 0;
const tl = deck.scenes.map((sc, i) => {
  const dur = +sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(work, `${i}.mp3`)]);
  const len = dur + GAP + (sc.hold || 0);
  const o = { start: T, len, caps: captions(sc.say, words[i], len) };
  T += len;
  return o;
});
const total = T;

// ---------- 页面 ----------
const html = `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:${W}px;height:${H}px;overflow:hidden;font-family:"Noto Sans CJK SC","WenQuanYi Micro Hei",sans-serif;position:relative}
.scene{position:absolute;inset:0 0 170px 0;padding:70px 120px 0;display:none;grid-template-columns:var(--cols,760px 1fr);column-gap:90px;align-items:center}
.scene>div{min-width:0}
#cap{position:absolute;left:50px;right:50px;bottom:62px;height:90px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:50px;font-weight:700;line-height:1.3}
#bar{position:absolute;left:0;bottom:0;height:10px}
@keyframes up{from{opacity:0;transform:translateY(46px)}to{opacity:1;transform:none}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@keyframes pop{0%{opacity:0;transform:scale(.6)}65%{opacity:1;transform:scale(1.06)}100%{opacity:1;transform:none}}
@keyframes growY{from{transform:scaleY(0)}to{transform:none}}
@keyframes growX{from{transform:scaleX(0)}to{transform:none}}
.up{animation:up .6s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--d,0)*1s)}
.fade{animation:fade .5s both;animation-delay:calc(var(--d,0)*1s)}
.pop{animation:pop .5s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--d,0)*1s)}
.gy{transform-origin:bottom;animation:growY .7s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--d,0)*1s)}
.gx{transform-origin:left;animation:growX .8s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--d,0)*1s)}
${deck.css}</style><body>
${deck.scenes.map((s) => `<div class="scene">${s.html}</div>`).join('\n')}
<div id="cap"></div><div id="bar"></div>
<script>
const TL=${JSON.stringify(tl)},TOTAL=${total};
const S=[...document.querySelectorAll('.scene')],cap=document.getElementById('cap'),bar=document.getElementById('bar');
window.seek=(t)=>{
  let i=TL.findIndex(x=>t<x.start+x.len); if(i<0)i=TL.length-1;
  const r=t-TL[i].start;
  S.forEach((s,k)=>s.style.display=k===i?'grid':'none');
  S[i].style.opacity=Math.min(1,r/.2+(i?0:1),(TL[i].len-r)/.2+(i===TL.length-1?1:0));
  for(const a of S[i].getAnimations({subtree:true})){a.pause();a.currentTime=r*1000}
  for(const n of S[i].querySelectorAll('[data-count]')){const d=+(n.dataset.d||0),p=Math.max(0,Math.min(1,(r-d)/.9)),e=1-Math.pow(1-p,3),v=+n.dataset.count;n.textContent=(v*e).toFixed(+(n.dataset.fix||0))}
  const c=TL[i].caps.filter(c=>r>=c.t-.05&&r<c.e).pop(); cap.textContent=c?c.text:'';
  bar.style.width=(100*t/TOTAL)+'%';
};
</script>`;
const page_file = path.join(work, 'page.html');
fs.writeFileSync(page_file, html);

const base = path.join(HOME, '.cache/ms-playwright');
const exe = path.join(base, fs.readdirSync(base).filter((d) => d.startsWith('chromium_headless_shell-')).sort().pop(), 'chrome-headless-shell-linux64/chrome-headless-shell');
const browser = await chromium.launch({ executablePath: exe, env: { ...process.env, LD_LIBRARY_PATH: path.join(HOME, '.local/chromelibs/root/usr/lib/x86_64-linux-gnu') } });
const page = await browser.newPage({ viewport: { width: W, height: H } });
page.on('pageerror', (e) => console.error('页面报错:', e.message));
await page.goto('file://' + page_file);
await page.evaluate(() => document.fonts.ready);

if (still) {
  for (const [i, x] of tl.entries()) {
    await page.evaluate((t) => seek(t), x.start + x.len - 0.5);
    await page.screenshot({ path: path.join(work, `still-${i}.png`) });
  }
  console.log(`${tl.length} 页，总长 ${total.toFixed(1)}s`, tl.map((x) => x.len.toFixed(1)).join(' '));
  await browser.close();
  process.exit(0);
}

// ---------- 音轨：每段旁白垫到该页长度后拼接 ----------
const n = tl.length;
const wav = path.join(work, 'voice.wav');
sh('ffmpeg', ['-y', '-v', 'error', ...tl.flatMap((_, i) => ['-i', path.join(work, `${i}.mp3`)]), '-filter_complex',
  tl.map((x, i) => `[${i}]aresample=48000,apad,atrim=0:${x.len}[a${i}]`).join(';') + ';' + tl.map((_, i) => `[a${i}]`).join('') + `concat=n=${n}:v=0:a=1,loudnorm=I=-16:TP=-1.5[o]`,
  '-map', '[o]', '-ar', '48000', wav]);

// ---------- 画面：按帧切成几段并行渲染，再无损拼接 ----------
const mp4 = path.join(outDir, name + '.mp4');
const frames = Math.ceil(total * FPS);
const JOBS = Math.max(1, Math.min(6, +(process.env.JOBS || 5)));
async function segment(k) {
  const from = Math.floor((frames * k) / JOBS), to = Math.floor((frames * (k + 1)) / JOBS);
  const pg = k === 0 ? page : await browser.newPage({ viewport: { width: W, height: H } });
  if (k) { await pg.goto('file://' + page_file); await pg.evaluate(() => document.fonts.ready); }
  const out = path.join(work, `seg${k}.mp4`);
  const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-threads', '1', '-pix_fmt', 'yuv420p', out], { stdio: ['pipe', 'inherit', 'inherit'] });
  const closed = new Promise((r) => ff.on('close', r));
  for (let f = from; f < to; f++) {
    await pg.evaluate((t) => seek(t), f / FPS);
    const buf = await pg.screenshot({ type: 'jpeg', quality: 95 });
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
  }
  ff.stdin.end();
  if (await closed) throw new Error(`第 ${k} 段编码失败`);
  return out;
}
const segs = await Promise.all(Array.from({ length: JOBS }, (_, k) => segment(k)));
await browser.close();
const list = path.join(work, 'segs.txt');
fs.writeFileSync(list, segs.map((s) => `file '${s}'`).join('\n'));
sh('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-i', wav, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', mp4]);
console.log(mp4, total.toFixed(1) + 's', (fs.statSync(mp4).size / 1e6).toFixed(1) + 'MB');
