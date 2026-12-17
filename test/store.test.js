'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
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

test('9 季合并：总集数 = 各季集数之和', () => {
  const store = seeded();
  const g = store.prep('SELECT * FROM groups WHERE gkey = @k').get({ k: `g:${GROUP}` });
  assert.equal(g.title, '满院亲戚全是上古大妖');
  assert.equal(g.seasons_found, 9);
  assert.equal(g.seasons_official, 9);
  assert.equal(g.total_episodes, 63 + 166 + 212 + 155 + 222 + 271 + 188 + 215 + 160);
  assert.equal(g.total_episodes, 1652);
  assert.equal(g.latest_id, '7716102616635149374');
  assert.equal(g.latest_episodes, 160);
  assert.equal(store.prep('SELECT COUNT(*) AS n FROM groups').get().n, 1);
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
  let r = a.scan({});
  assert.equal(r.total, 2);
  assert.equal(r.items[0].title, '再婚关系'); // 热度最高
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
  assert.ok(compact.boards.every(board => board.kinds.every(kind => kind.days === undefined)));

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
  store.saveRank('hot', 'all', d0, '', [item(s6, 1, 500, 10), item(s7, 2, 400, 10)], NOW);
  store.saveRank('hot', 'all', d1, '', [item(s8, 1, 900, 100), item(s9, 2, 800, 200), item(s6, 3, 300, 30)], NOW);
  store.saveRank('hot', 'all', today, '', [item(s9, 1, 1000, 260), item(s8, 2, 850, 120), item(s7, 3, 350, 20)], NOW);
  const r = api(store).rank({ board: 'hot', kind: 'all' });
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

test('排行榜单季条目不返回空的分组对象', () => {
  const store = new Store(':memory:');
  const id = '780000000000000099';
  store.upsertFromDetail({ id, name: '单季剧', episodes: 80, firstVisible: Math.floor(NOW / 1000), tags: [], cast: [], related: [], heat: 100, favorites: 10 }, NOW);
  store.recomputeGroup(`s:${id}`, NOW);
  store.saveRank('hot', 'all', bjDay(NOW), '', [{ id, rank: 1, heat: 100, favorites: 10, metric: 100, metricText: '100热度', statusTags: [] }], NOW);
  const item = api(store).rank({ board: 'hot', kind: 'all' }).items[0];
  assert.equal(item.group, null);
  assert.equal(item.name, '单季剧');
});

test('系列详情接口返回分季明细', async () => {
  const store = seeded();
  const r = await api(store).series('7716102616635149374');
  assert.equal(r.group.title, '满院亲戚全是上古大妖');
  assert.equal(r.group.totalEpisodes, 1652);
  assert.equal(r.group.complete, true);
  assert.equal(r.group.seasons.length, 9);
  assert.equal(r.group.seasons[8].label, '第9季');
  assert.equal(r.series.episodes, 160);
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
