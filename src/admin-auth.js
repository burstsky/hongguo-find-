'use strict';

const {
  createHash,
  randomBytes,
  scrypt: scryptCallback,
  timingSafeEqual
} = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(scryptCallback);
const COOKIE_NAME = 'hg_admin';
const DEFAULT_SCRYPT = { N: 16384, r: 8, p: 1, keyLength: 64 };
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_MAX_FAILURES = 5;
const MAX_SESSIONS = 32;

class AdminAuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'AdminAuthError';
    this.status = status;
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function equalText(left, right) {
  return timingSafeEqual(digest(String(left)), digest(String(right)));
}

function parseStoredHash(encoded) {
  if (typeof encoded !== 'string') throw new AdminAuthError('管理员密码配置无效', 503);
  const [scheme, rawN, rawR, rawP, saltText, keyText, ...extra] = encoded.split('$');
  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  if (scheme !== 'scrypt' || extra.length || !Number.isSafeInteger(N) || N < 1024 || N > 65536 ||
    (N & (N - 1)) !== 0 || 128 * N * r > 64 * 1024 * 1024 ||
    !Number.isSafeInteger(r) || r < 1 || r > 32 || !Number.isSafeInteger(p) || p < 1 || p > 16 ||
    !saltText || !keyText) {
    throw new AdminAuthError('管理员密码配置无效', 503);
  }
  const salt = Buffer.from(saltText, 'base64url');
  const expected = Buffer.from(keyText, 'base64url');
  if (salt.length < 16 || expected.length < 32) throw new AdminAuthError('管理员密码配置无效', 503);
  return { N, r, p, salt, expected };
}

async function hashPassword(password, options = {}) {
  if (typeof password !== 'string' || !password || password.length > 256) {
    throw new AdminAuthError('管理员密码长度无效', 400);
  }
  const { N, r, p, keyLength } = { ...DEFAULT_SCRYPT, ...options };
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, keyLength, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', N, r, p, salt.toString('base64url'), Buffer.from(key).toString('base64url')].join('$');
}

async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || password.length > 256) return false;
  const { N, r, p, salt, expected } = parseStoredHash(encoded);
  const actual = Buffer.from(await scrypt(password, salt, expected.length, {
    N,
    r,
    p,
    maxmem: 64 * 1024 * 1024
  }));
  return timingSafeEqual(actual, expected);
}

function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (name && !cookies.has(name)) cookies.set(name, part.slice(index + 1).trim());
  }
  return cookies;
}

class AdminAuth {
  constructor({
    username = 'admin',
    passwordHash = '',
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    failureWindowMs = DEFAULT_FAILURE_WINDOW_MS,
    maxFailures = DEFAULT_MAX_FAILURES,
    now = Date.now
  } = {}) {
    this.username = typeof username === 'string' ? username : '';
    this.passwordHash = passwordHash;
    this.sessionTtlMs = sessionTtlMs;
    this.failureWindowMs = failureWindowMs;
    this.maxFailures = maxFailures;
    this.now = now;
    this.sessions = new Map();
    this.failures = new Map();
    this.configured = Boolean(this.username && this.passwordHash);
    if (this.configured) parseStoredHash(this.passwordHash);
  }

  authenticate(req) {
    const token = parseCookies(req.headers.cookie).get(COOKIE_NAME);
    if (!token) return null;
    const key = createHash('sha256').update(token).digest('base64url');
    const session = this.sessions.get(key);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(key);
      return null;
    }
    return { username: session.username, expiresAt: session.expiresAt };
  }

  async login({ username, password, ip = '' } = {}) {
    if (!this.configured) throw new AdminAuthError('管理员登录尚未配置', 503);
    if (this.rateLimited(ip)) throw new AdminAuthError('登录尝试过于频繁，请稍后再试', 429);
    if (typeof username !== 'string' || username.length > 64 ||
      typeof password !== 'string' || password.length > 256) {
      this.recordFailure(ip);
      throw new AdminAuthError('管理员账号或密码错误', 401);
    }

    const passwordOk = await verifyPassword(password, this.passwordHash);
    const usernameOk = equalText(username, this.username);
    if (!passwordOk || !usernameOk) {
      this.recordFailure(ip);
      throw new AdminAuthError('管理员账号或密码错误', 401);
    }

    this.failures.delete(ip);
    this.pruneSessions();
    const token = randomBytes(32).toString('base64url');
    const key = createHash('sha256').update(token).digest('base64url');
    const expiresAt = this.now() + this.sessionTtlMs;
    this.sessions.set(key, { username: this.username, expiresAt });
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return { token, expiresAt };
  }

  logout(req) {
    const token = parseCookies(req.headers.cookie).get(COOKIE_NAME);
    if (token) this.sessions.delete(createHash('sha256').update(token).digest('base64url'));
  }

  rateLimited(ip) {
    const now = this.now();
    const recent = (this.failures.get(ip) || []).filter(at => now - at < this.failureWindowMs);
    if (recent.length) this.failures.set(ip, recent);
    else this.failures.delete(ip);
    return recent.length >= this.maxFailures;
  }

  recordFailure(ip) {
    const now = this.now();
    const recent = (this.failures.get(ip) || []).filter(at => now - at < this.failureWindowMs);
    recent.push(now);
    this.failures.set(ip, recent);
    if (this.failures.size > 10000) {
      for (const key of this.failures.keys()) {
        this.failures.delete(key);
        if (this.failures.size <= 9000) break;
      }
    }
  }

  pruneSessions() {
    const now = this.now();
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(key);
    }
  }
}

module.exports = {
  AdminAuth,
  AdminAuthError,
  COOKIE_NAME,
  hashPassword,
  parseCookies,
  verifyPassword
};
