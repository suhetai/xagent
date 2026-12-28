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

  // 新版 X 界面（部分账号灰度）去掉了很多 data-testid。下面每个查找都是「旧 testid 优先，找不到再用通用特征」。
  function editor(root = document) {
    const box = root.querySelector('[data-testid="tweetTextarea_0"]');
    if (box) return box.isContentEditable ? box : box.querySelector('[contenteditable="true"]') || box;
    // 新界面：发帖框/回复框是 <form> 里的普通 <textarea>
    return (
      root.querySelector('[contenteditable="true"][role="textbox"]') ||
      root.querySelector('[contenteditable="true"]') ||
      root.querySelector('form textarea') ||
      (root !== document ? root.querySelector('textarea') : null)
    );
  }
  // 输入框里现在的内容（textarea 用 value，富文本用 innerText）
  const edText = (ed) => (ed ? (ed.tagName === 'TEXTAREA' ? ed.value : txt(ed)) : '');

  // 发帖/回复按钮：只在输入框所在的弹窗/表单范围内按文字找，避免点到页面上别的按钮
  const POST_WORDS = ['Post', 'Post all', '发帖', '发布', '全部发布', '發佈', '發文'];
  const REPLY_WORDS = ['Reply', '回复', '回覆'];
  function actionBtn(ed, words) {
    if (!ed) return null;
    let scope = ed.closest('[role="dialog"]') || ed.closest('form');
    if (!scope) {
      scope = ed;
      for (let i = 0; i < 8 && scope.parentElement; i++) scope = scope.parentElement;
    }
    return (
      $$('button,[role="button"]', scope).find(
        (b) => words.includes(txt(b).trim()) && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
      ) || null
    );
  }

  // 关注按钮文字（中英）：先判断「已关注/已申请」，再判断「关注/回关」
  const FOLLOWING_RE = /following|unfollow|pending|正在关注|已关注|取消关注|已请求|已申請/i;
  const FOLLOW_RE = /follow|关注|回关|關注/i;

  // 上传配图：把图片塞进发帖框所在表单的文件输入框，等预览出现
  function composerScope(ed) {
    let scope = ed.closest('[role="dialog"]') || ed.closest('form');
    if (!scope) {
      scope = ed;
      for (let i = 0; i < 8 && scope.parentElement; i++) scope = scope.parentElement;
    }
    return scope;
  }
  const previewCount = (scope) =>
    $$('img', scope).filter((x) => /^blob:|^data:/.test(x.getAttribute('src') || '')).length +
    $$('video', scope).length +
    $$('[data-testid="attachments"] img, [aria-label="Remove media"], [aria-label="删除媒体"], [aria-label="移除媒体"]', scope).length;
  // 视频上传/转码进度：只看输入框以外、文字很短的元素，免得把正文里的「上传中」当成进度
  const uploadBusy = (scope, ed) =>
    $$('span,div,p', scope).some((e) => !e.children.length && !ed.contains(e) && !e.contains(ed) && /^(uploading|processing|正在上传|上传中|正在处理|处理中)/i.test(txt(e).trim()) && txt(e).trim().length < 40);
  const uploadError = (scope, ed) => {
    const e = $$('span,div,p', scope).find((x) => !x.children.length && !ed.contains(x) && txt(x).length < 120 && /upload failed|failed to upload|media.*(failed|could not)|上传失败|无法上传|无法处理/i.test(txt(x)));
    return e ? txt(e).trim() : '';
  };
  async function attachImage(ed, img) {
    const scope = composerScope(ed);
    const input = $('input[type="file"]', scope) || $('[data-testid="fileInput"]', scope) || $('input[type="file"]');
    const isVideo = /^video\//.test(img.type || '');
    if (!input) return fail(isVideo ? 'VIDEO_INPUT_NOT_FOUND' : 'IMAGE_INPUT_NOT_FOUND');
    const bin = atob(img.b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const file = new File([buf], img.name || 'photo.png', { type: img.type || 'image/png' });
    const before = previewCount(scope);
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const ok = await waitFor(() => previewCount(scope) > before, 30000, 500);
    if (!ok) return fail(isVideo ? 'VIDEO_NOT_ATTACHED' : 'IMAGE_NOT_ATTACHED', isVideo ? toast() : '');
    if (isVideo) {
      // 等上传完：连续 5 秒没有「上传中」提示、发送按钮可点，才算好
      let calm = 0;
      const ready = await waitFor(() => {
        if (uploadError(scope, ed)) return 'ERR';
        const btn = enabledBtn('[data-testid="tweetButton"]') || enabledBtn('[data-testid="tweetButtonInline"]') || actionBtn(ed, POST_WORDS);
        calm = !uploadBusy(scope, ed) && btn && previewCount(scope) > before ? calm + 1 : 0;
        return calm >= 5;
      }, 150000, 1000);
      if (ready === 'ERR') return fail('VIDEO_UPLOAD_FAILED', uploadError(scope, ed));
      if (!ready) return fail('VIDEO_UPLOAD_TIMEOUT', '上传没完成，或正文超出这个号的字数上限（长文需要蓝 V）');
    }
    await sleep(rand(1500, 3000)); // 等上传进度走完
    return { ok: true };
  }

  // 帖子：<article>，含形如 /用户名/status/数字 的链接（新界面没有 <time>，时间是链接文字；/analytics 之类带后缀的不算）
  function statusLinks(art) {
    return $$('a[href*="/status/"]', art)
      .map((a) => (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)$/))
      .filter(Boolean)
      .map((m) => ({ handle: m[1], tweetId: m[2] }));
  }
  const tweetArticles = () => $$('article').filter((a) => statusLinks(a).length);
  const tweetTextOf = (art) => txt($('[data-testid="tweetText"]', art) || $('div[lang]', art));

  // 点赞按钮（帖子内）：旧 testid like/unlike；新界面按 aria-label
  function likeState(art) {
    const un = $('[data-testid="unlike"]', art);
    if (un) return { liked: true, btn: un };
    const lk = $('[data-testid="like"]', art);
    if (lk) return { liked: false, btn: lk };
    const b = $$('button,[role="button"]', art).find((x) => /like|喜欢|喜歡|赞/i.test(x.getAttribute('aria-label') || ''));
    if (!b) return null;
    return { liked: /liked|unlike|已喜欢|取消喜欢|已赞/i.test(b.getAttribute('aria-label') || ''), btn: b };
  }

  // X 的输入框是 Draft.js，直接改 DOM 不生效。优先模拟粘贴（支持换行），失败再用 insertText。
  // 先清空输入框：上一次发帖失败时 X 会把文字留在框里（草稿），不清就会接在后面导致超字数
  async function clearEditor(ed) {
    ed.focus();
    await sleep(200);
    if (ed.tagName === 'TEXTAREA') {
      if (!ed.value) return;
      ed.select();
      document.execCommand('delete');
      if (ed.value) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ed, '');
        ed.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else {
      if (!txt(ed).trim()) return;
      document.execCommand('selectAll');
      document.execCommand('delete');
    }
    await sleep(400);
  }

  async function insertText(ed, text) {
    await clearEditor(ed);
    if (ed.tagName === 'TEXTAREA') {
      // 新界面的 <textarea>：用 insertText（会触发 React 的 input 事件），不行就用原生 setter + input 事件
      ed.focus();
      await sleep(300);
      document.execCommand('insertText', false, text);
      await sleep(500);
      if (!ed.value.trim()) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ed, text);
        ed.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(500);
      }
      // 只认完全等于要发的内容，残留草稿没清掉就算失败，不发出去
      return ed.value.trim() === text.trim();
    }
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
    return $$('article').find((a) => statusLinks(a).some((s) => s.tweetId === String(tweetId))) || null;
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
      const first = await waitFor(() => tweetArticles()[0] || $('[data-testid="emptyState"]') || problem(), 25000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!first) return fail('SEARCH_TIMEOUT');
      const found = new Map();
      const grab = () => {
        for (const art of tweetArticles()) {
          if (art.querySelector('[data-testid="socialContext"]')) continue; // 转推/置顶
          // 帖子头部的第一个 /用户名/status/数字 链接就是这条帖子本身（引用的帖子在后面）
          const s = statusLinks(art)[0];
          if (!s || found.has(s.tweetId)) continue;
          found.set(s.tweetId, { handle: s.handle, tweetId: s.tweetId, text: tweetTextOf(art).slice(0, 500) });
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
      // 新界面没有 UserCell：直接找 aria-label 为「Follow back @xx / Follow @xx / 回关 @xx / 关注 @xx」的按钮
      const FB = /^(Follow back|Follow|回关|关注|回關|關注)\s+@([A-Za-z0-9_]{1,15})$/i;
      const fbButtons = () => $$('button,[role="button"]').filter((b) => FB.test((b.getAttribute('aria-label') || '').trim()));
      const first = await waitFor(() => $('[data-testid="UserCell"]') || fbButtons()[0] || $('[data-testid="emptyState"]') || problem(), 25000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!first) return fail('FOLLOWERS_TIMEOUT');
      const found = new Map();
      const grab = () => {
        for (const b of fbButtons()) {
          const h = (b.getAttribute('aria-label') || '').trim().match(FB)[2];
          if (!found.has(h.toLowerCase())) found.set(h.toLowerCase(), { handle: h });
        }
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

    // 诊断用：导出页面结构（标签、role、aria-label、data-testid、可编辑、链接、按钮文字），不含 cookie/存储
    async dumpDom(maxLines = 2000) {
      const out = [];
      const KEEP = ['button', 'a', 'input', 'textarea', 'article', 'header', 'main', 'nav', 'form', 'time', 'section', 'aside'];
      const walk = (el, depth) => {
        if (out.length >= maxLines) return;
        const tag = el.tagName.toLowerCase();
        if (['script', 'style', 'svg', 'noscript', 'link', 'meta', 'img', 'video'].includes(tag)) return;
        const attrs = [];
        for (const a of ['role', 'aria-label', 'data-testid', 'contenteditable', 'href', 'aria-disabled', 'disabled', 'lang']) {
          const v = el.getAttribute(a);
          if (v != null) attrs.push(`${a}="${String(v).slice(0, 60)}"`);
        }
        const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(' ').slice(0, 40);
        const show = attrs.length || own || KEEP.includes(tag);
        if (show) out.push(`${'  '.repeat(Math.min(depth, 40))}<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${own ? ' ' + own : ''}`);
        for (const c of el.children) walk(c, show ? depth + 1 : depth);
      };
      walk(document.body, 0);
      return { ok: true, url: location.href, lines: out.length, dump: out.join('\n') };
    },

    async like(tweetId) {
      const art = await waitFor(() => articleFor(tweetId) || problem(), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!art) return fail('TWEET_NOT_FOUND');
      const st = likeState(art);
      if (!st) return fail('LIKE_BUTTON_NOT_FOUND');
      if (st.liked) return { ok: true, liked: false, alreadyLiked: true };
      await click(st.btn);
      const ok = await waitFor(() => {
        const a = articleFor(tweetId);
        return a && likeState(a)?.liked;
      }, 6000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      return ok ? { ok: true, liked: true } : fail('LIKE_NOT_CONFIRMED', toast());
    },

    async reply(tweetId, text) {
      await waitFor(() => articleFor(tweetId) || problem(), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      const box = await waitFor(() => $('[data-testid="tweetTextarea_0"]') || editor(), 15000);
      if (!box) return fail('REPLY_BOX_NOT_FOUND', '可能对方限制了回复');
      box.scrollIntoView({ block: 'center' });
      box.click();
      await sleep(rand(600, 1200));
      const ed = editor();
      if (!ed || !(await insertText(ed, text))) return fail('TEXT_INSERT_FAILED');
      await sleep(rand(1000, 2500));
      const btn = await waitFor(() => enabledBtn('[data-testid="tweetButtonInline"]') || actionBtn(ed, REPLY_WORDS), 6000);
      if (!btn) return fail('REPLY_BUTTON_DISABLED');
      await click(btn);
      const done = await waitFor(() => {
        // 看刚才输入的那个框：被清空或随弹窗消失 = 发出去了（不能随便找一个框，首页还有个空的输入框）
        return !ed.isConnected || !edText(ed).trim();
      }, 15000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      return done ? { ok: true, replied: true } : fail('REPLY_NOT_CONFIRMED', toast());
    },

    async follow(handle) {
      const h = handle.toLowerCase();
      const find = () => {
        const col = $('[data-testid="primaryColumn"]') || $('main') || document;
        const btns = $$('[data-testid$="-follow"],[data-testid$="-unfollow"],[data-testid$="-cancel"]', col);
        return (
          btns.find((b) => (b.getAttribute('aria-label') || '').toLowerCase().includes('@' + h)) ||
          $$('[data-testid="placementTracking"] [data-testid$="-follow"],[data-testid="placementTracking"] [data-testid$="-unfollow"]', col)[0] ||
          // 新界面：aria-label 里带 @对方handle 的关注按钮（只认带 @handle 的，避免点到「推荐关注」）
          $$('button,[role="button"]', col).find((b) => (b.getAttribute('aria-label') || '').toLowerCase().includes('@' + h) && FOLLOW_RE.test(b.getAttribute('aria-label') + ' ' + txt(b))) ||
          null
        );
      };
      // 已关注 / 已申请的状态：旧 testid 或按文字判断
      const isFollowing = (b) => /-(unfollow|cancel)$/.test(b.getAttribute('data-testid') || '') || FOLLOWING_RE.test((b.getAttribute('aria-label') || '') + ' ' + txt(b));
      const btn = await waitFor(() => find() || problem() || ($('[data-testid="emptyState"]') ? 'EMPTY' : null), 20000);
      const pr = problem();
      if (pr) return fail(pr);
      if (!btn) return fail('FOLLOW_BUTTON_NOT_FOUND');
      if (btn === 'EMPTY') return fail('USER_NOT_FOUND');
      if (isFollowing(btn)) return { ok: true, followed: false, alreadyFollowing: true };
      await click(btn);
      const ok = await waitFor(() => {
        const b = find();
        return b && isFollowing(b);
      }, 8000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      return ok ? { ok: true, followed: true } : fail('FOLLOW_NOT_CONFIRMED', toast());
    },

    async post(text, img = null) {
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
      if (img) {
        const r = await attachImage(ed, img);
        if (!r.ok) return r;
      }
      const btn = await waitFor(() => enabledBtn('[data-testid="tweetButton"]') || enabledBtn('[data-testid="tweetButtonInline"]') || actionBtn(ed, POST_WORDS), img ? 30000 : 6000);
      if (!btn) return fail('POST_BUTTON_DISABLED', '可能超出字数限制');
      await click(btn);
      const done = await waitFor(() => {
        // 看刚才输入的那个框：被清空或随弹窗消失 = 发出去了（不能随便找一个框，首页还有个空的输入框）
        return !ed.isConnected || !edText(ed).trim();
      }, img && /^video\//.test(img.type || '') ? 60000 : 15000);
      const lim = limitHit();
      if (lim) return fail('RATE_LIMITED', lim);
      if (!done) return fail('POST_NOT_CONFIRMED', toast());
      const link = await waitFor(() => $('[data-testid="toast"] a[href*="/status/"]'), 4000);
      return { ok: true, url: link ? new URL(link.getAttribute('href'), location.origin).href : null };
    },
  };

  globalThis.__xa = api;
})();
