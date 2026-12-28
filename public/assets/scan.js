/* 短剧大全页：多季合并 */
(function () {
  'use strict';
  const { esc, thumb, wan, delta, int, api, renderHeader } = HG;
  renderHeader('scan');
  const $ = id => document.getElementById(id);

  const OPTIONS = {
    type: [['', '全部'], ['comic', '漫剧'], ['real', '真人短剧'], ['ai', 'AI短剧'], ['unknown', '未分类']],
    online: [['', '全部'], ['1-3', '1–3 天'], ['4-7', '4–7 天'], ['8-14', '8–14 天'], ['15-30', '15–30 天'], ['31-60', '31–60 天'], ['61-365', '61 天–1 年'], ['366-', '1 年以上']],
    episodes: [['', '全部'], ['0-300', '0–300 集'], ['301-600', '301–600 集'], ['601-1000', '601–1000 集']],
    multi: [['', '全部'], ['1', '多季'], ['0', '单季']],
    novel: [['', '全部'], ['1', '有原著'], ['0', '无原著']],
    status: [['', '全部'], ['finished', '已完结'], ['ongoing', '连载中'], ['upcoming', '待上线']]
  };
  const KEYS = ['q', 'type', 'online', 'episodes', 'multi', 'novel', 'status', 'sort', 'offline', 'page'];
  const DEFAULT_SUBGENRES = ['揭露阴谋', '经营奋斗', '友情岁月', '直爽女主', '群像'];
  let state = {};
  let genreOptions = [];
  let subGenreOptions = [];
  let subGenreQuery = '';

  function readState() {
    const p = new URLSearchParams(location.search);
    state = Object.fromEntries(KEYS.map(k => [k, p.get(k) || '']));
    state.genres = [...new Set(p.getAll('genre').map(tag => tag.trim()).filter(Boolean))];
    state.tags = [...new Set(p.getAll('tag').map(tag => tag.trim()).filter(Boolean))];
    if (!state.sort) state.sort = 'rec';
    subGenreQuery = '';
    $('q').value = state.q;
    $('sort').value = state.sort;
    $('offline').checked = state.offline !== '0';
    const subGenreSearch = $('subgenre-search');
    if (subGenreSearch) subGenreSearch.value = '';
  }

  function renderOptions() {
    for (const el of document.querySelectorAll('.opts[data-key]')) {
      const key = el.dataset.key;
      if (key === 'genre') {
        const list = [['', '全部'], ...genreOptions.map(tag => [tag, tag])];
        for (const tag of state.genres) if (!genreOptions.includes(tag)) list.push([tag, tag]);
        el.innerHTML = list.map(([v, label]) => {
          const active = v ? state.genres.includes(v) : state.genres.length === 0;
          return `<button class="opt ${active ? 'active' : ''}" data-key="genre" data-value="${esc(v)}">${esc(label)}</button>`;
        }).join('');
        continue;
      }
      if (key === 'episodes') {
        const preset = OPTIONS.episodes.some(([value]) => value && value === state.episodes);
        el.innerHTML = OPTIONS.episodes.map(([v, label]) => `<button class="opt ${state.episodes === v ? 'active' : ''}" data-key="episodes" data-value="${v}">${label}</button>`).join('')
          + `<input class="tag-input filter-input" id="episodes-custom" value="${esc(preset ? '' : state.episodes)}" placeholder="自定义：>500 或 300-600" inputmode="text">`
          + '<button class="btn filter-apply" data-action="episodes-apply">应用</button>';
        continue;
      }
      el.innerHTML = OPTIONS[key].map(([v, label]) => `<button class="opt ${state[key] === v ? 'active' : ''}" data-key="${key}" data-value="${v}">${label}</button>`).join('');
    }
    renderSubGenres();
  }

  function renderSubGenres() {
    const el = $('subgenre-opts');
    if (!el) return;
    const all = subGenreOptions.map(item => item.label);
    const defaults = DEFAULT_SUBGENRES.filter(tag => all.includes(tag));
    const matched = subGenreQuery
      ? all.filter(tag => tag.includes(subGenreQuery))
      : [...defaults, ...all.slice(0, 60)];
    const visible = [...new Set([...state.tags, ...matched])];
    const list = [['', '全部'], ...visible.map(tag => [tag, tag])];
    el.innerHTML = list.map(([v, label]) => {
      const active = v ? state.tags.includes(v) : state.tags.length === 0;
      return `<button class="opt ${active ? 'active' : ''}" data-key="subgenre" data-value="${esc(v)}">${esc(label)}</button>`;
    }).join('');
  }

  function query() {
    const sp = new URLSearchParams();
    for (const k of KEYS) if (state[k]) sp.set(k, state[k]);
    for (const genre of state.genres) sp.append('genre', genre);
    for (const tag of state.tags) sp.append('tag', tag);
    return sp.toString();
  }

  function syncUrl() {
    const qs = query();
    history.pushState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
  }

  function seasonChips(item) {
    if (!item.multi || !item.seasons.length) return '';
    const max = 12;
    const chip = s => `<a class="season-chip ${s.upcoming ? 'upcoming' : ''} ${s.offline ? 'offline' : ''}" href="/series?id=${s.id}" title="${esc(s.name)}">${esc(s.label)} <b>${s.upcoming ? '待上线' : `${int(s.episodes)}集`}</b></a>`;
    const head = item.seasons.slice(0, max).map(chip).join('');
    const rest = item.seasons.length > max ? `<span class="more" hidden>${item.seasons.slice(max).map(chip).join('')}</span><button class="more-btn" data-more="1">展开全部 ${item.seasons.length} 季</button>` : '';
    return `<div class="seasons">${head}${rest}</div>`;
  }

  function card(item) {
    const parts = [];
    if (item.typeName) parts.push(`<span>${esc(item.typeName)}</span>`);
    if (item.multi) {
      const official = item.seasonsOfficial;
      const found = item.seasonsFound;
      parts.push(official && found < official
        ? `<span>已收录 ${found}/${official} 季 · 共 <b class="total-eps num">${int(item.totalEpisodes)}</b> 集（补全中）</span>`
        : `<span>全 ${official || found} 季 · 共 <b class="total-eps num">${int(item.totalEpisodes)}</b> 集</span>`);
      if (item.latestEpisodes) parts.push(`<span>最新一季 ${int(item.latestEpisodes)} 集</span>`);
    } else if (item.totalEpisodes) {
      parts.push(`<span>${int(item.totalEpisodes)} 集</span>`);
    }
    if (item.onlineDays) parts.push(`<span>${item.multi ? '最新季' : ''}上线 ${item.visibleEst ? '约 ' : ''}${int(item.onlineDays)} 天</span>`);
    const badges = [
      item.recScore != null && state.sort === 'rec' ? `<span class="badge">推荐 ${Number(item.recScore).toFixed(1)}</span>` : '',
      item.multi ? `<span class="badge dark">共${item.seasonsOfficial || item.seasonsFound}季</span>` : '',
      item.upcoming ? '<span class="badge warn">待上线</span>' : item.finished === 0 ? '<span class="badge warn">连载中</span>' : '',
      item.offline ? '<span class="badge gray">已下架</span>' : ''
    ].join('');
    const useD7 = state.sort === 'rec' || /_d7$/.test(state.sort);
    const hd = useD7 ? item.heatD7 : item.heatD1;
    const fd = useD7 ? item.favD7 : item.favD1;
    const ld = useD7 ? item.likeD7 : item.likeD1;
    const dl = useD7 ? '近 7 天' : '日增';
    return `
      <article class="card no-rank">
        ${thumb(item.cover, `/series?id=${item.latestId}`)}
        <div>
          <div class="title-line"><h2 class="title"><a href="/series?id=${item.latestId}">${esc(item.title)}</a></h2>${badges}</div>
          <div class="meta">${parts.join('')}</div>
          ${seasonChips(item)}
          <div class="metrics">
            <div class="metric"><div class="k">热度${item.multi ? '（各季中位数）' : ''}</div><div class="v">${wan(item.heat)}</div><span class="d">${dl} </span>${delta(hd)}</div>
            <div class="metric"><div class="k">收藏${item.multi ? '（各季中位数）' : ''}</div><div class="v">${wan(item.favorites)}</div><span class="d">${dl} </span>${delta(fd)}</div>
            <div class="metric"><div class="k">点赞${item.multi ? '（各季中位数）' : ''}</div><div class="v">${wan(item.likes)}</div><span class="d">${dl} </span>${delta(ld)}</div>
            <div class="metric"><div class="k">评分</div><div class="v">${item.rating ? Number(item.rating).toFixed(1) : '—'}</div><span class="d">${item.ratingCount ? `${int(item.ratingCount)} 人评分` : '暂无人评'}</span></div>
          </div>
          ${recommendationEvidence(item)}
          ${item.intro ? `<div class="intro">“${esc(item.intro)}”</div>` : ''}
          ${item.novel ? `<div class="novel">原著《${esc(item.novel)}》</div>` : ''}
          <div class="tags">${item.tags.map(t => `<a class="tag" href="/scan?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}</div>
        </div>
      </article>`;
  }

  function recommendationEvidence(item) {
    const evidence = item.recDiagnostics;
    if (state.sort !== 'rec' || !evidence) return '';
    const rating = evidence.rating.known ? '评分已观测' : '暂无评分依据';
    const labels = { heat: '热度', favorites: '收藏', likes: '点赞' };
    const coverage = Object.entries(evidence.trends).map(([key, trend]) =>
      `${labels[key]} ${trend.known ? `${trend.observedSeasons}/${trend.totalSeasons}季${trend.calibrated ? '' : '（待校准）'}` : '未观测'}`).join(' · ');
    return `<div class="result-meta">${rating} · 七日覆盖：${coverage}</div>`;
  }

  function renderPager(data) {
    if (data.pages <= 1) return ($('pager').innerHTML = '');
    const page = data.page;
    const last = Math.min(data.pages, 500);
    const nums = new Set([1, last, page - 2, page - 1, page, page + 1, page + 2].filter(n => n >= 1 && n <= last));
    let html = `<button data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>`;
    let prev = 0;
    for (const n of [...nums].sort((a, b) => a - b)) {
      if (n - prev > 1) html += '<button disabled>…</button>';
      html += `<button data-page="${n}" class="${n === page ? 'active' : ''}">${n}</button>`;
      prev = n;
    }
    html += `<button data-page="${page + 1}" ${page >= last ? 'disabled' : ''}>下一页</button>`;
    $('pager').innerHTML = html;
  }

  async function load(push = false) {
    if (push) syncUrl();
    renderOptions();
    $('list').innerHTML = '<div class="loading">加载中…</div>';
    try {
      const data = await api(`/api/scan?${query()}`);
      const cutoff = state.sort === 'rec' && data.recommendation?.deltaDay ? ` · 七日数据截至 ${data.recommendation.deltaDay}` : '';
      $('result-meta').textContent = `共 ${int(data.total)} 部（多季已合并）${cutoff}`;
      $('list').innerHTML = data.items.length
        ? data.items.map(card).join('')
        : '<div class="empty">没有找到符合条件的剧。<br>本地库还在补全中的话，可稍后再试，或到“数据状态”页查看进度。</div>';
      renderPager(data);
    } catch (error) {
      $('list').innerHTML = `<div class="error">${esc(error.message)}</div>`;
    }
  }

  document.addEventListener('click', event => {
    const btn = event.target.closest('button');
    if (!btn) return;
    if (btn.dataset.action === 'episodes-apply') {
      state.episodes = $('episodes-custom').value.trim();
      state.page = '';
      load(true);
    } else if (btn.dataset.key === 'genre') {
      const genre = btn.dataset.value;
      if (!genre) state.genres = [];
      else if (state.genres.includes(genre)) state.genres = state.genres.filter(value => value !== genre);
      else state.genres = [...state.genres, genre];
      state.page = '';
      load(true);
    } else if (btn.dataset.key === 'subgenre') {
      const tag = btn.dataset.value;
      if (!tag) state.tags = [];
      else if (state.tags.includes(tag)) state.tags = state.tags.filter(value => value !== tag);
      else state.tags = [...state.tags, tag];
      state.page = '';
      load(true);
    } else if (btn.dataset.key) {
      state[btn.dataset.key] = btn.dataset.value;
      state.page = '';
      load(true);
    } else if (btn.dataset.page) {
      state.page = btn.dataset.page === '1' ? '' : btn.dataset.page;
      load(true);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (btn.dataset.more) {
      btn.previousElementSibling.hidden = false;
      btn.remove();
    }
  });

  document.addEventListener('keydown', event => {
    if (event.target.id === 'subgenre-search' && event.key === 'Enter') {
      event.preventDefault();
      const value = event.target.value.trim().slice(0, 30);
      const tag = subGenreOptions.find(item => item.label === value)?.label || value;
      if (tag && !state.tags.includes(tag)) state.tags = [...state.tags, tag];
      subGenreQuery = '';
      event.target.value = '';
      state.page = '';
      load(true);
    } else if (event.target.id === 'episodes-custom' && event.key === 'Enter') {
      event.preventDefault();
      state.episodes = event.target.value.trim();
      state.page = '';
      load(true);
    }
  });

  $('subgenre-search').addEventListener('input', event => {
    subGenreQuery = event.target.value.trim();
    renderSubGenres();
  });

  $('search-form').addEventListener('submit', event => {
    event.preventDefault();
    state.q = $('q').value.trim();
    state.page = '';
    load(true);
  });
  $('sort').addEventListener('change', () => {
    state.sort = $('sort').value;
    state.page = '';
    load(true);
  });
  $('offline').addEventListener('change', () => {
    state.offline = $('offline').checked ? '' : '0';
    state.page = '';
    load(true);
  });
  window.addEventListener('popstate', () => {
    readState();
    load();
  });
  window.addEventListener('hg:meta', event => {
    const g = event.detail.genres || {};
    const seen = new Set();
    genreOptions = [];
    for (const type of ['comic', 'real', 'ai']) for (const item of g[type] || []) if (!seen.has(item.label)) { seen.add(item.label); genreOptions.push(item.label); }
    subGenreOptions = (Array.isArray(event.detail.subGenres) ? event.detail.subGenres : [])
      .filter(item => item && item.label && !seen.has(item.label));
    const bigGenres = new Set(genreOptions);
    const promoted = state.tags.filter(tag => bigGenres.has(tag));
    if (promoted.length) {
      state.genres = [...new Set([...state.genres, ...promoted])];
      state.tags = state.tags.filter(tag => !bigGenres.has(tag));
      const qs = query();
      history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
    }
    $('subgenre-search').placeholder = `搜索全部 ${subGenreOptions.length} 个题材小类，回车添加`;
    renderOptions();
  });

  readState();
  load();
})();
