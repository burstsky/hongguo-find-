'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { Crawler } = require('../src/crawler');
const { dayAdd, bjDay } = require('../src/util');

const DAY = bjDay();
const WEEK = dayAdd(DAY, -7);
const GROUP = '7681286468311976984';
const ids = [1, 2, 3, 4, 5].map(n => String((BigInt(1798860000 + n) << 32n) + BigInt(n)));

test('详情补抓修复七日端点后，立即重算该季增量并刷新系列的七日覆盖', async () => {
  const store = new Store(':memory:');
  const now = Date.now();
  const day = bjDay(now);
  const week = dayAdd(day, -7);
  for (const id of ids) {
    store.prep(`INSERT INTO series (id, name, id_time, first_visible, group_id, episodes, detail_at, created_at, updated_at)
      VALUES (@id, @name, @born, @born, @group, 80, @now, @now, @now)`).run({
      id, name: `第${id.slice(-1)}季`, born: Math.floor(now / 1000) - 60 * 86400, group: GROUP, now
    });
    store.addStats(week, id, { heat: 100, favorites: 10, likes: 30 });
    store.addStats(day, id, { heat: 120, favorites: 25, likes: 70 });
  }
  await new Crawler({ store, config: {} }).computeDeltas(day);
  const count = () => store.prep('SELECT fav_d7_count, like_d7_count, trend_seasons FROM groups WHERE gkey=@key').get({ key: 'g:' + GROUP });
  assert.deepEqual({ ...count() }, { fav_d7_count: 5, like_d7_count: 5, trend_seasons: 5 });

  // 模拟当天列表快照缺少收藏、点赞，只有热度；已有的七日增量尚未包含这些缺失端点。
  store.prep("UPDATE stats SET favorites=null, likes=null WHERE day=@day").run({ day });
  store.prep("UPDATE series SET fav_d7=NULL, like_d7=NULL WHERE id=@id").run({ id: ids[0] });
  store.recomputeGroup('g:' + GROUP, now, day);
  assert.equal(count().fav_d7_count, 4);

  const crawler = new Crawler({ store, http: {}, config: { backfillEnabled: false, crawlEnabled: false } });
  const detail = { id: ids[0], name: '第1季', episodes: 80, episodesTotal: 80, firstVisible: Math.floor(now / 1000) - 60 * 86400, groupId: GROUP, heat: 120, favorites: 25, likes: 70, related: [], reviews: [] };
  crawler.ingestDetail(ids[0], { status: 200, parsed: detail }, 'metrics');
  const row = store.prep('SELECT delta_day, fav_d7, like_d7, fav_d1, like_d1 FROM series WHERE id=@id').get({ id: ids[0] });
  assert.deepEqual({ ...row }, { delta_day: day, fav_d7: 15, like_d7: 40, fav_d1: null, like_d1: null });
  assert.equal(count().fav_d7_count, 5);
  assert.equal(count().like_d7_count, 5);
  assert.equal(count().trend_seasons, 5);
  store.close();
});
