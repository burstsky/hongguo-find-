'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TREND_DAYS, computeSevenDayTrend, aggregateSevenDayTrends } = require('../src/trends');
const { bjDay, dayAdd } = require('../src/util');

const TEST_TIMEOUT_MS = 60000;
const UNKNOWN = { heat_d7: null, fav_d7: null, like_d7: null, heat_r7: null };

function closeRate(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-12, `${actual} 应接近 ${expected}`);
}

test('同季快照差值和对称热度变化使用同一对端点', { timeout: TEST_TIMEOUT_MS }, () => {
  assert.equal(TREND_DAYS, 7);
  const { heat_r7, ...changes } = computeSevenDayTrend(
    { heat: 110, favorites: 55, likes: 24 },
    { heat: 90, favorites: 45, likes: 20 }
  );
  assert.deepEqual(changes, { heat_d7: 20, fav_d7: 10, like_d7: 4 });
  closeRate(heat_r7, 0.2);
});

test('端点缺失或空对象不能生成零增长', { timeout: TEST_TIMEOUT_MS }, () => {
  const valid = { heat: 100, favorites: 20, likes: 30 };
  for (const missing of [null, undefined, {}]) {
    assert.deepEqual(computeSevenDayTrend(valid, missing), UNKNOWN);
    assert.deepEqual(computeSevenDayTrend(missing, valid), UNKNOWN);
  }
});

test('各指标独立判断缺失，不丢弃其他指标的有效窗口', { timeout: TEST_TIMEOUT_MS }, () => {
  assert.deepEqual(computeSevenDayTrend(
    { heat: 100, favorites: 25, likes: null },
    { heat: null, favorites: 20, likes: 10 }
  ), { heat_d7: null, heat_r7: null, fav_d7: 5, like_d7: null });
});

test('两端都是零代表真实零增长，不使用任意分母下限', { timeout: TEST_TIMEOUT_MS }, () => {
  assert.deepEqual(computeSevenDayTrend(
    { heat: 0, favorites: 0, likes: 0 },
    { heat: 0, favorites: 0, likes: 0 }
  ), { heat_d7: 0, heat_r7: 0, fav_d7: 0, like_d7: 0 });
});

test('热度单端为零时相对变化有限且为正负2', { timeout: TEST_TIMEOUT_MS }, () => {
  const up = computeSevenDayTrend({ heat: 10 }, { heat: 0 });
  const down = computeSevenDayTrend({ heat: 0 }, { heat: 10 });
  assert.equal(up.heat_d7, 10);
  assert.equal(up.heat_r7, 2);
  assert.equal(down.heat_d7, -10);
  assert.equal(down.heat_r7, -2);
});

test('交换端点只改变变化方向，等比例缩放不改变相对变化', { timeout: TEST_TIMEOUT_MS }, () => {
  const forward = computeSevenDayTrend({ heat: 300 }, { heat: 200 });
  const reversed = computeSevenDayTrend({ heat: 200 }, { heat: 300 });
  const scaled = computeSevenDayTrend({ heat: 3000000 }, { heat: 2000000 });
  closeRate(forward.heat_r7, 0.4);
  closeRate(reversed.heat_r7, -forward.heat_r7);
  closeRate(scaled.heat_r7, forward.heat_r7);
});

test('浮点指标保留精度，不修改传入快照', { timeout: TEST_TIMEOUT_MS }, () => {
  const current = Object.freeze({ heat: 100.5, favorites: 10, likes: 20 });
  const previous = Object.freeze({ heat: 100, favorites: 5, likes: 10 });
  const result = computeSevenDayTrend(current, previous);
  assert.equal(result.heat_d7, 0.5);
  closeRate(result.heat_r7, 1 / 200.5);
  assert.deepEqual(current, { heat: 100.5, favorites: 10, likes: 20 });
  assert.deepEqual(previous, { heat: 100, favorites: 5, likes: 10 });
});

test('非法非空快照值报错，不将坏数据默认为缺失', { timeout: TEST_TIMEOUT_MS }, () => {
  for (const [field, value] of [['heat', '100'], ['heat', Number.NaN], ['heat', Infinity], ['heat', -1], ['favorites', -1], ['likes', -1]]) {
    assert.throws(() => computeSevenDayTrend({ [field]: value }, { [field]: 10 }), new RegExp(field));
    assert.throws(() => computeSevenDayTrend({ [field]: 10 }, { [field]: value }), new RegExp(field));
  }
});

test('最大有限热度的单端零值仍得到正负2，不发生中间结果溢出', { timeout: TEST_TIMEOUT_MS }, () => {
  const up = computeSevenDayTrend({ heat: Number.MAX_VALUE }, { heat: 0 });
  const down = computeSevenDayTrend({ heat: 0 }, { heat: Number.MAX_VALUE });
  const same = computeSevenDayTrend({ heat: Number.MAX_VALUE }, { heat: Number.MAX_VALUE });
  assert.equal(up.heat_d7, Number.MAX_VALUE);
  assert.equal(up.heat_r7, 2);
  assert.equal(down.heat_d7, -Number.MAX_VALUE);
  assert.equal(down.heat_r7, -2);
  assert.equal(same.heat_d7, 0);
  assert.equal(same.heat_r7, 0);
});

test('两个最大有限增量的系列中位数仍有限，不丢失观测证据', { timeout: TEST_TIMEOUT_MS }, () => {
  const now = Date.now();
  const member = { episodes: 10, offline: 0, upcoming: 0, delta_day: bjDay(now), heat_d7: Number.MAX_VALUE, fav_d7: Number.MAX_VALUE, like_d7: Number.MAX_VALUE, heat_r7: 2 };
  const result = aggregateSevenDayTrends([member, { ...member }], now);
  for (const key of ['heat_d7', 'fav_d7', 'like_d7']) assert.equal(result[key], Number.MAX_VALUE);
  assert.equal(result.heat_r7, 2);
  assert.equal(result.heat_d7_count, 2);
  assert.equal(result.fav_d7_count, 2);
  assert.equal(result.like_d7_count, 2);
  assert.equal(result.trend_seasons, 2);
});

test('只聚合同一个结束日的7日窗口，旧日未来日和未注明日期不稀释中位数', { timeout: TEST_TIMEOUT_MS }, () => {
  const now = Date.parse('2026-12-27T12:00:00+08:00');
  const day = bjDay(now);
  const make = (delta_day, value) => ({ episodes: 10, offline: 0, upcoming: 0, delta_day, heat_d7: value, fav_d7: value, like_d7: value, heat_r7: value / 100 });
  const result = aggregateSevenDayTrends([
    make(day, 10), make(dayAdd(day, -1), 50), make(dayAdd(day, 1), 100), make(undefined, 150)
  ], now, day);
  assert.equal(result.heat_d7, 10);
  assert.equal(result.fav_d7, 10);
  assert.equal(result.like_d7, 10);
  assert.equal(result.heat_r7, 0.1);
  assert.equal(result.heat_d7_count, 1);
  assert.equal(result.fav_d7_count, 1);
  assert.equal(result.like_d7_count, 1);
  assert.equal(result.trend_seasons, 4);
});

test('历史结束日按当日已上线季计算覆盖分母，不纳入随后上线的季', { timeout: TEST_TIMEOUT_MS }, () => {
  const now = Date.parse('2026-12-27T12:00:00+08:00');
  const endDay = '2026-12-20';
  const base = { episodes: 10, offline: 0, upcoming: 0, delta_day: endDay, heat_d7: 10, fav_d7: 20, like_d7: 30, heat_r7: 0.1 };
  const result = aggregateSevenDayTrends([
    { ...base, first_visible: Date.parse('2026-12-19T12:00:00+08:00') / 1000 },
    { ...base, first_visible: Date.parse('2026-12-21T12:00:00+08:00') / 1000 }
  ], now, endDay);
  assert.equal(result.trend_seasons, 1);
  assert.equal(result.heat_d7_count, 1);
  assert.equal(result.fav_d7_count, 1);
  assert.equal(result.like_d7_count, 1);
});
