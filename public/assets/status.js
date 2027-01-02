/* 数据状态页 */
(function () {
  'use strict';
  const { esc, int, api, renderHeader } = HG;
  renderHeader('status');
  const panels = document.getElementById('panels');
  const PRIORITY = { 100: '用户打开', 95: '用户打开（同系列）', 92: '热播榜', 91: '补季候选', 90: '其它榜单', 96: '补齐当日指标', 75: '相关作品', 60: '分类列表', 50: '新剧（站点地图）', 25: '资料主动刷新', 20: '资料更新', 15: '补封面及下架复核', 10: '老剧补库' };
  const JOBS = { rank: '抓取榜单', category: '抓取分类列表', sitemap: '同步站点地图', 'detail-refresh': '扫描详情刷新', deltas: '计算日增' };
  const KINDS = { server: '5xx', throttle: '限流', challenge: '验证页', denied: '拒绝访问', invalid: '响应异常', timeout: '超时', network: '网络' };

  const line = (k, v) => `<div class="stat-line"><span>${esc(k)}</span><span class="num">${v}</span></div>`;
  const time = ms => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—');
  const clock = ms => (ms ? new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }) : '—');
  const pct = (a, b) => (b ? Math.min(100, (a / b) * 100) : 0);

  function render(s) {
    const c = s.counts;
    const universe = Math.max(c.sitemap, c.series);
    const sched = s.scheduler;
    const h = s.http;
    const rate = h.rate || {};
    const lastRuns = Object.entries(JOBS).map(([job, name]) => {
      const r = sched.last[job];
      if (!r) return line(name, '尚未运行');
      const failed = r.result?.failedPages || r.result?.failedFiles;
      return line(name, `${time(r.finishedAt)} · ${r.ok ? `成功${failed ? `（${failed} 页重试后仍失败）` : ''}` : `<span style="color:var(--brand)">失败：${esc(r.error)}</span>`}`);
    }).join('');
    const queueRows = s.queueByPriority.map(q => line(`${PRIORITY[q.priority] || `优先级 ${q.priority}`}`, int(q.n))).join('') || line('队列', '空');
    const errorKinds = Object.entries(KINDS).map(([k, label]) => `${label} ${int(h[k] || 0)}`).join(' / ');
    const remaining = Math.max(0, universe - c.detailed);
    const eta = h.currentRps > 0.5 ? Math.round(remaining / h.currentRps / 3600 * 10) / 10 : null;
    const st = s.speedtest;
    panels.innerHTML = `
      <section class="panel">
        <h3>收录进度</h3>
        ${line('已收录剧集（季）', int(c.seriesOnline))}
        ${line('合并后的系列', int(c.groups))}
        ${line('其中多季系列', int(c.multiSeason))}
        ${line('站点地图剧集编号', int(c.sitemap))}
        ${line('已抓详情页', `${int(c.detailed)}（${pct(c.detailed, universe).toFixed(1)}%）`)}
        <div class="bar"><i style="width:${pct(c.detailed, universe)}%"></i></div>
        ${eta !== null && remaining ? line('按当前速度补完全部还需', `约 ${eta} 小时`) : ''}
        ${line('已有封面（在架）', `${int(c.covers)}（${pct(c.covers, c.seriesOnline).toFixed(1)}%）`)}
        <div class="bar"><i style="width:${pct(c.covers, c.seriesOnline)}%"></i></div>
        ${line('榜单记录天数', int(c.rankDays))}
        ${line('指标快照天数', int(c.statDays))}
        ${line('日增计算日期', esc(s.deltaDay || '—'))}
      </section>
      <section class="panel">
        <h3>抓取速度（自适应）</h3>
        ${line('目标速度', `${rate.targetRps ?? '—'} 次/秒（上限 ${rate.ceiling ?? s.config.maxRequestsPerSecond}${rate.adaptive === false ? '，固定' : ''}）`)}
        <div class="bar"><i style="width:${pct(rate.targetRps, rate.ceiling)}%"></i></div>
        ${line('近 1 分钟实际速度', `${h.currentRps} 次/秒`)}
        ${line('响应时间中位数', `${int(rate.medianLatencyMs)} 毫秒`)}
        ${line('详情页错误率（最近至多 100 次）', rate.errorRates?.detail == null ? '—' : `${rate.errorRates.detail}%`)}
        ${rate.lastChange ? line('最近一次降速', `${clock(rate.lastChange.at)} ${rate.lastChange.from}→${rate.lastChange.to}（${esc(rate.lastChange.reason)}）`) : ''}
        ${rate.holdUntil ? line('暂缓提速到', clock(rate.holdUntil)) : ''}
        ${h.pausedUntil ? line('整体暂停到', time(h.pausedUntil)) : ''}
        ${h.detailPausedUntil ? line('详情页受限，暂停到', time(h.detailPausedUntil)) : ''}
        ${h.detailRecovering ? line('详情页恢复中', '逐个请求') : ''}
        ${st ? line('上次速度测试', `${time(st.at)}：最快 ${st.passed ?? '—'} 次/秒，推荐 ${st.recommended}`) : line('速度测试', '可运行 npm run speedtest')}
      </section>
      <section class="panel">
        <h3>详情页抓取队列（共 ${int(c.queue)}）</h3>
        ${queueRows}
        ${line('失败待重试（已挪到队尾）', `${int(s.retrying.count)}${s.retrying.count ? `，最早 ${clock(s.retrying.nextTry)} 重试` : ''}`)}
        ${(s.retrying.latest || []).map(r => line(`第 ${r.attempts} 次失败`, `${esc(r.last_error || '')} · ${clock(r.next_try)} 重试`)).join('')}
        ${line('本次运行：成功 / 下架 / 失败', `${int(s.details.ok)} / ${int(s.details.offline)} / ${int(s.details.failed)}`)}
      </section>
      <section class="panel">
        <h3>官网访问</h3>
        ${line('请求数（成功 / 404 / 失败）', `${int(h.requests)}（${int(h.ok)} / ${int(h.notFound)} / ${int(h.errors)}）`)}
        ${line('失败分类', errorKinds)}
        ${h.signature ? line('反爬签名', h.signature.configured ? (h.signature.refreshedAt ? `已就绪 · ${time(h.signature.refreshedAt)}` : `未就绪：${esc(h.signature.lastError || '刷新中')}`) : '未配置') : ''}
        ${h.signature ? line('签名求解（成功 / 失败）', `${int(h.signatureRefreshes)} / ${int(h.signatureFailures)}`) : ''}
        ${h.challengePauses ? line('代理池验证页暂停次数', int(h.challengePauses)) : ''}
        ${line('进行中 / 排队', `${h.active} / ${h.queued}`)}
        ${line('下载量', `${(h.bytes / 1048576).toFixed(1)} MB（不含任何图片）`)}
        ${(h.recentErrors || []).slice(0, 5).map(e => line(clock(e.t), esc(e.message))).join('')}
      </section>
      <section class="panel">
        <h3>定时任务${sched.enabled ? '' : '（只读模式，已关闭）'}</h3>
        ${sched.current ? line('正在运行', `${esc(sched.current.name)} · ${esc(sched.current.progress || '')}`) : line('正在运行', '无')}
        ${sched.queued.length ? line('排队中', sched.queued.map(q => esc(q.name)).join('、')) : ''}
        ${lastRuns}
        ${line('计划', `榜单每 ${s.config.rankIntervalMinutes} 分钟；分类每 ${s.config.categoryIntervalMinutes} 分钟；站点地图每 ${s.config.sitemapIntervalMinutes} 分钟；详情扫描每 ${s.config.detailIntervalMinutes} 分钟（每轮每类最多入队 ${s.config.detailQueueBatch} 部）`)}
        ${line('老剧补库', s.config.backfillEnabled ? '开启' : '关闭')}
        <div class="jobs-actions">
          ${Object.entries(JOBS).map(([job, name]) => `<button class="btn" data-job="${job}" ${sched.enabled ? '' : 'disabled'}>立即${esc(name)}</button>`).join('')}
        </div>
      </section>`;
    document.dispatchEvent(new CustomEvent('hg:status', { detail: s }));
  }

  async function refresh() {
    try {
      render(await api('/api/status'));
    } catch (error) {
      panels.innerHTML = `<div class="error">${esc(error.message)}</div>`;
    }
  }

  document.addEventListener('click', async event => {
    const btn = event.target.closest('button[data-job]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const r = await api(`/api/admin/run?job=${btn.dataset.job}`, { method: 'POST' });
      btn.textContent = r.queued ? '已加入队列' : '已在运行/排队';
    } catch (error) {
      btn.textContent = error.message;
    }
    setTimeout(refresh, 800);
  });

  refresh();
  setInterval(refresh, 5000);
})();
