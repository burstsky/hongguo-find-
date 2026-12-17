'use strict';
/** HTTP 服务：静态页面 + /api 接口。 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { ProxyInputError } = require('./proxies');
const { AdminAuthError, COOKIE_NAME } = require('./admin-auth');

const MAX_PROXY_BODY = 64 * 1024;
const MAX_LOGIN_BODY = 4 * 1024;
const COMPRESS_MIN_BYTES = 512;
const STATIC_CACHE_SECONDS = 300;
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const ASSET_REF = /(["'])(\/assets\/[A-Za-z0-9._/-]+)(?:\?[^"']*)?\1/g;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);

function compress(buffer, encoding, quality) {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buffer, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } });
  }
  if (encoding === 'gzip') return zlib.gzipSync(buffer, { level: quality });
  return buffer;
}

function preferredEncoding(req) {
  const header = req?.headers?.['accept-encoding'];
  if (!header) return null;
  const weights = new Map();
  for (const part of String(header).split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q=([0-9.]+)\s*$/.exec(param);
      if (match) q = Number(match[1]);
    }
    weights.set(name, q);
  }
  const weight = name => (weights.has(name) ? weights.get(name) : (weights.get('*') ?? 0));
  if (weight('br') > 0) return 'br';
  if (weight('gzip') > 0) return 'gzip';
  return null;
}

function contentHash(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 16);
}

function etagMatches(req, etag) {
  const header = req?.headers?.['if-none-match'];
  if (!header) return false;
  const bare = value => value.trim().replace(/^W\//, '');
  const expected = bare(etag);
  return String(header).split(',').some(part => part.trim() === '*' || bare(part) === expected);
}

function sendBody(req, res, status, raw, options = {}) {
  const compressible = options.compressible !== false;
  const baseHeaders = {
    ...(options.headers || {}),
    'Content-Type': options.contentType,
    'Cache-Control': options.cacheControl || 'no-store'
  };
  if (options.etag) baseHeaders.ETag = options.etag;
  if (compressible) baseHeaders.Vary = 'Accept-Encoding';
  if (status === 200 && options.etag && etagMatches(req, options.etag)) {
    res.writeHead(304, baseHeaders);
    return res.end();
  }

  let encoding = null;
  let body = raw;
  if (compressible && raw.length >= COMPRESS_MIN_BYTES) {
    const preferred = preferredEncoding(req);
    if (preferred) {
      if (options.encoded) {
        if (options.encoded[preferred]) {
          body = options.encoded[preferred];
          encoding = preferred;
        }
      } else {
        const candidate = compress(raw, preferred, options.compressionQuality ?? 6);
        if (candidate.length < raw.length) {
          body = candidate;
          encoding = preferred;
        }
      }
    }
  }

  const headers = { ...baseHeaders, 'Content-Length': body.length };
  if (encoding) headers['Content-Encoding'] = encoding;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  return res.end(body);
}

function sendJson(req, res, status, data, headers = {}, options = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  return sendBody(req, res, status, body, {
    contentType: 'application/json; charset=utf-8',
    cacheControl: options.cacheControl || 'no-store',
    etag: options.etag ? `W/"${contentHash(body)}"` : null,
    headers,
    compressible: true,
    compressionQuality: 6
  });
}

function sendPublicJson(req, res, data, cacheControl) {
  return sendJson(req, res, 200, data, {}, { cacheControl, etag: true });
}

function loadStaticFiles(publicDir) {
  const files = new Map();
  if (!publicDir || !fs.existsSync(publicDir)) return files;
  const entries = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) entries.push(full);
    }
  };
  walk(publicDir);
  for (const full of entries) {
    const rel = path.relative(publicDir, full).split(path.sep).join('/');
    const raw = fs.readFileSync(full);
    const ext = path.extname(full).toLowerCase();
    files.set(rel, {
      raw,
      ext,
      type: TYPES[ext] || 'application/octet-stream',
      hash: contentHash(raw),
      compressible: COMPRESSIBLE.has(ext)
    });
  }
  for (const file of files.values()) {
    if (file.ext !== '.html') continue;
    const html = file.raw.toString('utf8').replace(ASSET_REF, (match, quote, ref) => {
      const asset = files.get(ref.slice(1));
      if (!asset) return match;
      return `${quote}${ref}?v=${asset.hash}${quote}`;
    });
    file.raw = Buffer.from(html, 'utf8');
    file.hash = contentHash(file.raw);
  }
  for (const file of files.values()) {
    if (!file.compressible || file.raw.length < COMPRESS_MIN_BYTES) continue;
    const br = compress(file.raw, 'br', 11);
    const gzip = compress(file.raw, 'gzip', 9);
    if (br.length < file.raw.length) file.br = br;
    if (gzip.length < file.raw.length) file.gzip = gzip;
  }
  return files;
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
  const staticFiles = loadStaticFiles(publicDir);

  async function handleAdminLogin(req, res) {
    if (req.method !== 'POST') return sendJson(req, res, 405, { error: '仅支持 POST' });
    if (!isSameOriginRequest(req)) return sendJson(req, res, 403, { error: '拒绝跨站登录请求' });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return sendJson(req, res, 415, { error: '请求需使用 application/json' });
    }
    try {
      const body = await readJsonBody(req, MAX_LOGIN_BODY);
      if (!body) return sendJson(req, res, 413, { error: '登录请求过大' });
      const session = await adminAuth.login({
        username: body.username,
        password: body.password,
        ip: clientAddress(req)
      });
      const maxAgeSeconds = Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000));
      return sendJson(req, res, 200, {
        ok: true,
        username: adminAuth.username
      }, { 'Set-Cookie': sessionCookie(req, session.token, maxAgeSeconds) });
    } catch (error) {
      if (error instanceof AdminAuthError) {
        if (error.status === 401) log(`管理员登录失败 ip=${clientAddress(req)}`);
        return sendJson(req, res, error.status, { error: error.message });
      }
      log(`管理员登录异常 ${error.name}`);
      return sendJson(req, res, 500, { error: '管理员登录失败' });
    }
  }

  function handleAdminSession(req, res) {
    if (req.method !== 'GET') return sendJson(req, res, 405, { error: '仅支持 GET' });
    if (!isSameOriginRequest(req)) return sendJson(req, res, 403, { error: '拒绝跨站请求' });
    const session = adminAuth.authenticate(req);
    return sendJson(req, res, 200, {
      configured: adminAuth.configured,
      authenticated: Boolean(session),
      username: session?.username || null
    });
  }

  function handleAdminLogout(req, res) {
    if (req.method !== 'POST') return sendJson(req, res, 405, { error: '仅支持 POST' });
    if (!isSameOriginRequest(req)) return sendJson(req, res, 403, { error: '拒绝跨站请求' });
    adminAuth.logout(req);
    return sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie(req) });
  }

  async function handleProxies(req, res) {
    if (!isSameOriginRequest(req)) return sendJson(req, res, 403, { error: '拒绝跨站请求' });
    if (!adminAuth.authenticate(req)) return sendJson(req, res, 401, { error: '请先登录管理员' });
    try {
      if (req.method === 'GET') {
        return sendJson(req, res, 200, typeof proxies.managementState === 'function' ? proxies.managementState() : proxies.state());
      }
      if (req.method !== 'POST') return sendJson(req, res, 405, { error: '仅支持 GET 和 POST' });
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return sendJson(req, res, 415, { error: '请求需使用 application/json' });
      }
      const body = await readProxyBody(req);
      if (!body) return sendJson(req, res, 413, { error: '请求体不能超过 64 KiB' });
      return sendJson(req, res, 200, await proxies.execute(body));
    } catch (error) {
      if (error instanceof ProxyInputError) return sendJson(req, res, 400, { error: error.message });
      log('代理管理请求失败 ' + error.name);
      return sendJson(req, res, 500, { error: '代理管理请求失败' });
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
    if (req.method === 'GET' && p === '/api/meta') {
      return sendPublicJson(req, res, api.meta({ filters: q.filters === '1' }), 'public, max-age=30');
    }
    if (req.method === 'GET' && p === '/api/rank') {
      return sendPublicJson(req, res, api.rank(q), 'public, max-age=30');
    }
    if (req.method === 'GET' && p === '/api/scan') {
      const data = api.scan(q);
      if (data.status && data.status !== 200) return sendJson(req, res, data.status, data);
      return sendPublicJson(req, res, data, 'public, max-age=30');
    }
    if (req.method === 'GET' && p === '/api/status') return sendPublicJson(req, res, api.status(), 'no-cache');
    let m;
    if (req.method === 'GET' && (m = /^\/api\/series\/(\d{6,30})$/.exec(p))) {
      const data = await api.series(m[1], { refresh: q.refresh === '1' });
      if (data.status && data.status !== 200) return sendJson(req, res, data.status, data);
      return sendPublicJson(req, res, data, 'no-cache');
    }
    if (req.method === 'POST' && p === '/api/admin/run') {
      if (!isLocal(req)) return sendJson(req, res, 403, { error: '只允许在本机操作' });
      if (!config.crawlEnabled) return sendJson(req, res, 400, { error: '当前以只读模式运行（--no-crawl），不能启动抓取任务' });
      try {
        const queued = scheduler.run(q.job);
        return sendJson(req, res, 200, { ok: true, queued });
      } catch (error) {
        return sendJson(req, res, 400, { error: error.message });
      }
    }
    // 一次性补抓封面：只写详情页队列、不直接请求官网，所以不走串行的定时任务队列，立即生效
    if (req.method === 'POST' && p === '/api/admin/covers') {
      if (!isLocal(req)) return sendJson(req, res, 403, { error: '只允许在本机操作' });
      if (!config.crawlEnabled) return sendJson(req, res, 400, { error: '当前以只读模式运行（--no-crawl），不能启动抓取任务' });
      return sendJson(req, res, 200, { ok: true, queued: api.enqueueMissingCovers() });
    }
    if (req.method === 'POST' && p === '/api/admin/discover') {
      if (!isLocal(req)) return sendJson(req, res, 403, { error: '只允许在本机操作' });
      const result = await crawler.discoverGroup(String(q.group || ''), { force: true });
      return sendJson(req, res, 200, result);
    }
    return sendJson(req, res, 404, { error: '接口不存在' });
  }

  function serveStatic(req, res, url) {
    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Bad Request');
    }
    if (rel === '/') rel = '/index.html';
    else if (!path.extname(rel)) rel = `${rel}.html`;
    if (!rel.startsWith('/') || rel.includes('..') || rel.includes('\\')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }
    const key = rel.slice(1);
    const file = staticFiles.get(key);
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('页面不存在');
    }
    const isHtml = file.ext === '.html';
    const versioned = !isHtml && url.searchParams.get('v') === file.hash;
    return sendBody(req, res, 200, file.raw, {
      contentType: file.type,
      cacheControl: isHtml ? 'no-cache' : versioned ? IMMUTABLE_CACHE : `public, max-age=${STATIC_CACHE_SECONDS}`,
      etag: `W/"${file.hash}"`,
      headers: {
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin'
      },
      compressible: file.compressible,
      encoded: { br: file.br, gzip: file.gzip }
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
      if (!res.headersSent) sendJson(req, res, 500, { error: error.message });
      else res.end();
    }
  });
  return server;
}

module.exports = { createWebServer };
