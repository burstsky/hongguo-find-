'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { Crawler } = require('../src/crawler');

const DAY = 86400e3;
const REFRESH_DAYS = { recent: 1, mid: 7, old: 45 };

function makeId(sec, low) {
  return String((BigInt(sec) << 32n) + BigInt(low));
}

function insertSeries(store, id, ageDays, refreshedDaysAgo, now) {
  const born = Math.floor((now - ageDays * DAY) / 1000);
  store.prep(`
    INSERT INTO series (id, name, id_time, first_visible, detail_at, created_at, updated_at)
    VALUES (@id, @name, @id_time, @first_visible, @detail_at, @now, @now)
  `).run({
    id,
    name: `测试剧${id.slice(-3)}`,
    id_time: born,
    first_visible: born,
    detail_at: now - refreshedDaysAgo * DAY,
    now
  });
}

test('详情页按上线年龄使用不同刷新周期', () => {
  const store = new Store(':memory:');
  const crawler = new Crawler({ store, http: {}, config: { refreshDays: REFRESH_DAYS } });
  const now = Date.parse('2026-12-21T12:00:00Z');
  const row = (ageDays, refreshedDaysAgo) => ({
    first_visible: Math.floor((now - ageDays * DAY) / 1000),
    detail_at: now - refreshedDaysAgo * DAY
  });

  assert.equal(crawler.refreshDue(row(10, 0.9), now), false);
  assert.equal(crawler.refreshDue(row(10, 1.1), now), true);
  assert.equal(crawler.refreshDue(row(90, 6.9), now), false);
  assert.equal(crawler.refreshDue(row(90, 7.1), now), true);
  assert.equal(crawler.refreshDue(row(365, 44.9), now), false);
  assert.equal(crawler.refreshDue(row(365, 45.1), now), true);
  assert.equal(crawler.refreshDue({ first_visible: null, id_time: null, detail_at: now - 46 * DAY }, now), true);
});

test('分类列表按年龄阈值把过期详情排入队列', () => {
  const store = new Store(':memory:');
  const crawler = new Crawler({
    store,
    http: {},
    config: { refreshDays: REFRESH_DAYS, backfillEnabled: true }
  });
  const now = Date.now();
  const base = Math.floor(now / 1000);
  const recentDue = makeId(base - 10 * 86400, 1);
  const recentFresh = makeId(base - 10 * 86400, 2);
  const midDue = makeId(base - 90 * 86400, 3);
  const oldDue = makeId(base - 365 * 86400, 4);
  const oldFresh = makeId(base - 365 * 86400, 5);

  insertSeries(store, recentDue, 10, 2, now);
  insertSeries(store, recentFresh, 10, 0.5, now);
  insertSeries(store, midDue, 90, 8, now);
  insertSeries(store, oldDue, 365, 46, now);
  insertSeries(store, oldFresh, 365, 44, now);

  crawler.ingestCategory({
    items: [recentDue, recentFresh, midDue, oldDue, oldFresh].map(id => ({ id, name: `剧${id.slice(-2)}` })),
    genres: []
  }, 'comic', now);

  const queue = new Map(store.prep('SELECT id, priority, reason FROM detail_queue').all().map(row => [row.id, row]));
  assert.deepEqual([...queue.keys()].sort(), [recentDue, midDue, oldDue].sort());
  for (const id of [recentDue, midDue, oldDue]) {
    assert.equal(queue.get(id).priority, 60);
    assert.equal(queue.get(id).reason, 'category');
  }
  assert.equal(queue.has(recentFresh), false);
  assert.equal(queue.has(oldFresh), false);
});

test('站点地图变更时按年龄阈值决定是否刷新已有详情', async () => {
  const store = new Store(':memory:');
  const crawler = new Crawler({
    store,
    http: {},
    config: { refreshDays: REFRESH_DAYS, backfillEnabled: false }
  });
  const now = Date.now();
  const base = Math.floor(now / 1000);
  const recentDue = makeId(base - 10 * 86400, 11);
  const oldDue = makeId(base - 365 * 86400, 12);
  const oldFresh = makeId(base - 365 * 86400, 13);

  insertSeries(store, recentDue, 10, 2, now);
  insertSeries(store, oldDue, 365, 46, now);
  insertSeries(store, oldFresh, 365, 44, now);
  const putSm = store.prep('INSERT INTO sitemap_ids (id, lastmod) VALUES (@id, @lastmod)');
  for (const id of [recentDue, oldDue, oldFresh]) putSm.run({ id, lastmod: 1 });

  await crawler.ingestSitemap([
    { id: recentDue, lastmod: 2 },
    { id: oldDue, lastmod: 2 },
    { id: oldFresh, lastmod: 2 }
  ]);

  const queue = new Map(store.prep('SELECT id, reason FROM detail_queue').all().map(row => [row.id, row]));
  assert.equal(queue.get(recentDue)?.reason, 'sitemap-changed');
  assert.equal(queue.get(oldDue)?.reason, 'sitemap-changed');
  assert.equal(queue.has(oldFresh), false);
});
