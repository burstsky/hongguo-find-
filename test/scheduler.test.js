'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
