'use strict';
/** HTTP 服务：静态页面 + /api 接口。 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { ProxyInputError } = require('./proxies');
const { AdminAuthError, COOKIE_NAME } = require('./admin-auth');

const MAX_PROXY_BODY = 64 * 1024;
const MAX_LOGIN_BODY = 4 * 1024;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function isLocal(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isSameOriginRequest(req) {
  const { host, origin, 'sec-fetch-site': site } = req.headers;
  if (!host) return false;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return origin === undefined || origin === `http://${host}` || origin === `https://${host}`;
}

function requestIsSecure(req) {
  if (req.socket.encrypted) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  return typeof forwarded === 'string' && forwarded.split(',')[0].trim().toLowerCase() === 'https';
}

function sessionCookie(req, token, maxAgeSeconds) {
  const secure = requestIsSecure(req) ? '; Secure' : '';
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

function clearSessionCookie(req) {
  return sessionCookie(req, '', 0);
}

function clientAddress(req) {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ProxyInputError('JSON 格式错误');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ProxyInputError('请求体应为 JSON 对象');
  return body;
}

async function readProxyBody(req) {
  return readJsonBody(req, MAX_PROXY_BODY);
}

function createWebServer({ api, scheduler, crawler, config, proxies, adminAuth, log = () => {} }) {
  const publicDir = config.publicDir;
  if (!adminAuth) throw new Error('createWebServer 缺少管理员认证组件');

  async function handleAdminLogin(req, res) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST' });
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: '拒绝跨站登录请求' });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return sendJson(res, 415, { error: '请求需使用 application/json' });
    }
    try {
      const body = await readJsonBody(req, MAX_LOGIN_BODY);
      if (!body) return sendJson(res, 413, { error: '登录请求过大' });
      const session = await adminAuth.login({
        username: body.username,
        password: body.password,
        ip: clientAddress(req)
      });
      const maxAgeSeconds = Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000));
      return sendJson(res, 200, {
        ok: true,
        username: adminAuth.username
      }, { 'Set-Cookie': sessionCookie(req, session.token, maxAgeSeconds) });
    } catch (error) {
      if (error instanceof AdminAuthError) {
        if (error.status === 401) log(`管理员登录失败 ip=${clientAddress(req)}`);
        return sendJson(res, error.status, { error: error.message });
      }
      log(`管理员登录异常 ${error.name}`);
      return sendJson(res, 500, { error: '管理员登录失败' });
    }
  }

  function handleAdminSession(req, res) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '仅支持 GET' });
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: '拒绝跨站请求' });
    const session = adminAuth.authenticate(req);
    return sendJson(res, 200, {
      configured: adminAuth.configured,
      authenticated: Boolean(session),
      username: session?.username || null
    });
  }

  function handleAdminLogout(req, res) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST' });
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: '拒绝跨站请求' });
    adminAuth.logout(req);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie(req) });
  }

  async function handleProxies(req, res) {
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: '拒绝跨站请求' });
    if (!adminAuth.authenticate(req)) return sendJson(res, 401, { error: '请先登录管理员' });
    try {
      if (req.method === 'GET') {
        return sendJson(res, 200, typeof proxies.managementState === 'function' ? proxies.managementState() : proxies.state());
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 GET 和 POST' });
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return sendJson(res, 415, { error: '请求需使用 application/json' });
      }
      const body = await readProxyBody(req);
      if (!body) return sendJson(res, 413, { error: '请求体不能超过 64 KiB' });
      return sendJson(res, 200, await proxies.execute(body));
    } catch (error) {
      if (error instanceof ProxyInputError) return sendJson(res, 400, { error: error.message });
      log('代理管理请求失败 ' + error.name);
      return sendJson(res, 500, { error: '代理管理请求失败' });
    }
  }

  async function handleApi(req, res, url) {
    if (url.pathname === '/api/admin/login') return handleAdminLogin(req, res);
    if (url.pathname === '/api/admin/session') return handleAdminSession(req, res);
    if (url.pathname === '/api/admin/logout') return handleAdminLogout(req, res);
    if (url.pathname === '/api/admin/proxies') return handleProxies(req, res);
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
    // 一次性补抓封面：只写详情页队列、不直接请求官网，所以不走串行的定时任务队列，立即生效
    if (req.method === 'POST' && p === '/api/admin/covers') {
      if (!isLocal(req)) return sendJson(res, 403, { error: '只允许在本机操作' });
      if (!config.crawlEnabled) return sendJson(res, 400, { error: '当前以只读模式运行（--no-crawl），不能启动抓取任务' });
      return sendJson(res, 200, { ok: true, queued: api.enqueueMissingCovers() });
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
      res.writeHead(200, {
        'Content-Type': TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'max-age=300',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin'
      });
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
