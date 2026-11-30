const $ = (id) => document.getElementById(id);

async function load() {
  const c = await chrome.storage.local.get(['serverUrl', 'token', 'enabled']);
  let lc = {};
  try {
    const r = await fetch(chrome.runtime.getURL('local-config.json'), { cache: 'no-store' });
    if (r.ok) lc = await r.json();
  } catch {}
  $('serverUrl').value = c.serverUrl || '';
  $('serverUrl').placeholder = lc.serverUrl || 'http://127.0.0.1:7777';
  $('token').value = c.token || '';
  $('token').placeholder = lc.token ? '已从本地配置读取，留空即可' : '';
  $('enabled').checked = c.enabled !== false;
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  return s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.round(s / 60)} 分钟前` : s < 86400 ? `${(s / 3600).toFixed(1)} 小时前` : `${(s / 86400).toFixed(1)} 天前`;
}

async function showStatus() {
  const { status = {} } = await chrome.storage.local.get('status');
  const t = (ts) => (ts ? new Date(ts).toLocaleTimeString() : '-');
  $('status').textContent = [
    `插件版本：${chrome.runtime.getManifest().version}`,
    `状态：${status.state || '-'}`,
    `工作标签：${status.workTabUrl || '-'}`,
    `X 账号：${status.handle ? '@' + status.handle : '-'}${status.problem ? '（' + status.problem + '）' : ''}`,
    `上次轮询：${status.lastPoll ? new Date(status.lastPoll).toLocaleString('zh-CN', { hour12: false }) + '（' + ago(status.lastPoll) + '）' : '-'}`,
    `当前任务：${status.current || '无'}`,
    `上个任务：${status.lastTask || '-'}`,
    status.lastError ? `错误：${status.lastError}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

$('save').onclick = async () => {
  await chrome.storage.local.set({
    serverUrl: $('serverUrl').value.trim(), // 留空 = 用本地配置 / 默认地址
    token: $('token').value.trim(),
    enabled: $('enabled').checked,
  });
  $('save').textContent = '已保存';
  setTimeout(() => ($('save').textContent = '保存'), 1200);
  if (!$('enabled').checked) chrome.runtime.sendMessage({ type: 'abortNow' });
  else chrome.runtime.sendMessage({ type: 'pollNow' });
};

// 停止：中止当前任务并暂停本插件（取消勾选「启用 Agent」），重新勾选并保存即可恢复
$('stop').onclick = async () => {
  await chrome.storage.local.set({ enabled: false });
  $('enabled').checked = false;
  const r = await chrome.runtime.sendMessage({ type: 'abortNow' });
  $('stop').textContent = r?.hadTask ? '已停止当前任务' : '已暂停';
  setTimeout(() => ($('stop').textContent = '停止'), 2000);
};

$('poll').onclick = () => {
  $('poll').textContent = '轮询中…';
  chrome.runtime.sendMessage({ type: 'pollNow' }, () => ($('poll').textContent = '立即轮询'));
};

load();
showStatus();
setInterval(showStatus, 2000);
