/* 公共工具：请求、格式化、顶栏、缩略图。 */
(function () {
  'use strict';
  const TYPE_NAMES = { comic: '漫剧', real: '真人短剧', ai: 'AI短剧' };

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  /** 封面缩略图：直接引用红果图片 CDN，不带 Referer；没有封面时显示同尺寸占位 */
  function thumb(url, href) {
    const img = url
      ? `<img class="thumb" src="${esc(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
      : '<span class="thumb empty"></span>';
    return href ? `<a class="thumb-link" href="${esc(href)}">${img}</a>` : img;
  }

  /** 8048万 / 1.2亿 / 9527 */
  function wan(n) {
    if (n === null || n === undefined || n === '' || Number.isNaN(Number(n))) return '—';
    n = Number(n);
    const abs = Math.abs(n);
    if (abs >= 1e8) return `${(n / 1e8).toFixed(abs >= 1e9 ? 1 : 2).replace(/\.?0+$/, '')}亿`;
    if (abs >= 1e7) return `${Math.round(n / 1e4)}万`;
    if (abs >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, '')}万`;
    return String(Math.round(n));
  }

  function delta(n) {
    if (n === null || n === undefined) return '<span class="d">—</span>';
    if (n === 0) return '<span class="d">0</span>';
    return `<span class="d ${n > 0 ? 'up' : 'down'}">${n > 0 ? '+' : '−'}${wan(Math.abs(n))}</span>`;
  }

  function int(n) {
    return n === null || n === undefined ? '—' : Number(n).toLocaleString('zh-CN');
  }

  function date(sec) {
    if (!sec) return '—';
    return new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 10);
  }

  function rating(r, count) {
    if (!r) return '—';
    return Number(r).toFixed(1);
  }

  async function api(path, options) {
    const res = await fetch(path, options);
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    if (!res.ok) {
      const error = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
      error.data = data;
      throw error;
    }
    return data;
  }

  function params() {
    return Object.fromEntries(new URLSearchParams(location.search));
  }

  function setParams(obj, replace = false) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null && v !== '') sp.set(k, v);
    const url = `${location.pathname}${sp.toString() ? `?${sp}` : ''}`;
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
  }

  /** 季数/总集数说明：全 9 季共 1652 集；未找全时注明 */
  function seasonsText(g) {
    if (!g || !g.multi) return '';
    const official = g.seasonsOfficial;
    const found = g.seasonsFound;
    if (official && found < official) return `已收录 ${found}/${official} 季 · 共 <b class="total-eps num">${int(g.totalEpisodes)}</b> 集（补全中）`;
    return `全 ${official || found} 季 · 共 <b class="total-eps num">${int(g.totalEpisodes)}</b> 集`;
  }

  function renderHeader(active) {
    const el = document.getElementById('site-header');
    if (!el) return;
    el.className = 'site-header';
    el.innerHTML = `
      <div class="inner">
        <a class="brand" href="/"><span class="dot"></span>红果短剧情报站<small>多季合并统计</small></a>
        <nav class="nav">
          <a href="/" class="${active === 'rank' ? 'active' : ''}">排行榜</a>
          <a href="/scan" class="${active === 'scan' ? 'active' : ''}">短剧大全</a>
          <a href="/status" class="${active === 'status' ? 'active' : ''}">数据状态</a>
        </nav>
        <span class="header-meta" id="header-meta"></span>
      </div>`;
    api('/api/meta').then(meta => {
      const c = meta.counts;
      document.getElementById('header-meta').textContent = `已收录 ${int(c.seriesOnline)} 部 · ${int(c.groups)} 个系列`;
      window.dispatchEvent(new CustomEvent('hg:meta', { detail: meta }));
    }).catch(() => {});
  }

  window.HG = { TYPE_NAMES, esc, thumb, wan, delta, int, date, rating, api, params, setParams, seasonsText, renderHeader };
})();
