'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createWebServer } = require('../src/web');

const adminAuth = { configured: true, username: 'admin', authenticate: () => null, logout() {} };

function makePublicDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-web-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'index.html'), [
    '<!doctype html><html><head>',
    '<link rel="stylesheet" href="/assets/app.css?v=9">',
    '</head><body>',
    `<p>${'首页内容'.repeat(80)}</p>`,
    "<script>var files = ['/assets/app.js'];</script>",
    '</body></html>'
  ].join(''));
  fs.writeFileSync(path.join(dir, 'assets', 'app.css'), 'body{color:#333;background:#fff}'.repeat(40));
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), "console.log('hello');".repeat(40));
  return dir;
}

function request(port, urlPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withServer(api, fn) {
  const publicDir = makePublicDir();
  const server = createWebServer({ api, config: { publicDir }, adminAuth });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(server.address().port);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(publicDir, { recursive: true, force: true });
  }
}

test('静态页面为资源加内容版本，资源启用压缩、长缓存与 ETag 304', async () => {
  await withServer({}, async port => {
    const index = await request(port, '/', { headers: { 'accept-encoding': 'br' } });
    assert.equal(index.status, 200);
    assert.equal(index.headers['content-encoding'], 'br');
    assert.equal(Number(index.headers['content-length']), index.body.length);
    assert.equal(index.headers['cache-control'], 'no-cache');
    assert.equal(index.headers.vary, 'Accept-Encoding');
    assert.ok(index.headers.etag);
    const html = zlib.brotliDecompressSync(index.body).toString('utf8');
    const css = /\/assets\/app\.css\?v=([0-9a-f]{16})/.exec(html);
    const js = /\/assets\/app\.js\?v=([0-9a-f]{16})/.exec(html);
    assert.ok(css);
    assert.ok(js);
    assert.ok(!html.includes('v=9'));
    assert.match(html, /files = \['\/assets\/app\.js\?v=[0-9a-f]{16}'\]/);

    const asset = await request(port, `/assets/app.js?v=${js[1]}`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-encoding'], 'gzip');
    assert.equal(Number(asset.headers['content-length']), asset.body.length);
    assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(zlib.gunzipSync(asset.body).toString('utf8'), "console.log('hello');".repeat(40));
    assert.ok(asset.headers.etag);

    const revalidated = await request(port, `/assets/app.js?v=${js[1]}`, {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': asset.headers.etag }
    });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.body.length, 0);

    const unversioned = await request(port, '/assets/app.js');
    assert.equal(unversioned.status, 200);
    assert.equal(unversioned.headers['cache-control'], 'public, max-age=300');
    assert.equal(unversioned.headers['content-encoding'], undefined);

    const head = await request(port, '/assets/app.css', { method: 'HEAD', headers: { 'accept-encoding': 'br' } });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-encoding'], 'br');
    assert.ok(Number(head.headers['content-length']) > 0);
  });
});

test('JSON 接口按需返回筛选数据并支持压缩、ETag 304 与错误不缓存', async () => {
  const metaCalls = [];
  const api = {
    meta(options) {
      metaCalls.push(options);
      const base = {
        today: '2026-12-17',
        boards: Array.from({ length: 7 }, (_, index) => ({
          board: `board-${index}`, name: `榜单${index}`, metric: 'heat', desc: '榜单说明文字',
          kinds: [{ kind: 'all', name: '全部' }, { kind: 'comic', name: '漫剧' }]
        })),
        counts: { seriesOnline: 700800, groups: 671500 },
        typeNames: {}
      };
      return options.filters ? { ...base, genres: { comic: [] }, subGenres: [{ label: '爱情', count: 1 }] } : base;
    },
    rank() {
      return {
        board: 'hot',
        day: '2026-12-17',
        days: ['2026-12-17'],
        items: Array.from({ length: 20 }, (_, index) => ({ rank: index + 1, name: `剧${index}`, intro: '简介'.repeat(60) }))
      };
    },
    scan() {
      return { status: 400, error: '总集数格式无效' };
    }
  };
  await withServer(api, async port => {
    const compact = await request(port, '/api/meta', { headers: { 'accept-encoding': 'br' } });
    assert.equal(compact.status, 200);
    assert.equal(compact.headers['content-encoding'], 'br');
    assert.equal(compact.headers['cache-control'], 'public, max-age=30');
    assert.equal(Number(compact.headers['content-length']), compact.body.length);
    const compactBody = JSON.parse(zlib.brotliDecompressSync(compact.body));
    assert.equal(compactBody.genres, undefined);
    assert.equal(compactBody.subGenres, undefined);
    assert.deepEqual(metaCalls.at(-1), { filters: false });

    const full = await request(port, '/api/meta?filters=1', { headers: { 'accept-encoding': 'br' } });
    const fullBody = JSON.parse(zlib.brotliDecompressSync(full.body));
    assert.deepEqual(metaCalls.at(-1), { filters: true });
    assert.equal(fullBody.subGenres[0].label, '爱情');

    const rank = await request(port, '/api/rank?board=hot&kind=all', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(rank.status, 200);
    assert.equal(rank.headers['content-encoding'], 'gzip');
    assert.equal(rank.headers['cache-control'], 'public, max-age=30');
    assert.equal(Number(rank.headers['content-length']), rank.body.length);
    assert.equal(JSON.parse(zlib.gunzipSync(rank.body)).items.length, 20);
    assert.ok(rank.headers.etag);

    const rankAgain = await request(port, '/api/rank?board=hot&kind=all', {
      headers: { 'accept-encoding': 'br', 'if-none-match': rank.headers.etag }
    });
    assert.equal(rankAgain.status, 304);
    assert.equal(rankAgain.body.length, 0);

    const plain = await request(port, '/api/meta');
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(Number(plain.headers['content-length']), plain.body.length);
    assert.equal(JSON.parse(plain.body).today, '2026-12-17');

    const invalid = await request(port, '/api/scan?episodes=bad');
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers['cache-control'], 'no-store');
    assert.equal(invalid.headers.etag, undefined);
  });
});
