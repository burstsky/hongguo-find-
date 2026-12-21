/* 单剧 / 系列详情页 */
(function () {
  'use strict';
  const { esc, thumb, wan, int, date, api, params, renderHeader } = HG;
  renderHeader('');
  const main = document.getElementById('main');
  const id = params().id;
  let pollTimer = null;
  let currentReviews = [];
  let lastReviewFocus = null;

  function chart(history) {
    const rows = history.filter(h => h.heat != null || h.favorites != null);
    if (rows.length < 2) return '<div class="result-meta">本站记录满 2 天后显示走势。</div>';
    const W = 600;
    const H = 150;
    const pad = 6;
    const line = (key, color) => {
      const vals = rows.map(r => r[key]).filter(v => v != null);
      if (vals.length < 2) return '';
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      const pts = rows.map((r, i) => {
        if (r[key] == null) return null;
        const x = pad + (i / (rows.length - 1)) * (W - pad * 2);
        const y = H - pad - (max === min ? 0.5 : (r[key] - min) / (max - min)) * (H - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).filter(Boolean).join(' ');
      return `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" points="${pts}"/>`;
    };
    return `
      <div class="legend"><span><i style="background:#e5262f"></i>热度</span><span><i style="background:#2f6fe5"></i>收藏</span><span>${esc(rows[0].day)} → ${esc(rows[rows.length - 1].day)}（两条线各自按最小/最大值缩放）</span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${line('heat', '#e5262f')}${line('favorites', '#2f6fe5')}</svg>`;
  }

  function stars(rating) {
    const filled = Math.max(0, Math.min(5, Math.round(Number(rating) / 2)));
    return '★'.repeat(filled) + (filled < 5 ? `<i>${'☆'.repeat(5 - filled)}</i>` : '');
  }

  function render(data) {
    const s = data.series;
    const g = data.group;
    const multi = g && g.multi;
    document.title = `${multi ? g.title : s.name} · 红果短剧情报站`;
    const seasons = g ? g.seasons : [];
    const released = seasons.filter(x => !x.upcoming && !x.offline);
    let completeness = '';
    if (multi) {
      completeness = g.seasonsOfficial && g.seasonsFound < g.seasonsOfficial
        ? `<div class="completeness warn">官网显示已上线 ${g.seasonsOfficial} 季，本站已找到 ${g.seasonsFound} 季，正在补全缺失的季（稍后刷新）。</div>`
        : `<div class="completeness">官网显示已上线 ${g.seasonsOfficial || g.seasonsFound} 季，已全部收录。</div>`;
    }
    const badges = [
      s.typeName ? `<span class="badge">${esc(s.typeName)}</span>` : '',
      multi ? `<span class="badge dark">共${g.seasonsOfficial || g.seasonsFound}季</span>` : '',
      s.upcoming ? '<span class="badge warn">待上线</span>' : s.finished === 0 ? '<span class="badge warn">连载中</span>' : s.finished === 1 ? '<span class="badge">已完结</span>' : '',
      s.offline ? '<span class="badge gray">已下架</span>' : ''
    ].join('');

    const seasonRows = seasons.map(x => `
      <tr class="${x.id === s.id ? 'current' : ''}">
        <td><a href="/series?id=${x.id}" title="查看本站该季详情">${esc(x.label)}</a></td>
        <td class="name"><a href="${esc(x.officialUrl)}" target="_blank" rel="noopener noreferrer" title="打开红果官网该季详情页">${esc(x.name)}</a>${x.verified === false ? ' <span class="badge gray">待核实</span>' : ''}</td>
        <td class="r num">${x.upcoming ? '待上线' : `${int(x.episodes)} 集`}</td>
        <td class="num">${date(x.firstVisible)}</td>
        <td class="r num">${wan(x.heat)}</td>
        <td class="r num">${wan(x.favorites)}</td>
        <td class="r num"${x.ratingCount ? ` title="${int(x.ratingCount)} 人评分"` : ''}>${x.rating ? Number(x.rating).toFixed(1) : '—'}</td>
        <td>${x.offline ? '已下架' : x.upcoming ? '预约中' : x.finished === 0 ? '连载中' : x.finished === 1 ? '完结' : '—'}</td>
      </tr>`).join('');

    const reviews = Array.isArray(s.reviews) ? s.reviews : [];
    currentReviews = reviews;
    const reviewCards = reviews.map((r, i) => `
      <article class="review" data-review="${i}" role="button" tabindex="0" aria-haspopup="dialog">
        <div class="review-date">${date(r.time)}</div>
        <div class="review-text">${esc(r.content)}</div>
        <div class="review-more" aria-hidden="true">全文 ›</div>
        <div class="review-foot">
          <span class="review-avatar" aria-hidden="true">${esc((r.user || '匿').slice(0, 1))}</span>
          <span class="review-user" title="${esc(r.user)}">${esc(r.user || '匿名用户')}</span>
          ${r.rating ? `<span class="review-stars" title="${Number(r.rating)} 分">${stars(r.rating)}</span>` : ''}
          <span class="review-likes" title="点赞">♡ ${int(r.likes)}</span>
        </div>
      </article>`).join('');
    const reviewModal = reviews.length ? `
      <div class="review-modal" id="review-modal" hidden>
        <div class="review-dialog" role="dialog" aria-modal="true" aria-labelledby="review-modal-user" tabindex="-1">
          <button type="button" class="review-close" aria-label="关闭">×</button>
          <div class="review-modal-head">
            <span class="review-avatar" id="review-modal-avatar" aria-hidden="true"></span>
            <div class="review-modal-who">
              <span class="review-modal-user" id="review-modal-user"></span>
              <span class="review-stars" id="review-modal-stars"></span>
            </div>
            <span class="review-likes" id="review-modal-likes"></span>
          </div>
          <div class="review-modal-date" id="review-modal-date"></div>
          <div class="review-full-text" id="review-modal-text"></div>
        </div>
      </div>` : '';

    main.innerHTML = `
      <section class="hero">
        <div class="hero-head">
          ${thumb(s.cover)}
          <div>
            <div class="title-line"><h1>${esc(multi ? g.title : s.name)}</h1>${badges}</div>
            ${multi ? `<div class="meta"><span>当前查看：${esc(s.name)}</span></div>` : ''}
          </div>
        </div>
        <div class="big-total">
          <div class="box main"><div class="k">${multi ? '全系列总集数' : '总集数'}</div><div class="v">${int(multi ? g.totalEpisodes : s.episodes)}<small style="font-size:14px"> 集</small></div></div>
          ${multi ? `<div class="box"><div class="k">已上线季数</div><div class="v">${released.length}${g.seasonsOfficial ? `<small style="font-size:14px"> / 官网 ${g.seasonsOfficial}</small>` : ''}</div></div>` : ''}
          ${multi ? `<div class="box"><div class="k">本季集数</div><div class="v">${int(s.episodes)}</div></div>` : ''}
          <div class="box"><div class="k">${multi ? '本季上线' : '上线日期'}</div><div class="v" style="font-size:18px;padding-top:6px">${date(s.firstVisible)}${s.onlineDays ? `<small style="font-size:12px;color:#8a909c"> 第 ${s.onlineDays} 天</small>` : ''}</div></div>
        </div>
        ${completeness}
        <div class="jobs-actions">
          <button class="btn" id="refresh">刷新数据</button>
          <a class="btn official" style="line-height:32px" href="${esc(s.officialUrl)}" target="_blank" rel="noopener noreferrer">红果官网详情页 ↗</a>
        </div>
        ${data.fetchError ? `<div class="error">实时获取失败：${esc(data.fetchError)}（显示的是本地已有数据）</div>` : ''}
      </section>

      ${multi ? `
      <h2 class="section-title">分季明细</h2>
      <table class="seasons-table">
        <thead><tr><th>季</th><th>剧名</th><th class="r">集数</th><th>上线日期</th><th class="r">热度</th><th class="r">收藏</th><th class="r">评分</th><th>状态</th></tr></thead>
        <tbody>${seasonRows}</tbody>
        <tfoot><tr><td colspan="2">合计（已上线 ${released.length} 季）</td><td class="r num">${int(g.totalEpisodes)} 集</td><td colspan="5"></td></tr></tfoot>
      </table>` : ''}
      ${(data.upcoming || []).length ? `<div class="completeness">预约中（未上线，不计入总集数）：${data.upcoming.map(u => esc(u.name)).join('、')}${s.nextSeason ? `，${esc(s.nextSeason)}` : ''}</div>` : ''}

      <h2 class="section-title">${multi ? '本季数据' : '数据'}</h2>
      <div class="metrics" style="background:#fff;border:1px solid var(--line)">
        <div class="metric"><div class="k">热度</div><div class="v">${wan(s.heat)}</div><span class="d">${esc(s.rankLabel || '')}</span></div>
        <div class="metric"><div class="k">收藏</div><div class="v">${wan(s.favorites)}</div></div>
        <div class="metric"><div class="k">点赞</div><div class="v">${wan(s.likes)}</div></div>
        <div class="metric"><div class="k">评分</div><div class="v">${s.rating ? Number(s.rating).toFixed(1) : '—'}</div><span class="d">${s.ratingCount ? `${int(s.ratingCount)} 人评分` : '暂无人评'}</span></div>
      </div>
      <dl class="kv" style="margin-top:12px">
        ${s.novel ? `<dt>原著</dt><dd>《${esc(s.novel)}》</dd>` : ''}
        ${s.nextSeason ? `<dt>下一季</dt><dd>${esc(s.nextSeason)}</dd>` : ''}
        ${data.ranks.length ? `<dt>当前在榜</dt><dd>${data.ranks.map(r => `<a href="/?board=${r.board}">${esc(r.boardName)} 第 ${r.rank} 名</a>`).join('　')}</dd>` : ''}
        ${s.tags.length ? `<dt>标签</dt><dd><div class="tags" style="margin:0">${s.tags.map(t => `<a class="tag" href="/scan?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}</div></dd>` : ''}
        ${s.actors ? `<dt>演员</dt><dd>${esc(s.actors)}</dd>` : ''}
        ${s.intro ? `<dt>简介</dt><dd>${esc(s.intro)}</dd>` : ''}
        ${s.recordNo ? `<dt>备案号</dt><dd>${esc(s.recordNo)}</dd>` : ''}
        <dt>剧集编号</dt><dd class="num">${esc(s.id)}</dd>
        <dt>数据更新</dt><dd>${s.detailAt ? new Date(s.detailAt).toLocaleString('zh-CN') : '—'}</dd>
      </dl>

      <h2 class="section-title">本季走势</h2>
      <div class="chart">${chart(data.history)}</div>
      ${reviewCards ? `
      <h2 class="section-title">热评${s.reviewsTotal ? ` · ${int(s.reviewsTotal)}` : ''}</h2>
      <div class="reviews">${reviewCards}</div>${reviewModal}` : ''}`;

    syncReviewOverflow();
    document.getElementById('refresh').addEventListener('click', () => load(true));
    clearTimeout(pollTimer);
    if (data.completing) pollTimer = setTimeout(() => load(false, true), 20000);
  }

  function syncReviewOverflow() {
    main.querySelectorAll('.review').forEach(card => {
      const text = card.querySelector('.review-text');
      card.classList.toggle('is-truncated', !!text && text.scrollHeight > text.clientHeight + 1);
    });
  }

  function openReview(index) {
    const r = currentReviews[index];
    const modal = document.getElementById('review-modal');
    if (!r || !modal) return;
    document.getElementById('review-modal-avatar').textContent = (r.user || '匿').slice(0, 1);
    document.getElementById('review-modal-user').textContent = r.user || '匿名用户';
    const starsEl = document.getElementById('review-modal-stars');
    starsEl.innerHTML = r.rating ? stars(r.rating) : '';
    starsEl.title = r.rating ? `${Number(r.rating)} 分` : '';
    document.getElementById('review-modal-likes').textContent = `♡ ${int(r.likes)}`;
    document.getElementById('review-modal-date').textContent = date(r.time);
    document.getElementById('review-modal-text').textContent = r.content || '';
    lastReviewFocus = document.activeElement;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    modal.querySelector('.review-dialog').focus();
  }

  function closeReview() {
    const modal = document.getElementById('review-modal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    if (lastReviewFocus && lastReviewFocus.isConnected) lastReviewFocus.focus();
    lastReviewFocus = null;
  }

  main.addEventListener('click', event => {
    if (event.target.closest('.review-close')) return closeReview();
    const modal = document.getElementById('review-modal');
    if (event.target === modal) return closeReview();
    const card = event.target.closest('.review[data-review]');
    if (card) openReview(Number(card.dataset.review));
  });

  main.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest('.review[data-review]');
    if (!card) return;
    event.preventDefault();
    openReview(Number(card.dataset.review));
  });

  document.addEventListener('keydown', event => {
    const modal = document.getElementById('review-modal');
    if (!modal || modal.hidden) return;
    if (event.key === 'Escape') return closeReview();
    if (event.key === 'Tab') {
      event.preventDefault();
      modal.querySelector('.review-close').focus();
    }
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(syncReviewOverflow, 100);
  });

  async function load(refresh = false, silent = false) {
    if (!id) {
      main.innerHTML = '<div class="error">缺少剧集编号</div>';
      return;
    }
    if (!silent) main.innerHTML = '<div class="loading">加载中…</div>';
    document.body.classList.remove('modal-open');
    try {
      render(await api(`/api/series/${encodeURIComponent(id)}${refresh ? '?refresh=1' : ''}`, { timeoutMs: 30000, retries: 1 }));
    } catch (error) {
      main.innerHTML = `<div class="error">${esc(error.message)}</div>`;
    }
  }

  load();
})();
