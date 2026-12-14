'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HttpClient, RateController, HttpError, isRetriable } = require('../src/http');

test('自适应限速：连续成功逐步提速，不超过上限', () => {
  const rc = new RateController({ ceiling: 12, start: 10, increaseEvery: 10 });
  for (let i = 0; i < 10; i++) rc.record('ok', 1000);
  assert.equal(rc.rps, 11);
  for (let i = 0; i < 100; i++) rc.record('ok', 1000);
  assert.equal(rc.rps, 12);
});

test('自适应限速：限流状态码立刻减半，并暂缓提速', () => {
  const rc = new RateController({ ceiling: 40, start: 40, increaseEvery: 5 });
  rc.record('throttle', 100);
  assert.equal(rc.rps, 20);
  for (let i = 0; i < 50; i++) rc.record('ok', 1000);
  assert.equal(rc.rps, 20); // 暂缓期内不提速
  assert.match(rc.lastChange.reason, /限流/);
});

test('自适应限速：零星 500 不降速，某类页面错误率超过 8% 才降到 70%', () => {
  const rc = new RateController({ ceiling: 30, start: 30, increaseEvery: 1000 });
  for (let i = 0; i < 99; i++) rc.record('ok', 1000, 'detail');
  rc.record('server', 1000, 'detail');
  for (let i = 0; i < 6; i++) rc.record('server', 1000, 'detail');
  assert.equal(rc.rps, 30); // 7%
  for (let i = 0; i < 2; i++) rc.record('server', 1000, 'detail');
  assert.equal(rc.rps, 21); // 9%
  assert.match(rc.lastChange.reason, /detail/);
});

test('自适应限速：错误率按页面类型分开算，分类页的零星 500 不拖慢详情页', () => {
  const rc = new RateController({ ceiling: 30, start: 30, increaseEvery: 100000 });
  for (let i = 0; i < 300; i++) {
    rc.record('ok', 1000, 'detail');
    rc.record(i % 15 === 0 ? 'server' : 'ok', 300, 'category'); // 分类页约 6.7% 失败
  }
  assert.equal(rc.rps, 30);
  assert.ok(rc.status().errorRates.category > 5);
});

test('自适应限速：响应明显变慢也会降速', () => {
  const rc = new RateController({ ceiling: 30, start: 30, increaseEvery: 1000 });
  for (let i = 0; i < 40; i++) rc.record('ok', 1000);
  for (let i = 0; i < 40; i++) rc.record('ok', 6000);
  assert.ok(rc.rps < 30);
  assert.match(rc.lastChange.reason, /变慢/);
});

test('固定速度模式不自适应', () => {
  const rc = new RateController({ ceiling: 8, start: 2, adaptive: false });
  rc.record('throttle', 100);
  assert.equal(rc.rps, 8);
});

test('错误分类：哪些失败值得稍后重试', () => {
  assert.equal(isRetriable(new HttpError('x', 503, 'server')), true);
  assert.equal(isRetriable(new HttpError('x', 429, 'throttle')), true);
  assert.equal(isRetriable(new HttpError('x', 504, 'timeout')), true);
  assert.equal(isRetriable(new HttpError('x', 0, 'network')), true);
  assert.equal(isRetriable(new HttpError('x', 400, 'client')), false);
  assert.equal(isRetriable(new Error('解析失败')), true);
});

function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return fn().finally(() => { globalThis.fetch = original; });
}

const config = { site: 'https://hongguoduanju.com', userAgent: 'test', maxRequestsPerSecond: 1000, startRequestsPerSecond: 1000, maxConcurrency: 1 };

test('HTTP：503/444 抛出可重试错误并计入统计，404 正常返回', () => withFetch(async url => {
  const path = new URL(url).pathname;
  const status = { '/a': 503, '/b': 444, '/c': 404, '/d': 200 }[path];
  return new Response('x', { status });
}, async () => {
  const http = new HttpClient(config);
  await assert.rejects(http.get('/a'), e => e.kind === 'server' && e.retriable);
  await assert.rejects(http.get('/b'), e => e.kind === 'throttle' && e.retriable);
  assert.equal((await http.get('/c')).status, 404);
  assert.equal((await http.get('/d')).status, 200);
  const s = http.status();
  assert.equal(s.server, 1);
  assert.equal(s.throttle, 1);
  assert.equal(s.notFound, 1);
  assert.equal(s.ok, 1);
  http.close();
}));

test('HTTP：名额紧张时，用户请求 > 定时任务 > 后台补库', () => withFetch(async url => {
  await new Promise(r => setTimeout(r, 5));
  return new Response(new URL(url).pathname, { status: 200 });
}, async () => {
  const http = new HttpClient(config); // 并发 1
  const order = [];
  const go = (path, priority) => http.get(path, { priority }).then(r => order.push(r.text));
  await Promise.all([go('/first', 0), go('/bg', 0), go('/job', 1), go('/user', 2)]);
  assert.deepEqual(order, ['/first', '/user', '/job', '/bg']);
  http.close();
}));
