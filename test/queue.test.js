'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store, retryDelay, MAX_ATTEMPTS } = require('../src/db');
const { Crawler, DetailWorker } = require('../src/crawler');
const { HttpError } = require('../src/http');

// 剧集编号高 32 位是创建时间：越大越新
const id = (sec, low = 1) => String((BigInt(sec) << 32n) + BigInt(low));
const NEW = id(1796000000);
const MID = id(1790000000);
const OLD = id(1780000000);

test('退避时间：30 秒起翻倍，±20% 抖动，最长 6 小时', () => {
  const mid = () => 0.5; // 抖动取中间值
  assert.equal(retryDelay(1, mid), 30e3);
  assert.equal(retryDelay(2, mid), 60e3);
  assert.equal(retryDelay(5, mid), 480e3);
  assert.equal(retryDelay(20, mid), 6 * 3600e3);
  for (let i = 0; i < 50; i++) {
    const d = retryDelay(1);
    assert.ok(d >= 24e3 && d <= 36e3);
  }
});

test('队列顺序：优先级高的先抓；同优先级新剧在前', () => {
  const store = new Store(':memory:');
  store.enqueue(OLD, 10, 'sitemap');
  store.enqueue(NEW, 10, 'sitemap');
  store.enqueue(MID, 90, 'rank');
  assert.deepEqual(store.leaseQueue(10).map(r => r.id), [MID, NEW, OLD]);
});

test('500/503 失败：挪到同优先级队尾，退避期间不被领取，到期后排在同级最后', () => {
  const store = new Store(':memory:');
  const now = Date.now();
  const a = id(1796000000, 1);
  const b = id(1795000000, 2);
  const c = id(1794000000, 3);
  const low = id(1797000000, 4);
  for (const x of [a, b, c]) store.enqueue(x, 60, 'category', now);
  store.enqueue(low, 10, 'sitemap', now);
  assert.deepEqual(store.leaseQueue(1, now).map(r => r.id), [a]);

  store.queueRetry(a, 1, now, 'HTTP 503');
  const row = store.prep('SELECT * FROM detail_queue WHERE id = @id').get({ id: a });
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, 'HTTP 503');
  assert.ok(row.next_try >= now + 24e3 && row.next_try <= now + 36e3);
  assert.ok(row.seq > 0); // 队尾

  // 退避期间：先抓同级其它剧，再抓低优先级的剧
  assert.deepEqual(store.leaseQueue(10, now + 1000).map(r => r.id), [b, c, low]);
  // 退避到期：a 排在同优先级最后，但仍在低优先级之前
  const later = now + 60e3;
  store.prep('UPDATE detail_queue SET next_try = 0 WHERE id IN (@b, @c, @low)').run({ b, c, low });
  assert.deepEqual(store.leaseQueue(10, later).map(r => r.id), [b, c, a, low]);
});

test(`连续失败 ${MAX_ATTEMPTS} 次后移出队列；用户打开会立即重新排队`, () => {
  const store = new Store(':memory:');
  store.enqueue(NEW, 60, 'category');
  store.queueRetry(NEW, MAX_ATTEMPTS + 1);
  assert.equal(store.prep('SELECT COUNT(*) AS n FROM detail_queue').get().n, 0);

  store.enqueue(MID, 60, 'category');
  store.queueRetry(MID, 3);
  store.enqueue(MID, 100, 'user');
  const row = store.prep('SELECT * FROM detail_queue WHERE id = @id').get({ id: MID });
  assert.equal(row.priority, 100);
  assert.equal(row.next_try, 0);
  assert.ok(row.seq < 0); // 升级后回到正常顺序
});

test('详情页工作线程：503 挪到队尾退避，404 记为下架，成功出队', async () => {
  const store = new Store(':memory:');
  const outcomes = { [NEW]: 'fail', [MID]: 'ok', [OLD]: 'gone' };
  for (const x of Object.keys(outcomes)) store.enqueue(x, 60, 'category');
  const crawler = {
    store,
    config: { backfillEnabled: true },
    detailStats: { ok: 0, offline: 0, failed: 0, requeued: 0 },
    async fetchDetail(x) {
      if (outcomes[x] === 'fail') throw new HttpError('官网返回 HTTP 503', 503, 'server');
      return { status: outcomes[x] === 'gone' ? 'offline' : 'ok' };
    }
  };
  const worker = new DetailWorker(crawler, { workers: 2 });
  worker.start();
  await new Promise(r => setTimeout(r, 200));
  worker.stop();
  const left = store.prep('SELECT id, attempts, seq, last_error FROM detail_queue').all();
  assert.equal(left.length, 1);
  assert.equal(left[0].id, NEW);
  assert.equal(left[0].attempts, 1);
  assert.ok(left[0].seq > 0);
  assert.match(left[0].last_error, /503/);
  assert.equal(crawler.detailStats.requeued, 1);
});

test('空队列的 96 个线程共用一次检查，3 秒到期能取到新任务', () => {
  const now = Date.now();
  let scans = 0;
  const store = { leaseQueue() { return ++scans === 1 ? [] : [{ id: NEW }]; } };
  const worker = new DetailWorker({ store, config: { backfillEnabled: true } }, { workers: 96 });
  for (let i = 0; i < worker.workers; i++) assert.equal(worker.next(now + i), null);
  assert.equal(worker.next(now + 2999), null);
  assert.equal(scans, 1);
  assert.equal(worker.next(now + 3000).id, NEW);
  assert.equal(scans, 2);
});

test('详情恢复期 96 个工作线程只领取一条，解除恢复后允许并行', async () => {
  const store = new Store(':memory:');
  const http = { detailPause: { until: Date.now() - 1 } };
  const crawler = new Crawler({ store, http, config: { backfillEnabled: true } });
  for (const key of [NEW, MID, OLD]) store.enqueue(key, 60, 'category');
  const worker = new DetailWorker(crawler, { workers: 96 });
  let finish;
  crawler.fetchDetail = () => new Promise(resolve => { finish = resolve; });
  worker.start();
  try {
    assert.equal(worker.inflight, 1);
    assert.equal(store.prep('SELECT COUNT(*) AS n FROM detail_queue WHERE next_try > 0').get().n, 1);
    http.detailPause = null;
    assert.equal(worker.next().id, MID);
  } finally {
    worker.stop();
    finish();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(worker.inflight, 0);
});

test('详情暂停不预租，验证页和未发出的请求不消耗单剧重试预算', async () => {
  const store = new Store(':memory:');
  const until = Date.now() + 300e3;
  const http = { detailPausedUntil: until };
  const crawler = new Crawler({ store, http, config: { backfillEnabled: true } });
  const worker = new DetailWorker(crawler, { workers: 2 });
  for (const key of [NEW, MID, OLD]) store.enqueue(key, 60, 'category');
  store.prep('UPDATE detail_queue SET attempts = @n').run({ n: MAX_ATTEMPTS });
  const read = key => store.prep('SELECT * FROM detail_queue WHERE id = @id').get({ id: key });
  assert.equal(worker.next(), null);
  assert.equal(read(NEW).next_try, 0);
  http.detailPausedUntil = 0;
  const sent = [];
  crawler.fetchDetail = async key => {
    sent.push(key);
    await Promise.resolve();
    http.detailPausedUntil = until;
    if (key === NEW) throw new HttpError('验证页', 200, 'challenge');
    throw new HttpError('已暂停', 503, 'paused');
  };
  worker.start();
  await new Promise(resolve => setImmediate(resolve));
  worker.stop();
  assert.deepEqual(sent, [NEW, MID]);
  assert.equal(crawler.detailStats.failed, 1);
  assert.equal(crawler.detailStats.requeued, 2);
  assert.equal(read(OLD).next_try, 0);
  for (const key of sent) {
    assert.equal(read(key).attempts, MAX_ATTEMPTS);
    assert.ok(read(key).next_try >= http.detailPausedUntil);
  }
  assert.equal(read(NEW).last_error, '验证页');
  assert.ok(read(NEW).seq > 0);
  assert.equal(read(MID).last_error, null);
  assert.ok(read(MID).seq < 0);
});

test('旧的补封面请求不能覆盖刚提优或重新领取的任务', () => {
  const store = new Store(':memory:');
  const now = Date.now();
  store.enqueue(NEW, 15, 'cover');
  const [job] = store.leaseQueue(1, now);
  store.enqueue(NEW, 95, 'user');
  const [urgent] = store.leaseQueue(1, now);
  store.queueDefer(job, now + 3600e3, '验证页');
  store.queueRetry(NEW, 1, now, '失败', job);
  store.queueDone(NEW, job);
  const [renewed] = store.leaseQueue(1, urgent.leaseUntil);
  assert.equal(renewed.priority, 95);
  assert.equal(renewed.attempts, 0);
  store.queueDone(NEW, urgent);
  assert.equal(store.prep('SELECT next_try FROM detail_queue').get().next_try, renewed.leaseUntil);
});

test('详情页暂停不阻塞榜单，单次验证页不在本轮重试，全局暂停停止派发', async () => {
  const calls = [];
  const http = {
    detailPausedUntil: Date.now() + 300e3,
    async get(path) {
      calls.push(path);
      if (path === '/verify') throw new HttpError('验证页', 200, 'challenge');
      if (path === '/stop') {
        this.pausedUntil = Date.now() + 300e3;
        throw new HttpError('已暂停', 503, 'paused');
      }
      return { status: 200 };
    }
  };
  const crawler = new Crawler({ http, config: { jobConcurrency: 1, jobRetryDelays: [1] } });
  const task = path => ({ path, handle: () => {} });
  const result = await crawler.runQueue([task('/verify'), task('/rank')]);
  assert.equal(result.done, 1);
  assert.deepEqual(result.failed, [{ path: '/verify', error: '验证页' }]);
  await assert.rejects(crawler.runQueue([task('/stop'), task('/skip')]), { kind: 'paused' });
  await assert.rejects(crawler.runQueue([task('/skip')]), { kind: 'paused' });
  assert.deepEqual(calls, ['/verify', '/rank', '/stop']);
});

test('定时任务：失败页面放到本轮最后，退避后重试；不可重试的错误直接跳过', async () => {
  const order = [];
  let failOnce = true;
  const http = {
    async get(path) {
      order.push(path);
      if (path === '/a' && failOnce) {
        failOnce = false;
        throw new HttpError('官网返回 HTTP 503', 503, 'server');
      }
      if (path === '/bad') throw new HttpError('无效', 400, 'client');
      return { status: 200, text: path };
    }
  };
  const crawler = new Crawler({ store: new Store(':memory:'), http, config: { jobConcurrency: 1, jobRetryDelays: [20, 40] } });
  const handled = [];
  const task = path => ({ path, handle: res => { handled.push(res.text); if (path === '/b') return [task('/b2')]; } });
  const result = await crawler.runQueue([task('/a'), task('/b'), task('/bad'), task('/c')], { label: '测试' });
  // /a 第一次失败 → 等其它页面（包括 /b 新增的 /b2）都抓完后再重试
  assert.deepEqual(order, ['/a', '/b', '/bad', '/c', '/b2', '/a']);
  assert.deepEqual(handled, ['/b', '/c', '/b2', '/a']);
  assert.equal(result.done, 4);
  assert.deepEqual(result.failed.map(f => f.path), ['/bad']);
});

test('定时任务：重试轮数用完仍失败的页面记入失败列表', async () => {
  const http = { async get() { throw new HttpError('官网返回 HTTP 500', 500, 'server'); } };
  const crawler = new Crawler({ store: new Store(':memory:'), http, config: { jobConcurrency: 2, jobRetryDelays: [5, 5] } });
  let calls = 0;
  const result = await crawler.runQueue([{ path: '/x', handle: () => { calls++; } }], { label: '测试' });
  assert.equal(calls, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /多次重试/);
});

test('榜单：抓齐的榜单立即入库，不等别的榜单的失败页重试', async () => {
  const { rankHtml } = require('./helpers');
  let failed = false;
  const http = {
    async get(path) {
      if (!path.startsWith('/rank/hot-drama') && !path.startsWith('/rank/hot-comic-drama')) return { status: 404, text: '' };
      if (path === '/rank/hot-comic-drama?page=3' && !failed) {
        failed = true;
        throw new HttpError('官网返回 HTTP 503', 503, 'server');
      }
      return { status: 200, text: rankHtml() };
    }
  };
  const store = new Store(':memory:');
  const crawler = new Crawler({ store, http, config: { jobConcurrency: 2, jobRetryDelays: [300] } });
  const day = kind => store.prep("SELECT count FROM rank_days WHERE board = 'hot' AND kind = @kind").get({ kind });
  const running = crawler.crawlRanks();
  await new Promise(r => setTimeout(r, 120));
  assert.ok(day('all'), '热播榜·全部 已入库');
  assert.equal(day('comic'), undefined, '热播榜·漫剧 还在等第 3 页重试');
  assert.ok(store.prep('SELECT COUNT(*) AS n FROM detail_queue').get().n > 0, '上榜剧已排进详情队列');
  const result = await running;
  assert.ok(day('comic'), '重试成功后入库');
  assert.equal(result.boards, 2);
});
