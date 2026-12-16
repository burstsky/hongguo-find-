'use strict';
/**
 * 速度测试：找出“不被官网限流的最快速度”。
 *
 * 按固定速率（开环，不等上一个请求返回）逐档加压抓详情页，默认 5 → 10 → 20 → 30 → 40 → 50 → 60 次/秒，
 * 每档 30 秒，档间休息 10 秒。每档统计：限流状态码（429/403/444）、错误率（5xx/超时/网络/解析失败）、
 * 响应时间 p50/p95、实际达到的速度。出现以下任一情况即停止：
 *   - 出现限流状态码；
 *   - 错误率 > 1%（且至少 3 次；官网平时就有约 0.2% 的零星 5xx）；
 *   - p95 响应时间超过第一档的 3 倍（且超过 5 秒）——服务器明显吃紧；
 *   - 实际速度达不到目标的 85%——本机网络或 CPU 跟不上，再往上测没有意义。
 * 推荐速度 = 最后一档通过的速度 × 0.8（留余量），默认写入 config.json 的 maxRequestsPerSecond。
 *
 * 测试时抓到的页面照常写入数据库（不浪费）；失败的剧按规则挪到队尾退避重试。
 */
const fs = require('node:fs');
const { HttpClient } = require('./http');
const { parseSitemapIndex, parseSitemap } = require('./parse');
const { sleep } = require('./util');

const DEFAULT_LEVELS = [5, 10, 20, 30, 40, 50, 60];

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** 准备测试用的剧集编号：先用待抓队列（按优先级），不够再从站点地图补 */
async function collectIds(store, http, need, log) {
  const jobs = store.leaseQueue(need, Date.now(), 0).map(r => ({ id: r.id, attempts: r.attempts, priority: r.priority, reason: r.reason }));
  if (jobs.length >= need) return jobs;
  log(`待抓队列只有 ${jobs.length} 部，从站点地图补充测试用的剧集编号…`);
  const have = new Set(jobs.map(j => j.id));
  const index = await http.get('/sitemap/hongguoduanju/index.xml', { accept: 'application/xml,text/xml', retries: 2 });
  for (const url of parseSitemapIndex(index.text)) {
    const res = await http.get(url, { accept: 'application/xml,text/xml', retries: 2 });
    for (const r of parseSitemap(res.text)) {
      if (have.has(r.id) || store.getSeries(r.id)?.detail_at) continue;
      have.add(r.id);
      jobs.push({ id: r.id, attempts: 0, priority: 10, reason: 'sitemap' });
      if (jobs.length >= need) return jobs;
    }
  }
  return jobs;
}

async function runLevel({ probe, crawler, store, rps, seconds, take }) {
  const total = Math.round(rps * seconds);
  const results = [];
  const pending = [];
  const start = Date.now();
  for (let i = 0; i < total; i++) {
    const wait = start + (i * 1000) / rps - Date.now();
    if (wait > 0) await sleep(wait);
    const job = take();
    if (!job) break;
    const t0 = Date.now();
    pending.push(probe.once(`/detail?series_id=${job.id}`, { priority: 0, feedback: false })
      .then(res => {
        const ms = Date.now() - t0;
        try {
          crawler.ingestDetail(job.id, res, 'speedtest');
          store.queueDone(job.id);
          return { kind: res.status === 404 ? 'notfound' : 'ok', ms };
        } catch (error) {
          return { kind: 'parse', ms, job, error };
        }
      })
      .catch(error => ({ kind: error.kind || 'network', ms: Date.now() - t0, job, error }))
      .then(r => {
        if (r.job) {
          // 失败：挪到队尾，指数退避
          store.enqueue(r.job.id, r.job.priority ?? 10, r.job.reason || 'sitemap');
          store.queueRetry(r.job.id, (r.job.attempts || 0) + 1, Date.now(), r.error?.message || r.kind);
        }
        results.push(r);
      }));
  }
  const sentAt = Date.now();
  await Promise.all(pending);
  const sent = pending.length;
  const by = {};
  for (const r of results) by[r.kind] = (by[r.kind] || 0) + 1;
  const okLatency = results.filter(r => r.kind === 'ok').map(r => r.ms);
  const errors = sent - (by.ok || 0) - (by.notfound || 0);
  return {
    rps,
    sent,
    achieved: Math.round((sent / Math.max(1, (sentAt - start) / 1000)) * 10) / 10,
    ok: (by.ok || 0) + (by.notfound || 0),
    throttled: by.throttle || 0,
    errors,
    errorRate: sent ? Math.round((errors / sent) * 10000) / 100 : 0,
    p50: percentile(okLatency, 0.5),
    p95: percentile(okLatency, 0.95),
    kinds: by
  };
}

/**
 * @param {{store, crawler, http, config, log, levels?: number[], seconds?: number, save?: boolean, cooldownMs?: number}} options
 */
async function speedTest({ store, crawler, http, config, log = console.log, levels = DEFAULT_LEVELS, seconds = 30, save = true, cooldownMs = 10000, maxErrorRate = 1 }) {
  levels = [...new Set(levels)].filter(n => n > 0).sort((a, b) => a - b);
  const need = levels.reduce((n, rps) => n + Math.round(rps * seconds), 0);
  const jobs = await collectIds(store, http, need, log);
  if (!jobs.length) throw new Error('没有可用于测试的剧集编号');
  log(`速度测试：${levels.join(' → ')} 次/秒，每档 ${seconds} 秒，共需约 ${need} 个页面（已准备 ${jobs.length} 个）`);
  let cursor = 0;
  const take = () => jobs[cursor++] || null;
  // 测试用独立客户端：不做自适应、不限速，速率由测试自己按时间表控制
  const probe = new HttpClient({
    ...config, maxRequestsPerSecond: 1000, adaptiveRate: false, maxConcurrency: 1024, requestTimeoutMs: 15000
  }, undefined, {
    request: http.request,
    beginProxyRequest: http.beginProxyRequest,
    reportProxyResult: http.reportProxyResult
  });

  const results = [];
  let passed = null;
  let stoppedBy = '';
  for (const [i, rps] of levels.entries()) {
    if (cursor >= jobs.length) {
      stoppedBy = '测试用的剧集编号用完了';
      break;
    }
    const r = await runLevel({ probe, crawler, store, rps, seconds, take });
    results.push(r);
    const base = results[0];
    let fail = '';
    if (r.throttled > 0) fail = `出现 ${r.throttled} 次限流状态码`;
    // 官网平时就有约 0.2% 的零星 5xx：至少 3 次且超过 1% 才算异常，避免低档位偶发误判
    else if (r.errors > Math.max(2, (r.sent * maxErrorRate) / 100)) fail = `错误率 ${r.errorRate}%`;
    else if (i > 0 && r.p95 > Math.max(5000, base.p95 * 3)) fail = `响应明显变慢（p95 ${r.p95} 毫秒）`;
    else if (r.achieved < rps * 0.85) fail = `本机只达到 ${r.achieved} 次/秒（网络或 CPU 跟不上）`;
    log(`${String(rps).padStart(3)} 次/秒：发出 ${r.sent}，实际 ${r.achieved}/秒，错误率 ${r.errorRate}%，限流 ${r.throttled}，p50 ${r.p50}ms，p95 ${r.p95}ms ${fail ? `✗ ${fail}` : '✓'}`);
    if (fail) {
      stoppedBy = `${rps} 次/秒：${fail}`;
      break;
    }
    passed = rps;
    if (i < levels.length - 1) await sleep(cooldownMs);
  }
  probe.close();
  // 没用到的编号放回队列（解除租用）
  for (const job of jobs.slice(cursor)) store.prep('UPDATE detail_queue SET next_try = 0 WHERE id = @id').run({ id: job.id });

  const recommended = passed ? Math.max(2, Math.floor(passed * 0.8)) : Math.max(1, Math.floor(levels[0] / 2));
  const summary = { at: Date.now(), levels: results, passed, recommended, stoppedBy: stoppedBy || '所有档位都通过' };
  store.setMeta('speedtest:last', summary);
  if (passed === levels[levels.length - 1]) log(`最高档 ${passed} 次/秒也没有被限流；想继续往上测可用 --levels 指定更高的档位。`);
  log(`结论：不被限流的最快速度 ≈ ${passed ?? '低于 ' + levels[0]} 次/秒；推荐上限 ${recommended} 次/秒（留 20% 余量）`);
  if (save && config.configFile) {
    let current = {};
    try { current = JSON.parse(fs.readFileSync(config.configFile, 'utf8')); } catch { /* 新建 */ }
    current.maxRequestsPerSecond = recommended;
    fs.writeFileSync(config.configFile, `${JSON.stringify(current, null, 2)}\n`);
    store.setMeta('http:rate', Math.min(recommended, store.getMeta('http:rate', recommended) || recommended));
    log(`已写入 ${config.configFile}：maxRequestsPerSecond = ${recommended}`);
  }
  return summary;
}

module.exports = { speedTest, DEFAULT_LEVELS };
