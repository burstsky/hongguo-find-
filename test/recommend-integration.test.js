'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Store } = require('../src/db');
const { Api } = require('../src/api');
const { Crawler } = require('../src/crawler');
const { createWebServer } = require('../src/web');
const { DEFAULTS } = require('../src/config');
const { SCORE_VERSION, computeRecommendationScore } = require('../src/recommend');
const { DELTA_VERSION } = require('../src/trends');
const { bjDay, dayAdd } = require('../src/util');

const TIMEOUT_MS = 60000;
const NOW = Date.now();
const DAY = bjDay(NOW);
const config = { ...DEFAULTS, crawlEnabled: false, publicDir: path.resolve(__dirname, '../public') };

function addSeries(store, id, extra = {}) {
  store.upsertFromDetail({
    id, name: `测试剧${id}`, episodes: 60, firstVisible: Math.floor(NOW / 1000) - 30 * 86400,
    heat: 100000, favorites: 10000, likes: 30000, rating: 9.2, ratingCount: 10000,
    tags: [], cast: [], related: [], ...extra
  }, NOW);
  store.recomputeGroup(store.groupKeyOfId(id), NOW);
}

function makeApi(store) {
  return new Api({ store, crawler: null, scheduler: null, http: null, config });
}

function memoryStore(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

test('空库第一次收录即可校准并打分，真实零热度保持已观测', { timeout: TIMEOUT_MS }, t => {
  const store = memoryStore(t);
  addSeries(store, '10001', { heat: 0 });
  const item = makeApi(store).scan().items[0];
  assert.equal(item.heat, 0);
  assert.equal(typeof item.recScore, 'number');
  assert.equal(item.recSubscores.heat, 0);
  assert.equal(item.recDiagnostics.metrics.heat.known, true);
  assert.equal(store.recommendationContext.activeCount, 1);
});

test('多季评分的证据人数与实际有评分的季一致', { timeout: TIMEOUT_MS }, t => {
  const store = memoryStore(t);
  const groupId = '700001';
  addSeries(store, '10011', { name: '评分样本第一季', groupId, groupOfficial: 2, ratingCount: 100 });
  addSeries(store, '10012', { name: '评分样本第二季', groupId, groupOfficial: 2, rating: null, ratingCount: 1000000 });
  store.recomputeRecommendationScores(NOW);
  const item = makeApi(store).scan().items[0];
  assert.equal(item.ratingCount, 100);
  assert.equal(item.rating, 9.2);
  assert.equal(item.recDiagnostics.rating.count, 100);
  assert.ok(Math.abs(item.recDiagnostics.rating.confidence - 1 / 6) < 1e-12);
});

test('单剧指标更新同步更新评分，复用同一校准上下文', { timeout: TIMEOUT_MS }, t => {
  const store = memoryStore(t);
  addSeries(store, '10021');
  addSeries(store, '10022', { rating: 8 });
  store.recomputeRecommendationScores(NOW);
  const before = makeApi(store).scan({ q: '测试剧10021' }).items[0];
  const calibration = store.getMeta('rec:calibration');
  store.upsertFromDetail({ id: '10021', name: '测试剧10021', episodes: 60, rating: 4, ratingCount: 10000, tags: [], cast: [], related: [] }, NOW + 1000);
  store.recomputeGroup('s:10021', NOW + 1000);
  const after = makeApi(store).scan({ q: '测试剧10021' }).items[0];
  const raw = store.prep('SELECT * FROM groups WHERE gkey = @gkey').get({ gkey: 's:10021' });
  assert.equal(after.rating, 4);
  assert.ok(after.recScore < before.recScore);
  assert.equal(after.recScore, computeRecommendationScore(raw, store.recommendationContext).rec_score);
  assert.equal(after.recUpdatedAt, NOW + 1000);
  assert.deepEqual(store.getMeta('rec:calibration'), calibration);
});

test('旧版本补列重算，删除不准确派生七日数据但保留原始快照', { timeout: TIMEOUT_MS }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-rec-migration-'));
  const file = path.join(dir, 'test.db');
  let store = new Store(file);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  addSeries(store, '10031');
  store.addStats(dayAdd(DAY, -4), '10031', { heat: 90000, favorites: 9000, likes: 20000 });
  store.addStats(DAY, '10031', { heat: 100000, favorites: 10000, likes: 30000 });
  store.prep('UPDATE series SET heat_d7 = 10000, fav_d7 = 1000, like_d7 = 10000').run();
  store.prep('UPDATE groups SET rec_score = 99.9, s_rating = 0.999').run();
  store.setMeta('deltas:version', 'old-window');
  store.setMeta('rec:version', 'v2-fav-like-12.5');
  store.close();
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE series DROP COLUMN heat_r7');
  for (const field of ['heat_r7', 'heat_d7_count', 'fav_d7_count', 'like_d7_count', 'trend_seasons', 'rec_at']) {
    raw.exec(`ALTER TABLE groups DROP COLUMN ${field}`);
  }
  raw.close();
  store = new Store(file);
  assert.equal(store.getMeta('rec:version'), SCORE_VERSION);
  assert.equal(store.prep('SELECT COUNT(*) AS n FROM stats').get().n, 2);
  assert.equal(store.prep('SELECT heat_d7 FROM series').get().heat_d7, null);
  const crawler = new Crawler({ store, http: null, config });
  await crawler.backfillDeltas();
  assert.equal(store.getMeta('deltas:version'), DELTA_VERSION);
  const item = makeApi(store).scan().items[0];
  assert.equal(item.heatD7, null);
  assert.equal(item.recDiagnostics.trends.heat.known, false);
  assert.equal(item.recSubscores.heatD7, 0.5);
  assert.notEqual(item.recScore, 99.9);
});

test('严格七日回填后重启保留观测结果并重新校准', { timeout: TIMEOUT_MS }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-rec-restart-'));
  const file = path.join(dir, 'test.db');
  let store = new Store(file);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  addSeries(store, '10041');
  store.addStats(dayAdd(DAY, -7), '10041', { heat: 100, favorites: 200, likes: 300 });
  store.addStats(DAY, '10041', { heat: 110, favorites: 220, likes: 330 });
  await new Crawler({ store, http: null, config }).backfillDeltas();
  const before = makeApi(store).scan().items[0];
  store.close();
  store = new Store(file);
  const after = makeApi(store).scan().items[0];
  assert.equal(after.heatD7, 10);
  assert.equal(after.favD7, 20);
  assert.equal(after.likeD7, 30);
  assert.deepEqual(after.recSubscores, before.recSubscores);
  assert.equal(after.recDiagnostics.trends.heat.coverage, 1);
});

test('真实HTTP接口按推荐排序，返回权重版本、观测诊断和新页面', { timeout: TIMEOUT_MS }, async t => {
  const store = memoryStore(t);
  addSeries(store, '10051', { name: '已验证口碑', rating: 9.5 });
  addSeries(store, '10052', { name: '暂无评分', rating: null, ratingCount: null });
  store.recomputeRecommendationScores(NOW);
  const server = createWebServer({ api: makeApi(store), config, adminAuth: { configured: false }, log: message => { throw new Error(message); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${origin}/api/scan?sort=rec&offline=0`, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.sort, 'rec');
  assert.equal(body.recommendationVersion, SCORE_VERSION);
  assert.ok(Math.abs(Object.values(body.recommendation.weights).reduce((sum, value) => sum + value, 0) - 1) < 1e-12);
  assert.equal(body.items[0].title, '已验证口碑');
  assert.equal(body.items[1].recDiagnostics.rating.known, false);
  assert.equal(body.items[1].recSubscores.rating, 0.5);
  const htmlResponse = await fetch(`${origin}/scan`, { signal: AbortSignal.timeout(10000) });
  assert.equal(htmlResponse.status, 200);
  const html = await htmlResponse.text();
  assert.match(html, /value="rec"/);
  assert.match(html, /口碑50%/);
  assert.match(html, /相隔七天/);
});
