/* 排行榜页 */
(function () {
  'use strict';
  const { esc, thumb, wan, delta, int, api, meta: getMeta, params, setParams, seasonsText, renderHeader } = HG;
  renderHeader('rank');

  const $ = id => document.getElementById(id);
  const MOVES = [
    ['', '全部'], ['up', '上升'], ['down', '下降'], ['flat', '持平'], ['new', '新进'], ['new7', '上线 7 天内'], ['back', '回榜']
  ];
  const TYPES = [['', '全部'], ['comic', '漫剧'], ['real', '真人短剧'], ['ai', 'AI短剧']];
  const init = params();
  const state = { board: init.board || 'hot', kind: init.kind || 'all', day: init.day || '', move: init.move || '', type: init.type || '' };
  let meta = null;
  let data = null;

  async function start() {
    $('list').innerHTML = '<div class="loading">加载中…</div>';
    try {
      meta = await getMeta();
    } catch (error) {
      $('list').innerHTML = `<div class="error">${esc(error.message)} <button class="opt" data-retry="meta">重试</button></div>`;
      return;
    }
    await load();
  }

  function boardInfo() {
    return meta.boards.find(b => b.board === state.board) || meta.boards[0];
  }

  function renderTabs() {
    $('board-tabs').innerHTML = meta.boards.map(b =>
      `<button class="tab ${b.board === state.board ? 'active' : ''}" data-board="${b.board}">${esc(b.name)}</button>`).join('');
    const b = boardInfo();
    if (!b.kinds.some(k => k.kind === state.kind)) state.kind = 'all';
    $('kind-tabs').innerHTML = b.kinds.length > 1
      ? b.kinds.map(k => `<button class="tab ${k.kind === state.kind ? 'active' : ''}" data-kind="${k.kind}">${esc(k.name)}</button>`).join('')
      : '';
    $('board-desc').textContent = `${b.name}：${b.desc}。`;
  }

  async function load() {
    renderTabs();
    $('list').innerHTML = '<div class="loading">加载中…</div>';
    try {
      data = await api(`/api/rank?board=${encodeURIComponent(state.board)}&kind=${encodeURIComponent(state.kind)}&day=${encodeURIComponent(state.day)}`);
    } catch (error) {
      $('list').innerHTML = `<div class="error">${esc(error.message)} <button class="opt" data-retry="rank">重试</button></div>`;
      return;
    }
    if (!data.day) {
      $('summary').hidden = true;
      $('filters').hidden = true;
      $('day-select').innerHTML = '';
      $('dropped').classList.remove('show');
      $('list').innerHTML = '<div class="empty">还没有这个榜单的数据。首次启动后几分钟内会自动抓取，可在“数据状态”页查看进度。</div>';
      return;
    }
    $('day-select').innerHTML = data.days.map(d => `<option value="${d}" ${d === data.day ? 'selected' : ''}>${d}</option>`).join('');
    $('summary').hidden = false;
    $('summary').textContent = data.summary;
    renderFilters();
    renderList();
  }

  function renderFilters() {
    const c = data.counts || {};
    const hasPrev = Boolean(data.prevDay);
    $('filters').hidden = false;
    $('move-opts').innerHTML = MOVES.filter(([key]) => hasPrev || key === '' || key === 'new7').map(([key, label]) => {
      const n = key === '' ? data.items.length : c[key] || 0;
      return `<button class="opt ${state.move === key ? 'active' : ''}" data-move="${key}">${label}<span class="count">${n}</span></button>`;
    }).join('') + (hasPrev ? `<button class="opt" data-dropped="1">跌出<span class="count">${c.dropped || 0}</span> ▾</button>` : '');
    const showType = state.kind === 'all';
    $('type-row').hidden = !showType;
    if (showType) {
      $('type-opts').innerHTML = TYPES.map(([key, label]) => {
        const n = key === '' ? data.items.length : c[key] || 0;
        return `<button class="opt ${state.type === key ? 'active' : ''}" data-type="${key}">${label}<span class="count">${n}</span></button>`;
      }).join('');
    }
    $('dropped').innerHTML = data.dropped.length
      ? `<b>跌出榜单（与 ${esc(data.prevDay)} 相比）</b><ol>${data.dropped.map(d => `<li><a href="/series?id=${d.id}">${esc(d.name || d.id)}</a> <span class="result-meta">${esc(d.typeName)} · 上个榜日第 ${d.prevRank} 名</span></li>`).join('')}</ol>`
      : '没有跌出的剧。';
  }

  function moveBadge(it) {
    if (!it.move) return '';
    if (it.move === 'up') return `<span class="move up">升 ${it.moveBy} 位</span>`;
    if (it.move === 'down') return `<span class="move down">降 ${-it.moveBy} 位</span>`;
    if (it.move === 'flat') return '<span class="move flat">持平</span>';
    if (it.move === 'new') return '<span class="move new">新进</span>';
    return '<span class="move back">回榜</span>';
  }

  function metricBoxes(it) {
    const boxes = [];
    if (data.board === 'hot' || data.board === 'new') boxes.push(['热度', wan(it.heat), delta(it.heatDelta)]);
    else if (data.board !== 'prestige' && data.board !== 'followed') boxes.push([data.metric, wan(it.metric), '<span class="d">官方榜值</span>']);
    boxes.push(['收藏', wan(it.favorites), delta(it.favDelta)]);
    boxes.push(['点赞', wan(it.likes), '<span class="d">累计</span>']);
    boxes.push(['评分', it.rating ? Number(it.rating).toFixed(1) : '—', `<span class="d">${it.ratingCount ? `${int(it.ratingCount)} 人评分` : '暂无人评'}</span>`]);
    if (boxes.length < 4) boxes.push(['分享', wan(it.shares), '<span class="d">累计</span>']);
    return `<div class="metrics">${boxes.slice(0, 4).map(([k, v, d]) => `<div class="metric"><div class="k">${esc(k)}</div><div class="v">${v}</div>${d}</div>`).join('')}</div>`;
  }

  function card(it) {
    const g = it.group;
    const parts = [];
    if (it.typeName) parts.push(`<span>${esc(it.typeName)}</span>`);
    if (g && g.multi) {
      parts.push(`<span>${seasonsText(g)}</span>`);
      if (it.episodes) parts.push(`<span>本季 ${int(it.episodes)} 集</span>`);
    } else if (it.episodes) {
      parts.push(`<span>${int(it.episodes)} 集</span>`);
    }
    if (it.onlineDays) parts.push(`<span>上线 ${it.onlineDays} 天</span>`);
    else if (data.board === 'subscribe') parts.push('<span>待上线</span>');
    if (it.finished === 0) parts.push('<span>连载中</span>');
    const badges = [
      ...it.statusTags.map(t => `<span class="badge red">${esc(t)}</span>`),
      g && g.multi ? `<span class="badge dark">共${g.seasonsOfficial || g.seasonsFound}季</span>` : '',
      it.offline ? '<span class="badge gray">已下架</span>' : ''
    ].join('');
    const top = it.rank <= 3 ? `top${it.rank}` : '';
    return `
      <article class="card with-thumb">
        <div class="rank-col"><div class="rank-no ${top}">${it.rank}</div>${moveBadge(it)}</div>
        ${thumb(it.cover, `/series?id=${it.id}`)}
        <div>
          <div class="title-line"><h2 class="title"><a href="/series?id=${it.id}">${esc(it.name || it.id)}</a></h2>${badges}</div>
          <div class="meta">${parts.join('')}</div>
          ${metricBoxes(it)}
          ${it.intro ? `<div class="intro">“${esc(it.intro)}”</div>` : ''}
          ${it.novel ? `<div class="novel">原著《${esc(it.novel)}》</div>` : ''}
          <div class="tags">
            ${it.tags.map(t => `<a class="tag" href="/scan?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}
            <span class="spacer"></span>
            <span class="onboard">在榜 ${it.daysOnBoard}${it.daysPlus ? '+' : ''} 天</span>
          </div>
        </div>
      </article>`;
  }

  function renderList() {
    let items = data.items;
    if (state.move === 'new7') items = items.filter(it => it.onlineDays != null && it.onlineDays <= 7);
    else if (state.move) items = items.filter(it => it.move === state.move);
    if (state.type && state.kind === 'all') items = items.filter(it => it.type === state.type);
    $('list').innerHTML = items.length ? items.map(card).join('') : '<div class="empty">没有符合条件的剧</div>';
  }

  document.addEventListener('click', event => {
    const el = event.target.closest('button');
    if (!el) return;
    if (el.dataset.retry) {
      return el.dataset.retry === 'meta' ? start() : load();
    } else if (el.dataset.board) {
      state.board = el.dataset.board;
      state.kind = 'all';
      state.day = '';
      state.move = '';
      state.type = '';
    } else if (el.dataset.kind) {
      state.kind = el.dataset.kind;
      state.day = '';
      state.type = '';
    } else if (el.dataset.move !== undefined) {
      state.move = el.dataset.move;
      setParams(state, true);
      renderFilters();
      return renderList();
    } else if (el.dataset.type !== undefined) {
      state.type = el.dataset.type;
      setParams(state, true);
      renderFilters();
      return renderList();
    } else if (el.dataset.dropped) {
      return $('dropped').classList.toggle('show');
    } else return;
    setParams(state);
    load();
  });

  $('day-select').addEventListener('change', event => {
    state.day = event.target.value;
    setParams(state);
    load();
  });

  window.addEventListener('popstate', () => {
    Object.assign(state, { board: 'hot', kind: 'all', day: '', move: '', type: '' }, params());
    load();
  });

  start();
})();
