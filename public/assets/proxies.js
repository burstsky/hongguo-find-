(function () {
  'use strict';
  const { esc } = HG;
  const panel = document.getElementById('proxy-panel');
  const DIRECT_ID = 'direct';
  const authBox = document.getElementById('proxy-auth');
  const adminControls = document.getElementById('proxy-admin-controls');
  const controls = document.getElementById('proxy-edit-controls');
  const readonly = document.getElementById('proxy-readonly');
  const loginForm = document.getElementById('proxy-login');
  const username = document.getElementById('proxy-username');
  const password = document.getElementById('proxy-password');
  const logoutButton = document.getElementById('proxy-logout');
  const summary = document.getElementById('proxy-summary');
  const poolCheck = document.getElementById('proxy-pool-check');
  const list = document.getElementById('proxy-list');
  const input = document.getElementById('proxy-input');
  const message = document.getElementById('proxy-message');
  const usePool = document.getElementById('proxy-use-pool');
  const checkAll = document.getElementById('proxy-check-all');
  const progress = document.getElementById('proxy-progress');
  const results = new Map();
  const reasons = new Map([
    ['ENOTFOUND', '域名解析失败'], ['ECONNREFUSED', '连接被拒绝'],
    ['UND_ERR_PRX_CONN', '代理隧道建立失败'], ['ECONNRESET', '连接被重置'],
    ['UND_ERR_CONNECT_TIMEOUT', '连接超时']
  ]);
  let saved = [];
  let connectionMode = 'direct';
  let currentPoolCheck = null;
  let readOnly = false;
  let checkingAll = false;
  let stopRequested = false;

  async function request(body) {
    const response = await fetch('/api/admin/proxies', {
      credentials: 'same-origin',
      method: body ? 'POST' : 'GET',
      headers: body && { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (response.status === 401 || response.status === 403) {
      return null;
    }
    const state = await response.json();
    if (!response.ok) throw new Error(state.error || `请求失败（HTTP ${response.status}）`);
    return state;
  }

  function notify(text, failed = false) {
    message.textContent = text;
    message.classList.toggle('fail', failed);
  }

  function connectionText(mode, active, proxies) {
    const activeId = mode === 'direct' ? DIRECT_ID : active;
    const current = proxies.find(item => item.id === activeId);
    if (mode === 'pool') return `代理池运行 · 当前队首 ${current?.url || '—'} · 失败节点移到队尾`;
    if (mode === 'fixed') return `固定代理 ${current?.url || '—'}`;
    return '直连';
  }

  function showEditing() {
    readOnly = false;
    authBox.hidden = true;
    adminControls.hidden = false;
    controls.hidden = false;
    readonly.hidden = true;
  }

  function showLogin() {
    readOnly = true;
    results.clear();
    authBox.hidden = false;
    adminControls.hidden = true;
    controls.hidden = true;
    readonly.hidden = false;
  }

  async function loadPublicState() {
    const response = await fetch('/api/status', { credentials: 'same-origin' });
    const status = await response.json();
    if (!response.ok) throw new Error(status.error || `请求失败（HTTP ${response.status}）`);
    if (!status.proxy) throw new Error('状态接口没有返回代理池信息');
    renderReadOnly(status.proxy);
  }

  function renderPoolCheck(check) {
    if (check !== undefined) currentPoolCheck = check;
    if (!currentPoolCheck) {
      poolCheck.textContent = `定时任务开始前会检测直连和全部代理，并按延迟排序 · 共 ${saved.length || '—'} 个连接`;
      return;
    }
    const counts = `成功 ${currentPoolCheck.success} · 失败 ${currentPoolCheck.failed}`;
    if (currentPoolCheck.running) {
      const current = currentPoolCheck.current?.length ? ` · 正在检测 ${currentPoolCheck.current.join('、')}` : '';
      poolCheck.textContent = `测速中 ${currentPoolCheck.done}/${currentPoolCheck.total} · ${counts}${current}`;
      return;
    }
    const at = currentPoolCheck.finishedAt
      ? new Date(currentPoolCheck.finishedAt).toLocaleString('zh-CN', { hour12: false })
      : '—';
    poolCheck.textContent = `最近测速 ${at} · ${counts} · 成功节点已按延迟从低到高排序`;
  }

  function render({ mode, active, proxies, poolOrder, check }) {
    showEditing();
    if (check !== undefined) currentPoolCheck = check;
    connectionMode = mode;
    const all = [{ id: DIRECT_ID, url: '直连' }, ...proxies];
    const byId = new Map(all.map(item => [item.id, item]));
    saved = mode === 'pool' && Array.isArray(poolOrder)
      ? poolOrder.map(id => byId.get(id)).filter(Boolean)
      : all;
    summary.textContent = `${connectionText(mode, active, saved)} · 已保存 ${proxies.length} 个代理，共 ${saved.length} 个连接`;
    const checked = new Map((currentPoolCheck?.results || []).map(item => [item.id, item]));
    list.innerHTML = saved.map(({ id, url }) => {
      const selected = id === (mode === 'direct' ? DIRECT_ID : active);
      const result = results.get(id);
      const automatic = checked.get(id);
      const shown = result || (automatic && {
        style: automatic.ok ? 'pass' : 'fail',
        text: automatic.ok ? `${automatic.latencyMs} 毫秒` : (automatic.error || '检测失败')
      });
      const badge = mode === 'pool' ? '当前队首' : '使用中';
      return `<li data-id="${esc(id)}">
        <span class="proxy-name">${esc(url)}${selected ? `<span class="badge dark">${badge}</span>` : ''}</span>
        <output class="${shown?.style || ''}">${esc(shown?.text)}</output>
        <span class="proxy-actions">
          <button class="btn" data-action="check" ${shown?.pending ? 'disabled' : ''}>检测</button>
          ${selected ? '' : `<button class="btn" data-action="select">${id === DIRECT_ID ? '切回直连' : '固定使用'}</button>`}
          ${selected || id === DIRECT_ID ? '' : '<button class="btn" data-action="remove">删除</button>'}
        </span>
      </li>`;
    }).join('');
    renderPoolCheck();
    refreshControls();
  }

  function renderReadOnly({ mode, active, currentPosition, total, proxies, check }) {
    showLogin();
    saved = proxies;
    if (check !== undefined) currentPoolCheck = check;
    panel.hidden = false;
    const position = currentPosition
      ? `${mode === 'pool' ? '队首' : '当前节点'} ${currentPosition}/${total}`
      : `共 ${total} 个`;
    summary.textContent = `${connectionText(mode, active, proxies)} · ${position}`;
    const checked = new Map((currentPoolCheck?.results || []).map(item => [item.id, item]));
    list.innerHTML = proxies.length ? proxies.map(({ id, url, position }) => {
      const selected = id === active;
      const badge = mode === 'pool' ? '当前队首' : '使用中';
      const automatic = checked.get(id);
      const resultClass = automatic ? (automatic.ok ? 'pass' : 'fail') : '';
      const resultText = automatic ? (automatic.ok ? `${automatic.latencyMs} 毫秒` : (automatic.error || '检测失败')) : '';
      return `<li data-id="${esc(id)}">
        <span class="proxy-position">#${position}</span>
        <span class="proxy-name">${esc(url)}${selected ? `<span class="badge dark">${badge}</span>` : ''}</span>
        <output class="${resultClass}">${esc(resultText)}</output>
      </li>`;
    }).join('') : '<li><span class="proxy-name">尚未添加代理</span></li>';
    renderPoolCheck();
  }

  function refreshControls() {
    const pending = [...results.values()].some(result => result.pending);
    usePool.disabled = controls.disabled || pending || connectionMode === 'pool';
    checkAll.disabled = checkingAll ? stopRequested : !saved.length || controls.disabled || pending;
    checkAll.textContent = stopRequested ? '正在停止' : checkingAll ? '停止检测' : '全部检测';
  }

  async function update(body) {
    controls.disabled = true;
    refreshControls();
    notify('');
    try {
      const state = await request(body);
      if (!state) {
        await loadPublicState();
        notify('管理员登录已失效，请重新登录', true);
        return;
      }
      if (body?.action === 'remove') results.delete(body.id);
      if (body?.action === 'remove' || state.added) progress.textContent = '检测轮询未开始';
      render(state);
      if (body?.action === 'add') {
        input.value = '';
        notify(state.added ? `已添加 ${state.added} 个代理` : '没有新增代理，地址已存在');
      }
      if (body?.action === 'pool') notify('已切换到代理池；请求失败的队首节点会移到队尾');
      panel.hidden = false;
    } catch (error) {
      panel.hidden = false;
      panel.open = true;
      notify(error.message, true);
    } finally {
      controls.disabled = false;
      refreshControls();
    }
  }

  function showResult(id, result) {
    const row = [...list.children].find(item => (item.dataset.id || null) === id);
    if (!row) return;
    results.set(id, result);
    const output = row.querySelector('output');
    row.querySelector('[data-action="check"]').disabled = Boolean(result.pending);
    output.className = result.style || '';
    output.textContent = result.text;
  }

  async function check(id) {
    showResult(id, { pending: true, text: '检测中…' });
    refreshControls();
    try {
      const data = await request({ action: 'check', id });
      if (!data) {
        await loadPublicState();
        notify('管理员登录已失效，请重新登录', true);
        return;
      }
      if (!data.ok) throw new Error(data.error || '未能连接');
      showResult(id, { style: 'pass', text: `可用 · ${data.latencyMs} 毫秒` });
      return true;
    } catch (error) {
      const reason = reasons.get(error.message) || '检测失败';
      showResult(id, { style: 'fail', text: `${reason} · ${error.message}` });
      return false;
    } finally {
      refreshControls();
    }
  }

  checkAll.addEventListener('click', async () => {
    if (checkingAll) {
      stopRequested = true;
      refreshControls();
      return;
    }
    checkingAll = true;
    controls.disabled = true;
    let passed = 0;
    let done = 0;
    const counts = () => `成功 ${passed} · 失败 ${done - passed}`;
    try {
      for (const { id, url } of saved) {
        progress.textContent = `轮询检测 ${done + 1}/${saved.length} · ${url} · ${counts()}`;
        const ok = await check(id);
        if (ok === undefined) return;
        done++;
        if (ok) passed++;
        if (stopRequested) break;
      }
      const status = done === saved.length ? '完成' : '已停止';
      progress.textContent = `检测轮询${status} ${done}/${saved.length} · ${counts()}`;
    } finally {
      checkingAll = false;
      stopRequested = false;
      controls.disabled = false;
      refreshControls();
    }
  });

  usePool.addEventListener('click', () => update({ action: 'pool' }));

  loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = loginForm.querySelector('button[type="submit"]');
    button.disabled = true;
    notify('');
    try {
      const response = await fetch('/api/admin/login', {
        credentials: 'same-origin',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.value, password: password.value })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `登录失败（HTTP ${response.status}）`);
      password.value = '';
      const state = await request();
      if (!state) throw new Error('登录成功但会话未生效');
      render(state);
      notify(`管理员 ${result.username} 已登录`);
    } catch (error) {
      password.value = '';
      notify(error.message, true);
    } finally {
      button.disabled = false;
    }
  });

  logoutButton.addEventListener('click', async () => {
    logoutButton.disabled = true;
    try {
      await fetch('/api/admin/logout', {
        credentials: 'same-origin',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      await loadPublicState();
      password.value = '';
      notify('已退出管理员登录');
    } catch (error) {
      notify(error.message, true);
    } finally {
      logoutButton.disabled = false;
    }
  });

  list.addEventListener('click', event => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const row = button.closest('li');
    const id = row.dataset.id || null;
    const action = button.dataset.action;
    if (action === 'check') return check(id);
    update({ action, id });
  });

  document.getElementById('proxy-add').addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value;
    if (!text.trim()) return notify('请输入代理地址', true);
    // 订阅链接和账号信息不应离开浏览器。地址解析与去重由服务端负责。
    const unsafe = text.split('\n').findIndex(line => /[@/?#\\]/.test(line.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '')));
    if (unsafe >= 0) return notify(`第 ${unsafe + 1} 行包含凭据、路径或订阅信息，请只填写代理地址和端口`, true);
    update({ action: 'add', text });
  });

  document.addEventListener('hg:status', event => {
    if (event.detail?.proxy) {
      renderPoolCheck(event.detail.proxy.check);
      if (readOnly) renderReadOnly(event.detail.proxy);
    }
  });

  async function initialize() {
    try {
      const state = await request();
      if (state) {
        render(state);
        panel.hidden = false;
        return;
      }
      await loadPublicState();
    } catch (error) {
      panel.hidden = false;
      panel.open = true;
      notify(error.message, true);
    }
  }

  initialize();
})();
