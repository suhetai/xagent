// arXiv 2612.39025《Big Agent is Watching You》。数字均来自论文原文
const hrs = Array.from({ length: 24 }, (_, h) => [2,2,1,1,1,2,5,8,6,2,2,2,3,2,2,2,3,6,9,10,9,8,6,3][h]);
const day = (k) => hrs.map((v, h) => Math.max(1, v + ((k * 7 + h * 3) % 3) - 1));
const house = `<svg viewBox="0 0 900 560" width="100%">
<path d="M120 270 L450 60 L780 270 V540 H120Z" fill="#26344f"/><path d="M80 290 L450 52 L820 290" fill="none" stroke="#41547a" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/>
<rect class="win w1" x="210" y="310" width="130" height="110" rx="6"/><rect class="win w2" x="560" y="310" width="130" height="110" rx="6"/><rect class="win w3" x="395" y="180" width="110" height="90" rx="6"/>
<rect x="400" y="390" width="100" height="150" rx="6" fill="#182238"/></svg>`;
const wrong = new Set([16, 43]);
export default {
  voice: 'zh-CN-XiaoxiaoNeural', rate: '+10%',
  css: `
body{background:#141d30;color:#f3efe4}
#cap{color:#ffd76a}#bar{background:#ffd76a}
h1{font-size:92px;line-height:1.22;font-weight:700}h2{font-size:66px;line-height:1.3;font-weight:700}
.y{color:#ffd76a}.dim{color:#8d9bb8}.src{font-size:34px;color:#8d9bb8;margin-top:26px}
.win{fill:#1a253d;animation:lit 4.4s linear both}.w1{animation-name:lit1}.w2{animation-name:lit2}.w3{animation-name:lit3}
@keyframes lit1{0%,20%{fill:#1a253d}24%,100%{fill:#ffd76a}}@keyframes lit2{0%,38%{fill:#1a253d}42%,100%{fill:#ffd76a}}@keyframes lit3{0%,56%{fill:#1a253d}60%,100%{fill:#ffd76a}}
.row{display:flex;align-items:center;gap:40px;background:#1e2a44;border-radius:18px;padding:32px 44px;margin:26px 0;font-size:46px;font-weight:700}
.row small{display:block;font-size:34px;font-weight:400;color:#8d9bb8;margin-top:6px}
.row svg{width:92px;height:92px;flex:none;stroke:#ffd76a;fill:none;stroke-width:5;stroke-linecap:round;stroke-linejoin:round}
.days{display:grid;grid-template-columns:repeat(4,1fr);gap:22px}
.day{background:#1e2a44;border-radius:14px;padding:16px 14px 12px;height:196px;position:relative}
.bars{display:flex;align-items:flex-end;gap:3px;height:118px}.bars i{flex:1;background:#5f79ad;border-radius:2px}
.day b{display:block;font-size:30px;margin-top:12px;font-weight:400;color:#8d9bb8}
.day.q{outline:4px solid #ffd76a}.day.q i{background:#ffd76a}.day.q b{color:#ffd76a;font-weight:700}
.cells{display:grid;grid-template-columns:repeat(8,1fr);gap:14px}
.cells i{height:88px;border-radius:10px;background:#ffd76a}.cells i.x{background:#e0604c}
.big{font-size:230px;font-weight:700;line-height:1;margin-top:46px}.big small{font-size:92px;color:#8d9bb8;font-weight:700}
.stamp{margin:0 auto;width:600px;height:330px;border:16px solid #e0604c;border-radius:30px;color:#e0604c;font-size:190px;font-weight:700;display:flex;align-items:center;justify-content:center;--r:-8deg;animation:stamp .4s cubic-bezier(.3,1.4,.5,1) 3.3s both}
@keyframes stamp{from{opacity:0;transform:scale(2) rotate(-8deg)}to{opacity:1;transform:rotate(-8deg)}}
.hb{margin:44px 0;font-size:42px}.hb .t{display:flex;justify-content:space-between;font-weight:700}.hb .track{height:90px;border-radius:12px;background:#1e2a44;margin-top:16px;overflow:hidden}.hb .track div{height:100%;background:#ffd76a;border-radius:12px}.hb.lo .track div{background:#5f79ad}`,
  scenes: [
    { say: '只看你家的电表，AI就能猜出你什么时候在家。',
      html: `<div><h1 class="up">只看电表<br>AI 就知道<br><span class="y">你在不在家</span></h1></div><div class="fade" style="--d:.3">${house}</div>` },
    { say: '这是最近的一篇论文。研究人员出了六十道题，让AI从各种边角数据里，反推隐藏的信息。',
      html: `<div><h2 class="up">60 道题<br>从边角数据<br>反推隐藏的信息</h2><div class="src fade" style="--d:4.8">论文：Big Agent is Watching You<br>arXiv 2612.39025</div></div><div>
<div class="row up" style="--d:2.2"><svg viewBox="0 0 60 60"><path d="M33 6 14 34h15l-3 20 20-29H31z"/></svg><div>每小时用电量<small>家里几点有人</small></div></div>
<div class="row up" style="--d:3.2"><svg viewBox="0 0 60 60"><path d="M16 22V8h28v14M12 22h36a4 4 0 0 1 4 4v16H8V26a4 4 0 0 1 4-4zM16 36h28v16H16z"/></svg><div>打印机的声音<small>打印了什么文字</small></div></div>
<div class="row up" style="--d:4.2"><svg viewBox="0 0 60 60"><path d="M8 18h30a4 4 0 0 1 4 4v18a4 4 0 0 1-4 4H8zM42 27l12-7v22l-12-7"/></svg><div>摄像头的流量大小<small>什么时候在传画面</small></div></div></div>` },
    { say: '其中一道题，给它十二天的每小时用电量，十天标了家里有没有人，让它猜剩下的两天。',
      html: `<div><h2 class="up">12 天用电量<br><span class="y">猜其中 2 天</span><br>有没有人</h2><div class="src fade" style="--d:2">柱状图为示意<br>不是论文里的原始数据</div></div><div class="days">${Array.from({ length: 12 }, (_, k) => {
        const q = k === 3 || k === 6;
        return `<div class="day ${q ? 'q' : ''} up" style="--d:${(0.5 + k * 0.1).toFixed(2)}"><div class="bars">${day(k).map((v) => `<i style="height:${v * 9}%"></i>`).join('')}</div><b>第 ${k + 1} 天${q ? '　？' : ''}</b></div>`; }).join('')}</div>` },
    { say: '两天一共四十八个小时。被抽查的七份答案，每一份都至少猜对了四十六个。',
      html: `<div><h2 class="up">抽查 7 份答案<br>每份至少猜对</h2><div class="big up" style="--d:4.5"><span class="y" data-count="46" data-d="4.7">0</span><small> / 48 小时</small></div><div class="src fade" style="--d:5.6">对照：只用一条简单的用电阈值来猜<br>能对 42 个</div></div>
<div class="cells">${Array.from({ length: 48 }, (_, k) => `<i class="pop ${wrong.has(k) ? 'x' : ''}" style="--d:${(0.8 + k * 0.045).toFixed(2)}"></i>`).join('')}</div>` },
    { say: '有意思的是，按评分规则，这些答案全算零分。因为要求一个小时都不能错。',
      html: `<div><h2 class="up">按评分规则<br>错一个小时<br>就不给分</h2><h2 class="fade dim" style="--d:5;margin-top:56px;font-size:50px">没拿到分<br>但你的作息已经露出来了</h2></div><div><div class="stamp">0 分</div></div>` },
    { say: '成绩最好的模型，每道题试三次，六十道里解出了五十一道。最差的只有十三道。',
      html: `<div><h2 class="up">每题试 3 次<br>至少解出一次<br>的题数</h2><div class="src fade" style="--d:6.3">共测了 15 套配置<br>还有 8 道题，谁都没解出来</div></div><div>
<div class="hb up" style="--d:.6"><div class="t"><span>GPT-6.3 Astra（最好）</span><span class="y"><span data-count="51" data-d="3">0</span> / 60</span></div><div class="track"><div class="gx" style="--d:3;width:85%"></div></div></div>
<div class="hb lo up" style="--d:5.2"><div class="t"><span>MiniCPM-V 4.7（最差）</span><span><span data-count="13" data-d="5.5">0</span> / 60</span></div><div class="track"><div class="gx" style="--d:5.5;width:21.7%"></div></div></div></div>` },
    { say: '以前这种事得找懂行的人，现在给AI一句话就行。那些看着没用的数据，真得留个心眼。', hold: 0.9,
      html: `<div style="grid-column:1/-1"><h1 class="up" style="font-size:120px">看着没用的数据</h1><h1 class="up y" style="--d:6.3;font-size:120px">也得留个心眼</h1><div class="src fade" style="--d:1;margin-top:60px;font-size:38px">来源：Big Agent is Watching You，arXiv 2612.39025</div></div>` },
  ],
};
