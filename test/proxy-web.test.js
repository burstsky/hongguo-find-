'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createWebServer } = require('../src/web');
const { ProxyInputError } = require('../src/proxies');
const { AdminAuthError } = require('../src/admin-auth');

const host = '127.0.0.1:8686';
const session = { username: 'admin', expiresAt: Date.now() + 60_000 };

const adminAuth = {
  configured: true,
  username: 'admin',
  authenticate(req) {
    return req.headers.cookie === 'hg_admin=valid' ? session : null;
  },
  async login(input) {
    if (input.username !== 'admin' || input.password !== 'secret') {
      throw new AdminAuthError('管理员账号或密码错误', 401);
    }
    return { token: 'valid', expiresAt: Date.now() + 60_000 };
  },
  logout() {}
};

// 仅测试请求处理器，不启动监听端口，也不访问代理。
async function request(proxies, {
  method = 'GET', headers, chunks = [], ip = '127.0.0.1', log, api, url = '/api/admin/proxies',
  authenticated = false
} = {}) {
  const server = createWebServer({ config: {}, proxies, api, log, adminAuth });
  const req = Object.assign(Readable.from(chunks.map(s => Buffer.from(s))), {
    method, url, socket: { remoteAddress: ip },
    headers: {
      host,
      'content-type': 'application/json; charset=utf-8',
      ...(authenticated ? { cookie: 'hg_admin=valid' } : {}),
      ...headers
    }
  });
  const result = {};
  const [handle] = server.listeners('request');
  await handle(req, {
    writeHead(status, responseHeaders) {
      result.status = status;
      result.headers = responseHeaders;
    },
    end(text) { result.body = JSON.parse(text); }
  });
  return result;
}

test('管理员会话可查询代理并提交同源检测，返回检测结果', async () => {
  const state = { active: null, proxies: [] };
  const check = { action: 'check', id: null };
  const result = { ok: true, latencyMs: 20 };
  const proxies = {
    state: () => state,
    async execute(input) {
      assert.deepEqual(input, check);
      return result;
    }
  };
  const stateResponse = await request(proxies, { authenticated: true });
  assert.equal(stateResponse.status, 200);
  assert.deepEqual(stateResponse.body, state);
  const response = await request(proxies, {
    method: 'POST',
    authenticated: true,
    headers: { origin: 'http://' + host },
    chunks: [JSON.stringify(check)]
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, result);
});

test('公网状态接口返回只读代理池快照', async () => {
  const proxy = {
    mode: 'pool',
    active: 'proxy-2',
    currentPosition: 1,
    total: 2,
    proxies: [
      { id: 'proxy-2', url: 'http://127.0.0.1:18082', position: 1 },
      { id: 'proxy-1', url: 'http://127.0.0.1:18081', position: 2 }
    ]
  };
  const result = await request({}, {
    ip: '192.0.2.15',
    url: '/api/status',
    api: { status: () => ({ http: {}, proxy }) }
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { http: {}, proxy });
});

test('排行榜和短剧大全接口不要求管理员登录', async () => {
  const api = {
    rank: () => ({ items: [1] }),
    scan: () => ({ status: 200, items: [2] })
  };
  const rank = await request({}, { api, url: '/api/rank' });
  const scan = await request({}, { api, url: '/api/scan' });
  assert.deepEqual(rank.body, { items: [1] });
  assert.deepEqual(scan.body, { status: 200, items: [2] });
  assert.equal(rank.status, 200);
  assert.equal(scan.status, 200);
});

test('无管理员会话不能查询或更改代理', async () => {
  assert.equal((await request({}, { ip: '192.0.2.15' })).status, 401);
  assert.equal((await request({}, { ip: '192.0.2.15', method: 'POST', chunks: ['{}'] })).status, 401);
});

test('有效管理员会话也不能执行跨源代理操作', async () => {
  for (const options of [
    { headers: { host: 'example.com', origin: 'http://127.0.0.1:8686' } },
    { headers: { origin: 'http://example.com' } },
    { headers: { origin: 'http://127.0.0.1:9999' } },
    { headers: { 'sec-fetch-site': 'cross-site' } }
  ]) {
    for (const method of ['GET', 'POST']) {
      assert.equal((await request({}, { ...options, authenticated: true, method })).status, 403);
    }
  }
});

test('代理接口拒绝错误格式和分块累计超限的请求', async () => {
  const post = (chunks, headers) => request({}, { method: 'POST', authenticated: true, chunks, headers });
  assert.equal((await post(['{}'], { 'content-type': 'text/plain' })).status, 415);
  for (const value of ['', '{', 'null', '[]', '"text"']) assert.equal((await post([value])).status, 400);
  assert.equal((await post([' '.repeat(64 * 1024), '{}'])).status, 413);
});

test('代理接口透传业务错误，但内部异常和 JSON 解析错误不回显内容', async () => {
  const logs = [];
  const post = (error, value = '{}') => request({ execute() { throw error; } },
    { method: 'POST', authenticated: true, chunks: [value], log: msg => logs.push(msg) });
  const invalid = await post(new ProxyInputError('第 2 行地址无效'));
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: '第 2 行地址无效' });
  const failure = await post(new Error('敏感文本'));
  assert.equal(failure.status, 500);
  const syntax = await post(null, '敏感文本');
  assert.equal(syntax.status, 400);
  assert.doesNotMatch(JSON.stringify([failure, syntax, logs]), /敏感文本/);
});

test('管理员登录成功签发 HttpOnly 会话 Cookie，错误密码不泄露账号是否存在', async () => {
  const success = await request({}, {
    url: '/api/admin/login',
    method: 'POST',
    ip: '192.0.2.15',
    headers: { origin: 'http://' + host },
    chunks: [JSON.stringify({ username: 'admin', password: 'secret' })]
  });
  assert.equal(success.status, 200);
  assert.equal(success.body.username, 'admin');
  assert.match(success.headers['Set-Cookie'], /^hg_admin=valid; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);

  const failure = await request({}, {
    url: '/api/admin/login',
    method: 'POST',
    headers: { origin: 'http://' + host },
    chunks: [JSON.stringify({ username: 'missing', password: 'wrong' })]
  });
  assert.deepEqual(failure.body, { error: '管理员账号或密码错误' });
  assert.equal(failure.status, 401);
});
