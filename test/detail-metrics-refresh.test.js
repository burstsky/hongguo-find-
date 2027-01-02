'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { Crawler, DetailWorker } = require('../src/crawler');
const { PRIO } = require('../src/crawler');
const { HttpError } = require('../src/http');
const { Scheduler } = require('../src/scheduler');

const DAY = 86400e3;
const REFRESH = { recent: 1, mid: 7, old: 45 };
const NOW = Date.parse('2026-12-31T12:00:00+08:00');
const makeId = (sec, low) => String((BigInt(sec) << 32n) + BigInt(low));
const series = (store, id, ageDays, refreshedDaysAgo) => {
  const born = Math.floor((NOW - ageDays * DAY) / 1000);
  store.prep(`INSERT INTO series (id, name, id_time, first_visible, detail_at, cover, created_at, updated_at)
    VALUES (@id, @name, @id_time, @first_visible, @detail_at, 'cover', @now, @now)`).run({
    id, name: `测试剧${id.slice(-2)}`, id_time: born, first_visible: born,
    detail_at: NOW - refreshedDaysAgo * DAY, now: NOW
  });
};
const queue = store => new Map(store.prep('SELECT * FROM detail_queue').all().map(r => [r.id, r]));
const opts = now => {
  const sec = Math.floor(now / 1000);
  return { recentBorn: sec - 30 * 86400, midBorn: sec - 180 * 86400,
    recentBefore: now - DAY, midBefore: now - 7 * DAY, oldBefore: now - 45 * DAY };
};
const category = id => ({ id, name: `测试剧${id.slice(-2)}`, heat: 100 });

test('到期资料不依赖再次出现，按秒和毫秒的各自单位正确分龄，当天只主动入队一次', () => {
  const store = new Store(':memory:');
  const recent = makeId(Math.floor(NOW / 1000) - 10 * 86400, 1);
  const mid = makeId(Math.floor(NOW / 1000) - 90 * 86400, 2);
  const old = makeId(Math.floor(NOW / 1000) - 365 * 86400, 3);
  series(store, recent, 10, 1.1);
  series(store, mid, 90, 7.1);
  series(store, old, 365, 45.1);
  series(store, makeId(Math.floor(NOW / 1000) - 10 * 86400, 4), 10, 0.5);
  series(store, makeId(Math.floor(NOW / 1000) - 365 * 86400, 5), 365, 44);

  assert.equal(store.enqueueDueDetails('2026-12-31', PRIO.refresh, 100, NOW, opts(NOW)), 3);
  const q = queue(store);
  assert.deepEqual([...q.keys()].sort(), [recent, mid, old].sort());
  for (const id of [recent, mid, old]) {
    assert.equal(q.get(id).priority, PRIO.refresh);
    assert.equal(q.get(id).reason, 'refresh');
  }
  assert.equal(store.enqueueDueDetails('2026-12-31', PRIO.refresh, 100, NOW, opts(NOW)), 0);
});

test('当日缺失的收藏和点赞按热度补抓，每剧每天仅自动入队一次，失败重试不被扫描重置', () => {
  const store = new Store(':memory:');
  const a = makeId(Math.floor(NOW / 1000) - 10 * 86400, 1);
  const b = makeId(Math.floor(NOW / 1000) - 10 * 86400, 2);
  series(store, a, 10, 0.5);
  series(store, b, 10, 0.5);
  store.addStats('2026-12-31', a, { heat: 100, likes: null, favorites: null, rating: 8 });
  store.addStats('2026-12-31', b, { heat: 200, likes: null, favorites: null, rating: 8 });
  store.addStats('2026-12-30', a, { heat: 100, likes: null, favorites: null, rating: 8 });

  assert.equal(store.enqueueDailyMetrics('2026-12-31', PRIO.metrics, 100, NOW), 2);
  const q = queue(store);
  assert.equal(q.get(b).priority, PRIO.metrics);
  assert.equal(q.get(a).priority, PRIO.metrics);
  assert.equal(q.get(a).reason, 'metrics');
  assert.equal(store.enqueueDailyMetrics('2026-12-31', PRIO.metrics, 100, NOW), 0);

  store.queueRetry(a, 1, NOW, 'HTTP 503');
  assert.equal(store.enqueueDailyMetrics('2026-12-31', PRIO.metrics, 100, NOW), 0);
  const retried = queue(store).get(a);
  assert.equal(retried.attempts, 1);
  assert.equal(retried.last_error, 'HTTP 503');
  assert.ok(retried.next_try > NOW);
  assert.equal(queue(store).get(b).priority, PRIO.metrics);
  assert.equal(queue(store).get(b).attempts, 0);
  assert.equal(store.enqueueDailyMetrics('2026-12-30', PRIO.metrics, 100, NOW), 1);
});

test('同日先列表后详情写入精确值，随后列表空值不覆盖；历史仍为未知', () => {
  const store = new Store(':memory:');
  const id = makeId(Math.floor(NOW / 1000) - 10 * 86400, 1);
  series(store, id, 10, 0.5);
  store.addStats('2026-12-31', id, { heat: 100, likes: null, favorites: null, rating: 8 });
  store.addStats('2026-12-31', id, { heat: 101, likes: 1740000, favorites: 894000, rating: 8 });
  store.addStats('2026-12-31', id, { heat: 102, likes: null, favorites: null, rating: 8 });
  const read = day => store.prep('SELECT heat, likes, favorites, rating FROM stats WHERE id = @id AND day = @day').get({ id, day });
  assert.deepEqual({ ...read('2026-12-31') }, { heat: 102, likes: 1740000, favorites: 894000, rating: 8 });
  assert.equal(read('2026-12-30'), undefined);
});

test('扫描器排入两类任务，详情抓取能补齐当天指标', async () => {
  const store = new Store(':memory:');
  const id = makeId(Math.floor(Date.now() / 1000) - 10 * 86400, 1);
  const crawler = new Crawler({ store, http: {}, config: { refreshDays: REFRESH, detailQueueBatch: 100 } });
  store.prep(`INSERT INTO series (id, name, id_time, first_visible, detail_at, cover, created_at, updated_at)
    VALUES (@id, @name, @id_time, @first_visible, @detail_at, 'cover', @now, @now)`).run({
    id, name: '测试剧', id_time: Math.floor(Date.now() / 1000) - 10 * 86400,
    first_visible: Math.floor(Date.now() / 1000) - 10 * 86400, detail_at: Date.now() - 500, now: Date.now()
  });
  store.addStats(require('../src/util').bjDay(), id, { heat: 100, likes: null, favorites: null, rating: 8 });
  const result = await crawler.crawlDetailRefresh();
  assert.equal(result.metricsQueued, 1);
  assert.equal(typeof result.day, 'string');
  assert.equal(queue(store).get(id).priority, PRIO.metrics);

  const [job] = store.leaseQueue(1);
  const http = { async get() { return { status: 200, parsed: {
    id, name: '测试剧', heat: 123, likes: 1740000, favorites: 894000, rating: 8,
    firstVisible: Math.floor(Date.now() / 1000) - 10 * 86400, related: [], reviews: []
  } }; } };
  const real = new Crawler({ store, http, config: { refreshDays: REFRESH, backfillEnabled: false } });
  await real.fetchDetail(job.id, { reason: job.reason });
  store.queueDone(job.id, job);
  const row = store.prep('SELECT likes, favorites FROM stats WHERE id = @id AND day = @day').get({ id, day: result.day });
  assert.deepEqual({ ...row }, { likes: 1740000, favorites: 894000 });
});

test('worker 遇到可重试错误保留退避，不因高优先级扫描当场复原', async () => {
  const store = new Store(':memory:');
  const id = makeId(Math.floor(Date.now() / 1000) - 10 * 86400, 1);
  store.enqueue(id, PRIO.metrics, 'metrics');
  const crawler = { store, config: { backfillEnabled: true }, detailStats: { ok: 0, offline: 0, failed: 0, requeued: 0 },
    async fetchDetail() { throw new HttpError('HTTP 503', 503, 'server'); } };
  const worker = new DetailWorker(crawler, { workers: 1 });
  worker.start();
  await new Promise(resolve => setTimeout(resolve, 100));
  worker.stop();
  const row = queue(store).get(id);
  assert.equal(row.attempts, 1);
  assert.equal(row.priority, PRIO.metrics);
  assert.ok(row.next_try > Date.now());
});

test('每分钟扫描本地运行，暂停时不被网络任务阻塞且不调用代理测速', async () => {
  const calls = [];
  const meta = new Map();
  const store = { getMeta: (k, d) => meta.get(k) ?? d, setMeta: (k, v) => meta.set(k, v) };
  const http = { rate: { current: 1 }, pausedUntil: Date.now() + 300000 };
  const crawler = {
    async crawlDetailRefresh() { calls.push('scan'); return {}; }, async crawlRanks() { calls.push('rank'); },
    async crawlCategories() { calls.push('category'); }, async syncSitemap() { calls.push('sitemap'); },
    async computeDeltas() { calls.push('deltas'); }
  };
  const scheduler = new Scheduler({ crawler, store, config: { rankIntervalMinutes: 60, categoryIntervalMinutes: 60,
    sitemapIntervalMinutes: 60, detailIntervalMinutes: 1 }, http, worker: {}, beforeJob: async job => calls.push(`probe:${job}`) });
  scheduler.tick();
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['scan']);
  assert.equal(scheduler.lastRun('detail-refresh').ok, true);
  assert.ok(scheduler.lastRun('detail-refresh').finishedAt);
  scheduler.http.pausedUntil = 0;
  scheduler.tick();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.includes('probe:detail-refresh'), false);
  assert.ok(calls.includes('probe:rank'));
});

test('自动扫描不改动在途租约，也不打断退避；手动打开仍可立即提优', () => {
  const store = new Store(':memory:');
  const id = makeId(Math.floor(NOW / 1000) - 10 * 86400, 1);
  store.enqueue(id, 60, 'category', NOW);
  const [leased] = store.leaseQueue(1, NOW);
  store.enqueue(id, PRIO.metrics, 'metrics', NOW + 1, { automatic: true });
  let row = queue(store).get(id);
  assert.equal(row.priority, 60);
  assert.equal(row.reason, 'category');
  assert.equal(row.next_try, leased.leaseUntil);
  store.queueRetry(id, 1, NOW + 2, 'HTTP 503', leased);
  const retried = queue(store).get(id);
  store.enqueue(id, PRIO.metrics, 'metrics', NOW + 3, { automatic: true });
  row = queue(store).get(id);
  assert.equal(row.priority, 60);
  assert.equal(row.attempts, 1);
  assert.equal(row.next_try, retried.next_try);
  store.enqueue(id, 100, 'user', NOW + 4);
  row = queue(store).get(id);
  assert.equal(row.priority, 100);
  assert.equal(row.next_try, 0);
});

test('旧数据库启动时先补每日扫描列，再创建主动刷新索引', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-migrate-'));
  const file = path.join(dir, 'old.db');
  try {
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec(`
      DROP INDEX idx_series_refresh;
      ALTER TABLE series DROP COLUMN metrics_enqueued_day;
      ALTER TABLE series DROP COLUMN refresh_enqueued_day;
    `);
    old.close();
    const store = new Store(file);
    const cols = store.prep('PRAGMA table_info(series)').all().map(r => r.name);
    assert.ok(cols.includes('metrics_enqueued_day'));
    assert.ok(cols.includes('refresh_enqueued_day'));
    const indexCols = store.prep("PRAGMA index_info('idx_series_refresh')").all().map(r => r.name);
    assert.deepEqual(indexCols, ['offline', 'upcoming', 'refresh_enqueued_day', 'detail_at']);
    store.close();
  } finally {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
    fs.rmdirSync(dir);
  }
});
