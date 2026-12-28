'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const { Api } = require('../src/api');
const { DEFAULTS } = require('../src/config');
const { bjDay, dayAdd } = require('../src/util');

const GROUP = '7674554522668108824';
// 《满院亲戚全是上古大妖》1~9 季（集数取自红果官网详情页）
const SEASONS = [
  ['7673855639302442008', '满院亲戚全是上古大妖', 63],
  ['7678338044344159256', '满院亲戚全是上古大妖第二季', 166],
  ['7683364678067555390', '满院亲戚全是上古大妖第三季', 212],
  ['7688558312157088793', '满院亲戚全是上古大妖第四季', 155],
  ['7695704804978330649', '满院亲戚全是上古大妖第五季', 222],
  ['7701567939715025944', '满院亲戚全是上古大妖第六季', 271],
  ['7705413803088825369', '满院亲戚全是上古大妖第七季', 188],
  ['7710164882192075801', '满院亲戚全是上古大妖第八季', 215],
  ['7716102616635149374', '满院亲戚全是上古大妖第九季', 160]
];
const NOW = Date.now();
const DAY_SEC = 86400;

function detail(id, name, episodes, i, extra = {}) {
  return {
    id, name, episodes, groupId: GROUP, groupOfficial: 9, firstVisible: Math.floor(NOW / 1000) - (60 - i * 6) * DAY_SEC,
    tags: ['奇幻', '年代'], cast: [], related: [], heat: 1000000 * (i + 1), favorites: 10000 * (i + 1), likes: 20000, rating: 9, ratingCount: 100,
    ...extra
  };
}

function seeded() {
  const store = new Store(':memory:');
  SEASONS.forEach(([id, name, eps], i) => {
    store.upsertFromDetail(detail(id, name, eps, i), NOW);
    store.recomputeGroup(store.groupKeyOfId(id), NOW);
  });
  return store;
}

function api(store, proxyStatus = () => null) {
  return new Api({
    store,
    crawler: { discoverGroup: async () => ({}), fetchDetail: async () => ({}), detailStats: {}, apiOffUntil: {} },
    scheduler: { status: () => ({}) },
    http: { status: () => ({}) },
    proxyStatus,
    config: { ...DEFAULTS, crawlEnabled: false }
  });
}

test('状态接口带出只读代理池快照', () => {
  const snapshot = { mode: 'pool', active: 'p1', currentPosition: 1, total: 1, proxies: [] };
  assert.deepEqual(api(seeded(), () => snapshot).status().proxy, snapshot);
});

test('9 季合并：总集数 = 各季集数之和，热度/收藏/点赞取各季中位数', () => {
  const store = seeded();
  const g = store.prep('SELECT * FROM groups WHERE gkey = @k').get({ k: `g:${GROUP}` });
  assert.equal(g.title, '满院亲戚全是上古大妖');
  assert.equal(g.seasons_found, 9);
  assert.equal(g.seasons_official, 9);
  assert.equal(g.total_episodes, 63 + 166 + 212 + 155 + 222 + 271 + 188 + 215 + 160);
  assert.equal(g.total_episodes, 1652);
  assert.equal(g.heat, 5000000);
  assert.equal(g.favorites, 50000);
  assert.equal(g.likes, 20000);
  assert.equal(g.rating_count, 900);
  assert.equal(g.latest_id, '7716102616635149374');
  assert.equal(g.latest_episodes, 160);
  assert.equal(store.prep('SELECT COUNT(*) AS n FROM groups').get().n, 1);
});

test('多季合并中位数：忽略空值，偶数季取平均并四舍五入，增量同样取中位数', () => {
  const store = new Store(':memory:');
  const group = '780000000000000123';
  const members = [
    ['780000000000010001', '测试系列第一季', 10, 100, 10, 1, 10],
    ['780000000000010002', '测试系列第二季', 20, 400, 31, 2, 20],
    ['780000000000010003', '测试系列第三季', 30, null, 20, 3, 30],
    ['780000000000010004', '测试系列第四季', 40, 300, 30, 4, 40]
  ];
  for (const [id, name, episodes, heat, favorites, likes, ratingCount] of members) {
    store.upsertFromDetail({
      id, name, episodes, groupId: group, groupOfficial: 4, firstVisible: Math.floor(NOW / 1000) - DAY_SEC,
      tags: [], cast: [], related: [], heat, favorites, likes, rating: 9, ratingCount
    }, NOW);
  }
  store.prep('UPDATE series SET heat_d1 = 10, fav_d1 = 5, like_d1 = 100, heat_d7 = -10, fav_d7 = 100, like_d7 = -50 WHERE id = @id').run({ id: members[0][0] });
  store.prep('UPDATE series SET heat_d1 = NULL, fav_d1 = 15, like_d1 = NULL, heat_d7 = 0, fav_d7 = 200, like_d7 = 200 WHERE id = @id').run({ id: members[1][0] });
  store.prep('UPDATE series SET heat_d1 = 30, fav_d1 = 25, like_d1 = 300, heat_d7 = NULL, fav_d7 = 300, like_d7 = NULL WHERE id = @id').run({ id: members[2][0] });
  store.prep('UPDATE series SET heat_d1 = 20, fav_d1 = 35, like_d1 = 200, heat_d7 = 10, fav_d7 = 400, like_d7 = 100 WHERE id = @id').run({ id: members[3][0] });
  store.prep('UPDATE series SET delta_day = @day WHERE group_id = @group').run({ day: bjDay(NOW), group });

  const g = store.recomputeGroup(`g:${group}`, NOW);
  assert.equal(g.total_episodes, 100);
  assert.equal(g.heat, 300); // 忽略空值后 [100, 300, 400] -> 300
  assert.equal(g.favorites, 25); // [10, 20, 30, 31] -> 25
  assert.equal(g.likes, 3); // [1, 2, 3, 4] -> 2.5，四舍五入为 3
  assert.equal(g.rating_count, 100);
  assert.equal(g.heat_d1, 20); // 忽略空值后 [10, 20, 30] -> 20
  assert.equal(g.fav_d1, 20); // [5, 15, 25, 35] -> 20
  assert.equal(g.like_d1, 200); // 忽略空值后 [100, 200, 300] -> 200
  assert.equal(g.heat_d7, 0); // [-10, 0, 10] -> 0
  assert.equal(g.fav_d7, 250); // [100, 200, 300, 400] -> 250
  assert.equal(g.like_d7, 100); // 忽略空值后 [-50, 100, 200] -> 100

  const singleId = '780000000000010009';
  store.upsertFromDetail({
    id: singleId, name: '单季剧', episodes: 12, firstVisible: Math.floor(NOW / 1000) - DAY_SEC,
    tags: [], cast: [], related: [], heat: 123, favorites: 45, likes: 67, rating: 9, ratingCount: 8
  }, NOW);
  store.prep('UPDATE series SET heat_d1 = 6, fav_d1 = 7, like_d1 = 10, heat_d7 = 8, fav_d7 = 9, like_d7 = 11 WHERE id = @id').run({ id: singleId });
  store.prep('UPDATE series SET delta_day = @day WHERE id = @id').run({ id: singleId, day: bjDay(NOW) });
  const single = store.recomputeGroup(`s:${singleId}`, NOW);
  assert.equal(single.heat, 123);
  assert.equal(single.favorites, 45);
  assert.equal(single.likes, 67);
  assert.equal(single.heat_d1, 6);
  assert.equal(single.fav_d1, 7);
  assert.equal(single.like_d1, 10);
  assert.equal(single.heat_d7, 8);
  assert.equal(single.fav_d7, 9);
  assert.equal(single.like_d7, 11);
});

test('已有数据库启动时自动回填多季中位数指标', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-median-'));
  const file = path.join(dir, 'test.db');
  let store;
  try {
    store = new Store(file);
    SEASONS.forEach(([id, name, eps], i) => {
      store.upsertFromDetail(detail(id, name, eps, i), NOW);
      store.prep('UPDATE series SET heat_d1 = @v WHERE id = @id').run({ id, v: i + 1 });
    });
    store.recomputeGroup(`g:${GROUP}`, NOW);
    store.prep(`
      UPDATE groups SET heat = 9000000, favorites = 450000, likes = 180000, heat_d1 = 123
      WHERE gkey = @k
    `).run({ k: `g:${GROUP}` });
    store.prep("DELETE FROM meta WHERE name = 'groups:metrics:median-v2-rated-samples'").run();
    store.close();

    store = new Store(file);
    const g = store.prep('SELECT * FROM groups WHERE gkey = @k').get({ k: `g:${GROUP}` });
    assert.equal(g.heat, 5000000);
    assert.equal(g.favorites, 50000);
    assert.equal(g.likes, 20000);
    assert.equal(g.heat_d1, 5);
    assert.equal(store.getMeta('groups:metrics:median-v2-rated-samples', false), true);
  } finally {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('先从榜单看到、后抓到详情的季会从单剧行并入系列', () => {
  const store = new Store(':memory:');
  SEASONS.slice(0, 8).forEach(([id, name, eps], i) => store.upsertFromDetail(detail(id, name, eps, i), NOW));
  store.recomputeGroup(`g:${GROUP}`, NOW);
  const [id, name] = SEASONS[8];
  store.upsertFromList({ id, name, type: 'comic', episodes: 160, heat: 80480000, favorites: 474000, genres: ['年代'] }, { now: NOW });
  store.recomputeGroup(store.groupKeyOfId(id), NOW);
  assert.equal(store.prep('SELECT total_episodes AS t FROM groups WHERE gkey = @k').get({ k: `g:${GROUP}` }).t, 1492);
  assert.ok(store.prep('SELECT 1 AS x FROM groups WHERE gkey = @k').get({ k: `s:${id}` }));

  const oldKey = store.groupKeyOfId(id);
  store.upsertFromDetail(detail(id, name, 160, 8), NOW);
  const newKey = store.groupKeyOfId(id);
  store.recomputeGroup(oldKey, NOW);
  store.recomputeGroup(newKey, NOW);
  assert.equal(newKey, `g:${GROUP}`);
  assert.equal(store.prep('SELECT 1 AS x FROM groups WHERE gkey = @k').get({ k: `s:${id}` }), undefined);
  const g = store.prep('SELECT * FROM groups WHERE gkey = @k').get({ k: `g:${GROUP}` });
  assert.equal(g.total_episodes, 1652);
  assert.equal(g.type, 'comic'); // 类型来自榜单
});

test('未上线、已下架的季不计入总集数', () => {
  const store = seeded();
  store.upsertFromDetail(detail('7717942927573388312', '满院亲戚全是上古大妖第十季', 120, 10, { firstVisible: Math.floor(NOW / 1000) + 10 * DAY_SEC }), NOW);
  store.markOffline('7673855639302442008', NOW);
  const g = store.recomputeGroup(`g:${GROUP}`, NOW);
  assert.equal(g.total_episodes, 1652 - 63);
  assert.equal(g.seasons_released, 8);
  // 预约中的剧详情页 404 时不算下架
  store.upsertFromList({ id: '7708627749404953624', name: '持械入宋：第十二季', reservation: true }, { now: NOW });
  store.markOffline('7708627749404953624', NOW);
  assert.equal(store.getSeries('7708627749404953624').offline, 0);
  assert.equal(store.getSeries('7708627749404953624').upcoming, 1);
});

test('短剧大全：多季合并、搜季名、按总集数筛选', () => {
  const store = seeded();
  store.upsertFromDetail({ id: '7712756416481610777', name: '再婚关系', episodes: 69, firstVisible: Math.floor(NOW / 1000) - 3 * DAY_SEC, tags: ['爱情'], cast: ['姚慧'], related: [], heat: 64490000, favorites: 677000 }, NOW);
  store.recomputeGroup('s:7712756416481610777', NOW);
  const a = api(store);
  let r = a.scan({ sort: 'heat' });
  assert.equal(r.total, 2);
  assert.equal(r.items[0].title, '再婚关系'); // 热度最高
  assert.equal(r.items[1].heat, 5000000);
  assert.equal(r.items[1].favorites, 50000);
  assert.equal(r.items[1].likes, 20000);
  r = a.scan({ q: '第八季' });
  assert.equal(r.total, 1);
  assert.equal(r.items[0].title, '满院亲戚全是上古大妖');
  assert.equal(r.items[0].totalEpisodes, 1652);
  assert.equal(r.items[0].seasons.length, 9);
  assert.deepEqual(r.items[0].seasons.map(s => s.label).slice(0, 3), ['第1季', '第2季', '第3季']);
  assert.equal(a.scan({ multi: '1' }).total, 1);
  assert.equal(a.scan({ multi: '0' }).items[0].title, '再婚关系');
  assert.equal(a.scan({ episodes: '1001-' }).items[0].title, '满院亲戚全是上古大妖');
  assert.equal(a.scan({ sort: 'episodes' }).items[0].totalEpisodes, 1652);
  assert.equal(a.scan({ tag: '爱情' }).total, 1);
  assert.equal(a.scan({ online: '4-7' }).items.map(i => i.title).join(), '再婚关系'); // 上线第 4 天
  assert.equal(a.scan({ online: '8-14' }).items.map(i => i.title).join(), '满院亲戚全是上古大妖'); // 最新一季上线第 13 天
  store.markOffline('7712756416481610777', NOW);
  store.recomputeGroup('s:7712756416481610777', NOW);
  assert.equal(a.scan({}).total, 2); // 默认含已下架
  assert.equal(a.scan({ offline: '0' }).items.map(i => i.title).join(), '满院亲戚全是上古大妖');
});

test('短剧大全：显示全部标签、多题材同时命中、自定义总集数', () => {
  const store = new Store(':memory:');
  const add = (id, name, episodes, tags) => {
    store.upsertFromDetail({
      id, name, episodes, firstVisible: Math.floor(NOW / 1000) - DAY_SEC, tags, cast: [], related: [],
      heat: 1000, favorites: 100, likes: 10, rating: 9, ratingCount: 100
    }, NOW);
    store.recomputeGroup(`s:${id}`, NOW);
  };
  add('780000000000000001', '爱情直爽女主', 600, ['标签1', '标签2', '标签3', '标签4', '标签5', '标签6', '标签7', '标签8', '标签9', '标签10', '标签11', '爱情', '直爽女主']);
  add('780000000000000002', '只有爱情', 500, ['爱情', '都市']);
  add('780000000000000003', '只有直爽女主', 300, ['直爽女主', '都市']);
  store.setMeta('genres:comic', [{ slug: 'romance', label: '爱情' }]);

  const a = api(store);
  const allTags = a.scan({ q: '爱情直爽女主' }).items[0].tags;
  assert.equal(allTags.length, 13);
  assert.ok(allTags.includes('标签12') === false);
  assert.ok(allTags.includes('直爽女主'));

  const both = a.scan({ tag: ['爱情', '直爽女主'] });
  assert.equal(both.total, 1);
  assert.equal(both.items[0].title, '爱情直爽女主');
  assert.equal(a.scan({ tag: '爱情' }).total, 2);
  assert.equal(a.scan({ tag: ['爱情', '爱情'] }).total, 2);
  assert.equal(a.scan({ genre: '爱情', tag: '直爽女主' }).total, 1);
  assert.equal(a.scan({ genre: ['爱情', '爱情'], tag: '直爽女主' }).total, 1);

  const meta = a.meta();
  assert.ok(!meta.subGenres.some(item => item.label === '爱情'));
  assert.equal(meta.subGenres.find(item => item.label === '直爽女主').count, 2);
  const compact = a.meta({ filters: false });
  assert.equal(compact.genres, undefined);
  assert.equal(compact.subGenres, undefined);
  assert.ok(compact.boards.every(board => board.kinds === undefined));

  assert.equal(a.scan({ episodes: '>500' }).items.map(i => i.title).join(), '爱情直爽女主');
  assert.equal(a.scan({ episodes: '>=500' }).total, 2);
  assert.equal(a.scan({ episodes: '<=300' }).items[0].title, '只有直爽女主');
  assert.equal(a.scan({ episodes: '500-600' }).total, 2);
  assert.equal(a.scan({ episodes: '>五百' }).status, 400);
});

test('排行榜：名次升降、新进、回榜、跌出、日增与全系列集数', () => {
  const store = seeded();
  const today = bjDay(NOW);
  const d0 = dayAdd(today, -2);
  const d1 = dayAdd(today, -1);
  const item = (id, rank, heat, favorites) => ({ id, rank, heat, favorites, metric: heat, metricText: `${heat}热度`, statusTags: [] });
  const [s9, s8, s7, s6] = [SEASONS[8][0], SEASONS[7][0], SEASONS[6][0], SEASONS[5][0]];
  store.saveRank('hot', d0, '', [item(s6, 1, 500, 10), item(s7, 2, 400, 10)], NOW);
  store.saveRank('hot', d1, '', [item(s8, 1, 900, 100), item(s9, 2, 800, 200), item(s6, 3, 300, 30)], NOW);
  store.saveRank('hot', today, '', [item(s9, 1, 1000, 260), item(s8, 2, 850, 120), item(s7, 3, 350, 20)], NOW);
  const r = api(store).rank({ board: 'hot' });
  assert.equal(r.day, today);
  assert.equal(r.prevDay, d1);
  const [a, b, c] = r.items;
  assert.equal(a.move, 'up');
  assert.equal(a.moveBy, 1);
  assert.equal(a.heatDelta, 200);
  assert.equal(a.favDelta, 60);
  assert.equal(a.daysOnBoard, 2);
  assert.equal(b.move, 'down');
  assert.equal(c.move, 'back'); // 第七季前天在榜、昨天不在
  assert.deepEqual(r.dropped.map(d => d.id), [s6]);
  assert.equal(r.counts.up, 1);
  assert.equal(r.counts.down, 1);
  assert.equal(r.counts.back, 1);
  assert.equal(a.group.multi, true);
  assert.equal(a.group.totalEpisodes, 1652);
  assert.equal(a.group.seasonsOfficial, 9);
  assert.deepEqual(Object.keys(a.group).sort(), ['multi', 'seasonsFound', 'seasonsOfficial', 'totalEpisodes']);
  for (const field of ['actors', 'nextSeason', 'metricText', 'fav7', 'prevRank', 'episodeText', 'episodesTotal', 'firstVisible']) {
    assert.equal(field in a, false);
  }
  assert.match(r.summary, /1 部上升、1 部下降/);
});

test('排行榜只读取全部榜，类型计数来自 series.type，忽略旧版分类型数据', async () => {
  const store = new Store(':memory:');
  const day = bjDay(NOW);
  const items = [['780000000000000011', 'comic'], ['780000000000000012', 'real'], ['780000000000000013', 'ai']].map(([id, type], index) => {
    store.upsertFromList({ id, name: `测试${type}`, type }, { now: NOW });
    return { id, rank: index + 1, heat: 100 - index, favorites: 10, metric: 100 - index, metricText: '', statusTags: [] };
  });
  store.saveRank('hot', day, '', items, NOW);
  // 旧数据库可能保留了分类型榜单的快照，接口不再读取它们
  store.prep("INSERT INTO rank_days (board, kind, day, updated_text, count) VALUES ('hot', 'comic', @day, '', 3)").run({ day });
  store.prep("INSERT INTO rank_entries (board, kind, day, rank, id) VALUES ('hot', 'comic', @day, 1, @id)").run({ day, id: items[2].id });

  const r = api(store).rank({ board: 'hot' });
  assert.equal(r.day, day);
  assert.deepEqual(r.items.map(it => it.id), items.map(it => it.id));
  assert.deepEqual(
    { comic: r.counts.comic, real: r.counts.real, ai: r.counts.ai, unknownType: r.counts.unknownType },
    { comic: 1, real: 1, ai: 1, unknownType: 0 }
  );
  assert.equal(r.kind, undefined);
  assert.equal(r.kindName, undefined);
  assert.doesNotMatch(r.summary, /漫剧/);

  const s = await api(store).series(items[0].id);
  assert.deepEqual(s.ranks.map(x => ({ board: x.board, rank: x.rank })), [{ board: 'hot', rank: 1 }]);
  assert.equal(s.ranks[0].kind, undefined);
  assert.equal(s.ranks[0].kindName, undefined);
});

test('排行榜单季条目不返回空的分组对象', () => {
  const store = new Store(':memory:');
  const id = '780000000000000099';
  store.upsertFromDetail({ id, name: '单季剧', episodes: 80, firstVisible: Math.floor(NOW / 1000), tags: [], cast: [], related: [], heat: 100, favorites: 10 }, NOW);
  store.recomputeGroup(`s:${id}`, NOW);
  store.saveRank('hot', bjDay(NOW), '', [{ id, rank: 1, heat: 100, favorites: 10, metric: 100, metricText: '100热度', statusTags: [] }], NOW);
  const item = api(store).rank({ board: 'hot' }).items[0];
  assert.equal(item.group, null);
  assert.equal(item.name, '单季剧');
});

test('系列详情接口返回分季明细', async () => {
  const store = seeded();
  store.prep('UPDATE series SET rating = 8.4, rating_count = 321 WHERE id = @id').run({ id: '7673855639302442008' });
  const r = await api(store).series('7716102616635149374');
  assert.equal(r.group.title, '满院亲戚全是上古大妖');
  assert.equal(r.group.totalEpisodes, 1652);
  assert.equal(r.group.complete, true);
  assert.equal(r.group.seasons.length, 9);
  assert.equal(r.group.seasons[8].label, '第9季');
  assert.equal(r.group.seasons[0].rating, 8.4);
  assert.equal(r.group.seasons[0].ratingCount, 321);
  assert.equal(r.group.seasons[8].rating, 9);
  assert.equal(r.series.episodes, 160);
});

test('详情页热评落库并通过系列详情接口返回', async () => {
  const store = new Store(':memory:');
  const id = '780000000000000077';
  const reviews = [
    { id: 'r1', user: '甲', content: '好看', rating: 10, likes: 145, time: 1796666336 },
    { id: 'r2', user: '乙', content: '不错', rating: 9, likes: 132, time: 1796714925 }
  ];
  const base = { id, name: '热评测试剧', episodes: 10, firstVisible: Math.floor(NOW / 1000) - DAY_SEC, tags: [], cast: [], related: [] };
  store.upsertFromDetail({ ...base, reviews, reviewsTotal: 1232 }, NOW);
  const r = await api(store).series(id);
  assert.deepEqual(r.series.reviews, reviews);
  assert.equal(r.series.reviewsTotal, 1232);

  // 后续详情响应里没有热评时保留已存的热评
  store.upsertFromDetail({ ...base, reviews: [], reviewsTotal: null }, NOW + 1000);
  const kept = await api(store).series(id);
  assert.deepEqual(kept.series.reviews, reviews);
  assert.equal(kept.series.reviewsTotal, 1232);
});

test('旧数据库启动时补齐热评列', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-reviews-'));
  const file = path.join(dir, 'test.db');
  let store;
  try {
    store = new Store(file);
    store.prep('ALTER TABLE series DROP COLUMN reviews').run();
    store.prep('ALTER TABLE series DROP COLUMN reviews_total').run();
    store.close();
    store = new Store(file);
    const cols = store.prep('PRAGMA table_info(series)').all().map(r => r.name);
    assert.ok(cols.includes('reviews'));
    assert.ok(cols.includes('reviews_total'));
  } finally {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('封面 key：详情/列表写入，空值不覆盖，接口返回 CDN 缩略图地址', () => {
  const store = new Store(':memory:');
  const id = '7712756416481610777';
  const key = '29fdd9359c5ebca2ad2f748464b054f9';
  store.upsertFromDetail({ id, name: '再婚关系', episodes: 69, firstVisible: Math.floor(NOW / 1000) - DAY_SEC, tags: [], cast: [], related: [], cover: key }, NOW);
  store.upsertFromList({ id, name: '再婚关系', cover: null }, { now: NOW });
  assert.equal(store.getSeries(id).cover, key);
  store.recomputeGroup(`s:${id}`, NOW);
  const url = `${DEFAULTS.coverCdn}/novel-pic/${key}~tplv-shrink:${DEFAULTS.coverWidth}:0.webp`;
  const item = api(store).scan({}).items[0];
  assert.equal(item.cover, url);
  assert.equal(item.seasons[0].cover, url);
});

test('补抓封面：无封面的剧（含已标记下架、不含预约中）排进队列，不降低已有优先级', () => {
  const store = new Store(':memory:');
  const add = (id, cover) => store.upsertFromDetail({ id, name: `剧${id}`, episodes: 10, firstVisible: Math.floor(NOW / 1000) - DAY_SEC, tags: [], cast: [], related: [], cover }, NOW);
  add('7712756416481610001', null);
  add('7712756416481610002', '29fdd9359c5ebca2ad2f748464b054f9');
  add('7712756416481610003', null);
  store.markOffline('7712756416481610003', NOW);
  store.markOffline('7712756416481610004', NOW); // 从没抓到过剧名就被标记下架
  store.upsertFromList({ id: '7712756416481610005', name: '预约剧', reservation: true }, { now: NOW });
  store.enqueue('7712756416481610001', 92, 'rank', NOW);
  assert.equal(store.enqueueMissingCovers(15, NOW), 3);
  const queue = store.prep('SELECT id, priority FROM detail_queue ORDER BY id').all();
  assert.deepEqual(queue.map(q => [q.id, q.priority]), [['7712756416481610001', 92], ['7712756416481610003', 15], ['7712756416481610004', 15]]);
});

test('在线列表补齐封面后只跳过已有详情的纯补图任务，保留下架复核、缺详情和日常更新', () => {
  const store = new Store(':memory:');
  const [ready, missing, offline, refresh, incomplete] = ['123456', '123457', '123458', '123459', '123460'];
  const cover = '29fdd9359c5ebca2ad2f748464b054f9';
  for (const id of [ready, missing, offline, refresh]) store.upsertFromDetail({ id, name: id }, NOW);
  store.markOffline(offline, NOW);
  store.upsertFromList({ id: incomplete, name: incomplete }, { now: NOW });
  store.enqueueMissingCovers(15, NOW);
  store.upsertFromList({ id: offline, name: offline }, { now: NOW });
  for (const id of [ready, offline, refresh, incomplete]) store.upsertFromList({ id, name: id, cover }, { now: NOW });
  store.enqueue(refresh, 90, 'rank', NOW);
  const jobs = store.leaseQueue(10, NOW);
  assert.deepEqual(jobs.map(job => job.id).sort(), [missing, offline, refresh, incomplete].sort());
  assert.equal(jobs[0].reason, 'rank');
  assert.equal(store.prep('SELECT COUNT(*) AS n FROM detail_queue').get().n, 4);
});
