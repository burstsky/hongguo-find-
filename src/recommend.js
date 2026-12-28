'use strict';
/** 长期口碑优先；百分位只描述其有效样本池，趋势用真实幅度和季覆盖度。 */
const { optionalNumber, median } = require('./util');

const SCORE_VERSION = 'v3-observed-seven-day';
const DEFAULT_WEIGHTS = Object.freeze({
  heat: 0.10, favorites: 0.14, likes: 0.14, rating: 0.50,
  heat_d7: 0.01, fav_d7: 0.07, like_d7: 0.04
});
const BAYESIAN_PRIOR_COUNT = 500;
const NEUTRAL_SCORE = 0.5;
const HEAD_BASE_WEIGHT = 0.75;
const HEAD_PERCENTILE = 0.99;
const HEAT_TREND_SCALE = 0.1;
const WEIGHT_SUM_TOLERANCE = 1e-12;
const METRIC_FIELDS = ['heat', 'favorites', 'likes'];
const TREND_FIELDS = [
  { name: 'heat', value: 'heat_r7', count: 'heat_d7_count', weight: 'heat_d7', score: 's_heat_d7' },
  { name: 'favorites', value: 'fav_d7', count: 'fav_d7_count', weight: 'fav_d7', score: 's_fav_d7' },
  { name: 'likes', value: 'like_d7', count: 'like_d7_count', weight: 'like_d7', score: 's_like_d7' }
];
const SUBSCORE_FIELDS = ['s_heat', 's_fav', 's_like', 's_rating', 's_heat_d7', 's_fav_d7', 's_like_d7'];

function validateRow(row) {
  if (!row || typeof row.gkey !== 'string' || !row.gkey) throw new TypeError('gkey 必须是非空字符串');
  for (const field of METRIC_FIELDS) optionalNumber(row[field], field, { min: 0 });
  optionalNumber(row.rating, 'rating', { min: 0, max: 10 });
  optionalNumber(row.rating_count, 'rating_count', { min: 0, integer: true });
  optionalNumber(row.heat_r7, 'heat_r7', { min: -2, max: 2 });
  for (const field of ['heat_d7', 'fav_d7', 'like_d7']) optionalNumber(row[field], field);
  const seasons = optionalNumber(row.trend_seasons, 'trend_seasons', { min: 0, integer: true }) ?? 0;
  for (const trend of TREND_FIELDS) {
    const count = optionalNumber(row[trend.count], trend.count, { min: 0, integer: true }) ?? 0;
    if (count > seasons) throw new RangeError(`${trend.count} 不能超过 trend_seasons`);
    if (count && row[trend.value] == null) throw new Error(`${trend.value} 缺失但 ${trend.count} 不为零`);
  }
}

function buildRanker(values) {
  const sorted = values.filter(value => value != null).sort((a, b) => a - b);
  function bound(value, inclusive) {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < value || (inclusive && sorted[mid] === value)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  return {
    count: sorted.length,
    rank(value) {
      if (value == null || !sorted.length) return null;
      if (sorted.length === 1) return value >= sorted[0] ? 1 : 0;
      const lower = bound(value, false);
      const upper = bound(value, true);
      const rank = (lower + Math.max(lower, upper - 1)) / 2;
      return Math.min(1, Math.max(0, rank / (sorted.length - 1)));
    }
  };
}

function ratingKnown(row) {
  return row.rating != null && row.rating > 0 && row.rating_count != null && row.rating_count > 0;
}

function validateOptions(options) {
  const weights = { ...(options.weights ?? DEFAULT_WEIGHTS) };
  const fields = Object.keys(DEFAULT_WEIGHTS);
  if (Object.keys(weights).length !== fields.length) throw new Error('weights 必须包含且仅包含七个评分指标');
  for (const field of fields) {
    if (optionalNumber(weights[field], `weights.${field}`, { min: 0, max: 1 }) == null) throw new Error(`weights.${field} 缺失`);
  }
  if (Math.abs(Object.values(weights).reduce((sum, value) => sum + value, 0) - 1) > WEIGHT_SUM_TOLERANCE) {
    throw new Error('weights 总和必须为 1');
  }
  const priorCount = options.priorCount ?? BAYESIAN_PRIOR_COUNT;
  const headBaseWeight = options.headBaseWeight ?? HEAD_BASE_WEIGHT;
  const headPercentile = options.headPercentile ?? HEAD_PERCENTILE;
  const heatTrendScale = options.heatTrendScale ?? HEAT_TREND_SCALE;
  optionalNumber(priorCount, 'priorCount', { min: Number.MIN_VALUE });
  optionalNumber(headBaseWeight, 'headBaseWeight', { min: 0, max: 1 });
  optionalNumber(headPercentile, 'headPercentile', { min: 0, max: 1 - Number.EPSILON });
  optionalNumber(heatTrendScale, 'heatTrendScale', { min: Number.MIN_VALUE });
  return { weights: Object.freeze(weights), priorCount, headBaseWeight, headPercentile, heatTrendScale };
}

function trendCoverage(row, trend) {
  const observedSeasons = row[trend.count] ?? 0;
  const totalSeasons = row.trend_seasons ?? 0;
  return { observedSeasons, totalSeasons, coverage: totalSeasons ? observedSeasons / totalSeasons : 0 };
}

function buildRecommendationContext(rows, options = {}) {
  const parameters = validateOptions(options);
  rows.forEach(validateRow);
  const active = rows.filter(row => !row.offline && !row.upcoming);
  const metrics = Object.fromEntries(METRIC_FIELDS.map(field => [field, buildRanker(active.map(row => row[field]))]));
  const ratings = buildRanker(active.filter(ratingKnown).map(row => row.rating));
  const scales = { heat: parameters.heatTrendScale };
  const trendSamples = {};
  for (const trend of TREND_FIELDS) {
    const observed = active.filter(row => trendCoverage(row, trend).coverage > 0);
    trendSamples[trend.name] = observed.length;
    if (trend.name !== 'heat') {
      scales[trend.name] = median(observed.map(row => Math.abs(row[trend.value])).filter(value => value > 0)) ?? 0;
    }
  }
  return { ...parameters, activeCount: active.length, metrics, ratings, scales, trendSamples };
}

function expandHead(percentile, context) {
  const head = Math.max(0, (percentile - context.headPercentile) / (1 - context.headPercentile));
  return context.headBaseWeight * percentile + (1 - context.headBaseWeight) * head;
}

function trendScore(row, trend, context) {
  const coverage = trendCoverage(row, trend);
  const known = coverage.observedSeasons > 0;
  const value = known ? row[trend.value] : null;
  const scale = context.scales[trend.name];
  // 首个非零观测超出空尺度时，显式等待校准，不能直接给满分。
  const calibrated = known && (value === 0 || scale > 0);
  const movement = !calibrated || value === 0 ? 0 : Math.sign(value) / (1 + scale / Math.abs(value));
  return {
    score: NEUTRAL_SCORE + coverage.coverage * 0.5 * movement,
    details: { known, calibrated, ...coverage, value }
  };
}

function computeRecommendationScore(row, context) {
  validateRow(row);
  if (row.offline || row.upcoming || !context.activeCount) {
    return {
      gkey: row.gkey, ...Object.fromEntries(SUBSCORE_FIELDS.map(field => [field, null])), rec_score: null,
      rec_details: { eligible: !row.offline && !row.upcoming, calibrated: context.activeCount > 0 }
    };
  }
  const metrics = {};
  const metricScores = {};
  for (const field of METRIC_FIELDS) {
    const known = row[field] != null;
    const percentile = known ? context.metrics[field].rank(row[field]) : null;
    metrics[field] = { known, percentile };
    metricScores[field] = percentile == null || row[field] === 0 ? 0 : expandHead(percentile, context);
  }
  const known = ratingKnown(row);
  const count = known ? row.rating_count : 0;
  const confidence = count ? 1 / (1 + context.priorCount / count) : 0;
  // 一次人数收缩；缺评分时不把题材先验写成已验证口碑。
  const sRating = NEUTRAL_SCORE + confidence * (known ? row.rating / 10 - NEUTRAL_SCORE : 0);
  const trends = Object.fromEntries(TREND_FIELDS.map(trend => [trend.name, trendScore(row, trend, context)]));
  const subscores = {
    s_heat: metricScores.heat, s_fav: metricScores.favorites, s_like: metricScores.likes, s_rating: sRating,
    ...Object.fromEntries(TREND_FIELDS.map(trend => [trend.score, trends[trend.name].score]))
  };
  const weights = context.weights;
  const total = weights.heat * subscores.s_heat + weights.favorites * subscores.s_fav
    + weights.likes * subscores.s_like + weights.rating * sRating
    + TREND_FIELDS.reduce((sum, trend) => sum + weights[trend.weight] * subscores[trend.score], 0);
  return {
    gkey: row.gkey,
    ...subscores,
    rec_score: Math.round(total * 10000) / 100,
    rec_details: {
      eligible: true, metrics,
      rating: { known, count, confidence, percentile: known ? context.ratings.rank(row.rating) : null },
      trends: Object.fromEntries(TREND_FIELDS.map(trend => [trend.name, trends[trend.name].details]))
    }
  };
}

function computeRecommendationScores(rows, options = {}) {
  const context = buildRecommendationContext(rows, options);
  return rows.map(row => computeRecommendationScore(row, context));
}

module.exports = {
  SCORE_VERSION, DEFAULT_WEIGHTS, BAYESIAN_PRIOR_COUNT, NEUTRAL_SCORE,
  buildRecommendationContext, computeRecommendationScore, computeRecommendationScores
};
