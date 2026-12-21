'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const p = require('../src/parse');
const { detailHtml, rankHtml, categoryHtml } = require('./helpers');

test('数字文本', () => {
  assert.equal(p.parseCount('7789万热度'), 77890000);
  assert.equal(p.parseCount('44.5万收藏'), 445000);
  assert.equal(p.parseCount('2亿最高热度'), 200000000);
  assert.equal(p.parseCount('1.3万人评分'), 13000);
  assert.equal(p.parseCount('8417分享'), 8417);
  assert.equal(p.parseCount('共63集'), 63);
  assert.equal(p.parseCount(''), null);
  assert.equal(p.parseRating('9.3分'), 9.3);
  assert.equal(p.parseRating(0), null);
});

test('详情页：系列编号、已上线季数、原著、相关作品', () => {
  const d = p.parseDetail(detailHtml(), '7716102616635149374');
  assert.equal(d.name, '满院亲戚全是上古大妖第九季');
  assert.equal(d.episodes, 160);
  assert.equal(d.groupId, '7674554522668108824');
  assert.equal(d.groupOfficial, 9);
  assert.equal(d.novel, '七零：小狐狸崽在线找爹');
  assert.equal(d.firstVisible, 1796918645);
  assert.equal(d.finished, 1);
  assert.equal(d.rating, 9);
  assert.ok(d.favorites > 100000);
  assert.equal(d.related.length, 6);
  assert.deepEqual(d.related[0], { id: '7673855639302442008', name: '满院亲戚全是上古大妖', episodes: 63 });
  assert.equal(d.hasMoreRelated, true);
  assert.throws(() => p.parseDetail(detailHtml(), '123456789'), /不匹配/);
});

test('详情页不存在时返回 null；没有页面数据时报错而不是当成下架', () => {
  assert.throws(() => p.parseDetail('<html>404</html>', '7716102616635149374'), /没有页面数据/);
  assert.equal(p.parseDetail('<script>window._ROUTER_DATA = {"loaderData":{"detail_page":{"isSuccess":false,"seriesDetail":{}}}}</script>'), null);
});

test('详情页：空路由、未知路由或矛盾的失败信息不能证明下架', () => {
  assert.throws(() => p.parseDetail('<script>window._ROUTER_DATA = {}</script><script src="TTGCaptcha.js"></script>'), /详情页/);
  const missing = { isSuccess: false, seriesDetail: {} };
  for (const router of [
    {},
    { loaderData: {} },
    { loaderData: { unrelated: missing } },
    { loaderData: { detail_page: missing }, errors: { detail_page: '加载失败' } },
    { loaderData: { detail_page: { isSuccess: false, seriesDetail: { series_id: '123456' } } } }
  ]) {
    assert.throws(() => p.parseDetail(`window._ROUTER_DATA = ${JSON.stringify(router)}`), /详情页/);
  }
});

test('详情页：仅提供编号和剧名的精简详情有效', () => {
  const seriesDetail = { series_id: '7716102616635149374', series_name: '测试剧' };
  const router = { loaderData: { detail_page: { seriesDetail } } };
  const detail = p.parseDetail(`window._ROUTER_DATA = ${JSON.stringify(router)}`, seriesDetail.series_id);
  assert.equal(detail.name, seriesDetail.series_name);
  assert.equal(detail.cover, null);
});

test('详情页：热评取官网顺序前 4 条，缺失时为空', () => {
  const reviews = Array.from({ length: 6 }, (_, i) => ({
    review_id: `r${i + 1}`, content: `评论${i + 1}`, rating: 10 - i, digg_count: String(100 - i),
    create_time: String(1796666336 + i), user_name: `用户${i + 1}`
  }));
  reviews.unshift({ review_id: 'bad', content: '  ', rating: 10, digg_count: '1', create_time: '1', user_name: '空评论' });
  const router = {
    loaderData: {
      detail_page: {
        seriesDetail: { series_id: '7716102616635149374', series_name: '测试剧' },
        seriesSocialInfo: { reviews: { total_count: '1232', reviews } }
      }
    }
  };
  const d = p.parseDetail(`window._ROUTER_DATA = ${JSON.stringify(router)}`);
  assert.equal(d.reviews.length, 4);
  assert.equal(d.reviewsTotal, 1232);
  assert.deepEqual(d.reviews[0], { id: 'r1', user: '用户1', content: '评论1', rating: 10, likes: 100, time: 1796666336 });
  assert.equal(d.reviews[3].id, 'r4');

  const plain = { loaderData: { detail_page: { seriesDetail: { series_id: '7716102616635149374', series_name: '测试剧' } } } };
  const none = p.parseDetail(`window._ROUTER_DATA = ${JSON.stringify(plain)}`);
  assert.deepEqual(none.reviews, []);
  assert.equal(none.reviewsTotal, null);
});

test('详情页：缺失详情、无效编号和空剧名不能覆盖已有记录', () => {
  for (const seriesDetail of [
    undefined, null, [], {}, { series_id: 'abc' }, { series_id: ['123456'], series_name: '测试' },
    { series_id: Number.MAX_SAFE_INTEGER + 1, series_name: '测试' },
    { series_id: '123456', series_name: ' ' }
  ]) {
    const router = { loaderData: { detail_page: { isSuccess: true, seriesDetail } } };
    assert.throws(() => p.parseDetail(`window._ROUTER_DATA = ${JSON.stringify(router)}`), /详情页/);
  }
});

test('榜单页', () => {
  const r = p.parseRank(rankHtml());
  assert.equal(r.totalPages, 5);
  assert.match(r.updatedText, /已更新/);
  assert.equal(r.items.length, 3);
  const first = r.items[0];
  assert.equal(first.rank, 1);
  assert.equal(first.type, 'comic');
  assert.ok(first.heat > 1e7);
  assert.ok(first.episodes > 0);
  assert.ok(!first.genres.includes('漫剧'));
});

test('分类页', () => {
  const c = p.parseCategory(categoryHtml());
  assert.equal(c.type, 'comic');
  assert.equal(c.totalPages, 34);
  assert.ok(c.genres.some(g => g.slug === 'fantasy' && g.label === '玄幻'));
  assert.equal(c.items.length, 3);
  assert.ok(c.items[0].heat > 0 && c.items[0].favorites > 0 && c.items[0].episodes > 0);
});

test('站点地图', () => {
  const idx = '<sitemapindex><sitemap><loc>https://hongguoduanju.com/sitemap/hongguoduanju/index1.xml</loc></sitemap></sitemapindex>';
  assert.deepEqual(p.parseSitemapIndex(idx), ['https://hongguoduanju.com/sitemap/hongguoduanju/index1.xml']);
  const xml = '<urlset><url><loc>https://hongguoduanju.com/detail?series_id=7585180718502775832</loc><lastmod>2026-12-11T14:18:07+08:00</lastmod></url>'
    + '<url><loc>https://hongguoduanju.com/detail?series_id=7585868760951557182</loc></url></urlset>';
  const rows = p.parseSitemap(xml);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, '7585180718502775832');
  assert.equal(rows[0].lastmod, Date.parse('2026-12-11T14:18:07+08:00'));
  assert.equal(rows[1].lastmod, null);
});

test('封面地址 → 图片 key（签名地址与无签名地址）', () => {
  const key = '29fdd9359c5ebca2ad2f748464b054f9';
  assert.equal(p.coverKey(`https://p3-reading-sign.fqnovelpic.com/novel-pic/${key}~tplv-81nmtwyey9-superreso-aifit:1200:0.image?lk3s=253f70db&x-expires=1802486096&x-signature=x`), key);
  assert.equal(p.coverKey(`https://p3-novel.byteimg.com/novel-pic/${key.toUpperCase()}~tplv-shrink:640:0.image`), key);
  assert.equal(p.coverKey(''), null);
  assert.equal(p.coverKey('https://example.com/a.png'), null);
});
