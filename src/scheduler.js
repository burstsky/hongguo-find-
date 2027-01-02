'use strict';
/**
 * 定时任务：
 *   榜单      每 rankIntervalMinutes 分钟一次（同一榜日覆盖为最新数据）
 *   分类列表  每 categoryIntervalMinutes 分钟一次
 *   站点地图  每 sitemapIntervalMinutes 分钟一次
 *   增量计算  每次榜单/分类抓完后
 * 首次启动按“榜单 → 分类 → 站点地图”的顺序立即跑一遍，让页面尽快有数据。
 * 任务串行执行；详情页抓取由 DetailWorker 在后台持续进行，与任务共用全局限速
 * （任务的请求优先于后台补库，见 http.js 的优先级调度）。
 */
const { bjDay } = require('./util');

const JOB_NAMES = { rank: '抓取榜单', category: '抓取分类列表', sitemap: '同步站点地图', 'detail-refresh': '扫描详情刷新', deltas: '计算日增' };
const LOCAL_JOBS = new Set(['deltas', 'detail-refresh']);
const INTERVAL_JOBS = [
  { job: 'rank', configKey: 'rankIntervalMinutes' },
  { job: 'category', configKey: 'categoryIntervalMinutes' },
  { job: 'sitemap', configKey: 'sitemapIntervalMinutes' },
  { job: 'detail-refresh', configKey: 'detailIntervalMinutes' }
];

/** 上一轮完成后满指定间隔才再次执行；旧记录缺少完成时间时退回开始时间。 */
function intervalJobDue(lastRun, intervalMinutes, now = Date.now()) {
  const intervalMs = Number(intervalMinutes) * 60000;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return false;
  if (!lastRun) return true;
  const lastAt = Number(lastRun.finishedAt || lastRun.startedAt || 0);
  return !Number.isFinite(lastAt) || lastAt <= 0 || now - lastAt >= intervalMs;
}

class Scheduler {
  constructor({ crawler, worker, store, config, http = null, beforeJob = async () => {}, log = () => {} }) {
    this.crawler = crawler;
    this.worker = worker;
    this.http = http;
    this.store = store;
    this.config = config;
    this.beforeJob = beforeJob;
    this.log = log;
    this.queue = [];
    this.current = null;
    this.timer = null;
    this.history = store.getMeta('jobs:history', []);
  }

  start() {
    if (!this.config.crawlEnabled) return;
    this.worker.start();
    this.tick();
    this.timer = setInterval(() => this.tick(), 30000);
  }

  stop() {
    clearInterval(this.timer);
    this.worker.stop();
  }

  lastRun(job) {
    return this.store.getMeta(`job:${job}`, null);
  }

  /** 判断哪些任务到期 */
  tick() {
    const now = Date.now();
    // 记住当前稳定运行的速度，下次启动直接从这里开始
    if (this.http) this.store.setMeta('http:rate', this.http.rate.current);
    const paused = this.http?.pausedUntil > now;
    for (const { job, configKey } of INTERVAL_JOBS) {
      if (paused && !LOCAL_JOBS.has(job)) continue;
      if (intervalJobDue(this.lastRun(job), this.config[configKey], now)) this.run(job);
    }
    // 暂停期间也能手动排队，即使本轮没有新增定时任务也要唤醒队列。
    this.pump();
  }

  /** 加入任务队列（同名任务不重复排队） */
  run(job, options = {}) {
    if (!JOB_NAMES[job]) throw new Error(`未知任务 ${job}`);
    if (this.current?.job === job || this.queue.some(q => q.job === job)) return false;
    this.queue.push({ job, options });
    this.pump();
    return true;
  }

  async pump() {
    if (this.current || !this.queue.length) return;
    const startedAt = Date.now();
    const index = this.http?.pausedUntil > startedAt ? this.queue.findIndex(q => LOCAL_JOBS.has(q.job)) : 0;
    if (index < 0) return;
    const [{ job, options }] = this.queue.splice(index, 1);
    this.current = { job, name: JOB_NAMES[job], startedAt, progress: '' };
    const onProgress = text => { if (this.current) this.current.progress = text; };
    let result;
    let error = null;
    let paused = false;
    try {
      if (!LOCAL_JOBS.has(job)) {
        onProgress('检测直连与全部代理并按时延排序…');
        await this.beforeJob(job, onProgress);
      }
      if (job === 'detail-refresh') result = await this.crawler.crawlDetailRefresh({ onProgress });
      else if (job === 'rank') result = await this.crawler.crawlRanks({ onProgress });
      else if (job === 'category') result = await this.crawler.crawlCategories({ ...options, onProgress });
      else if (job === 'sitemap') result = await this.crawler.syncSitemap({ onProgress });
      else if (job === 'deltas') result = await this.crawler.computeDeltas();
    } catch (e) {
      paused = e.kind === 'paused';
      error = paused ? `暂停待续：${e.message}` : e.message;
      this.log(`${JOB_NAMES[job]}${paused ? '' : '失败：'}${error}`);
    }
    const finishedAt = Date.now();
    const record = {
      job,
      day: bjDay(startedAt),
      startedAt,
      finishedAt,
      ok: !error,
      paused,
      error,
      result
    };
    // 暂停只留历史，不消耗计划时段。普通失败仍记录时间，避免每 30 秒重试。
    if (paused) this.queue.unshift({ job, options });
    else this.store.setMeta(`job:${job}`, record);
    this.history = [record, ...this.history].slice(0, 30);
    this.store.setMeta('jobs:history', this.history);
    if (!error) this.log(`${JOB_NAMES[job]}完成（${Math.round((finishedAt - startedAt) / 1000)} 秒）${result ? ' ' + JSON.stringify(result) : ''}`);
    this.current = null;
    if ((job === 'rank' || job === 'category') && !error) this.run('deltas');
    if (!paused || this.http?.pausedUntil > finishedAt) setImmediate(() => this.pump());
  }

  status() {
    return {
      enabled: Boolean(this.config.crawlEnabled),
      current: this.current,
      queued: this.queue.map(q => ({ job: q.job, name: JOB_NAMES[q.job] })),
      last: Object.fromEntries(Object.keys(JOB_NAMES).map(job => [job, this.lastRun(job)])),
      history: this.history.slice(0, 12),
      worker: { running: this.worker.running, inflight: this.worker.inflight, workers: this.worker.workers }
    };
  }
}

module.exports = {
  Scheduler,
  JOB_NAMES,
  INTERVAL_JOBS,
  intervalJobDue
};
