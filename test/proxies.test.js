'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { openStore } = require('../src/db');
const { HttpClient } = require('../src/http');
const { ProxySettings, ProxyInputError } = require('../src/proxies');

function settings(t, options) {
  const store = openStore(':memory:');
  const proxies = new ProxySettings(store, options);
  t.after(async () => {
    await proxies.close();
    store.close();
  });
  return { store, proxies };
}

function pooledHttp(t, site, proxies, overrides = {}) {
  const http = new HttpClient({
    site,
    userAgent: 'test',
    maxRequestsPerSecond: 100,
    startRequestsPerSecond: 100,
    maxConcurrency: 8,
    requestTimeoutMs: 500,
    ...overrides
  }, undefined, {
    request: (url, options) => proxies.request(url, options),
    beginProxyRequest: () => proxies.beginRequest(),
    reportProxyResult: (source, result) => proxies.reportResult(source, result)
  });
  t.after(() => http.close());
  return http;
}

async function listen(t, handler, tunnelTarget) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  if (tunnelTarget) {
    server.on('connect', (req, socket) => {
      if (req.url !== new URL(tunnelTarget).host) return socket.destroy();
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      server.emit('connection', socket);
    });
  }
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('批量添加跳过空行，按规范化地址去重，保留顺序和选择', async t => {
  const { proxies, store } = settings(t);
  const { added, proxies: rows } = proxies.add(' Proxy.Example:80 \r\n\nHTTP://proxy.example:80/\r\nhttps://[::1]:443');
  assert.equal(added, 2);
  assert.deepEqual(rows.map(p => p.url), ['http://proxy.example:80', 'https://[::1]:443']);
  assert.equal(proxies.add('proxy.EXAMPLE:80').added, 0);
  assert.deepEqual(proxies.state(), {
    mode: 'direct',
    active: null,
    proxies: rows,
    poolOrder: ['direct', rows[0].id, rows[1].id]
  });
  proxies.select(rows[1].id);
  assert.throws(() => proxies.remove(rows[1].id), ProxyInputError);
  assert.throws(() => proxies.select('missing'), ProxyInputError);
  proxies.remove(rows[0].id);
  const restored = new ProxySettings(store);
  t.after(() => restored.close());
  assert.deepEqual(restored.state(), {
    mode: 'fixed',
    active: rows[1].id,
    proxies: [rows[1]],
    poolOrder: ['direct', rows[1].id]
  });
});

test('旧配置自动迁移为直连或固定代理并写回模式', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setMeta('http:proxies', { active: null, proxies: [] });
  const direct = new ProxySettings(store);
  t.after(() => direct.close());
  assert.deepEqual(direct.state(), { mode: 'direct', active: null, proxies: [], poolOrder: ['direct'] });
  assert.equal(store.getMeta('http:proxies').mode, 'direct');

  const row = { id: 'proxy-1', url: 'http://proxy.example:80' };
  store.setMeta('http:proxies', { active: row.id, proxies: [row] });
  const fixed = new ProxySettings(store);
  t.after(() => fixed.close());
  assert.deepEqual(fixed.state(), {
    mode: 'fixed',
    active: row.id,
    proxies: [row],
    poolOrder: ['direct', row.id]
  });
  assert.equal(store.getMeta('http:proxies').mode, 'fixed');
});

test('公网状态只返回模式和队列，不包含管理对象或连接实例', t => {
  const { proxies } = settings(t);
  const rows = proxies.add('127.0.0.1:18081\n127.0.0.1:18082').proxies;
  proxies.usePool();
  proxies.reportResult(proxies.beginRequest(), { kind: 'challenge' });
  assert.deepEqual(proxies.publicStatus(), {
    mode: 'pool',
    active: rows[0].id,
    currentPosition: 1,
    total: 3,
    proxies: [
      { id: rows[0].id, url: rows[0].url, position: 1 },
      { id: rows[1].id, url: rows[1].url, position: 2 },
      { id: 'direct', url: '直连', position: 3 }
    ],
    check: null
  });
});

test('定时测速把直连和全部代理一起检测，成功节点按时延升序、失败节点放在末尾', async t => {
  const site = await listen(t, (req, res) => setTimeout(() => res.end('direct'), 120));
  const fast = await listen(t, (req, res) => setTimeout(() => res.end('fast'), 1), site);
  const medium = await listen(t, (req, res) => setTimeout(() => res.end('medium'), 180), site);
  const failed = await listen(t, (req, res) => res.writeHead(503).end('failed'), site);
  const { proxies, store } = settings(t, { checkTarget: site + '/health' });
  const rows = proxies.add(`${fast}\n${medium}\n${failed}`).proxies;
  proxies.usePool();

  const progress = [];
  const check = await proxies.runPoolCheck({ concurrency: 4, onProgress: text => progress.push(text) });
  assert.equal(check.running, false);
  assert.equal(check.total, 4);
  assert.equal(check.success, 3);
  assert.equal(check.failed, 1);
  assert.deepEqual(proxies.state().poolOrder, [rows[0].id, 'direct', rows[1].id, rows[2].id]);
  assert.equal(proxies.state().active, rows[0].id);
  assert.ok(progress.at(-1).includes('4/4'));

  const restored = new ProxySettings(store);
  t.after(() => restored.close());
  assert.deepEqual(restored.state(), proxies.state());
  assert.equal(restored.publicStatus().total, 4);
  assert.equal(restored.publicStatus().check.failed, 1);
});

test('测速失败节点本轮隔离，健康节点用尽后自动重新测速', async t => {
  let checkHits = 0;
  let badHits = 0;
  const site = await listen(t, (req, res) => {
    checkHits++;
    setTimeout(() => res.end('direct'), 80);
  });
  const fast = await listen(t, (req, res) => res.end('fast'), site);
  const medium = await listen(t, (req, res) => setTimeout(() => res.end('medium'), 140), site);
  const bad = await listen(t, (req, res) => {
    badHits++;
    res.writeHead(503).end('bad');
  }, site);
  const { proxies, store } = settings(t, { checkTarget: site + '/health', autoRecheck: true });
  const rows = proxies.add(`${fast}\n${medium}\n${bad}`).proxies;
  proxies.usePool();
  await proxies.runPoolCheck({ concurrency: 4 });
  assert.deepEqual(proxies.state().poolOrder, [rows[0].id, 'direct', rows[1].id, rows[2].id]);
  assert.equal(proxies.state().active, rows[0].id);
  assert.equal(badHits, 1);

  proxies.reportResult(proxies.beginRequest(), { kind: 'network' });
  assert.equal(proxies.state().active, 'direct');
  const staleSource = proxies.beginRequest();
  assert.equal(proxies.reportResult(staleSource, { kind: 'network' }), true);
  assert.equal(proxies.reportResult(staleSource, { kind: 'network' }), false);
  assert.equal(proxies.state().active, rows[1].id);
  assert.equal(badHits, 1);

  proxies.reportResult(proxies.beginRequest(), { kind: 'network' });
  assert.equal(proxies.state().active, rows[1].id);
  assert.ok(proxies.poolCheckPromise, '健康节点用尽后应自动触发复测');
  await proxies.poolCheckPromise;
  assert.ok(checkHits > 1);
  assert.equal(badHits, 2);
  assert.deepEqual(proxies.state().poolOrder, [rows[0].id, 'direct', rows[1].id, rows[2].id]);
  assert.equal(proxies.state().active, rows[0].id);

  const restored = new ProxySettings(store, { checkTarget: site + '/health', autoRecheck: true });
  t.after(() => restored.close());
  assert.equal(restored.state().active, rows[0].id);
  restored.reportResult(restored.beginRequest(), { kind: 'network' });
  assert.equal(restored.state().active, 'direct');
  restored.reportResult(restored.beginRequest(), { kind: 'network' });
  assert.equal(restored.state().active, rows[1].id);
  restored.reportResult(restored.beginRequest(), { kind: 'network' });
  assert.ok(restored.poolCheckPromise, '重启后仍应识别上次测速失败的节点');
  await restored.poolCheckPromise;
  assert.equal(restored.state().active, rows[0].id);

  store.setMeta('http:proxies', {
    ...store.getMeta('http:proxies'),
    active: rows[2].id,
    poolOrder: [rows[2].id, rows[0].id, 'direct', rows[1].id]
  });
  const normalized = new ProxySettings(store, { autoRecheck: false });
  t.after(() => normalized.close());
  assert.equal(normalized.state().active, rows[0].id);
});

test('非法输入整批拒绝，不回显订阅参数或账号', async t => {
  const { proxies } = settings(t);
  for (const line of ['bad:65536', 'bad:0', 'https://proxy', 'https://host:443/sub?token=private',
    'http://private@host:1234', 'socks5://host:7891', '127.0.0.1:7890#private', 'https://host:443?']) {
    assert.throws(() => proxies.add('localhost:7890\n\n' + line), error =>
      error instanceof ProxyInputError && /第 3 行/.test(error.message) && !error.message.includes('private'));
  }
  assert.deepEqual(proxies.state().proxies, []);
  assert.throws(() => proxies.add(' '), ProxyInputError);
  await assert.rejects(proxies.execute({ action: 'check' }), ProxyInputError);
});

test('读到损坏的设置时停止加载，不静默直连', t => {
  const { store } = settings(t);
  store.setMeta('http:proxies', { active: 'missing', proxies: [] });
  assert.throws(() => new ProxySettings(store), ProxyInputError);
  store.prep('UPDATE meta SET value = @value WHERE name = @name').run({ value: '{', name: 'http:proxies' });
  assert.throws(() => new ProxySettings(store), /JSON/);
});

test('真实请求在直连与固定代理间切换，故障不自动直连，检测不改变选择', async t => {
  const originCalls = [];
  const proxyCalls = [];
  const site = await listen(t, (req, res) => {
    originCalls.push(req.url);
    res.end('direct');
  });
  const endpoint = await listen(t, (req, res) => {
    proxyCalls.push([req.method, req.url]);
    if (req.url.endsWith('/fail')) return req.socket.destroy();
    res.end('proxied');
  }, site);
  const { proxies } = settings(t, { checkTarget: site + '/health' });
  const http = new HttpClient({ site, userAgent: 'test', maxRequestsPerSecond: 100, startRequestsPerSecond: 100 },
    undefined, {
      request: (url, options) => proxies.request(url, options),
      beginProxyRequest: () => proxies.beginRequest(),
      reportProxyResult: (source, result) => proxies.reportResult(source, result)
    });
  t.after(() => http.close());
  const { id } = proxies.add(endpoint).proxies[0];
  assert.equal((await http.get('/start')).text, 'direct');
  const check = await proxies.execute({ action: 'check', id });
  assert.ok(check.ok && check.latencyMs >= 0, JSON.stringify(check));
  assert.equal(proxies.state().active, null);
  proxies.select(id);
  assert.equal((await http.get('/rank')).text, 'proxied');
  assert.equal((await proxies.execute({ action: 'check', id: null })).ok, true);
  await assert.rejects(http.get('/fail'), { kind: 'network' });
  assert.equal(proxies.state().active, id);
  proxies.select(null);
  assert.equal((await http.get('/end')).text, 'direct');
  assert.deepEqual(originCalls, ['/start', '/health', '/end']);
  assert.deepEqual(proxyCalls, [['GET', '/health'], ['GET', '/rank'], ['GET', '/fail']]);
  assert.equal(http.stats.requests, 4);
});

test('检测返回非成功状态，不自动跟随跳转', async t => {
  const checkTarget = await listen(t, (req, res) => {
    res.writeHead(302, { Location: '/elsewhere' });
    res.end();
  });
  const { proxies } = settings(t, { checkTarget });
  const result = await proxies.execute({ action: 'check', id: null });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'HTTP 302');
});

test('代理池按队列使用当前节点，404 不轮转，4xx/5xx/验证页会移到队尾并持久化', async t => {
  const site = await listen(t, (req, res) => res.end('origin'));
  const firstCalls = [];
  const secondCalls = [];
  const first = await listen(t, (req, res) => {
    const path = new URL(req.url, 'http://proxy.test').pathname;
    firstCalls.push(path);
    if (path === '/notfound') res.writeHead(404);
    else if (path === '/throttle') res.writeHead(429);
    else if (path === '/challenge') return res.end('TTGCaptcha');
    res.end('first');
  }, site);
  const second = await listen(t, (req, res) => {
    const path = new URL(req.url, 'http://proxy.test').pathname;
    secondCalls.push(path);
    if (path === '/server') res.writeHead(503);
    res.end('second');
  }, site);
  const { proxies, store } = settings(t);
  const rows = proxies.add(`${first}\n${second}`).proxies;
  proxies.usePool();
  proxies.reportResult(proxies.beginRequest(), { kind: 'challenge' });
  const http = pooledHttp(t, site, proxies);

  assert.equal((await http.get('/ok')).text, 'first');
  assert.equal((await http.get('/notfound')).status, 404);
  assert.equal(proxies.state().active, rows[0].id);

  await assert.rejects(http.get('/throttle'), { kind: 'throttle' });
  assert.deepEqual(proxies.state().poolOrder, [rows[1].id, 'direct', rows[0].id]);
  await assert.rejects(http.get('/server'), { kind: 'server' });
  assert.deepEqual(proxies.state().poolOrder, ['direct', rows[0].id, rows[1].id]);
  proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' });
  assert.deepEqual(proxies.state().poolOrder, [rows[0].id, rows[1].id, 'direct']);
  await assert.rejects(http.get('/challenge'), { kind: 'challenge' });
  assert.deepEqual(proxies.state().poolOrder, [rows[1].id, 'direct', rows[0].id]);

  assert.deepEqual(firstCalls, ['/ok', '/notfound', '/throttle', '/challenge']);
  assert.deepEqual(secondCalls, ['/server']);
  assert.equal(http.status().notFound, 1);
  assert.equal(http.status().throttle, 1);
  assert.equal(http.status().server, 1);
  assert.equal(http.status().challenge, 1);

  const restored = new ProxySettings(store);
  t.after(() => restored.close());
  assert.deepEqual(restored.state(), proxies.state());
  assert.equal(restored.state().mode, 'pool');
});

test('代理池网络错误和解析异常会轮转，同一并发批次的旧队首失败只移动一次', async t => {
  const site = await listen(t, (req, res) => res.end('origin'));
  let firstCalls = 0;
  const first = await listen(t, (req, res) => {
    firstCalls++;
    if (req.url.includes('/network')) return req.socket.destroy();
    if (req.url.includes('/slow-network')) {
      return setTimeout(() => res.end('first'), 20);
    }
    const fail = () => res.writeHead(503).end('first');
    if (req.url.includes('/concurrent')) setTimeout(fail, 50);
    else fail();
  }, site);
  const second = await listen(t, (req, res) => res.end('second'), site);
  const { proxies } = settings(t);
  const rows = proxies.add(`${first}\n${second}`).proxies;
  proxies.usePool();
  proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' });
  const http = pooledHttp(t, site, proxies);

  await assert.rejects(http.get('/network'), { kind: 'network' });
  assert.deepEqual(proxies.state().poolOrder, [rows[1].id, 'direct', rows[0].id]);

  await assert.rejects(http.get('/parse-ok', {
    parse() { throw new Error('页面结构异常'); }
  }), error => error.kind === 'invalid' && /页面结构异常/.test(error.message));
  assert.deepEqual(proxies.state().poolOrder, ['direct', rows[0].id, rows[1].id]);
  proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' });

  const settled = await Promise.allSettled([
    http.get('/concurrent'),
    http.get('/concurrent'),
    http.get('/concurrent')
  ]);
  assert.deepEqual(settled.map(item => item.reason.kind), ['server', 'server', 'server']);
  assert.deepEqual(proxies.state().poolOrder, [rows[1].id, 'direct', rows[0].id]);
  assert.equal(firstCalls, 4);
  assert.equal(proxies.state().active, rows[1].id);
});

test('代理池验证页只轮转节点，不触发详情暂停或全局限速', async t => {
  const site = await listen(t, (req, res) => res.end('origin'));
  const first = await listen(t, (req, res) => res.end('byted_acrawler'), site);
  const second = await listen(t, (req, res) => res.end('second'), site);
  const { proxies } = settings(t);
  const rows = proxies.add(`${first}\n${second}`).proxies;
  proxies.usePool();
  proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' });
  const http = pooledHttp(t, site, proxies, {
    minRequestsPerSecond: 100,
    maxRequestsPerSecond: 100
  });
  const before = http.rate.current;
  await assert.rejects(http.get('/detail?series_id=1'), { kind: 'challenge' });
  assert.equal(http.rate.current, before);
  assert.equal(http.status().pausedUntil, 0);
  assert.equal(http.status().detailPausedUntil, 0);
  assert.equal(http.status().challenge, 1);
  assert.equal(proxies.state().poolOrder[0], rows[1].id);
});

test('直连和代理的超时结果都会移到队列末尾', t => {
  const { proxies } = settings(t);
  const rows = proxies.add('127.0.0.1:18081\n127.0.0.1:18082').proxies;
  proxies.usePool();
  assert.equal(proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' }), true);
  assert.deepEqual(proxies.state().poolOrder, [rows[0].id, rows[1].id, 'direct']);
  assert.equal(proxies.state().active, rows[0].id);
  assert.equal(proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' }), true);
  assert.deepEqual(proxies.state().poolOrder, [rows[1].id, 'direct', rows[0].id]);
});

test('代理测速识别 200 反爬验证页为失败', async t => {
  const checkTarget = await listen(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><script>window.byted_acrawler.init()</script></html>');
  });
  const { proxies } = settings(t, { checkTarget });
  const result = await proxies.execute({ action: 'check', id: null });
  assert.equal(result.ok, false);
  assert.equal(result.error, '反爬验证页');
});

test('代理节点间 Cookie 隔离，触发验证页后保留 ttwid 并清理挑战 Cookie', async t => {
  const received = [];
  const site = await listen(t, (req, res) => res.end('origin'));
  const first = await listen(t, (req, res) => {
    received.push(['first', req.headers.cookie || '']);
    if (req.url.includes('/set')) {
      res.writeHead(200, { 'Set-Cookie': 'ttwid=node1' });
      return res.end('ok');
    }
    if (req.url.includes('/challenge')) return res.end('byted_acrawler');
    res.end('ok');
  }, site);
  const second = await listen(t, (req, res) => {
    received.push(['second', req.headers.cookie || '']);
    res.end('ok');
  }, site);
  const { proxies } = settings(t);
  const rows = proxies.add(`${first}\n${second}`).proxies;
  proxies.usePool();
  proxies.reportResult(proxies.beginRequest(), { kind: 'timeout' });
  const http = pooledHttp(t, site, proxies);

  await http.get('/set');
  await http.get('/check');
  await assert.rejects(http.get('/challenge'), { kind: 'challenge' });
  await http.get('/after-rotate');
  proxies.select(rows[0].id);
  await http.get('/recheck');

  assert.deepEqual(received, [
    ['first', ''],
    ['first', 'ttwid=node1'],
    ['first', 'ttwid=node1'],
    ['second', ''],
    ['first', 'ttwid=node1']
  ]);
});

test('代理池整池连续轮转失败时恢复全站限速保护', async t => {
  const site = await listen(t, (req, res) => res.writeHead(429).end('limit'));
  const first = await listen(t, (req, res) => res.writeHead(429).end('limit'), site);
  const { proxies } = settings(t);
  proxies.add(first);
  proxies.usePool();
  const http = pooledHttp(t, site, proxies, {
    minRequestsPerSecond: 1,
    maxRequestsPerSecond: 20,
    startRequestsPerSecond: 20
  });
  await assert.rejects(http.get('/detail?series_id=1'), { kind: 'throttle' });
  assert.equal(http.rate.current, 20);
  await assert.rejects(http.get('/detail?series_id=2'), { kind: 'throttle' });
  assert.equal(http.rate.current, 10);
});
