'use strict';
/** HTTP 服务：静态页面 + /api 接口。 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function isLocal(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function createWebServer({ api, scheduler, crawler, config, log = () => {} }) {
  const publicDir = config.publicDir;

  async function handleApi(req, res, url) {
    const q = Object.fromEntries(url.searchParams);
    for (const key of ['genre', 'tag']) {
      const values = url.searchParams.getAll(key);
      if (values.length > 1) q[key] = values;
    }
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/meta') return sendJson(res, 200, api.meta());
    if (req.method === 'GET' && p === '/api/rank') return sendJson(res, 200, api.rank(q));
    if (req.method === 'GET' && p === '/api/scan') {
      const data = api.scan(q);
      return sendJson(res, data.status || 200, data);
    }
    if (req.method === 'GET' && p === '/api/status') return sendJson(res, 200, api.status());
    let m;
    if (req.method === 'GET' && (m = /^\/api\/series\/(\d{6,30})$/.exec(p))) {
      const data = await api.series(m[1], { refresh: q.refresh === '1' });
      return sendJson(res, data.status || 200, data);
    }
    if (req.method === 'POST' && p === '/api/admin/run') {
      if (!isLocal(req)) return sendJson(res, 403, { error: '只允许在本机操作' });
      if (!config.crawlEnabled) return sendJson(res, 400, { error: '当前以只读模式运行（--no-crawl），不能启动抓取任务' });
      try {
        const queued = scheduler.run(q.job);
        return sendJson(res, 200, { ok: true, queued });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    if (req.method === 'POST' && p === '/api/admin/discover') {
      if (!isLocal(req)) return sendJson(res, 403, { error: '只允许在本机操作' });
      const result = await crawler.discoverGroup(String(q.group || ''), { force: true });
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: '接口不存在' });
  }

  function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    else if (!path.extname(rel)) rel = `${rel}.html`;
    const file = path.normalize(path.join(publicDir, rel));
    if (!file.startsWith(publicDir + path.sep)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    fs.readFile(file, (error, data) => {
      if (error) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('页面不存在');
      }
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'max-age=300' });
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400);
      return res.end();
    }
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        return res.end();
      }
      return serveStatic(req, res, url);
    } catch (error) {
      log(`请求出错 ${url.pathname}：${error.stack || error.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: error.message });
      else res.end();
    }
  });
  return server;
}

module.exports = { createWebServer };
