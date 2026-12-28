// huggingface.co/TelegramMessenger/TinyASR。数字均来自模型页面（错误率为 FLEURS 测试集）
const wave = Array.from({ length: 44 }, (_, i) => 18 + Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.37)) * 150);
const bar = (n, v, max, d, me) => `<div class="hb ${me ? 'me' : ''} up" style="--d:${d}"><div class="t"><span>${n}</span><span><span data-count="${v}" data-fix="1" data-d="${d + 0.2}">0</span>%</span></div><div class="track"><div class="gx" style="--d:${d + 0.2};width:${(v / max) * 100}%"></div></div></div>`;
export default {
  voice: 'zh-CN-XiaoxiaoNeural', rate: '+10%',
  css: `
body{background:#e9f2f8;color:#10273a}
#cap{color:#10273a}#bar{background:#1f86c9}
h1{font-size:92px;line-height:1.22;font-weight:700}h2{font-size:66px;line-height:1.3;font-weight:700}
.b{color:#1470ad}.src{font-size:34px;color:#557086;margin-top:34px;line-height:1.6}
.size{font-size:220px;font-weight:700;line-height:1;color:#1470ad;margin-top:30px;white-space:nowrap}.size small{font-size:100px}
.wave{display:flex;align-items:center;gap:9px;height:200px;margin-top:80px}.wave i{flex:1;background:#1f86c9;border-radius:8px;animation:wv 1.1s ease-in-out infinite alternate}
@keyframes wv{from{transform:scaleY(.35)}to{transform:scaleY(1)}}
.langs{display:flex;flex-wrap:wrap;gap:24px}.langs span{background:#fff;border-radius:14px;padding:22px 38px;font-size:50px;font-weight:700}
.phone{margin-top:60px;background:#10273a;color:#fff;border-radius:34px;padding:40px 46px;font-size:46px;font-weight:700;display:flex;gap:36px;align-items:center}.phone svg{width:84px;flex:none;fill:none;stroke:#7cc4f0;stroke-width:5;stroke-linecap:round;stroke-linejoin:round}
.tr{margin:50px 0}.tr .lab{font-size:44px;font-weight:700;display:flex;justify-content:space-between}.tr .track{height:86px;border-radius:14px;background:#cfe0ec;margin-top:18px;overflow:hidden}.tr .track div{height:100%;background:#1f86c9}
.hb{margin:36px 0;font-size:44px}.hb .t{display:flex;justify-content:space-between;font-weight:700}.hb .track{height:66px;border-radius:12px;background:#d6e5ef;margin-top:14px;overflow:hidden}.hb .track div{height:100%;background:#93adc0;border-radius:12px}.hb.me .track div{background:#1f86c9}.hb.me .t{color:#1470ad}
.note{background:#fff;border-radius:22px;padding:60px 70px;font-size:60px;font-weight:700;line-height:1.5}`,
  scenes: [
    { say: 'Telegram开源了一套语音识别模型，每个只有三十多兆。',
      html: `<div><h1 class="up">Telegram<br>开源语音<br>识别模型</h1><div class="src fade" style="--d:2.2">TinyASR，压缩后每个语言包的下载大小</div></div><div><div class="size up" style="--d:1.6">30–38<small> MB</small></div><div class="wave">${wave.map((h, i) => `<i style="height:${h.toFixed(0)}px;animation-delay:${(-i * 0.13).toFixed(2)}s"></i>`).join('')}</div></div>` },
    { say: '支持七十五种语言，加载之后内存大概占四十六兆。全在本地跑，录音不用传到服务器。',
      html: `<div><h2 class="up"><span class="b" data-count="75" data-d=".3">0</span> 种语言<br>内存约 46 MB</h2><div class="phone up" style="--d:4.6"><svg viewBox="0 0 50 70"><rect x="5" y="4" width="40" height="62" rx="7"/><path d="M20 57h10M17 32l6 6 11-12"/></svg><div>在手机本地识别<br>录音不出设备</div></div></div>
<div class="langs">${['中文', '粤语', 'English', '日本語', '한국어', 'Русский', 'Türkçe', 'العربية', 'Español', 'Tiếng Việt', 'Français', 'Polski', 'Қазақша', 'فارسی'].map((l, i) => `<span class="pop" style="--d:${(0.6 + i * 0.12).toFixed(2)}">${l}</span>`).join('')}</div>` },
    { say: '速度也够快。在三星折叠屏手机上，是实时的三十九倍，一小时的录音，一分半钟就能转完。',
      html: `<div><h2 class="up">三星 Galaxy<br>Z Fold7 上</h2><div class="size up" style="--d:1.4"><span data-count="39" data-d="1.8">0</span><small> 倍实时</small></div></div><div>
<div class="tr up" style="--d:4.4"><div class="lab"><span>录音</span><span>60 分钟</span></div><div class="track"><div class="gx" style="--d:4.5;width:100%"></div></div></div>
<div class="tr up" style="--d:5.4"><div class="lab b"><span>转成文字</span><span>约 1.5 分钟</span></div><div class="track"><div class="gx" style="--d:5.6;width:2.6%"></div></div></div></div>` },
    { say: '准不准呢？中文测试里，它的错误率是百分之十，谷歌ML Kit是二十，苹果自带的是九点二。',
      html: `<div><h2 class="up">中文识别错误率<br>越低越好</h2><div class="src fade" style="--d:1">FLEURS 测试集，简体中文</div></div><div>${bar('TinyASR', 10, 26, 1.8, true)}${bar('谷歌 ML Kit', 20.2, 26, 4.4)}${bar('苹果 Speech', 9.2, 26, 6)}</div>` },
    { say: '中文和英文，还是苹果略好一点。但到了印地语，它是十点四，另外两家都在二十六左右。',
      html: `<div><h2 class="up">换成印地语<br>差距就拉开了</h2><div class="src fade" style="--d:1">FLEURS 测试集，词错误率</div></div><div>${bar('TinyASR', 10.4, 28, 3.2, true)}${bar('谷歌 ML Kit', 26.5, 28, 5.2)}${bar('苹果 Speech', 26.1, 28, 5.6)}</div>` },
    { say: '有一点要注意，它用的是GPL协议。拿去做成App发布，你自己的代码也得跟着开源。',
      html: `<div><h2 class="up">想用之前<br>先看一眼协议</h2></div><div class="note up" style="--d:1.4"><span class="b" style="font-size:90px">GPL-3.0</span><br>做成 App 发布<br>自己的源代码也要公开</div>` },
    { say: '我自己的感觉是，这种能塞进手机的小模型，比又多一个大模型实在多了。', hold: 0.9,
      html: `<div style="grid-column:1/-1"><h1 class="up" style="font-size:120px">能塞进手机的<span class="b">小模型</span></h1><h1 class="up" style="--d:3.2;font-size:120px">更实在</h1><div class="src fade" style="--d:1;margin-top:60px;font-size:38px">来源：Hugging Face，TelegramMessenger/TinyASR</div></div>` },
  ],
};
