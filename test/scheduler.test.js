'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Scheduler,
  normalizeDailyTimes,
  latestDailySlot,
  dailyJobDue
} = require('../src/scheduler');

const at = clock => Date.parse(`2026-12-14T${clock}:00+08:00`);
const times = ['08:00', '20:00'];

test('每日时间支持数组、单个字符串和去重排序', () => {
  assert.deepEqual(normalizeDailyTimes(times), [480, 1200]);
  assert.deepEqual(normalizeDailyTimes(['20:00', '08:00', '08:00']), [480, 1200]);
  assert.deepEqual(normalizeDailyTimes('08:00,20:00'), [480, 1200]);
});

test('08:00 和 20:00 各执行一次，期间不重复执行', () => {
  const morning = latestDailySlot(times, at('08:30'));
  assert.equal(morning.key, '2026-12-14@08:00');
  assert.equal(dailyJobDue(null, times, at('08:30')).key, morning.key);
  assert.equal(dailyJobDue({ slot: morning.key, finishedAt: at('08:40') }, times, at('19:59')), null);

  const evening = latestDailySlot(times, at('20:01'));
  assert.equal(evening.key, '2026-12-14@20:00');
  assert.equal(dailyJobDue({ slot: morning.key, finishedAt: at('08:40') }, times, at('20:01')).key, evening.key);
  assert.equal(dailyJobDue({ slot: evening.key, finishedAt: at('20:10') }, times, at('23:59')), null);
});

test('凌晨仍属于前一天 20:00 的调度窗口', () => {
  const slot = latestDailySlot(times, at('03:30'));
  assert.equal(slot.key, '2026-12-13@20:00');
});

test('兼容没有 slot 字段的旧任务记录', () => {
  const legacyMorning = { startedAt: at('08:05'), finishedAt: at('08:10') };
  assert.equal(dailyJobDue(legacyMorning, times, at('19:00')), null);
  assert.equal(dailyJobDue(legacyMorning, times, at('20:00')).key, '2026-12-14@20:00');
});

function makeScheduler(crawler, beforeJob) {
  const meta = new Map();
  const store = {
    getMeta: (key, initial) => meta.get(key) ?? initial,
    setMeta: (key, value) => meta.set(key, value)
  };
  const config = { rankIntervalMinutes: 120, categoryDailyAt: times, sitemapDailyAt: times };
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
  assert.ok(scheduler.lastRun('category').slot);
});

test('分类任务中途暂停时保留上次完成时段，恢复后才提交新时段', async () => {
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
  const previous = { slot: 'previous' };
  scheduler.store.setMeta('job:category', previous);
  scheduler.store.setMeta('job:rank', { finishedAt: Date.now() });
  scheduler.store.setMeta('job:sitemap', { finishedAt: Date.now() });
  scheduler.tick();
  await nextTurn();
  const slot = scheduler.history[0].slot;
  assert.ok(slot);
  assert.deepEqual(scheduler.lastRun('category'), previous);
  scheduler.http.pausedUntil = 0;
  scheduler.tick();
  await nextTurn();
  assert.equal(scheduler.lastRun('category').slot, slot);
  assert.equal(scheduler.lastRun('category').ok, true);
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
