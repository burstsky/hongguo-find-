'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_WEIGHTS, BAYESIAN_PRIOR_COUNT, NEUTRAL_SCORE,
  buildRecommendationContext, computeRecommendationScore, computeRecommendationScores
} = require('../src/recommend');

const TEST_TIMEOUT_MS = 60000;
const SUBSCORES = ['s_heat', 's_fav', 's_like', 's_rating', 's_heat_d7', 's_fav_d7', 's_like_d7'];

function row(gkey, extra = {}) {
  return {
    gkey, heat: 1000, favorites: 1000, likes: 1000, rating: 8, rating_count: 5000,
    heat_d7: null, fav_d7: null, like_d7: null, heat_r7: null,
    heat_d7_count: 0, fav_d7_count: 0, like_d7_count: 0, trend_seasons: 1,
    offline: 0, upcoming: 0, ...extra
  };
}

function scored(rows, options) {
  return new Map(computeRecommendationScores(rows, options).map(item => [item.gkey, item]));
}

function closeTo(actual, expected, tolerance = 0.00011) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} 应接近 ${expected}`);
}

test('推荐权重合计100%，评分与存量优先，所有分数有界', { timeout: TEST_TIMEOUT_MS }, () => {
  closeTo(Object.values(DEFAULT_WEIGHTS).reduce((sum, value) => sum + value, 0), 1, 1e-12);
  assert.equal(DEFAULT_WEIGHTS.rating, 0.50);
  assert.equal(DEFAULT_WEIGHTS.heat_d7, 0.01);
  assert.equal(BAYESIAN_PRIOR_COUNT, 500);
  assert.equal(NEUTRAL_SCORE, 0.5);
  const rows = [row('low', { heat: 0, favorites: 0, likes: 0, rating: 1 }), row('high', { heat: 1e12, favorites: 1e12, likes: 1e12, rating: 10 })];
  for (const item of computeRecommendationScores(rows)) {
    assert.ok(item.rec_score >= 0 && item.rec_score <= 100);
    for (const key of SUBSCORES) assert.ok(item[key] >= 0 && item[key] <= 1, key);
  }
});

test('98%、102%、负数和非有限权重明确失败，不偷偷归一化', { timeout: TEST_TIMEOUT_MS }, () => {
  for (const weights of [
    { ...DEFAULT_WEIGHTS, rating: 0.48 },
    { ...DEFAULT_WEIGHTS, rating: 0.52 },
    { ...DEFAULT_WEIGHTS, heat: -0.1, rating: 0.7 },
    { ...DEFAULT_WEIGHTS, likes: Number.NaN },
    { ...DEFAULT_WEIGHTS, likes: Infinity }
  ]) assert.throws(() => buildRecommendationContext([row('a')], { weights }));
  const incomplete = { ...DEFAULT_WEIGHTS };
  delete incomplete.likes;
  assert.throws(() => buildRecommendationContext([row('a')], { weights: incomplete }));
});

test('评分与头部展开参数的非法值明确失败', { timeout: TEST_TIMEOUT_MS }, () => {
  for (const options of [
    { priorCount: -1 }, { priorCount: Number.NaN }, { priorCount: Infinity },
    { headBaseWeight: -0.1 }, { headBaseWeight: 1.1 },
    { headPercentile: 1 }, { headPercentile: Number.NaN },
    { heatTrendScale: 0 }, { heatTrendScale: -1 }
  ]) assert.throws(() => buildRecommendationContext([row('a')], options));
});

test('坏的非空指标数据明确报错，缺失数据才允许按未知处理', { timeout: TEST_TIMEOUT_MS }, () => {
  for (const [field, value] of [
    ['heat', '100'], ['heat', Number.NaN], ['heat', Infinity], ['heat', -1],
    ['favorites', -1], ['likes', -1], ['rating', -1], ['rating', 10.1],
    ['rating_count', -1], ['rating_count', 1.5], ['heat_r7', 2.1]
  ]) assert.throws(() => buildRecommendationContext([row('bad', { [field]: value })]), new RegExp(field));
});

test('规模分同值同分、单调，并排除缺失值和不在架作品的基准影响', { timeout: TEST_TIMEOUT_MS }, () => {
  const rows = [row('low', { heat: 10 }), row('tie-a', { heat: 20 }), row('tie-b', { heat: 20 }), row('high', { heat: 30 })];
  const base = scored(rows);
  const withUnknown = scored([...rows, row('none', { heat: null }), row('offline', { heat: 1e12, offline: 1 }), row('upcoming', { heat: 1e12, upcoming: 1 })]);
  assert.equal(base.get('tie-a').s_heat, base.get('tie-b').s_heat);
  assert.ok(base.get('low').s_heat < base.get('tie-a').s_heat);
  assert.ok(base.get('tie-a').s_heat < base.get('high').s_heat);
  closeTo(base.get('tie-a').rec_details.metrics.heat.percentile, 0.5);
  for (const item of rows) assert.equal(withUnknown.get(item.gkey).s_heat, base.get(item.gkey).s_heat);
  assert.equal(withUnknown.get('none').s_heat, 0);
  assert.equal(withUnknown.get('none').rec_details.metrics.heat.known, false);
  assert.equal(withUnknown.get('none').rec_details.metrics.heat.percentile, null);
  assert.equal(withUnknown.get('offline').rec_score, null);
  assert.equal(withUnknown.get('upcoming').rec_score, null);
});

test('最高1%的规模分获得更大区分空间，阈值附近连续', { timeout: TEST_TIMEOUT_MS }, () => {
  const rows = Array.from({ length: 2001 }, (_, i) => row(String(i), { heat: i }));
  const result = scored(rows);
  const threshold = result.get('1980').s_heat;
  const below = result.get('1979').s_heat;
  const above = result.get('1981').s_heat;
  assert.ok(threshold > below && above > threshold);
  assert.ok(above - below < 0.02);
  const bodyGap = result.get('1950').s_heat - result.get('1940').s_heat;
  const headGap = result.get('1990').s_heat - result.get('1980').s_heat;
  assert.ok(headGap > bodyGap * 10);
});

test('无评分或无人数保持中性，不借题材先验冒充高口碑', { timeout: TEST_TIMEOUT_MS }, () => {
  const rows = [
    row('low', { rating: 4 }), row('high', { rating: 9.5 }),
    row('unrated-fantasy', { rating: null, rating_count: null, tags: '|奇幻|' }),
    row('unrated-romance', { rating: null, rating_count: 100000, tags: '|爱情|' }),
    row('no-count', { rating: 10, rating_count: 0 })
  ];
  const result = scored(rows);
  for (const key of ['unrated-fantasy', 'unrated-romance', 'no-count']) {
    const item = result.get(key);
    assert.equal(item.s_rating, NEUTRAL_SCORE);
    assert.equal(item.rec_details.rating.known, false);
    assert.equal(item.rec_details.rating.confidence, 0);
    assert.equal(item.rec_details.rating.percentile, null);
  }
  assert.ok(result.get('high').s_rating > NEUTRAL_SCORE);
  assert.ok(result.get('low').s_rating < NEUTRAL_SCORE);
  assert.ok(result.get('high').rec_score > result.get('unrated-fantasy').rec_score);
});

test('人数增加仅使口碑分趋近实际评分，低分不会无条件加分', { timeout: TEST_TIMEOUT_MS }, () => {
  const context = buildRecommendationContext([row('low', { rating: 4 }), row('high', { rating: 9.5 })]);
  const highSmall = computeRecommendationScore(row('small-high', { rating: 9.5, rating_count: 100 }), context);
  const highLarge = computeRecommendationScore(row('large-high', { rating: 9.5, rating_count: 10000 }), context);
  const lowSmall = computeRecommendationScore(row('small-low', { rating: 4, rating_count: 100 }), context);
  const lowLarge = computeRecommendationScore(row('large-low', { rating: 4, rating_count: 10000 }), context);
  assert.ok(highLarge.s_rating > highSmall.s_rating);
  assert.ok(lowLarge.s_rating < lowSmall.s_rating);
  closeTo(highSmall.rec_details.rating.confidence, 100 / 600);
  closeTo(highLarge.rec_details.rating.confidence, 10000 / 10500);
});

test('单独的1分作品不因排名唯一而获得高口碑分', { timeout: TEST_TIMEOUT_MS }, () => {
  const oneVote = computeRecommendationScores([row('one-vote', { rating: 1, rating_count: 1 })])[0];
  const manyVotes = computeRecommendationScores([row('many-votes', { rating: 1, rating_count: 10000 })])[0];
  assert.ok(oneVote.s_rating < NEUTRAL_SCORE);
  assert.ok(manyVotes.s_rating < 0.15);
  assert.ok(manyVotes.s_rating < oneVote.s_rating);
  assert.equal(oneVote.rec_details.rating.known, true);
  assert.equal(manyVotes.rec_details.rating.known, true);
});

test('同人数下9.2与8.8的原始评分差距得到保留，唯一10分仍有正向证据', { timeout: TEST_TIMEOUT_MS }, () => {
  const result = scored([
    row('9.2', { rating: 9.2, rating_count: 10000 }),
    row('8.8', { rating: 8.8, rating_count: 10000 })
  ]);
  assert.ok(result.get('9.2').s_rating > result.get('8.8').s_rating);
  closeTo(result.get('9.2').s_rating, 0.9);
  closeTo(result.get('8.8').s_rating, 0.8619047619);
  const only = computeRecommendationScores([row('only', { rating: 10, rating_count: 10000 })])[0];
  assert.ok(only.s_rating > 0.95);
  assert.equal(only.rec_details.rating.known, true);
});

test('评分百分位只作诊断，基准仅包含有评分及有效人数的作品', { timeout: TEST_TIMEOUT_MS }, () => {
  const result = scored([
    row('low', { rating: 4 }), row('high', { rating: 10 }),
    row('unrated', { rating: null, rating_count: 1000000 }),
    row('no-count', { rating: 9, rating_count: 0 }),
    row('not-open', { rating: 0, rating_count: 1000000 })
  ]);
  assert.equal(result.get('low').rec_details.rating.percentile, 0);
  assert.equal(result.get('high').rec_details.rating.percentile, 1);
  assert.equal(result.get('unrated').rec_details.rating.percentile, null);
  assert.equal(result.get('no-count').rec_details.rating.percentile, null);
  assert.equal(result.get('not-open').rec_details.rating.percentile, null);
  assert.equal(result.get('not-open').s_rating, NEUTRAL_SCORE);
});

test('没有任何评分证据时所有口碑分中性，空库和全下架库可计算', { timeout: TEST_TIMEOUT_MS }, () => {
  assert.deepEqual(computeRecommendationScores([]), []);
  const result = computeRecommendationScores([row('a', { rating: null }), row('b', { rating_count: null })]);
  assert.ok(result.every(item => item.s_rating === NEUTRAL_SCORE));
  assert.equal(computeRecommendationScores([row('offline', { offline: 1 })])[0].rec_score, null);
});

test('真实零增长和未知趋势都是中性，但诊断区分已观测与未观测', { timeout: TEST_TIMEOUT_MS }, () => {
  const result = scored([
    row('unknown', { heat_d7: 100, fav_d7: 100, like_d7: 100, heat_r7: 0.2 }),
    row('zero', { heat_d7: 0, fav_d7: 0, like_d7: 0, heat_r7: 0, heat_d7_count: 1, fav_d7_count: 1, like_d7_count: 1 })
  ]);
  for (const key of ['s_heat_d7', 's_fav_d7', 's_like_d7']) {
    assert.equal(result.get('unknown')[key], NEUTRAL_SCORE);
    assert.equal(result.get('zero')[key], NEUTRAL_SCORE);
  }
  for (const key of ['heat', 'favorites', 'likes']) {
    assert.equal(result.get('unknown').rec_details.trends[key].known, false);
    assert.equal(result.get('unknown').rec_details.trends[key].coverage, 0);
    assert.equal(result.get('zero').rec_details.trends[key].known, true);
    assert.equal(result.get('zero').rec_details.trends[key].coverage, 1);
  }
});

test('完整窗口的上涨高于中性，下跌低于中性，未知样本不改变趋势尺度', { timeout: TEST_TIMEOUT_MS }, () => {
  const complete = { heat_d7_count: 1, fav_d7_count: 1, like_d7_count: 1 };
  const rows = [
    row('up', { ...complete, heat_d7: 100, heat_r7: 0.2, fav_d7: 100, like_d7: 200 }),
    row('down', { ...complete, heat_d7: -100, heat_r7: -0.2, fav_d7: -100, like_d7: -200 })
  ];
  const base = scored(rows);
  const extended = scored([...rows, ...Array.from({ length: 50 }, (_, i) => row('unknown-' + i, { fav_d7: 1e12, like_d7: 1e12 }))]);
  for (const key of ['s_heat_d7', 's_fav_d7', 's_like_d7']) {
    assert.ok(base.get('up')[key] > NEUTRAL_SCORE);
    assert.ok(base.get('down')[key] < NEUTRAL_SCORE);
    assert.equal(extended.get('up')[key], base.get('up')[key]);
    assert.equal(extended.get('down')[key], base.get('down')[key]);
  }
});

test('只有一半季有完整窗口时，趋势相对中性的偏移减半', { timeout: TEST_TIMEOUT_MS }, () => {
  const values = { heat_d7: 1000, heat_r7: 0.1, fav_d7: 1000, like_d7: 2000, trend_seasons: 4 };
  const result = scored([
    row('full', { ...values, heat_d7_count: 4, fav_d7_count: 4, like_d7_count: 4 }),
    row('half', { ...values, heat_d7_count: 2, fav_d7_count: 2, like_d7_count: 2 })
  ]);
  for (const key of ['s_heat_d7', 's_fav_d7', 's_like_d7']) {
    closeTo(result.get('half')[key] - NEUTRAL_SCORE, (result.get('full')[key] - NEUTRAL_SCORE) / 2);
  }
  for (const key of ['heat', 'favorites', 'likes']) {
    const details = result.get('half').rec_details.trends[key];
    assert.equal(details.coverage, 0.5);
    assert.equal(details.observedSeasons, 2);
    assert.equal(details.totalSeasons, 4);
  }
});

test('相同绝对热度下降按相对变化区分，轻微回落不会被判成强烈衰退', { timeout: TEST_TIMEOUT_MS }, () => {
  const result = scored([
    row('minor', { heat_d7: -10000, heat_r7: -0.0056, heat_d7_count: 1 }),
    row('major', { heat_d7: -10000, heat_r7: -0.0643, heat_d7_count: 1 })
  ]);
  assert.ok(result.get('minor').s_heat_d7 > 0.45);
  assert.ok(result.get('major').s_heat_d7 < 0.35);
  assert.ok(result.get('minor').s_heat_d7 > result.get('major').s_heat_d7);
});

test('计算不修改输入，改变输入顺序不改变各剧评分', { timeout: TEST_TIMEOUT_MS }, () => {
  const rows = [row('a', { heat: 10, rating: 6 }), row('b', { heat: 20, rating: 9 }), row('c', { heat: null, rating: null })];
  const before = structuredClone(rows);
  rows.forEach(Object.freeze);
  Object.freeze(rows);
  const first = scored(rows);
  const second = scored([...rows].reverse());
  assert.deepEqual(rows, before);
  for (const item of rows) assert.deepEqual(second.get(item.gkey), first.get(item.gkey));
});

test('六部偏好样本计算结果有界，不把指定名次写成验收条件', { timeout: TEST_TIMEOUT_MS }, () => {
  const fixtures = [
    ['我合成了全世界', 47049948, 1522000, 5159500, 9.2, 78737, -265110, 41000, 216000],
    ['凡人百世书', 45895668, 1356000, 4417000, 9.2, 147830, 186838, 22000, 119000],
    ['满院亲戚全是上古大妖', 46102920, 1130000, 4042000, 9.1, 112309, -670000, 16000, 97000],
    ['花茶人偶苗疆少主他又争又抢', 44850985, 1158000, 2885000, 9.1, 91172, -172697, 17000, 46000],
    ['全球终考', 54648126, 1644000, 4862000, 9.1, 86317, 949808, 416500, 1125000],
    ['异域新序', 55150000, 3164500, 4728500, 9.1, 43000, -3790000, 436500, 672000]
  ];
  const rows = fixtures.map(([title, heat, favorites, likes, rating, rating_count, heat_d7, fav_d7, like_d7]) => row(title, { heat, favorites, likes, rating, rating_count, heat_d7, fav_d7, like_d7 }));
  for (const item of computeRecommendationScores(rows)) {
    assert.ok(Number.isFinite(item.rec_score) && item.rec_score >= 0 && item.rec_score <= 100);
    assert.equal(item.rec_details.rating.known, true);
    // 只有系列级原始增量，不能反推同季窗口与相对变化。
    assert.equal(item.rec_details.trends.heat.known, false);
  }
});

test('最大有限规模和正负增量仍得到有界分数，尺度估计不溢出', { timeout: TEST_TIMEOUT_MS }, () => {
  const counts = { heat_d7_count: 1, fav_d7_count: 1, like_d7_count: 1 };
  const result = scored([
    row('up', { ...counts, heat: Number.MAX_VALUE, favorites: Number.MAX_VALUE, likes: Number.MAX_VALUE, heat_d7: Number.MAX_VALUE, fav_d7: Number.MAX_VALUE, like_d7: Number.MAX_VALUE, heat_r7: 2 }),
    row('down', { ...counts, heat: 0, favorites: 0, likes: 0, heat_d7: -Number.MAX_VALUE, fav_d7: -Number.MAX_VALUE, like_d7: -Number.MAX_VALUE, heat_r7: -2 })
  ]);
  closeTo(result.get('up').s_fav_d7, 0.75);
  closeTo(result.get('down').s_fav_d7, 0.25);
  closeTo(result.get('up').s_like_d7, 0.75);
  closeTo(result.get('down').s_like_d7, 0.25);
  for (const item of result.values()) {
    assert.ok(Number.isFinite(item.rec_score) && item.rec_score >= 0 && item.rec_score <= 100);
    for (const key of SUBSCORES) assert.ok(Number.isFinite(item[key]) && item[key] >= 0 && item[key] <= 1, key);
  }
});

test('空趋势尺度的新非零观测等待校准，全库重新校准后才产生正向分数', { timeout: TEST_TIMEOUT_MS }, () => {
  const initial = row('initial');
  const context = buildRecommendationContext([initial]);
  const first = row('first', { fav_d7: 1000, like_d7: 2000, fav_d7_count: 1, like_d7_count: 1 });
  const awaiting = computeRecommendationScore(first, context);
  for (const key of ['favorites', 'likes']) {
    assert.equal(awaiting.rec_details.trends[key].known, true);
    assert.equal(awaiting.rec_details.trends[key].calibrated, false);
  }
  assert.equal(awaiting.s_fav_d7, NEUTRAL_SCORE);
  assert.equal(awaiting.s_like_d7, NEUTRAL_SCORE);
  const recalibrated = computeRecommendationScore(first, buildRecommendationContext([initial, first]));
  assert.equal(recalibrated.rec_details.trends.favorites.calibrated, true);
  assert.equal(recalibrated.rec_details.trends.likes.calibrated, true);
  assert.ok(recalibrated.s_fav_d7 > NEUTRAL_SCORE);
  assert.ok(recalibrated.s_like_d7 > NEUTRAL_SCORE);
  const zero = computeRecommendationScore(row('zero', { fav_d7: 0, like_d7: 0, fav_d7_count: 1, like_d7_count: 1 }), context);
  assert.equal(zero.rec_details.trends.favorites.calibrated, true);
  assert.equal(zero.s_fav_d7, NEUTRAL_SCORE);
});

test('总推荐分可由公开全精度分项与权重重组，最终分数按契约保留两位', { timeout: TEST_TIMEOUT_MS }, () => {
  const rows = [
    row('small', { heat: 111, favorites: 777, likes: 222, rating: 8.8, rating_count: 7001, heat_r7: -0.01234, heat_d7: -123, fav_d7: 1234, like_d7: 2345, heat_d7_count: 1, fav_d7_count: 1, like_d7_count: 1 }),
    row('large', { heat: 777, favorites: 222, likes: 111, rating: 9.2, rating_count: 78737 })
  ];
  for (const item of computeRecommendationScores(rows)) {
    const total = 100 * (DEFAULT_WEIGHTS.heat * item.s_heat + DEFAULT_WEIGHTS.favorites * item.s_fav + DEFAULT_WEIGHTS.likes * item.s_like + DEFAULT_WEIGHTS.rating * item.s_rating + DEFAULT_WEIGHTS.heat_d7 * item.s_heat_d7 + DEFAULT_WEIGHTS.fav_d7 * item.s_fav_d7 + DEFAULT_WEIGHTS.like_d7 * item.s_like_d7);
    assert.equal(item.rec_score, Math.round(total * 100) / 100);
    assert.ok(Math.abs(item.rec_score - total) <= 0.005 + 1e-10);
  }
});
