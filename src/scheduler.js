'use strict';
/**
 * 定时任务（按北京时间）：
 *   榜单      每 rankIntervalMinutes 分钟一次（同一榜日覆盖为最新数据）
 *   分类列表  每天 categoryDailyAt 中的各个时间点各一次
 *   站点地图  每天 sitemapDailyAt 中的各个时间点各一次
 *   增量计算  每次榜单/分类抓完后
 * 首次启动按“榜单 → 分类 → 站点地图”的顺序立即跑一遍，让页面尽快有数据。
 * 任务串行执行；详情页抓取由 DetailWorker 在后台持续进行，与任务共用全局限速
 * （任务的请求优先于后台补库，见 http.js 的优先级调度）。
 */
const { bjDay, bjClock } = require('./util');

const JOB_NAMES = { rank: '抓取榜单', category: '抓取分类列表', sitemap: '同步站点地图', deltas: '计算日增' };

function parseSchedule(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  const times = [];
  for (const raw of source) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || '').trim());
    if (!m) continue;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour > 23 || minute > 59) continue;
    const total = hour * 60 + minute;
    if (!times.includes(total)) times.push(total);
  }
  return times.sort((a, b) => a - b);
}

function normalizeDailyTimes(value, fallback = []) {
  const times = parseSchedule(value);
  return times.length ? times : parseSchedule(fallback);
}

function formatClock(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** 当前时刻之前、当天最近一个计划时间；还没到当天第一个计划时间时返回前一天最后一个时间点。 */
function latestDailySlot(value, now = Date.now()) {
  const times = normalizeDailyTimes(value);
  if (!times.length) return null;
  const day = bjDay(now);
  const minutes = bjClock(now).minutes;
  let selected = null;
  for (const time of times) if (minutes >= time) selected = time;
  if (selected === null) {
    const previousDay = bjDay(now - 86400000);
    const time = times[times.length - 1];
    return {
      key: `${previousDay}@${formatClock(time)}`,
      day: previousDay,
      time: formatClock(time),
      minutes: time,
      startAt: Date.parse(`${previousDay}T${formatClock(time)}:00+08:00`)
    };
  }
  const time = formatClock(selected);
  return {
    key: `${day}@${time}`,
    day,
    time,
    minutes: selected,
    startAt: Date.parse(`${day}T${time}:00+08:00`)
  };
}

/** 返回本次应执行的时间点；同一时间点已执行过则返回 null。 */
function dailyJobDue(lastRun, value, now = Date.now()) {
  const slot = latestDailySlot(value, now);
  if (!lastRun) {
    return slot || {
      key: `bootstrap:${bjDay(now)}`,
      day: bjDay(now),
      time: null,
      minutes: null,
      startAt: now
    };
  }
  if (!slot) return null;
  if (lastRun.slot) return lastRun.slot === slot.key ? null : slot;
  const lastAt = Number(lastRun.finishedAt || lastRun.startedAt || 0);
  return lastAt >= slot.startAt ? null : slot;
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
    if (this.http?.pausedUntil > now) return;
    const rank = this.lastRun('rank');
    if (!rank || now - rank.finishedAt >= this.config.rankIntervalMinutes * 60000) this.run('rank');

    const category = this.lastRun('category');
    const categorySlot = dailyJobDue(category, this.config.categoryDailyAt, now);
    if (categorySlot) this.run('category', { scheduleSlot: categorySlot.key });

    const sitemap = this.lastRun('sitemap');
    const sitemapSlot = dailyJobDue(sitemap, this.config.sitemapDailyAt, now);
    if (sitemapSlot) this.run('sitemap', { scheduleSlot: sitemapSlot.key });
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
    const index = this.http?.pausedUntil > startedAt ? this.queue.findIndex(q => q.job === 'deltas') : 0;
    if (index < 0) return;
    const [{ job, options }] = this.queue.splice(index, 1);
    this.current = { job, name: JOB_NAMES[job], startedAt, progress: '' };
    const onProgress = text => { if (this.current) this.current.progress = text; };
    let result;
    let error = null;
    let paused = false;
    try {
      if (job !== 'deltas') {
        onProgress('检测直连与全部代理并按时延排序…');
        await this.beforeJob(job, onProgress);
      }
      if (job === 'rank') result = await this.crawler.crawlRanks({ onProgress });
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
      slot: options.scheduleSlot || null,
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
  normalizeDailyTimes,
  latestDailySlot,
  dailyJobDue,
  formatClock
};
