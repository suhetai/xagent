// 注入到 x.com 页面（插件隔离世界）的操作函数库。每次导航后由 background 重新注入。
// 所有函数返回 { ok, ... } 或 { ok:false, error, fatal }，不抛异常。
(() => {
  if (globalThis.__xa) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const txt = (e) => (e ? (e.innerText ?? e.textContent ?? '') : '');

  async function waitFor(fn, timeout = 15000, step = 300) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  const FATAL = new Set(['NOT_LOGGED_IN', 'ACCOUNT_LOCKED', 'RATE_LIMITED']);
  // 找不到元素/没确认成功这类错误，自动附上页面现场（URL + 打开的弹窗文字），方便判断原因
  const NEEDS_DIAG = /NOT_FOUND|TIMEOUT|DISABLED|NOT_CONFIRMED|INSERT_FAILED/;
  const fail = (code, extra = '') => ({
    ok: false,
    error: code + (extra ? ': ' + extra : '') + (NEEDS_DIAG.test(code) ? ' [' + diag() + ']' : ''),
    fatal: FATAL.has(code),
  });

  // X 的左侧栏：<header role="banner">，找不到就用包含「主页」导航的那个 nav 的外层
  function sidebar() {
    return $('header[role="banner"]') || $('header') || $('nav[role="navigation"]')?.parentElement || null;
  }
  const RESERVED = new Set(['home', 'explore', 'notifications', 'messages', 'i', 'settings', 'search', 'compose', 'jobs', 'communities', 'premium', 'premium_sign_up', 'chat', 'grok', 'bookmarks', 'lists', 'history', 'calls', 'verified-orgs-signup', 'login', 'logout', 'tos', 'privacy']);
  function sideHandles(side) {
    return $$('a[href]', side)
      .map((x) => x.getAttribute('href') || '')
      .filter((h) => /^\/[A-Za-z0-9_]{1,15}$/.test(h))
      .map((h) => h.slice(1))
      .filter((h) => !RESERVED.has(h.toLowerCase()));
  }

  function diag() {
    const dialogs = $$('[role="dialog"],[role="alertdialog"],[data-testid="sheetDialog"]')
      .map((d) => txt(d).replace(/\s+/g, ' ').trim().slice(0, 80))
      .filter(Boolean);
    return `页面 ${location.pathname}${dialogs.length ? '；弹窗：' + dialogs.join(' | ') : '；无弹窗'}`;
  }

  function problem() {
    const p = location.pathname;
    if (p.startsWith('/i/flow/login') || p === '/login' || p === '/' || $('[data-testid="loginButton"]')) return 'NOT_LOGGED_IN';
    if (p.startsWith('/account/access') || p.startsWith('/account/suspended')) return 'ACCOUNT_LOCKED';
    return null;
  }

  const toast = () => $$('[data-testid="toast"]').map((e) => txt(e).trim()).join(' | ');

  // 限流/风控提示（中英文）
  function limitHit() {
    const t = [toast(), txt($('[role="alertdialog"]')), txt($('[data-testid="sheetDialog"]'))].join(' ');
    return /rate limit|daily limit|reached your limit|try again later|unusual activity|unable to follow more|稍后再试|上限|无法关注更多|异常活动|暂时受限/i.test(t)
      ? t.replace(/\s+/g, ' ').slice(0, 200)
      : '';
  }

  async function click(el) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(rand(500, 1200));
    el.click();
  }

  function editor(root = document) {
    const box = root.querySelector('[data-testid="tweetTextarea_0"]');
    if (!box) return null;
    return box.isContentEditable ? box : box.querySelector('[contenteditable="true"]') || box;
  }

  // X 的输入框是 Draft.js，直接改 DOM 不生效。优先模拟粘贴（支持换行），失败再用 insertText。
  async function insertText(ed, text) {
    ed.focus();
    await sleep(300);
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await sleep(800);
    if (!ed.innerText.trim()) {
      ed.focus();
      document.execCommand('insertText', false, text);
      await sleep(800);
    }
    return !!ed.innerText.trim();
  }

  const enabledBtn = (sel) => {
    const b = $(sel);
    return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null;
  };

  function articleFor(tweetId) {
    return $$('article[data-testid="tweet"]').find((a) => a.querySelector(`a[href*="/status/${tweetId}"] time`)) || null;
  }

  const api = {
    // 识别当前登录的账号。X 不同宽度/版本的侧栏结构不一样，按几种方式依次尝试
    async whoami() {
      const H = /^[A-Za-z0-9_]{1,15}$/;
      const find = () => {
        const a = $('a[data-testid="AppTabBar_Profile_Link"]');
        const h1 = a && (a.getAttribute('href') || '').replace(/^\//, '');
        if (h1 && H.test(h1)) return h1;
        const sw = $('[data-testid="SideNav_AccountSwitcher_Button"]');
        const av = sw && sw.querySelector('[data-testid^="UserAvatar-Container-"]');
        const h2 = av && av.getAttribute('data-testid').replace('UserAvatar-Container-', '');
        if (h2 && H.test(h2)) return h2;
        const m = sw && txt(sw).match(/@([A-Za-z0-9_]{1,15})/);
        if (m) return m[1];
        // 新版 X 界面（部分账号灰度）没有上面这些 data-testid，改看左侧栏本身：
        // 侧栏左下角显示「昵称 @handle」，侧栏里只有这一处 @，最可靠
        const side = sidebar();
        const m2 = side && txt(side).match(/@([A-Za-z0-9_]{1,15})\b/);
        if (m2) return m2[1];
        // 再不行：侧栏里指向「/某个handle」的链接就是 Profile（排除 /home、/explore 这类固定页面）
        const own = side && sideHandles(side)[0];
        if (own) return own;
        const pl = $$('a[aria-label]').find((x) => /^(Profile|个人资料|個人資料)$/i.test(x.getAttribute('aria-label')));
        const h3 = pl && (pl.getAttribute('href') || '').replace(/^\//, '');
        if (h3 && H.test(h3)) return h3;
        return null;
      };
      const r = await waitFor(() => find() || (problem() ? 'P' : null), 20000);
      const pr = problem();
      if (pr) return { ok: true, handle: null, problem: pr };
      if (!r || r === 'P') {
        // 附上侧栏里看到的东西，方便判断新界面长什么样
        const side = sidebar();
        const links = side ? $$('a[href]', side).map((x) => x.getAttribute('href')).filter((h) => h.startsWith('/')).slice(0, 15).join(',') : '';
        return { ok: true, handle: null, problem: `UNKNOWN_PAGE [${diag()}；侧栏${side ? '有' : '无'}${links ? '；链接 ' + links : ''}]` };
      }
      return { ok: true, handle: r, problem: '' };
    },

    async collectTweets(limit = 20, maxScrolls = 8) {
      const first = await waitFor(() => $('article[data-testid="tweet"]') || $('[data-testid="emptyState"]') || problem(), 25000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!first) return fail('SEARCH_TIMEOUT');
      const found = new Map();
      const grab = () => {
        for (const art of $$('article[data-testid="tweet"]')) {
          if (art.querySelector('[data-testid="socialContext"]')) continue; // 转推/置顶
          const a = $$('a[href*="/status/"]', art).find((x) => x.querySelector('time'));
          const m = a?.getAttribute('href').match(/^\/([^/]+)\/status\/(\d+)/);
          if (!m || found.has(m[2])) continue;
          found.set(m[2], { handle: m[1], tweetId: m[2], text: txt($('[data-testid="tweetText"]', art)).slice(0, 500) });
        }
      };
      for (let i = 0; i <= maxScrolls; i++) {
        grab();
        if (found.size >= limit || $('[data-testid="emptyState"]')) break;
        window.scrollBy({ top: innerHeight * rand(0.7, 1.3), behavior: 'smooth' });
        await sleep(rand(1500, 3000));
      }
      return { ok: true, tweets: [...found.values()].slice(0, limit) };
    },

    // 粉丝列表里带「关注/回关」按钮（-follow）的就是还没关注回去的；-unfollow / -cancel 是已关注 / 已申请
    async collectFollowers(limit = 20, maxScrolls = 6) {
      const first = await waitFor(() => $('[data-testid="UserCell"]') || $('[data-testid="emptyState"]') || problem(), 25000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!first) return fail('FOLLOWERS_TIMEOUT');
      const found = new Map();
      const grab = () => {
        for (const cell of $$('[data-testid="UserCell"]')) {
          const btn = $('[data-testid$="-follow"]', cell);
          if (!btn) continue;
          let h = ((btn.getAttribute('aria-label') || '').match(/@([A-Za-z0-9_]{1,15})/) || [])[1];
          if (!h) {
            const href = $$('a[href^="/"]', cell).map((x) => x.getAttribute('href')).find((x) => /^\/[A-Za-z0-9_]{1,15}$/.test(x));
            h = href && href.slice(1);
          }
          if (h && !found.has(h.toLowerCase())) found.set(h.toLowerCase(), { handle: h });
        }
      };
      for (let i = 0; i <= maxScrolls; i++) {
        grab();
        if (found.size >= limit || $('[data-testid="emptyState"]')) break;
        window.scrollBy({ top: innerHeight * rand(0.7, 1.3), behavior: 'smooth' });
        await sleep(rand(1500, 3000));
      }
      return { ok: true, users: [...found.values()].slice(0, limit) };
    },

    async like(tweetId) {
      const art = await waitFor(() => articleFor(tweetId) || problem(), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!art) return fail('TWEET_NOT_FOUND');
      if ($('[data-testid="unlike"]', art)) return { ok: true, liked: false, alreadyLiked: true };
      const btn = $('[data-testid="like"]', art);
      if (!btn) return fail('LIKE_BUTTON_NOT_FOUND');
      await click(btn);
      const ok = await waitFor(() => articleFor(tweetId)?.querySelector('[data-testid="unlike"]'), 6000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      return ok ? { ok: true, liked: true } : fail('LIKE_NOT_CONFIRMED', toast());
    },

    async reply(tweetId, text) {
      await waitFor(() => articleFor(tweetId) || problem(), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      const box = await waitFor(() => $('[data-testid="tweetTextarea_0"]'), 15000);
      if (!box) return fail('REPLY_BOX_NOT_FOUND', '可能对方限制了回复');
      box.scrollIntoView({ block: 'center' });
      box.click();
      await sleep(rand(600, 1200));
      const ed = editor();
      if (!ed || !(await insertText(ed, text))) return fail('TEXT_INSERT_FAILED');
      await sleep(rand(1000, 2500));
      const btn = await waitFor(() => enabledBtn('[data-testid="tweetButtonInline"]'), 6000);
      if (!btn) return fail('REPLY_BUTTON_DISABLED');
      await click(btn);
      const done = await waitFor(() => {
        const e = editor();
        return !e || !e.innerText.trim();
      }, 15000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      return done ? { ok: true, replied: true } : fail('REPLY_NOT_CONFIRMED', toast());
    },

    async follow(handle) {
      const h = handle.toLowerCase();
      const find = () => {
        const col = $('[data-testid="primaryColumn"]') || document;
        const btns = $$('[data-testid$="-follow"],[data-testid$="-unfollow"],[data-testid$="-cancel"]', col);
        return (
          btns.find((b) => (b.getAttribute('aria-label') || '').toLowerCase().includes('@' + h)) ||
          $$('[data-testid="placementTracking"] [data-testid$="-follow"],[data-testid="placementTracking"] [data-testid$="-unfollow"]', col)[0] ||
          null
        );
      };
      const btn = await waitFor(() => find() || problem() || ($('[data-testid="emptyState"]') ? 'EMPTY' : null), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!btn) return fail('FOLLOW_BUTTON_NOT_FOUND');
      if (btn === 'EMPTY') return fail('USER_NOT_FOUND');
      if (/-(unfollow|cancel)$/.test(btn.getAttribute('data-testid'))) return { ok: true, followed: false, alreadyFollowing: true };
      await click(btn);
      const ok = await waitFor(() => /-(unfollow|cancel)$/.test(find()?.getAttribute('data-testid') || ''), 8000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      return ok ? { ok: true, followed: true } : fail('FOLLOW_NOT_CONFIRMED', toast());
    },

    async post(text) {
      // 优先找弹窗里的发帖框（/compose/post），找不到再找页面上的（首页顶部输入框）。
      // 不能只看第一个弹窗：新号常有欢迎/提示弹窗叠在上面
      const find = () => $$('[role="dialog"]').map((d) => editor(d)).find(Boolean) || editor(document);
      const ed = await waitFor(() => find() || problem(), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!ed) return fail('COMPOSER_NOT_FOUND');
      ed.click();
      if (!(await insertText(ed, text))) return fail('TEXT_INSERT_FAILED');
      await sleep(rand(1000, 2500));
      const btn = await waitFor(() => enabledBtn('[data-testid="tweetButton"]') || enabledBtn('[data-testid="tweetButtonInline"]'), 6000);
      if (!btn) return fail('POST_BUTTON_DISABLED', '可能超出字数限制');
      await click(btn);
      const done = await waitFor(() => {
        const e = editor();
        return !e || !e.innerText.trim();
      }, 15000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      if (!done) return fail('POST_NOT_CONFIRMED', toast());
      const link = await waitFor(() => $('[data-testid="toast"] a[href*="/status/"]'), 4000);
      return { ok: true, url: link ? new URL(link.getAttribute('href'), location.origin).href : null };
    },
  };

  globalThis.__xa = api;
})();
