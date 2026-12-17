/* 公共工具：请求、格式化、顶栏、缩略图。 */
(function () {
  'use strict';
  const TYPE_NAMES = { comic: '漫剧', real: '真人短剧', ai: 'AI短剧' };
  const API_TIMEOUT_MS = 10000;
  const API_RETRIES = 2;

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

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function requestOnce(path, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(path, { ...options, signal: controller.signal });
      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          const error = new Error('响应数据不完整');
          error.retryable = true;
          throw error;
        }
      }
      if (!res.ok) {
        const error = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
        error.data = data;
        error.status = res.status;
        error.retryable = res.status >= 500 && res.status !== 501;
        throw error;
      }
      return data;
    } catch (error) {
      if (error?.name === 'AbortError') {
        const timeoutError = new Error('请求超时');
        timeoutError.retryable = true;
        throw timeoutError;
      }
      if (error?.name === 'TypeError') {
        const networkError = new Error('网络连接失败，请稍后重试');
        networkError.retryable = true;
        throw networkError;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function api(path, options = {}) {
    const { timeoutMs = API_TIMEOUT_MS, retries, ...fetchOptions } = options;
    const method = String(fetchOptions.method || 'GET').toUpperCase();
    const idempotent = method === 'GET' || method === 'HEAD';
    const maxRetries = idempotent ? (retries ?? API_RETRIES) : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestOnce(path, fetchOptions, timeoutMs);
      } catch (error) {
        if (!error.retryable || attempt >= maxRetries) throw error;
        await wait(300 * 2 ** attempt);
      }
    }
  }

  const metaCache = new Map();

  function meta(filters = false) {
    const key = filters ? 'filters' : 'base';
    if (!metaCache.has(key)) {
      const promise = api(filters ? '/api/meta?filters=1' : '/api/meta').catch(error => {
        metaCache.delete(key);
        throw error;
      });
      metaCache.set(key, promise);
    }
    return metaCache.get(key);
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
    meta(active === 'scan').then(info => {
      const c = info.counts;
      const badge = document.getElementById('header-meta');
      if (badge) badge.textContent = `已收录 ${int(c.seriesOnline)} 部 · ${int(c.groups)} 个系列`;
      window.dispatchEvent(new CustomEvent('hg:meta', { detail: info }));
    }).catch(() => {});
  }

  window.HG = { TYPE_NAMES, esc, thumb, wan, delta, int, date, rating, api, meta, params, setParams, seasonsText, renderHeader };
})();
