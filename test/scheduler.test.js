'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Scheduler,
  intervalJobDue
} = require('../src/scheduler');

const at = clock => Date.parse(`2026-12-14T${clock}:00+08:00`);

test('间隔任务在上一轮完成后满间隔才到期', () => {
  const finishedAt = at('08:00');
  assert.equal(intervalJobDue(null, 60, at('08:00')), true);
  assert.equal(intervalJobDue({ finishedAt }, 60, at('08:59')), false);
  assert.equal(intervalJobDue({ finishedAt }, 60, at('09:00')), true);
  assert.equal(intervalJobDue({ finishedAt }, 60, at('09:01')), true);
});

test('兼容缺少 finishedAt 的旧任务记录，非法间隔不触发任务', () => {
  assert.equal(intervalJobDue({ startedAt: at('08:00') }, 60, at('09:00')), true);
  assert.equal(intervalJobDue({ finishedAt: at('08:00') }, 0, at('12:00')), false);
});

test('榜单、分类列表、站点地图分别按配置的间隔到期', async () => {
  const calls = [];
  const scheduler = makeScheduler({
    async crawlRanks() { calls.push('rank'); },
    async crawlCategories() { calls.push('category'); },
    async syncSitemap() { calls.push('sitemap'); },
    async computeDeltas() { calls.push('deltas'); }
  });
  const now = Date.now();
  scheduler.store.setMeta('job:rank', { finishedAt: now - 61 * 60000 });
  scheduler.store.setMeta('job:category', { finishedAt: now - 59 * 60000 });
  scheduler.store.setMeta('job:sitemap', { finishedAt: now - 61 * 60000 });
  scheduler.tick();
  while (scheduler.current || scheduler.queue.length) await nextTurn();
  assert.deepEqual(calls.filter(job => job !== 'deltas'), ['rank', 'sitemap']);
});

function makeScheduler(crawler, beforeJob) {
  const meta = new Map();
  const store = {
    getMeta: (key, initial) => meta.get(key) ?? initial,
    setMeta: (key, value) => meta.set(key, value)
  };
  const config = { rankIntervalMinutes: 60, categoryIntervalMinutes: 60, sitemapIntervalMinutes: 60 };
  const http = { rate: { current: 1 }, pausedUntil: 0 };
  return new Scheduler({ crawler, store, config, http, worker: {}, beforeJob });
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('每个抓取任务开始前先检测并排序代理池，日增计算不重复测速', async () => {
  const events = [];
  const scheduler = makeScheduler({
    async crawlRanks() { events.push('rank'); },
    async crawlCategories() { events.push('category'); },
    async syncSitemap() { events.push('sitemap'); },
    async computeDeltas() { events.push('deltas'); }
  }, async job => events.push(`probe:${job}`));

  scheduler.tick();
  while (scheduler.current || scheduler.queue.length) await nextTurn();
  assert.deepEqual(events, [
    'probe:rank', 'rank',
    'probe:category', 'category',
    'probe:sitemap', 'sitemap',
    'deltas'
  ]);
});

test('全站暂停时保留计划和待执行任务，解除后补跑，不阻塞日增', async () => {
  const calls = [];
  const scheduler = makeScheduler({
    async crawlRanks() {
      calls.push('rank');
      if (calls.length === 1) {
        scheduler.http.pausedUntil = Date.now() + 300000;
        throw Object.assign(new Error('官网访问受限'), { kind: 'paused' });
      }
    },
    async crawlCategories() { calls.push('category'); },
    async syncSitemap() { calls.push('sitemap'); },
    async computeDeltas() { calls.push('deltas'); }
  });
  scheduler.tick();
  await nextTurn();
  scheduler.tick();
  assert.equal(scheduler.lastRun('rank'), null);
  assert.equal(scheduler.history[0].paused, true);
  assert.match(scheduler.history[0].error, /暂停待续/);
  assert.equal(scheduler.run('deltas'), true);
  await nextTurn();
  assert.deepEqual(calls, ['rank', 'deltas']);
  scheduler.http.pausedUntil = 0;
  scheduler.tick();
  while (scheduler.current || scheduler.queue.length) await nextTurn();
  scheduler.tick();
  assert.deepEqual(calls.filter(job => job !== 'deltas'), ['rank', 'rank', 'category', 'sitemap']);
  assert.equal(scheduler.lastRun('rank').ok, true);
  assert.equal(scheduler.lastRun('category').ok, true);
  assert.ok(scheduler.lastRun('category').finishedAt);
});

test('分类任务中途暂停时保留上次完成记录，恢复后才提交新记录', async () => {
  let interrupted = true;
  const scheduler = makeScheduler({
    async crawlCategories() {
      if (!interrupted) return;
      interrupted = false;
      scheduler.http.pausedUntil = Date.now() + 300000;
      throw Object.assign(new Error('官网访问受限'), { kind: 'paused' });
    },
    async computeDeltas() {}
  });
  const previous = { finishedAt: Date.now() - 61 * 60e3, ok: true };
  scheduler.store.setMeta('job:category', previous);
  scheduler.store.setMeta('job:rank', { finishedAt: Date.now() });
  scheduler.store.setMeta('job:sitemap', { finishedAt: Date.now() });
  scheduler.tick();
  await nextTurn();
  assert.equal(scheduler.history[0].paused, true);
  assert.deepEqual(scheduler.lastRun('category'), previous);
  scheduler.http.pausedUntil = 0;
  scheduler.tick();
  await nextTurn();
  assert.equal(scheduler.lastRun('category').ok, true);
  assert.ok(scheduler.lastRun('category').finishedAt > previous.finishedAt);
});

test('手动任务在全站暂停时只排队一次，恢复后即使未到定时时间也会执行', async () => {
  let attempts = 0;
  const scheduler = makeScheduler({
    async syncSitemap() {
      attempts++;
      throw new Error('解析失败');
    }
  });
  for (const job of ['rank', 'category', 'sitemap']) {
    scheduler.store.setMeta(`job:${job}`, { finishedAt: Date.now() });
  }
  scheduler.http.pausedUntil = Date.now() + 300000;
  assert.equal(scheduler.run('sitemap'), true);
  assert.equal(scheduler.run('sitemap'), false);
  scheduler.tick();
  assert.equal(attempts, 0);
  scheduler.http.pausedUntil = 0;
  scheduler.tick();
  await nextTurn();
  scheduler.tick();
  assert.equal(attempts, 1);
  assert.equal(scheduler.lastRun('sitemap').error, '解析失败');
});
