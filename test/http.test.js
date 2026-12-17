'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HttpClient, RateController, HttpError, isRetriable, isChallengePage } = require('../src/http');
const { Store } = require('../src/db');
const { Crawler, DetailWorker } = require('../src/crawler');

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

test('自适应限速：验证页会打断连续成功，降速后仍展示真实错误比例', () => {
  const rc = new RateController({ start: 10, ceiling: 20 });
  for (let i = 0; i < 99; i++) rc.record(i % 2 ? 'challenge' : 'ok', 100, 'detail');
  assert.equal(rc.rps, 10);
  rc.record('challenge', 100, 'detail');
  assert.equal(rc.rps, 7);
  assert.equal(rc.status().errorRates.detail, 50);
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

test('HTTP：200 的反爬验证页抛出可重试错误，不触发限流减半', () => withFetch(async () =>
  new Response('<html><script>window.byted_acrawler.init({})</script></html>', { status: 200 }), async () => {
  const http = new HttpClient({ ...config, adaptiveRate: true });
  const before = http.rate.current;
  await assert.rejects(http.get('/detail?series_id=1', { retries: 1 }), e => e.kind === 'challenge' && e.retriable);
  assert.equal(http.status().challenge, 1);
  assert.equal(http.rate.current, before);
  assert.equal(isChallengePage('<title>验证码中间页</title><script>window.TTGCaptcha.init(options)</script>'), true);
  assert.equal(isChallengePage('<script>window._ROUTER_DATA = {}; byted_acrawler</script>'), true);
  assert.equal(isChallengePage('TTGCaptcha; _ROUTER_DATA = {"loaderData":{"detail_page":{"seriesDetail":{}}}}'), true);
  assert.equal(isChallengePage('byted_acrawler; _ROUTER_DATA = {"loaderData":{"detail_page":{"seriesDetail":{"series_id":"123456"}}}}'), false);
  http.close();
}));

test('HTTP：验证页触发签名刷新并重试成功', () => {
  const calls = [];
  let refreshes = 0;
  return withFetch(async (url, options) => {
    calls.push({ url: String(url), cookie: options?.headers?.Cookie || '' });
    if (calls.length === 1) {
      return new Response('<html><script>window.byted_acrawler.init({})</script></html>', {
        status: 200,
        headers: { 'Set-Cookie': '__ac_nonce=bad; Path=/' }
      });
    }
    return new Response('<html>正常详情</html>', { status: 200 });
  }, async () => {
    const signature = {
      configured: true,
      generation: 0,
      cookies: new Map(),
      stats: { attempts: 0, successes: 0, failures: 0, sessionResets: 0 },
      snapshot() {
        return { generation: this.generation, cookies: new Map(this.cookies) };
      },
      cookieHeader() {
        return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
      },
      async refresh() {
        refreshes++;
        this.generation++;
        this.stats = { ...this.stats, attempts: this.stats.attempts + 1, successes: this.stats.successes + 1 };
        this.cookies = new Map([
          ['ttwid', 'solved-ttwid'],
          ['__ac_nonce', 'solved-nonce'],
          ['__ac_signature', 'solved-signature']
        ]);
        return true;
      },
      status() {
        return { configured: true, refreshedAt: Date.now(), generation: this.generation, stats: this.stats };
      }
    };
    const http = new HttpClient(config, undefined, { signature });
    const result = await http.get('/detail?series_id=1');

    assert.equal(result.text, '<html>正常详情</html>');
    assert.equal(refreshes, 1);
    assert.equal(calls.length, 2);
    assert.match(calls[1].cookie, /__ac_signature=solved-signature/);
    assert.doesNotMatch(calls[1].cookie, /__ac_nonce=bad/);
    assert.equal(http.status().signatureRefreshes, 1);
    http.close();
  });
});

test('HTTP：签名已被其他请求刷新时直接用新签名重试，不再重复求解', () => {
  const calls = [];
  let refreshes = 0;
  let signature;
  return withFetch(async (url, options) => {
    calls.push({ url: String(url), cookie: options?.headers?.Cookie || '' });
    if (calls.length === 1) {
      signature.generation = 2;
      signature.cookies = new Map([
        ['ttwid', 'new-ttwid'],
        ['__ac_nonce', 'new-nonce'],
        ['__ac_signature', 'new-signature']
      ]);
      return new Response('<html><script>window.byted_acrawler.init({})</script></html>', { status: 200 });
    }
    return new Response('<html>正常详情</html>', { status: 200 });
  }, async () => {
    signature = {
      configured: true,
      generation: 1,
      cookies: new Map([
        ['ttwid', 'old-ttwid'],
        ['__ac_nonce', 'old-nonce'],
        ['__ac_signature', 'old-signature']
      ]),
      snapshot() {
        return { generation: this.generation, cookies: new Map(this.cookies) };
      },
      async refresh() {
        refreshes++;
        return true;
      },
      status() {
        return { configured: true, refreshedAt: Date.now(), generation: this.generation };
      }
    };
    const http = new HttpClient(config, undefined, { signature });
    const result = await http.get('/detail?series_id=1');

    assert.equal(result.text, '<html>正常详情</html>');
    assert.equal(refreshes, 0);
    assert.equal(calls.length, 2);
    assert.match(calls[0].cookie, /__ac_signature=old-signature/);
    assert.match(calls[1].cookie, /__ac_signature=new-signature/);
    assert.equal(http.status().challenge, 0);
    http.close();
  });
});

test('HTTP：代理池连续验证页触发全站暂停', () => {
  const http = new HttpClient({ ...config, poolChallengePauseThreshold: 3, poolChallengeWindowMs: 60000 });
  for (let i = 0; i < 3; i++) {
    http.recordProxy('challenge', 100, '验证页', true, 'detail', {
      mode: 'pool',
      id: `proxy-${i}`,
      poolSize: 10
    });
  }
  assert.ok(http.status().pausedUntil > Date.now());
  assert.equal(http.status().challengePauses, 1);
  assert.equal(http.rate.rps, 1);
  http.close();
});

test('仅详情验证频繁时暂停详情、退还等待请求，榜单正常，重启后保留暂停', () => withFetch(
  async url => new Response(url.pathname === '/detail' ? 'TTGCaptcha' : '正常'), async () => {
    let saved;
    const http = new HttpClient(config, undefined, { saveDetailPause: value => { saved = value; } });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => http.get('/detail')));
    assert.deepEqual(results.map(r => r.reason.kind), [...Array(5).fill('challenge'), ...Array(3).fill('paused')]);
    assert.equal(http.status().requests, 5);
    assert.equal(http.status().errors, 5);
    assert.equal(http.status().queued, 0);
    assert.equal(http.status().pausedUntil, 0);
    assert.equal(http.status().detailPausedUntil, saved.until);
    assert.equal(saved.delay, 300000);
    assert.equal(http.rate.rps, 1);
    assert.equal((await http.get('/rank')).text, '正常');
    http.close();
    const resumed = new HttpClient(config, undefined, { detailPause: saved });
    await assert.rejects(resumed.get('/detail'), e => e.kind === 'paused');
    assert.equal(resumed.status().requests, 0);
    resumed.close();
  }
));

test('恢复期详情串行，重复验证延长暂停，正常连续响应才解除限制', () => withFetch(
  async () => new Response('TTGCaptcha'), async () => {
    let saved;
    const http = new HttpClient({ ...config, minRequestsPerSecond: 1000, maxConcurrency: 10 }, undefined,
      { detailPause: { until: Date.now() - 1, delay: 300000 }, saveDetailPause: value => { saved = value; } });
    assert.equal(http.status().detailRecovering, true);
    const results = await Promise.allSettled([http.get('/detail'), http.get('/detail')]);
    assert.deepEqual(results.map(r => r.reason.kind), ['challenge', 'paused']);
    assert.equal(saved.delay, 600000);
    http.record('challenge', 1, '已在途', true, 'detail');
    assert.equal(saved.delay, 600000);
    assert.equal(http.status().challenge, 2);
    http.close();
    const recovered = new HttpClient(config, undefined,
      { detailPause: { ...saved, until: Date.now() - 1 }, saveDetailPause: value => { saved = value; } });
    for (let i = 0; i < 4; i++) recovered.record('ok', 100, null, true, 'detail');
    assert.equal(recovered.status().detailRecovering, true);
    recovered.record('ok', 100, null, true, 'detail');
    assert.equal(saved, null);
    assert.equal(recovered.status().detailRecovering, false);
    recovered.close();
  }
));

test('全站异常触发暂停，暂停期间的在途失败不会导致恢复首条再暂停', () => {
  const http = new HttpClient(config);
  for (let i = 0; i < 80; i++) http.record('server', 100, '503', true, 'detail');
  assert.ok(http.status().pausedUntil > Date.now());
  assert.equal(http.status().errors, 80);
  assert.equal(http.rate.rps, 1);
  http.pausedUntil = Date.now() - 1;
  for (const r of http.recent) if (r.siteSample) r.t -= 300001;
  http.record('server', 100, '503', true, 'detail');
  assert.equal(http.status().pausedUntil, 0);
  http.close();
});

test('恢复过程收到 401 保留任务，未派发的剧不丢失', () => withFetch(
  async () => new Response('拒绝访问', { status: 401 }), async () => {
    const store = new Store(':memory:');
    const http = new HttpClient(config, undefined, { detailPause: { until: Date.now() - 1, delay: 300000 } });
    const crawler = new Crawler({ store, http, config: { backfillEnabled: true } });
    for (let i = 0; i < 5; i++) store.enqueue(String(123456 + i), 15, 'cover');
    const worker = new DetailWorker(crawler, { workers: 5 });
    worker.start();
    await new Promise(resolve => setImmediate(resolve));
    worker.stop();
    assert.equal(http.status().ok, 0);
    assert.equal(http.status().denied, 1);
    assert.ok(http.status().detailPausedUntil > Date.now());
    assert.equal(store.prep('SELECT COUNT(*) AS n FROM detail_queue WHERE attempts = 0').get().n, 5);
    http.close();
    store.close();
  }
));

test('恢复期无效详情不会计作成功，也不会把已有剧集改成下架', () => withFetch(
  async () => new Response('window._ROUTER_DATA = {}'), async () => {
    const store = new Store(':memory:');
    const http = new HttpClient({ ...config, minRequestsPerSecond: 1000 }, undefined,
      { detailPause: { until: Date.now() - 1, delay: 300000 } });
    const crawler = new Crawler({ store, http, config });
    const id = '123456';
    store.upsertFromList({ id, name: '测试剧' });
    for (let i = 0; i < 5; i++) await assert.rejects(crawler.fetchDetail(id), e => e.kind === 'invalid');
    assert.equal(http.status().ok, 0);
    assert.equal(http.status().invalid, 5);
    assert.equal(http.status().detailRecovering, true);
    assert.equal(store.getSeries(id).offline, 0);
    http.close();
    store.close();
  }
));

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
