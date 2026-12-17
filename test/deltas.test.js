'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { Crawler } = require('../src/crawler');
const { Api } = require('../src/api');
const { DEFAULTS } = require('../src/config');
const { dayAdd } = require('../src/util');

const DAY = '2026-12-17';
const PREV = dayAdd(DAY, -1);
const WEEK = dayAdd(DAY, -7);
const WITHIN_WEEK = dayAdd(DAY, -4);
const NOW = Date.now();
const GROUP = '790000000000000999';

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

test('点赞按日增与近 7 天增量计算，多季取中位数并回填旧库', async () => {
  const store = new Store(':memory:');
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
      heat_d7 = 99, fav_d7 = 99, like_d7 = 99, delta_day = @day
    WHERE id = @id
  `).run({ id: staleId, day: PREV });

  const crawler = new Crawler({ store, http: null, config: DEFAULTS });
  const result = await crawler.backfillLikeDeltas();
  assert.deepEqual(result, { day: DAY, series: 5 });
  assert.equal(store.getMeta('deltas:day'), DAY);
  assert.equal(store.getMeta('deltas:likes-v1', false), true);
  assert.equal(await crawler.backfillLikeDeltas(), null);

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
    [35, 8, 30]
  );
  assert.equal(seriesRow(members[2][0]).like_d1, 0);
  assert.equal(seriesRow(members[2][0]).like_d7, 0);
  assert.equal(seriesRow(members[3][0]).like_d1, null);
  assert.equal(seriesRow(members[3][0]).like_d7, null);
  assert.equal(seriesRow(singleId).like_d1, 5);
  assert.equal(seriesRow(singleId).like_d7, 10);
  const stale = seriesRow(staleId);
  assert.deepEqual(
    [stale.heat_d1, stale.fav_d1, stale.like_d1, stale.heat_d7, stale.fav_d7, stale.like_d7, stale.delta_day],
    [null, null, null, null, null, null, null]
  );

  const group = store.prep('SELECT * FROM groups WHERE gkey = @key').get({ key: `g:${GROUP}` });
  assert.equal(group.like_d1, 0);
  assert.equal(group.like_d7, 4);
  assert.equal(group.heat_d1, 10);
  assert.equal(group.fav_d1, 5);
  assert.equal(group.heat_d7, 20);
  assert.equal(group.fav_d7, 8);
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
