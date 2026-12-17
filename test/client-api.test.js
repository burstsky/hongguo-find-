'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/assets/common.js'), 'utf8');

function loadCommon(fetchImpl) {
  const window = {};
  const context = vm.createContext({ window, fetch: fetchImpl, AbortController, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  return window.HG;
}

test('api 对 GET 超时自动中止并重试', async () => {
  let calls = 0;
  const HG = loadCommon((url, options) => {
    calls++;
    if (calls === 1) {
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }
    return Promise.resolve({ ok: true, status: 200, text: async () => '{"ok":true}' });
  });
  assert.equal((await HG.api('/api/rank', { timeoutMs: 20 })).ok, true);
  assert.equal(calls, 2);
});

test('api 对不完整 JSON 自动重试，对 POST 失败不重试', async () => {
  let getCalls = 0;
  const HG = loadCommon(async () => {
    getCalls++;
    return { ok: true, status: 200, text: async () => (getCalls === 1 ? '{"cut":' : '{"ok":1}') };
  });
  assert.equal((await HG.api('/api/rank')).ok, 1);
  assert.equal(getCalls, 2);

  let postCalls = 0;
  const postHG = loadCommon(async () => {
    postCalls++;
    throw new TypeError('fetch failed');
  });
  await assert.rejects(postHG.api('/api/admin/run', { method: 'POST' }), /网络连接失败/);
  assert.equal(postCalls, 1);
});

test('api 不重试 404 客户端错误', async () => {
  let calls = 0;
  const HG = loadCommon(async () => {
    calls++;
    return { ok: false, status: 404, text: async () => '{"error":"接口不存在"}' };
  });
  await assert.rejects(HG.api('/api/rank'), /接口不存在/);
  assert.equal(calls, 1);
});

test('meta 请求按页面共享，仅短剧大全携带筛选参数', async () => {
  const urls = [];
  const HG = loadCommon(async url => {
    urls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ url }) };
  });
  const [first, second] = await Promise.all([HG.meta(), HG.meta()]);
  assert.equal(urls.length, 1);
  assert.equal(urls[0], '/api/meta');
  assert.equal(first, second);
  assert.equal((await HG.meta(true)).url, '/api/meta?filters=1');
  assert.equal(urls.length, 2);
  await HG.meta();
  assert.equal(urls.length, 2);
});
