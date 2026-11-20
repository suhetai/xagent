const $ = (id) => document.getElementById(id);

async function load() {
  const c = await chrome.storage.local.get(['serverUrl', 'token', 'enabled']);
  $('serverUrl').value = c.serverUrl || 'http://127.0.0.1:7777';
  $('token').value = c.token || '';
  $('enabled').checked = c.enabled !== false;
}

async function showStatus() {
  const { status = {} } = await chrome.storage.local.get('status');
  const t = (ts) => (ts ? new Date(ts).toLocaleTimeString() : '-');
  $('status').textContent = [
    `状态：${status.state || '-'}`,
    `X 账号：${status.handle ? '@' + status.handle : '-'}${status.problem ? '（' + status.problem + '）' : ''}`,
    `上次轮询：${t(status.lastPoll)}`,
    `当前任务：${status.current || '无'}`,
    `上个任务：${status.lastTask || '-'}`,
    status.lastError ? `错误：${status.lastError}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

$('save').onclick = async () => {
  await chrome.storage.local.set({
    serverUrl: $('serverUrl').value.trim() || 'http://127.0.0.1:7777',
    token: $('token').value.trim(),
    enabled: $('enabled').checked,
  });
  $('save').textContent = '已保存';
  setTimeout(() => ($('save').textContent = '保存'), 1200);
  chrome.runtime.sendMessage({ type: 'pollNow' });
};

$('poll').onclick = () => {
  $('poll').textContent = '轮询中…';
  chrome.runtime.sendMessage({ type: 'pollNow' }, () => ($('poll').textContent = '立即轮询'));
};

load();
showStatus();
setInterval(showStatus, 2000);
