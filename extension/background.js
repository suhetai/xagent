// 插件 Agent：每 30 秒轮询本地控制服务，领取任务，在专用窗口里执行，回报结果。
const DEFAULTS = { serverUrl: 'http://127.0.0.1:7777', token: '', enabled: true };
const HANDLE_TTL = 10 * 60_000;
let busy = false;
let busySince = 0;
let current = null; // 正在执行的任务 { id, aborted }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

class Aborted extends Error {}

function setup() {
  chrome.alarms.create('poll', { periodInMinutes: 0.5, delayInMinutes: 0.1 });
}
chrome.runtime.onInstalled.addListener(async () => {
  setup();
  // 安装/重载时记下当前代码指纹，之后磁盘文件变了就知道该重载了
  await chrome.storage.local.set({ codeFingerprint: await diskFingerprint(), pendingFingerprint: null });
});
chrome.runtime.onStartup.addListener(setup);
chrome.alarms.onAlarm.addListener((a) => a.name === 'poll' && cycle());
// 每次 service worker 启动都确认轮询闹钟还在：插件重载后版本没变时 onInstalled 不一定触发，
// 闹钟丢了插件就再也不轮询（表现为一直停在「正在重载」）
chrome.alarms.get('poll').then((a) => {
  if (!a) setup();
});
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m?.type === 'pollNow') {
    chrome.storage.session.remove('handleCache').then(() => cycle()).then(() => reply({ ok: true }));
    return true;
  }
  if (m?.type === 'abortNow') {
    if (current) current.aborted = true;
    reply({ ok: true, hadTask: !!current });
  }
});

// 插件目录里的 local-config.json（由 Mac 上的 autoupdate 脚本生成，不进 git）：新 Profile 加载插件后免填 token
async function localConfig() {
  try {
    const r = await fetch(chrome.runtime.getURL('local-config.json'), { cache: 'no-store' });
    return r.ok ? await r.json() : {};
  } catch {
    return {};
  }
}

async function cfg() {
  const stored = await chrome.storage.local.get(['serverUrl', 'token', 'enabled']);
  for (const k of ['serverUrl', 'token']) if (!stored[k]) delete stored[k]; // 没手动填的用本地配置
  // 手动填过 token 就不用去读 local-config.json（文件不存在时 DevTools 里会显示红色的失败请求，无害但吓人）
  const lc = stored.token ? {} : await localConfig();
  const fromFile = {};
  if (typeof lc.serverUrl === 'string' && lc.serverUrl) fromFile.serverUrl = lc.serverUrl;
  if (typeof lc.token === 'string' && lc.token) fromFile.token = lc.token;
  return { ...DEFAULTS, ...fromFile, ...stored };
}

// ---------- 自动更新：Mac 上 git pull 改了插件文件后，空闲时自己重载 ----------
const CODE_FILES = ['manifest.json', 'background.js', 'page-lib.js', 'options.html', 'options.js'];
async function diskFingerprint() {
  let all = '';
  for (const f of CODE_FILES) {
    const r = await fetch(chrome.runtime.getURL(f), { cache: 'no-store' });
    all += f + '\n' + (await r.text()) + '\n';
  }
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(all));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 返回 true = 正在重载。连续两次检查（间隔一个轮询周期）指纹一致才重载，避免 git pull 写到一半就重载
let lastUpdateCheck = 0;
async function maybeSelfUpdate() {
  // 每 2 分钟检查一次磁盘文件，不必每 30 秒都读一遍
  if (Date.now() - lastUpdateCheck < 2 * 60_000) return false;
  lastUpdateCheck = Date.now();
  const { codeFingerprint, pendingFingerprint } = await chrome.storage.local.get(['codeFingerprint', 'pendingFingerprint']);
  const disk = await diskFingerprint().catch(() => null);
  if (!disk) return false;
  if (!codeFingerprint) {
    await chrome.storage.local.set({ codeFingerprint: disk });
    return false;
  }
  if (disk === codeFingerprint) {
    if (pendingFingerprint) await chrome.storage.local.set({ pendingFingerprint: null });
    return false;
  }
  if (pendingFingerprint !== disk) {
    await chrome.storage.local.set({ pendingFingerprint: disk });
    await setStatus({ state: '发现新版本，下个周期重载' });
    return false;
  }
  await setStatus({ state: '正在重载以更新插件', current: '' });
  chrome.runtime.reload();
  return true;
}

async function setStatus(patch) {
  const { status = {} } = await chrome.storage.local.get('status');
  await chrome.storage.local.set({ status: { ...status, ...patch, updatedAt: Date.now() } });
}

async function agentId() {
  let { agentId } = await chrome.storage.local.get('agentId');
  if (!agentId) {
    agentId = crypto.randomUUID();
    await chrome.storage.local.set({ agentId });
  }
  return agentId;
}

async function api(c, path, body) {
  const r = await fetch(c.serverUrl.replace(/\/$/, '') + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-token': c.token },
    body: JSON.stringify(body),
    // 隧道断了/半开时请求可能永远不返回，必须有超时，否则整个 Agent 卡死
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`服务返回 ${r.status}: ${(await r.text().catch(() => '')).slice(0, 150)}`);
  return r.json();
}

// ---------- 专用工作窗口 ----------
// 超时包装：页面被冻结/卡死时，扩展 API 的 promise 可能一直不返回，不能让整个 Agent 卡住
function withTimeout(promise, ms, label) {
  let to;
  return Promise.race([promise, new Promise((_, rej) => (to = setTimeout(() => rej(new Error(label)), ms)))]).finally(() => clearTimeout(to));
}

// 工作标签：优先复用这个 Profile 里已经打开并登录的 x.com 标签，没有才新开。
// 标签 id 存在 storage.local（插件重载后还在，不会每次重载都新开一个窗口）；
// 浏览器重启后 id 可能被别的标签复用，所以只认「同一次浏览器会话」或「确实在 x.com 上」的标签。
const X_URL = /^https:\/\/(x|twitter)\.com\//;

async function workTab() {
  const { workTabId } = await chrome.storage.local.get('workTabId');
  const { workTabSession } = await chrome.storage.session.get('workTabSession');
  if (workTabId) {
    try {
      const t = await chrome.tabs.get(workTabId);
      if (workTabSession === workTabId || X_URL.test(t.url || t.pendingUrl || '')) return await prepTab(t);
    } catch {}
  }
  let pick = null;
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  if (tabs.length) {
    const wins = Object.fromEntries((await chrome.windows.getAll()).map((w) => [w.id, w]));
    const visible = (t) => wins[t.windowId] && wins[t.windowId].state !== 'minimized';
    // 前台且窗口没最小化的最好（不会被 Chrome 限速），其次任意可见窗口里的，最后随便一个
    pick = tabs.find((t) => t.active && visible(t)) || tabs.find(visible) || tabs[0];
  } else {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    pick = win
      ? await chrome.tabs.create({ windowId: win.id, url: 'about:blank', active: false })
      : (await chrome.windows.create({ url: 'about:blank', focused: false, width: 1200, height: 900 })).tabs[0];
    await navigate(pick.id, 'https://x.com/home');
  }
  await chrome.storage.local.set({ workTabId: pick.id });
  await chrome.storage.session.set({ workTabSession: pick.id });
  return await prepTab(pick);
}

async function prepTab(t) {
  // 被内存节省丢弃的标签：重新加载；并确保不会再被自动丢弃
  if (t.discarded) await chrome.tabs.reload(t.id);
  if (t.autoDiscardable !== false) await chrome.tabs.update(t.id, { autoDiscardable: false });
  return t.id;
}

// 工作窗口当前状态，随轮询上报，控制台据此提示「窗口最小化 / 标签被冻结」
async function envInfo(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    const w = await chrome.windows.get(t.windowId);
    return { windowState: w.state, tabActive: !!t.active, tabFrozen: !!t.frozen, tabDiscarded: !!t.discarded };
  } catch {
    return {};
  }
}

function waitLoad(tabId, timeout = 45000) {
  return new Promise((resolve) => {
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(l);
      clearTimeout(to);
      resolve();
    };
    const l = (id, info) => id === tabId && info.status === 'complete' && fin();
    chrome.tabs.onUpdated.addListener(l);
    const to = setTimeout(fin, timeout);
  });
}

async function navigate(tabId, url) {
  const loaded = waitLoad(tabId);
  await chrome.tabs.update(tabId, { url });
  await loaded;
  await sleep(rand(2500, 4500));
}

async function page(tabId, name, ...args) {
  try {
    // 带视频的发帖要等上传，放宽到 5.5 分钟：提前判超时的话页面里还会继续点发送，变成「报失败却发出去了」
    const isVideo = name === 'post' && /^video\//.test(args[1]?.type || '');
    return await withTimeout(pageRaw(tabId, name, ...args), isVideo ? 330_000 : 120_000, 'PAGE_TIMEOUT');
  } catch (e) {
    if (e?.message === 'PAGE_TIMEOUT') {
      const env = await envInfo(tabId);
      return { ok: false, error: `PAGE_TIMEOUT: 页面长时间无响应（窗口${env.windowState === 'minimized' ? '已最小化' : '状态 ' + env.windowState}${env.tabFrozen ? '，标签被冻结' : ''}）` };
    }
    return { ok: false, error: 'EXCEPTION: ' + (e?.message || e) };
  }
}

async function pageRaw(tabId, name, ...args) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['page-lib.js'] });
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [name, args],
    func: async (name, args) => {
      try {
        return await globalThis.__xa[name](...args);
      } catch (e) {
        return { ok: false, error: 'EXCEPTION: ' + ((e && e.message) || e) };
      }
    },
  });
  return r?.result ?? { ok: false, error: 'NO_RESULT' };
}

async function currentHandle(tabId) {
  const { handleCache } = await chrome.storage.session.get('handleCache');
  // 认出来了缓存 10 分钟；没认出来缓存 2 分钟（避免每 30 秒都跳一次首页）
  if (handleCache && Date.now() - handleCache.at < (handleCache.handle ? HANDLE_TTL : 2 * 60_000)) return handleCache;
  const tab = await chrome.tabs.get(tabId);
  if (!/^https:\/\/x\.com\//.test(tab.url || '')) await navigate(tabId, 'https://x.com/home');
  let r = await page(tabId, 'whoami');
  // 认不出账号（不是未登录/锁号）：可能停在没有侧栏的页面，回首页再认一次
  if (!r.handle && !/^(NOT_LOGGED_IN|ACCOUNT_LOCKED)/.test(r.problem || '')) {
    await navigate(tabId, 'https://x.com/home');
    r = await page(tabId, 'whoami');
  }
  const out = { handle: r.handle || null, problem: r.problem || r.error || '', at: Date.now() };
  await chrome.storage.session.set({ handleCache: out });
  return out;
}

// ---------- 任务执行 ----------
// guard()：每一步之前调用，任务被停止就抛 Aborted；wait()：可被本地停止打断的等待
async function execTask(tabId, t, guard, ctx) {
  const p = t.payload;
  const wait = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (current?.aborted) throw new Aborted();
      await sleep(Math.min(1000, end - Date.now()));
    }
    await guard();
  };
  const go = async (url) => {
    await guard();
    await navigate(tabId, url);
    await guard();
  };

  if (t.type === 'search') {
    await go(`https://x.com/search?q=${encodeURIComponent(p.query)}&src=typed_query${p.mode === 'top' ? '' : '&f=live'}`);
    const r = await page(tabId, 'collectTweets', p.limit || 20, 8);
    return r.ok ? { ok: true, data: { tweets: r.tweets } } : r;
  }

  if (t.type === 'dump') {
    // 诊断：打开指定页面，等它渲染好，导出页面结构给服务端分析
    await go(p.url || 'https://x.com/home');
    await wait(4000);
    const r = await page(tabId, 'dumpDom', p.maxLines || 2000);
    return r.ok ? { ok: true, data: { url: r.url, lines: r.lines, dump: r.dump } } : r;
  }

  if (t.type === 'followers') {
    await go(`https://x.com/${encodeURIComponent(p.handle)}/followers`);
    const r = await page(tabId, 'collectFollowers', p.limit || 20, 6);
    return r.ok ? { ok: true, data: { users: r.users } } : r;
  }

  if (t.type === 'post') {
    // 配图/视频：从控制服务取文件，转成 base64 交给页面脚本上传（有视频就只传视频）
    let img = null;
    const media = p.video || p.image;
    if (media) {
      const c = await cfg();
      const resp = await fetch(c.serverUrl.replace(/\/$/, '') + media, { signal: AbortSignal.timeout(p.video ? 90000 : 30000) });
      if (!resp.ok) return { ok: false, error: `${p.video ? 'VIDEO' : 'IMAGE'}_FETCH_FAILED: HTTP ${resp.status}` };
      const bytes = new Uint8Array(await resp.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      img = { b64: btoa(bin), type: resp.headers.get('content-type') || 'image/png', name: media.split('/').pop() };
    }
    await go('https://x.com/compose/post');
    // 点下发送后就不能撤回了，所以这之后不再检查停止
    let r = await page(tabId, 'post', p.text, img);
    if (!r.ok && /^COMPOSER_NOT_FOUND/.test(r.error)) {
      // 发帖弹窗没出来（还没输入任何内容，不会重复发）：换到首页用顶部输入框再试一次
      const first = r.error;
      await go('https://x.com/home');
      r = await page(tabId, 'post', p.text, img);
      if (!r.ok) r = { ...r, error: `${r.error}（首页重试也失败；第一次：${first}）` };
    }
    if (!r.ok && img && /^IMAGE_/.test(r.error)) {
      // 图片传不上去（还没点发送）：不带图重发一次，别让整条帖子失败
      const imgErr = r.error;
      await go('https://x.com/compose/post');
      r = await page(tabId, 'post', p.text, null);
      if (r.ok) return { ok: true, data: { url: r.url, imageError: imgErr } };
    }
    // 视频传不上去不退成纯文字：这类帖子是为视频写的，直接报失败让用户处理
    return r.ok ? { ok: true, data: { url: r.url, withImage: !!img && !p.video, withVideo: !!p.video } } : r;
  }

  if (t.type === 'engage') {
    const data = (ctx.data = { liked: false, alreadyLiked: false, replied: false, followed: false, alreadyFollowing: false });
    const errors = [];
    const step = (name, r) => {
      if (!r.ok) errors.push(`${name}: ${r.error}`);
      return r;
    };
    if (p.doLike || p.replyText) {
      await go(p.url);
      if (p.doLike) {
        const r = step('点赞', await page(tabId, 'like', p.tweetId));
        if (r.fatal) return { ok: false, fatal: true, error: r.error, data };
        data.liked = !!r.liked;
        data.alreadyLiked = !!r.alreadyLiked;
      }
      if (p.replyText) {
        await wait(rand(3000, 8000));
        const r = step('评论', await page(tabId, 'reply', p.tweetId, p.replyText));
        if (r.fatal) return { ok: false, fatal: true, error: r.error, data };
        data.replied = !!r.replied;
      }
    }
    if (p.doFollow) {
      await wait(rand(3000, 10000));
      await go(`https://x.com/${encodeURIComponent(p.handle)}`);
      const r = step('关注', await page(tabId, 'follow', p.handle));
      if (r.fatal) return { ok: false, fatal: true, error: r.error, data };
      data.followed = !!r.followed;
      data.alreadyFollowing = !!r.alreadyFollowing;
    }
    const any = Object.values(data).some(Boolean);
    return { ok: errors.length === 0 || any, data, error: errors.join('; ') };
  }

  return { ok: false, error: 'UNKNOWN_TASK ' + t.type };
}

async function cycle() {
  if (busy) {
    // 看门狗：一轮轮询超过 12 分钟还没结束（正常最长约 8 分钟），说明卡死了，重载插件自愈
    if (busySince && Date.now() - busySince > 12 * 60_000) {
      await setStatus({ state: '检测到卡住，正在自动重载插件', lastError: `卡住 ${Math.round((Date.now() - busySince) / 60000)} 分钟` });
      chrome.runtime.reload();
    }
    return;
  }
  busy = true;
  busySince = Date.now();
  // 执行任务期间定期调用扩展 API，防止 service worker 被回收
  const keep = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  try {
    if (await maybeSelfUpdate()) return;
    let c = await cfg();
    if (!c.enabled) return void (await setStatus({ state: '已暂停', current: '' }));
    if (!c.token) return void (await setStatus({ state: '未配置 token' }));
    const id = await agentId();
    for (let i = 0; i < 20; i++) {
      c = await cfg();
      if (!c.enabled) break;
      const tabId = await workTab();
      const who = await currentHandle(tabId);
      const res = await api(c, '/api/agent/poll', {
        agentId: id,
        handle: who.handle,
        problem: who.problem,
        version: chrome.runtime.getManifest().version,
        env: await envInfo(tabId),
      });
      const wt = await chrome.tabs.get(tabId).catch(() => null);
      await setStatus({ workTabUrl: wt ? (wt.url || wt.pendingUrl || '').replace(/^https:\/\//, '') : '' });
      await setStatus({ state: who.handle ? '在线' : who.problem.startsWith('NOT_LOGGED_IN') ? '未登录 X' : '认不出账号', handle: who.handle, problem: who.problem, lastPoll: Date.now(), lastError: '' });
      if (res.reload) {
        // 控制台点了「重载插件」（Mac 上已 git pull）：重载后就用上磁盘上的新代码
        await setStatus({ state: '正在重载（控制台请求）', current: '' });
        chrome.runtime.reload();
        return;
      }
      if (!res.task) break;
      const t = res.task;
      await setStatus({ current: `${t.type} (${t.id})` });
      current = { id: t.id, aborted: false };
      const guard = async () => {
        if (current.aborted) throw new Aborted();
        const r = await api(c, '/api/agent/check', { taskId: t.id, agentId: id }).catch(() => null); // 网络抖动不算停止
        if (r?.abort) {
          current.aborted = true;
          throw new Aborted();
        }
      };
      const ctx = {};
      let out;
      try {
        // 整个任务最多 8 分钟，超时就放弃并继续轮询，避免 Agent 卡死显示离线
        out = await withTimeout(execTask(tabId, t, guard, ctx), 8 * 60_000, 'TASK_TIMEOUT').catch((e) => {
          if (e?.message !== 'TASK_TIMEOUT') throw e;
          current.aborted = true;
          return { ok: false, error: 'TASK_TIMEOUT: 任务 8 分钟没做完，已放弃', data: ctx.data };
        });
      } catch (e) {
        out = e instanceof Aborted ? { ok: false, aborted: true, error: '已停止', data: ctx.data } : { ok: false, error: 'EXCEPTION: ' + (e?.message || e), data: ctx.data };
      }
      const aborted = current.aborted;
      current = null;
      await api(c, '/api/agent/result', { agentId: id, taskId: t.id, ...out });
      await setStatus({ current: '', lastTask: `${new Date().toLocaleTimeString()} ${t.type} ${out.aborted ? '已停止' : out.ok ? '成功' : '失败 ' + (out.error || '')}` });
      if (aborted) break;
      if (out.fatal) {
        await chrome.storage.session.remove('handleCache');
        break;
      }
    }
  } catch (e) {
    await setStatus({ state: '错误', lastError: String(e?.message || e) });
  } finally {
    clearInterval(keep);
    current = null;
    busy = false;
    busySince = 0;
  }
}
