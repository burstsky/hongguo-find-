'use strict';
/** 三个推荐情景共享一个只读导出快照；未知数据与完整季覆盖度显式验证。 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const recommendation = require('../src/recommend');
const { computeSevenDayTrend, aggregateSevenDayTrends, isReleasedSeason } = require('../src/trends');

const ORIGINAL_WEIGHTS = Object.freeze({ heat: .10, favorites: .125, likes: .125, rating: .45, heat_d7: .06, fav_d7: .10, like_d7: .04 });
const SUBSCORES = ['s_heat', 's_fav', 's_like', 's_rating', 's_heat_d7', 's_fav_d7', 's_like_d7'];
const LIMITS = [20, 50, 100];
const OBSERVATIONS = [
  ['我合成了全世界', 'g:7690107600024636441'], ['凡人百世书', 'g:7642249516577459225'],
  ['满院亲戚全是上古大妖', 'g:7674554522668108824'], ['花茶人偶苗疆少主他又争又抢', 'g:7649963398494440510'],
  ['全球终考', 'g:7703077109895269401'], ['异域新序', 'g:7715402318966967321']
];

function argumentsOf(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    assert.ok(['--snapshot', '--baseline', '--output'].includes(argv[i]), '未知参数 ' + argv[i]);
    assert.ok(argv[i + 1] && !argv[i + 1].startsWith('--'), argv[i] + ' 缺少路径');
    assert.ok(args[argv[i]] == null, '重复参数 ' + argv[i]);
    args[argv[i]] = path.resolve(argv[i + 1]);
  }
  for (const key of ['--snapshot', '--baseline', '--output']) assert.ok(args[key], '需要 ' + key);
  assert.equal(path.extname(args['--output']), '.json', '--output 必须为 .json 文件');
  return args;
}

function validateColumns(columns, rows, required, label) {
  assert.ok(Array.isArray(columns) && columns.length > 0, label + 'Columns 必须为非空数组');
  assert.ok(columns.every(name => typeof name === 'string' && name), label + ' 字段名无效');
  assert.equal(new Set(columns).size, columns.length, label + ' 字段重复');
  for (const name of required) assert.ok(columns.includes(name), label + ' 缺少字段 ' + name);
  assert.ok(Array.isArray(rows), label + ' 必须为数组');
  for (let i = 0; i < rows.length; i++) assert.ok(Array.isArray(rows[i]) && rows[i].length === columns.length, label + '[' + i + '] 长度不匹配');
}

function decode(columns, rows) {
  return rows.map(values => Object.fromEntries(columns.map((name, i) => [name, values[i]])));
}

function validateUnique(rows, field, label) {
  const seen = new Set();
  for (const row of rows) {
    assert.ok(typeof row[field] === 'string' && row[field], label + '.' + field + ' 无效');
    assert.ok(!seen.has(row[field]), label + '.' + field + ' 重复：' + row[field]);
    seen.add(row[field]);
  }
}

function readSnapshot(file) {
  const compressed = fs.readFileSync(file);
  const snapshot = JSON.parse(zlib.gunzipSync(compressed).toString('utf8'));
  assert.equal(snapshot.format, 1, '快照格式必须为1');
  assert.match(snapshot.day, /^\d{4}-\d{2}-\d{2}$/, 'day 日期格式无效');
  assert.match(snapshot.from, /^\d{4}-\d{2}-\d{2}$/, 'from 日期格式无效');
  const now = Date.parse(snapshot.day + 'T23:59:59.999+08:00');
  assert.ok(Number.isFinite(now) && snapshot.capturedAt != null, '缺少有效的快照日期/采集时间');
  assert.equal((Date.parse(snapshot.day + 'T00:00:00Z') - Date.parse(snapshot.from + 'T00:00:00Z')) / 86400000, 7, '端点必须相隔七天');
  validateColumns(snapshot.groupColumns, snapshot.groups, ['gkey', 'title', 'heat', 'favorites', 'likes', 'rating', 'rating_count', 'heat_d7', 'fav_d7', 'like_d7'], 'groups');
  validateColumns(snapshot.seriesColumns, snapshot.series, ['id', 'group_id', 'offline', 'upcoming', 'episodes', 'first_visible'], 'series');
  validateColumns(snapshot.statColumns, snapshot.stats, ['id', 'day', 'heat', 'favorites', 'likes'], 'stats');
  assert.ok(Array.isArray(snapshot.ratings) && Array.isArray(snapshot.genres), 'ratings/genres 必须为数组');
  return { snapshot, now, sha256: crypto.createHash('sha256').update(compressed).digest('hex') };
}

function readCounts(entries, rating = false) {
  if (entries == null) return null;
  assert.ok(Array.isArray(entries), '计数必须为数组');
  const values = new Map();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    assert.ok(Array.isArray(entry) && entry.length === (rating ? 3 : 2), '计数条目长度无效：' + i);
    const [key, count, weightedRating] = entry;
    assert.ok(typeof key === 'string' && key && !values.has(key), '计数 key 无效或重复：' + key);
    assert.ok(Number.isSafeInteger(count) && count >= 0, '计数必须为非负整数：' + key);
    if (rating) assert.ok(weightedRating == null || (Number.isFinite(weightedRating) && weightedRating >= 0 && weightedRating <= 10), '加权评分无效：' + key);
    values.set(key, rating ? { count, weightedRating } : count);
  }
  return values;
}

function buildTrends(snapshot, now) {
  const members = decode(snapshot.seriesColumns, snapshot.series);
  validateUnique(members, 'id', 'series');
  const memberIds = new Set(members.map(row => row.id));
  const points = new Map();
  for (const stat of decode(snapshot.statColumns, snapshot.stats)) {
    assert.ok(memberIds.has(stat.id), 'stats 缺少季元数据：' + stat.id);
    assert.ok(stat.day === snapshot.day || stat.day === snapshot.from, 'stats 日期不是两个端点：' + stat.day);
    const point = points.get(stat.id) || {};
    assert.ok(point[stat.day] == null, 'stats 重复端点：' + stat.id + '/' + stat.day);
    point[stat.day] = stat;
    points.set(stat.id, point);
  }
  const grouped = new Map();
  let releasedExportedSeasons = 0;
  for (const member of members) {
    const key = member.group_id == null ? 's:' + member.id : 'g:' + member.group_id;
    const point = points.get(member.id);
    const rows = grouped.get(key) || [];
    rows.push({ ...member, ...computeSevenDayTrend(point?.[snapshot.day], point?.[snapshot.from]), delta_day: point?.[snapshot.day] ? snapshot.day : null });
    grouped.set(key, rows);
    if (isReleasedSeason(member, now)) releasedExportedSeasons++;
  }
  const seasonCounts = readCounts(snapshot.seasonCounts);
  const trends = new Map();
  for (const [key, rows] of grouped) {
    const value = aggregateSevenDayTrends(rows, now, snapshot.day);
    if (seasonCounts) {
      const total = seasonCounts.get(key) ?? 0;
      assert.ok(total >= value.trend_seasons, '全量季分母小于已导出上线季数：' + key);
      value.trend_seasons = total;
    }
    trends.set(key, value);
  }
  return { trends, seasonCounts, releasedExportedSeasons, exportedSeasons: members.length };
}

function prepare(snapshot, now) {
  const decoded = decode(snapshot.groupColumns, snapshot.groups);
  const flags = ['offline', 'upcoming'].filter(field => snapshot.groupColumns.includes(field));
  assert.ok(flags.length === 0 || flags.length === 2, 'groups 在线标志必须同时提供或同时省略');
  // format=1 的省略标志导出合同：SQL 已筛选 offline=0 AND upcoming=0。
  const original = flags.length ? decoded : decoded.map(row => ({ ...row, offline: 0, upcoming: 0 }));
  validateUnique(original, 'gkey', 'groups');
  const ratings = readCounts(snapshot.ratings, true);
  const trendData = buildTrends(snapshot, now);
  if (trendData.seasonCounts) {
    for (const row of original) assert.ok(trendData.seasonCounts.has(row.gkey), '全量季分母缺少系列：' + row.gkey);
  }
  const modern = original.map(row => {
    const trend = trendData.trends.get(row.gkey) || aggregateSevenDayTrends([], now, snapshot.day);
    const rating = ratings.get(row.gkey);
    return { ...row, ...trend, rating: rating ? rating.weightedRating : row.rating, rating_count: rating?.count ?? 0, trend_seasons: trendData.seasonCounts ? trendData.seasonCounts.get(row.gkey) ?? 0 : trend.trend_seasons };
  });
  const bigGenres = new Set();
  for (const item of snapshot.genres) {
    assert.ok(item && typeof item.name === 'string' && typeof item.value === 'string', 'genres 必须含 name/value');
    const genres = JSON.parse(item.value);
    assert.ok(Array.isArray(genres), item.name + ' 不是题材数组');
    for (const genre of genres) {
      assert.ok(genre && typeof genre.label === 'string' && genre.label, '题材缺少 label');
      bigGenres.add(genre.label);
    }
  }
  const active = original.map((row, i) => !row.offline && !row.upcoming ? i : -1).filter(i => i >= 0);
  assert.ok(active.length, '没有在线系列');
  const observed = OBSERVATIONS.map(([title, key]) => {
    const i = original.findIndex(row => row.gkey === key);
    assert.ok(i >= 0 && original[i].title === title && !original[i].offline && !original[i].upcoming, '观察样本缺失或变化：' + title);
    return i;
  });
  return { original, modern, active, observed, bigGenres: [...bigGenres], trendData };
}

function validateWeights(weights) {
  assert.deepEqual(Object.keys(weights).sort(), Object.keys(ORIGINAL_WEIGHTS).sort(), '七项权重字段不匹配');
  assert.ok(Object.values(weights).every(value => Number.isFinite(value) && value >= 0), '权重必须有限非负');
  assert.ok(Math.abs(Object.values(weights).reduce((a, b) => a + b, 0) - 1) <= 1e-12, '权重之和必须为1');
}

function validateScore(score, row, modern, weights) {
  assert.equal(score.gkey, row.gkey, '评分 key 不匹配');
  assert.ok(Number.isFinite(score.rec_score) && score.rec_score >= 0 && score.rec_score <= 100, '总分越界：' + row.gkey);
  for (const key of SUBSCORES) assert.ok(Number.isFinite(score[key]) && score[key] >= 0 && score[key] <= 1, '子分越界：' + row.gkey + '/' + key);
  if (!modern) return;
  const total = 100 * (weights.heat * score.s_heat + weights.favorites * score.s_fav + weights.likes * score.s_like
    + weights.rating * score.s_rating + weights.heat_d7 * score.s_heat_d7 + weights.fav_d7 * score.s_fav_d7 + weights.like_d7 * score.s_like_d7);
  assert.ok(Math.abs(total - score.rec_score) <= .0050000001, '保存子分无法复算总分：' + row.gkey);
  if (!(row.rating > 0 && row.rating_count > 0)) assert.equal(score.s_rating, .5, '无评分证据须中性：' + row.gkey);
  for (const [count, sub] of [['heat_d7_count', 's_heat_d7'], ['fav_d7_count', 's_fav_d7'], ['like_d7_count', 's_like_d7']]) {
    assert.ok(row[count] <= row.trend_seasons, '覆盖分子超分母：' + row.gkey);
    if (!row[count]) assert.equal(score[sub], .5, '未知趋势须中性：' + row.gkey + '/' + sub);
  }
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

function ratingDistribution(indices, data, modern) {
  const values = [];
  const bands = { unrated: 0, under100: 0, from100To999: 0, from1000To4999: 0, from5000To19999: 0, atLeast20000: 0 };
  for (const i of indices) {
    const row = modern ? data.modern[i] : data.original[i], n = row.rating_count;
    if (!(row.rating > 0 && n > 0)) { bands.unrated++; continue; }
    values.push(n);
    bands[n < 100 ? 'under100' : n < 1000 ? 'from100To999' : n < 5000 ? 'from1000To4999' : n < 20000 ? 'from5000To19999' : 'atLeast20000']++;
  }
  values.sort((a, b) => a - b);
  return { bands, min: values[0] ?? null, p10: quantile(values, .1), median: quantile(values, .5), p90: quantile(values, .9), max: values.at(-1) ?? null, mean: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null };
}

function entry(i, score, scores, ranks, data, modern) {
  const old = data.original[i], row = data.modern[i];
  return { key: old.gkey, title: old.title, rank: ranks[i], score: scores[i], type: old.type ?? null,
    heat: old.heat, favorites: old.favorites, likes: old.likes, rating: modern ? row.rating : old.rating, originalRating: old.rating, ratingCount: modern ? row.rating_count : old.rating_count, validRatingCount: row.rating_count, originalRatingCount: old.rating_count,
    originalSevenDay: { heat: old.heat_d7, favorites: old.fav_d7, likes: old.like_d7 },
    exactSevenDay: { heat: row.heat_d7, heatRelative: row.heat_r7, favorites: row.fav_d7, likes: row.like_d7 },
    coverage: { completeDenominator: Boolean(data.trendData.seasonCounts), seasons: row.trend_seasons, heat: row.heat_d7_count, favorites: row.fav_d7_count, likes: row.like_d7_count },
    subscores: Object.fromEntries(SUBSCORES.map(key => [key, score[key]])), details: score.rec_details ?? null };
}

function finishScenario(id, label, scores, scoreAt, parameters, data) {
  const order = [...data.active].sort((a, b) => scores[b] - scores[a] || (data.original[b].heat ?? -Infinity) - (data.original[a].heat ?? -Infinity) || data.original[a].gkey.localeCompare(data.original[b].gkey, 'en'));
  const ranks = new Uint32Array(data.original.length);
  order.forEach((i, position) => { ranks[i] = position + 1; });
  const sorted = order.map(i => scores[i]).reverse();
  const head = Object.fromEntries(LIMITS.map(limit => {
    const indices = order.slice(0, limit), values = indices.map(i => scores[i]), unique = new Set(values).size;
    return [limit, { size: values.length, scoreMax: values[0], scoreMin: values.at(-1), scoreSpan: values[0] - values.at(-1), uniqueScores: unique, duplicateEntries: values.length - unique, ratings: ratingDistribution(indices, data, id !== 'v2'), validRatings: ratingDistribution(indices, data, true) }];
  }));
  const details = new Map([...new Set([...order.slice(0, 100), ...data.observed])].map(i => [i, entry(i, scoreAt(i), scores, ranks, data, id !== 'v2')]));
  return { order, ranks, scores, report: { id, label, parameters, scoredSeries: order.length,
    scorePercentiles: Object.fromEntries([0, .01, .1, .25, .5, .75, .9, .95, .99, 1].map(p => [p, quantile(sorted, p)])),
    heads: head, observations: data.observed.map(i => details.get(i)), top100: order.slice(0, 100).map(i => details.get(i)) } };
}

function baselineScenario(baseline, data) {
  validateWeights(baseline.DEFAULT_WEIGHTS);
  assert.deepEqual(baseline.DEFAULT_WEIGHTS, ORIGINAL_WEIGHTS, '基线不是评审时线上权重');
  const computed = baseline.computeRecommendationScores(data.original, data.bigGenres);
  assert.equal(computed.length, data.original.length, '基线结果数量不完整');
  const scores = new Float64Array(data.original.length);
  for (const i of data.active) { validateScore(computed[i], data.original[i], false); scores[i] = computed[i].rec_score; }
  const result = finishScenario('v2', '服务器 v2 原公式重算', scores, i => computed[i], { version: baseline.SCORE_VERSION, weights: baseline.DEFAULT_WEIGHTS, priorCount: baseline.BAYESIAN_PRIOR_COUNT, bigGenres: data.bigGenres }, data);
  result.report.storedScoreDifferences = data.active.reduce((n, i) => n + (data.original[i].rec_score != null && Math.abs(scores[i] - data.original[i].rec_score) > .011 ? 1 : 0), 0);
  return result;
}

function modernScenario(id, label, weights, data) {
  validateWeights(weights);
  const context = recommendation.buildRecommendationContext(data.modern, { weights });
  assert.equal(context.activeCount, data.active.length, 'v3 在线基准数量不一致');
  const scores = new Float64Array(data.original.length);
  for (const i of data.active) { const score = recommendation.computeRecommendationScore(data.modern[i], context); validateScore(score, data.modern[i], true, weights); scores[i] = score.rec_score; }
  return finishScenario(id, label, scores, i => recommendation.computeRecommendationScore(data.modern[i], context), {
    version: recommendation.SCORE_VERSION, weights: context.weights, priorCount: context.priorCount, headBaseWeight: context.headBaseWeight, headPercentile: context.headPercentile, heatTrendScale: context.heatTrendScale,
    metricSamples: Object.fromEntries(Object.entries(context.metrics).map(([key, ranker]) => [key, ranker.count])), ratingSamples: context.ratings.count, trendSamples: context.trendSamples, trendScales: context.scales
  }, data);
}

function overlap(a, b) {
  return Object.fromEntries(LIMITS.map(limit => { const previous = new Set(a.order.slice(0, limit)); const same = b.order.slice(0, limit).filter(i => previous.has(i)).length; return [limit, { same, fraction: same / previous.size }]; }));
}

function markdown(report) {
  const out = ['# 综合推荐 v3 同快照回测', '', '- 快照日期：' + report.snapshot.day + '；采集时间：' + report.snapshot.capturedAt,
    '- 在线系列：' + report.dataset.eligibleGroups.toLocaleString('zh-CN') + '；SHA-256：' + report.snapshot.sha256,
    '- 验证状态：' + report.validation.status + '；全量季覆盖分母：' + (report.dataset.incompleteCoverage ? '缺失，当前结果仅为临时检查' : '已提供'),
    '- 三个情景共享原始热度、收藏、点赞；v2 保持原评分/人数，v3 使用有效评分季的完整精度加权评分和人数。趋势只用相隔七天的同季端点。六部剧只作观察样本，未用于强制名次。', '',
    '## 观察样本', '', '| 剧名 | v2名次/分数 | v3原权重 | v3候选权重 | 热度/收藏/点赞有效季 | 总上线季数 |', '|---|---:|---:|---:|---:|---:|'];
  for (let i = 0; i < report.scenarios[0].observations.length; i++) {
    const items = report.scenarios.map(s => s.observations[i]), x = items[2];
    out.push('| ' + x.title + ' | ' + items.map(item => item.rank + ' / ' + item.score.toFixed(2)).join(' | ') + ' | ' + [x.coverage.heat, x.coverage.favorites, x.coverage.likes].join(' / ') + ' | ' + x.coverage.seasons + ' |');
  }
  out.push('', '## 排序变化', '', '| 比较 | 前20重合 | 前50重合 | 前100重合 |', '|---|---:|---:|---:|');
  for (const [pair, values] of Object.entries(report.overlaps)) out.push('| ' + pair + ' | ' + LIMITS.map(k => values[k].same + '（' + (values[k].fraction * 100).toFixed(1) + '%）').join(' | ') + ' |');
  for (const scenario of report.scenarios) {
    out.push('', '## ' + scenario.label, '', '参数：' + JSON.stringify(scenario.parameters), '', '| 范围 | 分数跨度 | 重复分数条目 | 无有效评分 | 评分人数中位数 |', '|---|---:|---:|---:|---:|');
    for (const limit of LIMITS) { const h = scenario.heads[limit]; out.push('| 前' + limit + ' | ' + h.scoreSpan.toFixed(4) + ' | ' + h.duplicateEntries + ' | ' + h.ratings.bands.unrated + ' | ' + (h.ratings.median ?? '—') + ' |'); }
    out.push('', '| 名次 | 剧名 | 分数 | 评分 | 有效评分人数 | 热度7日对称相对变化 |', '|---:|---|---:|---:|---:|---:|');
    for (const item of scenario.top100.slice(0, 20)) out.push('| ' + item.rank + ' | ' + item.title.replaceAll('|', '\\|') + ' | ' + item.score.toFixed(2) + ' | ' + (item.rating ?? '—') + ' | ' + item.ratingCount + ' | ' + (item.exactSevenDay.heatRelative == null ? '—' : (item.exactSevenDay.heatRelative * 100).toFixed(2) + '%') + ' |');
  }
  out.push('', '## 验证边界', '', '- 已逐条验证在线系列的0–100总分、0–1子分、缺评分/未知趋势的中性0.5分、覆盖分子不超过上线季分母。',
    '- 完整前100名、观察样本各子分、原始值、覆盖度、分数分位和人数分布见同名JSON。',
    '- 快照只有一个评估日的两个端点，不能验证连续多日排名稳定性；没有不喜欢作品标签，不能据此宣称个人口味准确率提升。', '');
  return out.join('\n');
}

function main() {
  const args = argumentsOf(process.argv.slice(2));
  console.log('读取并校验快照…');
  const { snapshot, now, sha256 } = readSnapshot(args['--snapshot']);
  const data = prepare(snapshot, now);
  const baselineFile = fs.statSync(args['--baseline']).isDirectory() ? path.join(args['--baseline'], 'recommend.js') : args['--baseline'];
  const baseline = require(baselineFile);
  console.log('在线系列 ' + data.active.length + '，重算三个情景…');
  const scenarios = [baselineScenario(baseline, data), modernScenario('v3-original-weights', 'v3 修正口径，保留原权重', ORIGINAL_WEIGHTS, data), modernScenario('v3-default', 'v3 修正口径和候选默认权重', recommendation.DEFAULT_WEIGHTS, data)];
  const sourceHashes = Object.fromEntries([baselineFile, path.join(__dirname, '../src/recommend.js'), path.join(__dirname, '../src/trends.js')]
    .map(file => [path.relative(path.join(__dirname, '..'), file).replaceAll('\\', '/'), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
  const report = { generatedAt: new Date().toISOString(), sourceHashes, snapshot: { path: args['--snapshot'], sha256, capturedAt: snapshot.capturedAt, day: snapshot.day, from: snapshot.from },
    dataset: { groups: data.original.length, eligibleGroups: data.active.length, eligibilitySource: snapshot.groupColumns.includes('offline') ? 'explicit-offline-upcoming-columns' : 'format1-export-filtered-online-non-upcoming', exportedSeries: data.trendData.exportedSeasons, releasedExportedSeries: data.trendData.releasedExportedSeasons, endpointStats: snapshot.stats.length, validRatingGroups: snapshot.ratings.length, fullSeasonCountGroups: data.trendData.seasonCounts?.size ?? null, incompleteCoverage: data.trendData.seasonCounts == null },
    validation: { status: data.trendData.seasonCounts ? 'passed' : 'provisional-incompleteCoverage', weightsSumToOne: true, finiteScoresAndSubscores: true, savedSubscoresReproduceTotal: true, allEligibleGroupsScored: true, missingRatingNeutral: true, missingTrendNeutral: true, coverageCountsBounded: true, sameSnapshot: true },
    overlaps: { 'v2 → v3原权重': overlap(scenarios[0], scenarios[1]), 'v2 → v3候选权重': overlap(scenarios[0], scenarios[2]), 'v3原权重 → v3候选权重': overlap(scenarios[1], scenarios[2]) }, scenarios: scenarios.map(s => s.report) };
  fs.mkdirSync(path.dirname(args['--output']), { recursive: true });
  fs.writeFileSync(args['--output'], JSON.stringify(report, null, 2) + '\n', 'utf8');
  const md = args['--output'].replace(/\.json$/, '.md');
  fs.writeFileSync(md, markdown(report), 'utf8');
  console.log(JSON.stringify({ status: report.validation.status, output: args['--output'], markdown: md, observations: report.scenarios.map(s => ({ scenario: s.id, samples: s.observations.map(x => ({ title: x.title, rank: x.rank, score: x.score, coverage: x.coverage })) })) }, null, 2));
}

main();
