'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { Crawler } = require('../src/crawler');
const { Api } = require('../src/api');
const { DEFAULTS } = require('../src/config');
const { dayAdd } = require('../src/util');
const { DELTA_VERSION } = require('../src/trends');

const DAY = '2026-12-17';
const PREV = dayAdd(DAY, -1);
const WEEK = dayAdd(DAY, -7);
const WITHIN_WEEK = dayAdd(DAY, -4);
const NOW = Date.now();
const GROUP = '790000000000000999';
const TEST_TIMEOUT_MS = 60000;

function closeRate(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-12, `${actual} 应接近 ${expected}`);
}

function addSeries(store, id, name, likes, extra = {}) {
  store.upsertFromDetail({
    id,
    name,
    episodes: 10,
    firstVisible: Math.floor(NOW / 1000) - 30 * 86400,
    tags: [],
    cast: [],
    related: [],
    heat: 100,
    favorites: 50,
    likes,
    rating: 8,
    ratingCount: 10,
    ...extra
  }, NOW);
}

function addStat(store, day, id, heat, favorites, likes) {
  store.addStats(day, id, { heat, favorites, likes, rating: 8, ratingCount: 10, episodes: 10 });
}

test('日增保持原口径，7日只使用准确端点，多季取中位数并回填旧库', { timeout: TEST_TIMEOUT_MS }, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const members = [
    ['790000000000001001', '测试剧第一季'],
    ['790000000000001002', '测试剧第二季'],
    ['790000000000001003', '测试剧第三季'],
    ['790000000000001004', '测试剧第四季']
  ];
  for (const [id, name] of members) addSeries(store, id, name, 10, { groupId: GROUP, groupOfficial: 4 });
  store.recomputeGroup(`g:${GROUP}`, NOW);

  addStat(store, PREV, members[0][0], 100, 50, 30);
  addStat(store, WEEK, members[0][0], 90, 45, 20);
  addStat(store, DAY, members[0][0], 110, 55, 24);

  addStat(store, PREV, members[1][0], 200, 60, 50);
  addStat(store, WITHIN_WEEK, members[1][0], 180, 58, 40);
  addStat(store, DAY, members[1][0], 215, 66, 70);

  addStat(store, PREV, members[2][0], 300, 70, 90);
  addStat(store, DAY, members[2][0], 300, 70, 90);
  addStat(store, DAY, members[3][0], 400, 80, 100);

  const singleId = '790000000000001005';
  addSeries(store, singleId, '测试单季剧', 15);
  addStat(store, PREV, singleId, 200, 100, 10);
  addStat(store, WEEK, singleId, 150, 90, 5);
  addStat(store, DAY, singleId, 260, 120, 15);

  const staleId = '790000000000001006';
  addSeries(store, staleId, '过期增量剧', 50);
  store.prep(`
    UPDATE series SET heat_d1 = 99, fav_d1 = 99, like_d1 = 99,
      heat_d7 = 99, fav_d7 = 99, like_d7 = 99, heat_r7 = 0.3, delta_day = @day
    WHERE id = @id
  `).run({ id: staleId, day: PREV });

  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  const result = await crawler.backfillDeltas();
  assert.deepEqual(result, { day: DAY, series: 5 });
  assert.equal(store.getMeta('deltas:day'), DAY);
  assert.equal(store.getMeta('deltas:version'), DELTA_VERSION);
  assert.equal(await crawler.backfillDeltas(), null);

  const seriesRow = id => store.prep('SELECT * FROM series WHERE id = @id').get({ id });
  assert.deepEqual(
    [seriesRow(members[0][0]).heat_d1, seriesRow(members[0][0]).fav_d1, seriesRow(members[0][0]).like_d1],
    [10, 5, -6]
  );
  assert.deepEqual(
    [seriesRow(members[0][0]).heat_d7, seriesRow(members[0][0]).fav_d7, seriesRow(members[0][0]).like_d7],
    [20, 10, 4]
  );
  assert.deepEqual(
    [seriesRow(members[1][0]).heat_d1, seriesRow(members[1][0]).fav_d1, seriesRow(members[1][0]).like_d1],
    [15, 6, 20]
  );
  assert.deepEqual(
    [seriesRow(members[1][0]).heat_d7, seriesRow(members[1][0]).fav_d7, seriesRow(members[1][0]).like_d7],
    [null, null, null]
  );
  assert.equal(seriesRow(members[2][0]).like_d1, 0);
  assert.equal(seriesRow(members[2][0]).like_d7, null);
  assert.equal(seriesRow(members[3][0]).like_d1, null);
  assert.equal(seriesRow(members[3][0]).like_d7, null);
  assert.equal(seriesRow(singleId).like_d1, 5);
  assert.equal(seriesRow(singleId).like_d7, 10);
  const stale = seriesRow(staleId);
  assert.deepEqual(
    [stale.heat_d1, stale.fav_d1, stale.like_d1, stale.heat_d7, stale.fav_d7, stale.like_d7, stale.heat_r7, stale.delta_day],
    [null, null, null, null, null, null, null, null]
  );

  const group = store.prep('SELECT * FROM groups WHERE gkey = @key').get({ key: `g:${GROUP}` });
  assert.equal(group.like_d1, 0);
  assert.equal(group.like_d7, 4);
  assert.equal(group.heat_d1, 10);
  assert.equal(group.fav_d1, 5);
  assert.equal(group.heat_d7, 20);
  assert.equal(group.fav_d7, 10);
  closeRate(group.heat_r7, 0.2);
  assert.equal(group.heat_d7_count, 1);
  assert.equal(group.fav_d7_count, 1);
  assert.equal(group.like_d7_count, 1);
  assert.equal(group.trend_seasons, 4);
  const single = store.prep('SELECT * FROM groups WHERE gkey = @key').get({ key: `s:${singleId}` });
  assert.equal(single.like_d1, 5);
  assert.equal(single.like_d7, 10);

  const api = new Api({
    store,
    crawler,
    scheduler: { status: () => ({}) },
    http: { status: () => ({}) },
    config: { ...DEFAULTS, crawlEnabled: false }
  });
  const byLikeD7 = api.scan({ sort: 'like_d7' });
  assert.equal(byLikeD7.sort, 'like_d7');
  assert.deepEqual(byLikeD7.items.map(item => item.likeD7), [10, 4, null]);
  assert.equal(byLikeD7.items[0].likeD1, 5);
  assert.equal(byLikeD7.items[1].likeD1, 0);
});

test('两端正好相隔7天即可计算，短窗口和8天旧基线均不冒充7日', { timeout: TEST_TIMEOUT_MS }, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const exact = '790000000000002001';
  const short = '790000000000002002';
  const old = '790000000000002003';
  for (const id of [exact, short, old]) addSeries(store, id, '窗口测试' + id, 0, { heat: 0, favorites: 0 });
  addStat(store, WEEK, exact, 0, 0, 0);
  addStat(store, WITHIN_WEEK, short, 100, 20, 30);
  addStat(store, dayAdd(DAY, -8), old, 100, 20, 30);
  addStat(store, DAY, exact, 0, 0, 0);
  addStat(store, DAY, short, 110, 25, 40);
  addStat(store, DAY, old, 110, 25, 40);
  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  await crawler.computeDeltas(DAY);
  const exactRow = store.prep('SELECT heat_d7, fav_d7, like_d7, heat_r7 FROM series WHERE id=@id').get({ id: exact });
  assert.deepEqual({ ...exactRow }, { heat_d7: 0, fav_d7: 0, like_d7: 0, heat_r7: 0 });
  const exactGroup = store.prep('SELECT heat_d7_count, fav_d7_count, like_d7_count, trend_seasons FROM groups WHERE gkey=@key').get({ key: 's:' + exact });
  assert.deepEqual({ ...exactGroup }, { heat_d7_count: 1, fav_d7_count: 1, like_d7_count: 1, trend_seasons: 1 });
  for (const id of [short, old]) {
    const result = store.prep('SELECT heat_d7, fav_d7, like_d7, heat_r7 FROM series WHERE id=@id').get({ id });
    assert.deepEqual({ ...result }, { heat_d7: null, fav_d7: null, like_d7: null, heat_r7: null });
  }
});

test('完整7日端点仍逐项判断缺失，缺收藏或点赞不会丢掉热度证据', { timeout: TEST_TIMEOUT_MS }, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const id = '790000000000002101';
  addSeries(store, id, '部分指标测试', 30);
  addStat(store, WEEK, id, 100, null, 20);
  addStat(store, DAY, id, 120, 50, null);
  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  await crawler.computeDeltas(DAY);
  const result = store.prep('SELECT heat_d7, fav_d7, like_d7, heat_r7 FROM series WHERE id=@id').get({ id });
  assert.equal(result.heat_d7, 20);
  assert.equal(result.fav_d7, null);
  assert.equal(result.like_d7, null);
  closeRate(result.heat_r7, 2 / 11);
  const group = store.prep('SELECT heat_d7_count, fav_d7_count, like_d7_count, trend_seasons FROM groups WHERE gkey=@key').get({ key: 's:' + id });
  assert.deepEqual({ ...group }, { heat_d7_count: 1, fav_d7_count: 0, like_d7_count: 0, trend_seasons: 1 });
});

test('多季先各自计算变化再合并，预约与下架季不污染趋势或覆盖度', { timeout: TEST_TIMEOUT_MS }, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const groupId = '790000000000003000';
  const data = [
    ['790000000000003001', '交叉变化第一季', 100, 300, 100, 50, 300, 100],
    ['790000000000003002', '交叉变化第二季', 200, 100, 200, 400, 100, 300],
    ['790000000000003003', '交叉变化第三季', 300, 200, 300, 250, 200, 100]
  ];
  for (const [id, name, oldHeat, newHeat, oldFav, newFav, oldLike, newLike] of data) {
    addSeries(store, id, name, newLike, { groupId, groupOfficial: 5 });
    addStat(store, WEEK, id, oldHeat, oldFav, oldLike);
    addStat(store, DAY, id, newHeat, newFav, newLike);
  }
  const offlineId = '790000000000003004';
  const upcomingId = '790000000000003005';
  addSeries(store, offlineId, '交叉变化第四季', 500, { groupId, groupOfficial: 5 });
  store.prep('UPDATE series SET offline=1 WHERE id=@id').run({ id: offlineId });
  addSeries(store, upcomingId, '交叉变化第五季', 500, { groupId, groupOfficial: 5, firstVisible: Math.floor(NOW / 1000) + 86400 });
  for (const id of [offlineId, upcomingId]) {
    addStat(store, WEEK, id, 1, 1, 1);
    addStat(store, DAY, id, 1000000, 1000000, 1000000);
  }
  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  await crawler.computeDeltas(DAY);
  const group = store.prep('SELECT heat_d7, fav_d7, like_d7, heat_r7, heat_d7_count, fav_d7_count, like_d7_count, trend_seasons FROM groups WHERE gkey=@key').get({ key: 'g:' + groupId });
  assert.equal(group.heat_d7, -100);
  assert.equal(group.fav_d7, -50);
  assert.equal(group.like_d7, -100);
  closeRate(group.heat_r7, -0.4);
  assert.equal(group.heat_d7_count, 3);
  assert.equal(group.fav_d7_count, 3);
  assert.equal(group.like_d7_count, 3);
  assert.equal(group.trend_seasons, 3);
});

test('版本已匹配但最新快照跨日变化时仍回填，旧观察窗口不会留在新日期', { timeout: TEST_TIMEOUT_MS }, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const id = '790000000000004001';
  const nextDay = dayAdd(DAY, 1);
  addSeries(store, id, '跨日回填', 20);
  addStat(store, WEEK, id, 100, 50, 10);
  addStat(store, DAY, id, 110, 60, 20);
  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  assert.deepEqual(await crawler.backfillDeltas(), { day: DAY, series: 1 });
  assert.equal(store.getMeta('deltas:version'), DELTA_VERSION);
  assert.equal(await crawler.backfillDeltas(), null);
  addStat(store, dayAdd(nextDay, -7), id, 110, 60, 20);
  addStat(store, nextDay, id, 130, 90, 50);
  assert.deepEqual(await crawler.backfillDeltas(), { day: nextDay, series: 1 });
  assert.equal(store.getMeta('deltas:day'), nextDay);
  assert.equal(await crawler.backfillDeltas(), null);
  const series = store.prep('SELECT delta_day, heat_d7, fav_d7, like_d7 FROM series WHERE id=@id').get({ id });
  assert.deepEqual({ ...series }, { delta_day: nextDay, heat_d7: 20, fav_d7: 30, like_d7: 30 });
  const group = store.prep('SELECT heat_d7, fav_d7, like_d7, heat_d7_count FROM groups WHERE gkey=@key').get({ key: 's:' + id });
  assert.deepEqual({ ...group }, { heat_d7: 20, fav_d7: 30, like_d7: 30, heat_d7_count: 1 });
});

test('重算历史日期清掉未来观察窗口，不将未来数据混入该日推荐', { timeout: TEST_TIMEOUT_MS }, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const currentId = '790000000000004101';
  const futureId = '790000000000004102';
  const nextDay = dayAdd(DAY, 1);
  for (const id of [currentId, futureId]) addSeries(store, id, '历史重算' + id, 20);
  addStat(store, WEEK, currentId, 100, 50, 10);
  addStat(store, DAY, currentId, 110, 60, 20);
  addStat(store, dayAdd(nextDay, -7), futureId, 100, 50, 10);
  addStat(store, nextDay, futureId, 200, 100, 30);
  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  await crawler.computeDeltas(nextDay);
  assert.equal(store.prep('SELECT delta_day FROM series WHERE id=@id').get({ id: futureId }).delta_day, nextDay);
  await crawler.computeDeltas(DAY);
  const current = store.prep('SELECT delta_day, heat_d7 FROM series WHERE id=@id').get({ id: currentId });
  assert.deepEqual({ ...current }, { delta_day: DAY, heat_d7: 10 });
  const future = store.prep('SELECT delta_day, heat_d7, fav_d7, like_d7, heat_r7 FROM series WHERE id=@id').get({ id: futureId });
  assert.deepEqual({ ...future }, { delta_day: null, heat_d7: null, fav_d7: null, like_d7: null, heat_r7: null });
  const group = store.prep('SELECT heat_d7, heat_d7_count, trend_seasons FROM groups WHERE gkey=@key').get({ key: 's:' + futureId });
  assert.deepEqual({ ...group }, { heat_d7: null, heat_d7_count: 0, trend_seasons: 1 });
  assert.equal(store.getMeta('deltas:day'), DAY);
});
