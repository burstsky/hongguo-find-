'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SignatureClient, waitForSignature } = require('../src/signature');

function solverResponse(cookies, solution = {}) {
  return new Response(JSON.stringify({
    status: 'ok',
    solution: { cookies, ...solution }
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

test('SignatureClient 提取完整反爬 Cookie，并合并并发刷新', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return solverResponse([
      { name: 'ttwid', value: 't' },
      { name: '__ac_nonce', value: 'n' },
      { name: '__ac_signature', value: 's' }
    ]);
  };
  const client = new SignatureClient({
    url: 'http://solver:8192/',
    targetUrl: 'https://hongguoduanju.com/detail?series_id=1',
    request
  });

  const results = await Promise.all([client.refresh(), client.refresh()]);
  assert.deepEqual(results, [true, true]);
  assert.equal(calls, 1);
  assert.equal(client.cookieHeader(), 'ttwid=t; __ac_nonce=n; __ac_signature=s');
  assert.deepEqual(client.status().cookieNames, ['ttwid', '__ac_nonce', '__ac_signature']);
  assert.equal(client.status().configured, true);
  assert.equal(client.status().generation, 1);
  assert.deepEqual(client.status().stats, { attempts: 1, successes: 1, failures: 0, sessionResets: 0 });
});

test('SignatureClient 缺少任一必要 Cookie 时重建会话重试，仍不完整则失败且不污染旧 Cookie', async () => {
  const calls = [];
  const request = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.cmd);
    if (body.cmd === 'sessions.destroy') return new Response('{"status":"ok"}', { status: 200 });
    return solverResponse([
      { name: 'ttwid', value: 't' },
      { name: '__ac_signature', value: 's' }
    ]);
  };
  const client = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request
  });

  assert.equal(await client.refresh(), false);
  assert.match(client.status().lastError, /完整/);
  assert.equal(client.cookieHeader(), '');
  assert.deepEqual(calls, ['request.get', 'sessions.destroy', 'request.get', 'sessions.destroy']);
  assert.equal(client.status().stats.attempts, 2);
  assert.equal(client.status().stats.failures, 1);
  assert.equal(client.status().stats.sessionResets, 2);
});

test('SignatureClient 未触发验证页时接受 ttwid 会话，不反复销毁会话', async () => {
  const calls = [];
  const request = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.cmd);
    if (body.cmd === 'sessions.destroy') return new Response('{"status":"ok"}', { status: 200 });
    return solverResponse([
      { name: 'ttwid', value: 't' },
      { name: 'gfkadpd', value: 'g' }
    ], {
      status: 200,
      response: '<html><title>正常详情页</title><body>detail</body></html>'
    });
  };
  const client = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request,
    successCooldownMs: 0
  });

  assert.equal(await client.refresh(), true);
  assert.equal(client.cookieHeader(), 'ttwid=t; gfkadpd=g');
  assert.deepEqual(client.status().stats, { attempts: 1, successes: 1, failures: 0, sessionResets: 0 });
  assert.equal(await client.refresh(), true);
  assert.equal(calls.filter(cmd => cmd === 'request.get').length, 2);
  assert.equal(calls.filter(cmd => cmd === 'sessions.destroy').length, 0);
  assert.equal(client.status().generation, 2);
});

test('SignatureClient 返回的仍是验证页时判定失败并重建会话', async () => {
  const calls = [];
  const request = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.cmd);
    if (body.cmd === 'sessions.destroy') return new Response('{"status":"ok"}', { status: 200 });
    return solverResponse([
      { name: 'ttwid', value: 't' }
    ], {
      status: 200,
      response: '<title>验证码中间页</title><script>window.TTGCaptcha.init(options)</script>'
    });
  };
  const client = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request
  });

  assert.equal(await client.refresh(), false);
  assert.match(client.status().lastError, /完整/);
  assert.deepEqual(calls, ['request.get', 'sessions.destroy', 'request.get', 'sessions.destroy']);
  assert.equal(client.status().stats.sessionResets, 2);
});

test('SignatureClient 求解器 HTTP 500 时销毁会话并重建重试', async () => {
  const calls = [];
  let gets = 0;
  const request = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.cmd);
    if (body.cmd === 'sessions.destroy') return new Response('{"status":"ok"}', { status: 200 });
    gets++;
    if (gets === 1) return new Response('Internal Server Error', { status: 500 });
    return solverResponse([
      { name: 'ttwid', value: 't' },
      { name: 'gfkadpd', value: 'g' }
    ], {
      status: 200,
      response: '<html><title>正常详情页</title><body>detail</body></html>'
    });
  };
  const client = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request,
    successCooldownMs: 0
  });

  assert.equal(await client.refresh(), true);
  assert.deepEqual(calls, ['request.get', 'sessions.destroy', 'request.get']);
  assert.deepEqual(client.status().stats, { attempts: 2, successes: 1, failures: 0, sessionResets: 1 });
});

test('SignatureClient 求解器返回未变化的签名时重建会话并重试', async () => {
  const oldCookies = [
    { name: 'ttwid', value: 't1' },
    { name: '__ac_nonce', value: 'n1' },
    { name: '__ac_signature', value: 's1' }
  ];
  const freshCookies = [
    { name: 'ttwid', value: 't2' },
    { name: '__ac_nonce', value: 'n2' },
    { name: '__ac_signature', value: 's2' }
  ];
  let solveCalls = 0;
  let destroys = 0;
  const request = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.cmd === 'sessions.destroy') {
      destroys++;
      return new Response('{"status":"ok"}', { status: 200 });
    }
    solveCalls++;
    return solverResponse(solveCalls === 3 ? freshCookies : oldCookies);
  };
  const client = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request,
    successCooldownMs: 0
  });

  assert.equal(await client.refresh(), true);
  assert.equal(await client.refresh(), true);
  assert.equal(destroys, 1);
  assert.equal(solveCalls, 3);
  assert.equal(client.cookieHeader(), 'ttwid=t2; __ac_nonce=n2; __ac_signature=s2');
  assert.equal(client.status().generation, 2);
  assert.equal(client.status().stats.sessionResets, 1);
});

test('SignatureClient 成功和失败后的冷却期避免重复拉起求解器', async () => {
  let calls = 0;
  const okRequest = async () => {
    calls++;
    return solverResponse([
      { name: 'ttwid', value: 't' },
      { name: '__ac_nonce', value: 'n' },
      { name: '__ac_signature', value: 's' }
    ]);
  };
  const client = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request: okRequest
  });
  assert.equal(await client.refresh(), true);
  assert.equal(await client.refresh(), false);
  assert.equal(calls, 1);

  let failedCalls = 0;
  const failedClient = new SignatureClient({
    url: 'http://solver',
    targetUrl: 'https://example.test/detail',
    request: async () => {
      failedCalls++;
      return new Response('solver unavailable', { status: 503 });
    }
  });
  assert.equal(await failedClient.refresh(), false);
  assert.equal(await failedClient.refresh(), false);
  assert.equal(failedCalls, 1);
});

test('waitForSignature 按退避重试直到求解器就绪', async () => {
  const delays = [];
  const logs = [];
  let calls = 0;
  let lastForce = null;
  const signature = {
    async refresh(options = {}) {
      calls++;
      lastForce = options.force;
      return calls >= 3;
    },
    status() {
      return { lastError: 'fetch failed' };
    }
  };

  const ok = await waitForSignature(signature, {
    log: message => logs.push(message),
    delayMs: 1000,
    maxDelayMs: 15000,
    sleep: async ms => delays.push(ms)
  });
  assert.equal(ok, true);
  assert.equal(lastForce, true);
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(logs.length, 2);
});

test('waitForSignature 在停止等待时退出', async () => {
  let stopping = false;
  const signature = {
    async refresh() {
      return false;
    },
    status() {
      return { lastError: 'fetch failed' };
    }
  };
  const ok = await waitForSignature(signature, {
    delayMs: 1000,
    sleep: async () => { stopping = true; },
    isStopping: () => stopping
  });
  assert.equal(ok, false);
});
