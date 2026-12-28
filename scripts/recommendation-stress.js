'use strict';
/** 只读压力与时间切分测试，不改变生产排序。 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { buildRecommendationContext, computeRecommendationScore } = require('../src/recommend');
const { computeSevenDayTrend, aggregateSevenDayTrends } = require('../src/trends');
const LIMITS = [20, 50, 100];
const WEIGHT_KEYS = ['heat', 'favorites', 'likes', 'rating', 'heat_d7', 'fav_d7', 'like_d7'];
const WATCH = ['我合成了全世界', '全球终考'];
const dayAdd = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const dayEnd = day => Date.parse(day + 'T23:59:59.999+08:00');
const decode = (columns, rows) => rows.map(row => Object.fromEntries(columns.map((key, i) => [key, row[i]])));
const median = values => { const a = values.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };
const quantile = (sorted, p) => { if (!sorted.length) return null; const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); };
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
function argsOf(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) { assert.ok(['--snapshot', '--history', '--output'].includes(argv[i]) && argv[i + 1]); args[argv[i]] = path.resolve(argv[i + 1]); }
  for (const key of ['--snapshot', '--history', '--output']) assert.ok(args[key], '缺少 ' + key);
  assert.equal(path.extname(args['--output']), '.json'); return args;
}
function readGzip(file) { const packed = fs.readFileSync(file); return { data: JSON.parse(zlib.gunzipSync(packed)), sha256: sha(packed) }; }
function overlap(a, b) { return Object.fromEntries(LIMITS.map(limit => { const top = new Set(a.slice(0, limit).map(x => x.key)); return [limit, b.slice(0, limit).filter(x => top.has(x.key)).length]; })); }
function rankOrder(rows, options) {
  const ctx = buildRecommendationContext(rows, options ?? {});
  return rows.map(row => { const s = computeRecommendationScore(row, ctx); return { key: row.gkey, title: row.title, score: s.rec_score, row }; })
    .filter(x => x.score != null).sort((a, b) => { if (b.score !== a.score) return b.score - a.score; const ah = a.row.heat ?? -Infinity, bh = b.row.heat ?? -Infinity; if (bh !== ah) return bh - ah; return a.key.localeCompare(b.key, 'en'); });
}
function historyTest(file) {
  const { data: s, sha256 } = readGzip(file); assert.equal(s.format, 1); assert.equal(s.day, dayAdd(s.from, 13));
  const days = Array.from({ length: 14 }, (_, i) => dayAdd(s.from, i)), members = decode(s.seriesColumns, s.series), points = new Map();
  for (const row of decode(s.statColumns, s.stats)) { const map = points.get(row.id) || new Map(); assert.ok(!map.has(row.day)); map.set(row.day, row); points.set(row.id, map); }
  const groups = new Map();
  for (const m of members) { assert.ok(days.every(d => points.get(m.id)?.get(d))); const key = m.group_id == null ? 's:' + m.id : 'g:' + m.group_id; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(m); }
  const featureDay = days[6], targetDay = days[13];
  const validRating = r => Number.isFinite(r?.rating) && r.rating > 0 && r.rating <= 10 && Number.isSafeInteger(r.rating_count) && r.rating_count > 0;
  const rows = [...groups].map(([gkey, seasons]) => {
    const current = seasons.map(m => points.get(m.id).get(featureDay)), evidence = [];
    for (const m of seasons) { const hit = days.slice(0, 7).reverse().map(d => points.get(m.id).get(d)).find(validRating); if (hit) evidence.push(hit); }
    const n = evidence.reduce((x, r) => x + r.rating_count, 0), rating = n ? evidence.reduce((x, r) => x + r.rating * r.rating_count, 0) / n : null;
    const trend = aggregateSevenDayTrends(seasons.map(m => ({ ...m, ...computeSevenDayTrend(points.get(m.id).get(featureDay), points.get(m.id).get(days[0])), delta_day: featureDay })), dayEnd(featureDay), featureDay);
    return { gkey, title: seasons[0].name, offline: 0, upcoming: 0, heat: median(current.map(r => r.heat)), favorites: median(current.map(r => r.favorites)), likes: median(current.map(r => r.likes)), rating, rating_count: n, ...trend };
  });
  const ranked = rankOrder(rows);
  const outcomes = ranked.map(item => ({ key: item.key, title: item.title, score: item.score, growth: groups.get(item.key).reduce((sum, m) => { const a = points.get(m.id).get(featureDay), b = points.get(m.id).get(targetDay); return sum + Math.max(0, b.heat - a.heat) + Math.max(0, b.favorites - a.favorites) * 50 + Math.max(0, b.likes - a.likes) * 20; }, 0) }));
  const future = [...outcomes].sort((a, b) => b.growth - a.growth || a.key.localeCompare(b.key, 'en'));
  function avgRanks(values) { const sorted = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]), ranks = new Map(); let i = 0; while (i < sorted.length) { let j = i; while (j + 1 < sorted.length && sorted[j + 1][0] === sorted[i][0]) j++; for (let k = i; k <= j; k++) ranks.set(sorted[k][1], (i + j) / 2); i = j + 1; } return ranks; }
  const x = avgRanks(outcomes.map(o => o.score)), y = avgRanks(outcomes.map(o => o.growth)), mean = (outcomes.length - 1) / 2; let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < outcomes.length; i++) { const a = x.get(i) - mean, b = y.get(i) - mean; cov += a * b; vx += a * a; vy += b * b; }
  const top = new Set(ranked.slice(0, 100).map(v => v.key)), futureTop = new Set(future.slice(0, 100).map(v => v.key));
  return { sha256, featureDay, targetDay, dataset: { from: s.from, day: s.day, fixedSeasons: members.length, fixedGroups: groups.size }, caveat: '单一时间切分：前7天构造分数，后7天检查热度、收藏、点赞的正增量。行为代理=热度增量+50×收藏增量+20×点赞增量；不是独立评分口碑、观看时长或个人偏好。', result: { groups: outcomes.length, futurePositiveGroups: outcomes.filter(v => v.growth > 0).length, spearmanScoreVsGrowth: cov / Math.sqrt(vx * vy), predictedTop100InFutureTop100: [...top].filter(k => futureTop.has(k)).length, futureTop100CoveredByPrediction: [...futureTop].filter(k => top.has(k)).length, predictedTop100MedianGrowth: quantile(outcomes.filter(v => top.has(v.key)).map(v => v.growth).sort((a, b) => a - b), .5), allMedianGrowth: quantile(outcomes.map(v => v.growth).sort((a, b) => a - b), .5), futureTop100MedianGrowth: quantile(future.slice(0, 100).map(v => v.growth), .5) } };
}
function loadSnapshot(file) {
  const { data: s, sha256 } = readGzip(file); assert.equal(s.format, 1); const members = decode(s.seriesColumns, s.series), points = new Map();
  for (const row of decode(s.statColumns, s.stats)) { const map = points.get(row.id) || {}; map[row.day] = row; points.set(row.id, map); }
  const grouped = new Map(); for (const m of members) { const key = m.group_id == null ? 's:' + m.id : 'g:' + m.group_id, rows = grouped.get(key) || []; rows.push({ ...m, ...computeSevenDayTrend(points.get(m.id)?.[s.day], points.get(m.id)?.[s.from]), delta_day: points.get(m.id)?.[s.day] ? s.day : null }); grouped.set(key, rows); }
  const ratings = new Map(s.ratings.map(([key, count, rating]) => [key, { count, rating }])), counts = new Map(s.seasonCounts);
  const groups = decode(s.groupColumns, s.groups).map(row => { const trend = aggregateSevenDayTrends(grouped.get(row.gkey) || [], dayEnd(s.day), s.day), rating = ratings.get(row.gkey); return { ...row, ...trend, rating: rating ? rating.rating : row.rating, rating_count: rating?.count ?? 0, trend_seasons: counts.get(row.gkey) ?? trend.trend_seasons }; });
  return { sha256, day: s.day, from: s.from, groups };
}
function stressTest(snapshot) {
  const rows = snapshot.groups, base = rankOrder(rows), baseRank = new Map(base.map((x, i) => [x.key, i + 1]));
  function summarize(name, list, note) { const rank = new Map(list.map((x, i) => [x.key, i + 1])), shifts = base.map(x => ({ title: x.title, key: x.key, before: baseRank.get(x.key), after: rank.get(x.key) ?? null })).filter(x => x.after != null).map(x => ({ ...x, shift: x.before - x.after })); return { name, note, overlap: overlap(base, list), movedOver100: shifts.filter(x => Math.abs(x.shift) > 100).length, maxAbsShift: shifts.reduce((m, x) => Math.max(m, Math.abs(x.shift)), 0), biggest: [...shifts].sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift)).slice(0, 8), watched: base.filter(x => WATCH.includes(x.title)).map(x => ({ title: x.title, before: baseRank.get(x.key), after: rank.get(x.key) ?? null, beforeScore: x.score, afterScore: list.find(y => y.key === x.key)?.score ?? null })) }; }
  const run = (name, options, mutate, note) => summarize(name, rankOrder(mutate ? mutate(rows) : rows, options), note), scenarios = [];
  scenarios.push(run('only-rating', { weights: { heat: 0, favorites: 0, likes: 0, rating: 1, heat_d7: 0, fav_d7: 0, like_d7: 0 } }, null, '极端：只保留评分'));
  scenarios.push(run('only-long-term', { weights: { heat: 1 / 3, favorites: 1 / 3, likes: 1 / 3, rating: 0, heat_d7: 0, fav_d7: 0, like_d7: 0 } }, null, '极端：只保留长期热度、收藏、点赞'));
  scenarios.push(run('only-seven-day', { weights: { heat: 0, favorites: 0, likes: 0, rating: 0, heat_d7: 1 / 12, fav_d7: 7 / 12, like_d7: 4 / 12 } }, null, '极端：只保留七日趋势'));
  scenarios.push(run('all-trend-missing', null, rs => rs.map(r => ({ ...r, heat_d7: null, fav_d7: null, like_d7: null, heat_r7: null, heat_d7_count: 0, fav_d7_count: 0, like_d7_count: 0 })), '七日趋势全部缺失，按中性分处理'));
  scenarios.push(run('all-rating-missing', null, rs => rs.map(r => ({ ...r, rating: null, rating_count: 0 })), '评分全部缺失，按中性分处理'));
  for (const field of ['heat', 'favorites', 'likes', 'rating']) scenarios.push(run('missing-' + field, null, rs => rs.map(r => ({ ...r, [field]: null })), '全库移除该指标'));
  for (const field of ['heat_d7', 'fav_d7', 'like_d7']) { const count = field.replace('_d7', '_d7_count'); scenarios.push(run('missing-' + field, null, rs => rs.map(r => ({ ...r, [field]: null, [count]: 0 })), '全库移除该趋势指标')); }
  const defaults = buildRecommendationContext(rows).weights;
  for (const field of WEIGHT_KEYS) { const weights = { ...defaults }; weights[field] *= 1.2; const sum = WEIGHT_KEYS.reduce((total, k) => total + weights[k], 0); for (const key of WEIGHT_KEYS) weights[key] /= sum; scenarios.push(run('weight-plus20-' + field, { weights }, null, '该权重相对+20%，其余等比例缩放以合计100%')); }
  for (const priorCount of [100, 500, 2000, 10000]) scenarios.push(run('prior-' + priorCount, { priorCount }, null, '调整评分人数收缩强度：' + priorCount));
  return scenarios;
}
function markdown(report) {
  const out = ['# 综合推荐压力与时间切分测试', '', '- 快照日期：' + report.snapshot.day, '- 只读重算，不修改生产排名。', '', '## 七日前瞻', '', report.history.caveat, '', '| 指标 | 结果 |', '|---|---:|', '| 历史固定池 | ' + report.history.dataset.fixedGroups + ' 系列 / ' + report.history.dataset.fixedSeasons + ' 季 |', '| 特征日 → 目标日 | ' + report.history.featureDay + ' → ' + report.history.targetDay + ' |', '| Spearman（推荐分，后续增长） | ' + report.history.result.spearmanScoreVsGrowth.toFixed(4) + ' |', '| 预测前100命中未来增长前100 | ' + report.history.result.predictedTop100InFutureTop100 + '% |', '| 未来增长前100被预测前100覆盖 | ' + report.history.result.futureTop100CoveredByPrediction + '% |', '| 预测前100中位后续增长 | ' + report.history.result.predictedTop100MedianGrowth.toFixed(0) + ' |', '| 全池中位后续增长 | ' + report.history.result.allMedianGrowth.toFixed(0) + ' |', '', '## 全量压力测试', '', '| 情景 | 前20重合 | 前50重合 | 前100重合 | 排名变化>100 | 最大变化 | 说明 |', '|---|---:|---:|---:|---:|---:|---|'];
  for (const s of report.stress) out.push('| ' + s.name + ' | ' + s.overlap[20] + ' | ' + s.overlap[50] + ' | ' + s.overlap[100] + ' | ' + s.movedOver100 + ' | ' + s.maxAbsShift + ' | ' + s.note + ' |');
  out.push('', '## 观察样本', '', '| 情景 | 我合成了全世界 | 全球终考 |', '|---|---:|---:|');
  for (const s of report.stress.filter(x => x.watched.length)) out.push('| ' + s.name + ' | ' + WATCH.map(title => { const x = s.watched.find(w => w.title === title); return x ? x.before + ' → ' + x.after : '不适用'; }).join(' | ') + ' |');
  out.push('', '## 边界', '', '- 前瞻只有一个切分日、一个7日目标；没有足够历史复验，也没有独立评分或观看结果。', '- 压力测试测候选排序对指标缺失、极端权重和参数的敏感性，稳定性不等于推荐正确性。', '- 盲选对照和线上随机对照需要真实用户反馈，本次未编造。', ''); return out.join('\n');
}
function main() {
  const args = argsOf(process.argv.slice(2)); console.log('读取历史并做时间切分…'); const history = historyTest(args['--history']); console.log('读取全量快照…'); const snapshot = loadSnapshot(args['--snapshot']); console.log('重算压力测试…'); const stress = stressTest(snapshot);
  const report = { generatedAt: new Date().toISOString(), snapshot: { path: args['--snapshot'], sha256: snapshot.sha256, day: snapshot.day, from: snapshot.from }, history: { path: args['--history'], sha256: history.sha256, ...history }, stress, validation: { productionChanged: false, usesPastOnlyForFeatures: true, futureTargetNotRating: true, preferenceLabels: false } };
  fs.mkdirSync(path.dirname(args['--output']), { recursive: true }); fs.writeFileSync(args['--output'], JSON.stringify(report, null, 2) + '\n'); fs.writeFileSync(args['--output'].replace(/\.json$/, '.md'), markdown(report));
  console.log(JSON.stringify({ history: history.result, stress: stress.map(s => ({ name: s.name, overlap: s.overlap, movedOver100: s.movedOver100, maxAbsShift: s.maxAbsShift, watched: s.watched })) }, null, 2));
}
main();
