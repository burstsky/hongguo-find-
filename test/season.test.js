'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTitle, numberFrom, groupTitle, orderSeasons, baseKey } = require('../src/season');

test('中文/阿拉伯数字转换', () => {
  assert.equal(numberFrom('九'), 9);
  assert.equal(numberFrom('十'), 10);
  assert.equal(numberFrom('十八'), 18);
  assert.equal(numberFrom('二十三'), 23);
  assert.equal(numberFrom('三十四'), 34);
  assert.equal(numberFrom('一百零五'), 105);
  assert.equal(numberFrom('两'), 2);
  assert.equal(numberFrom('５'), 5);
  assert.equal(numberFrom('12'), 12);
  assert.equal(numberFrom('季'), null);
});

test('剧名季号识别（来自官网真实剧名）', () => {
  const cases = [
    ['满院亲戚全是上古大妖', '满院亲戚全是上古大妖', null],
    ['满院亲戚全是上古大妖第九季', '满院亲戚全是上古大妖', 9],
    ['五零崽崽：我真是一颗好蛋第5季', '五零崽崽：我真是一颗好蛋', 5],
    ['聚宝仙盆之杂灵根才是真BOSS第十八季', '聚宝仙盆之杂灵根才是真BOSS', 18],
    ['持械入宋：第十二季', '持械入宋', 12],
    ['皇帝城第二季：不肖子孙气晕朕', '皇帝城', 2],
    ['十八岁太奶奶驾到，重整家族荣耀第三部', '十八岁太奶奶驾到，重整家族荣耀', 3],
    ['和离后我带女儿横扫魔域第三季完结篇', '和离后我带女儿横扫魔域', 3],
    ['谁说没灵根不能修仙的？之无灵证道40季', '谁说没灵根不能修仙的？之无灵证道', 40],
    ['车粉人狠8', '车粉人狠', 8],
    ['她自夜而来6', '她自夜而来', 6],
    ['惊悚游戏：我只是身家有点厚·2', '惊悚游戏：我只是身家有点厚', 2],
    ['序列：吃神者年番第一季', '序列：吃神者年番', 1],
    ['长剧第三十四季', '长剧', 34],
    ['魔神人生：弃子问天第５季', '魔神人生：弃子问天', 5]
  ];
  for (const [title, base, season] of cases) {
    const r = parseTitle(title);
    assert.equal(r.base, base, title);
    assert.equal(r.season, season, title);
  }
});

test('不是季号的剧名保持原样', () => {
  for (const title of ['爱在第三季的我们', '和离后我带女儿横扫魔域第三季外传', '重生1990', '一年三季', '废土黑作坊：从造一级弹开始（造弹坊篇）', '999']) {
    const r = parseTitle(title);
    assert.equal(r.season, null, title);
    assert.equal(r.base, title, title);
  }
  assert.equal(parseTitle('爱在第三季的我们第二季').base, '爱在第三季的我们');
  assert.equal(parseTitle('爱在第三季的我们第二季').season, 2);
});

test('比较键忽略全半角与标点', () => {
  assert.equal(baseKey('废土黑作坊：从造一级弹开始'), baseKey('废土黑作坊:从造一级弹开始'));
  assert.notEqual(baseKey('公路求生榜一'), baseKey('公路求生榜一说她要走到公路尽头'));
});

test('系列名与分季排序', () => {
  const names = ['满院亲戚全是上古大妖第三季', '满院亲戚全是上古大妖', '满院亲戚全是上古大妖第二季', '满院亲戚全是上古大妖第十季'];
  const members = names.map((name, i) => ({ id: String(100 + i), name, season_no: parseTitle(name).season, first_visible: 1780000000 + i, group_official: 4 }));
  const title = groupTitle(members);
  assert.equal(title, '满院亲戚全是上古大妖');
  assert.deepEqual(orderSeasons(members, title).map(m => m.label), ['第1季', '第2季', '第3季', '第10季']);

  // 改过名的季：按出现最多的去季号剧名作系列名
  const road = [
    { id: '1', name: '公路求生榜一第一季', season_no: 1, first_visible: 1791130981, group_official: 3 },
    { id: '2', name: '公路求生榜一第二季', season_no: 2, first_visible: 1792944962, group_official: 3 },
    { id: '3', name: '公路求生榜一说她要走到公路尽头第三季', season_no: 3, first_visible: 1795018561, group_official: 3 }
  ];
  assert.equal(groupTitle(road), '公路求生榜一');
  assert.deepEqual(orderSeasons(road, '公路求生榜一').map(m => m.label), ['第1季', '第2季', '第3季']);
});
