'use strict';

/**
 * 通过 FlareSolverr 执行红果详情页的 byted_acrawler 挑战，提取可复用的签名 Cookie。
 *
 * 这类挑战的响应是 HTTP 200 空白页，浏览器执行脚本后写入 __ac_signature 并刷新。
 * 这里只负责在启动和遭遇挑战时刷新一次；正常抓取不走浏览器。
 */
const { isChallengePage } = require('./parse');

class SignatureError extends Error {}

const DEFAULT_SUCCESS_COOLDOWN_MS = 60 * 1000;
const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 1000;

class SignatureClient {
  constructor({
    url,
    targetUrl,
    log = () => {},
    request = fetch,
    timeoutMs = 60000,
    session = 'hongguo-acrawler',
    successCooldownMs = DEFAULT_SUCCESS_COOLDOWN_MS,
    failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS
  } = {}) {
    this.url = url ? String(url).replace(/\/+$/, '') : '';
    this.targetUrl = targetUrl;
    this.log = log;
    this.request = request;
    this.timeoutMs = timeoutMs;
    this.session = session;
    this.successCooldownMs = successCooldownMs;
    this.failureCooldownMs = failureCooldownMs;
    this.cookies = new Map();
    this.refreshedAt = 0;
    this.lastAttemptAt = 0;
    this.lastAttemptOk = false;
    this.lastError = null;
    this.pending = null;
    this.generation = 0;
    this.stats = { attempts: 0, successes: 0, failures: 0, sessionResets: 0 };
  }

  get configured() {
    return Boolean(this.url && this.targetUrl);
  }

  hasCompleteSignature(cookies) {
    return cookies.has('ttwid') && cookies.has('__ac_nonce') && cookies.has('__ac_signature');
  }

  cookieHeader() {
    if (!this.cookies.size) return '';
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  snapshot() {
    return { generation: this.generation, cookies: new Map(this.cookies) };
  }

  inCooldown(now = Date.now()) {
    if (!this.lastAttemptAt) return false;
    const cooldown = this.lastAttemptOk ? this.successCooldownMs : this.failureCooldownMs;
    return now - this.lastAttemptAt < cooldown;
  }

  /** 并发挑战共享同一次浏览器求解，避免同时拉起多个 FlareSolverr 会话。 */
  refresh({ force = false } = {}) {
    if (!this.configured) return Promise.resolve(false);
    if (this.pending) return this.pending;
    if (!force && this.inCooldown()) return Promise.resolve(false);
    this.pending = this.performRefresh().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  async performRefresh() {
    const started = Date.now();
    try {
      let next = await this.solveWithSessionReset();
      if (this.sameCredentials(next)) {
        this.log('求解器返回了未变化的签名，重建浏览器会话后重试');
        await this.destroySession();
        next = await this.solveWithSessionReset();
      }
      if (this.sameCredentials(next)) throw new SignatureError('求解器仍返回旧的签名 Cookie');

      this.cookies = next;
      this.refreshedAt = Date.now();
      this.lastAttemptAt = Date.now();
      this.lastAttemptOk = true;
      this.lastError = null;
      this.generation++;
      this.stats.successes++;
      const type = this.hasCompleteSignature(next) ? '反爬签名已刷新' : '官网未触发验证页，使用求解器会话继续抓取';
      this.log(`${type}（${next.size} 个 Cookie，${Date.now() - started} ms）`);
      return true;
    } catch (error) {
      this.lastError = error.message;
      this.lastAttemptAt = Date.now();
      this.lastAttemptOk = false;
      this.stats.failures++;
      this.log(`反爬签名刷新失败：${error.message}`);
      return false;
    }
  }

  async solveWithSessionReset() {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.solve();
      } catch (error) {
        lastError = error;
        if (!error.freshSession) throw error;
        await this.destroySession();
      }
    }
    throw lastError;
  }

  async solve() {
    this.stats.attempts++;
    let response;
    let text;
    try {
      response = await this.request(`${this.url}/v1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cmd: 'request.get',
          url: this.targetUrl,
          maxTimeout: this.timeoutMs,
          session: this.session,
          session_ttl_minutes: 60
        }),
        signal: AbortSignal.timeout(this.timeoutMs + 5000)
      });
      text = await response.text();
    } catch (error) {
      const failure = new SignatureError(`FlareSolverr 请求失败：${error.message}`);
      if (error.name === 'TimeoutError' || error.name === 'AbortError') failure.freshSession = true;
      throw failure;
    }
    if (!response.ok) {
      const error = new SignatureError(`FlareSolverr HTTP ${response.status}`);
      if (response.status === 500) error.freshSession = true;
      throw error;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new SignatureError('FlareSolverr 返回的不是 JSON');
    }
    if (data.status !== 'ok') throw new SignatureError(data.message || 'FlareSolverr 求解失败');

    const solution = data.solution && typeof data.solution === 'object' ? data.solution : {};
    const cookies = Array.isArray(solution.cookies) ? solution.cookies : [];
    const next = new Map();
    for (const cookie of cookies) {
      if (cookie && typeof cookie.name === 'string' && typeof cookie.value === 'string' && cookie.name) {
        next.set(cookie.name, cookie.value);
      }
    }
    const signed = this.hasCompleteSignature(next);
    const responseText = typeof solution.response === 'string' ? solution.response : '';
    const noChallenge = !signed &&
      solution.status === 200 &&
      next.has('ttwid') &&
      responseText.length > 0 &&
      !isChallengePage(responseText);
    if (!signed && !noChallenge) {
      const error = new SignatureError('FlareSolverr 没有返回完整的反爬 Cookie');
      error.freshSession = true;
      throw error;
    }
    return next;
  }

  sameCredentials(next) {
    const currentNonce = this.cookies.get('__ac_nonce');
    const nextNonce = next.get('__ac_nonce');
    if (!currentNonce || !nextNonce) return false;
    return currentNonce === nextNonce &&
      this.cookies.get('__ac_signature') === next.get('__ac_signature');
  }

  async destroySession() {
    try {
      const response = await this.request(`${this.url}/v1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'sessions.destroy', session: this.session }),
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 15000))
      });
      await response.text();
      if (response.ok) this.stats.sessionResets++;
      else this.log(`销毁求解器会话失败：HTTP ${response.status}`);
    } catch (error) {
      this.log(`销毁求解器会话失败：${error.message}`);
    }
  }

  status() {
    return {
      configured: this.configured,
      refreshedAt: this.refreshedAt || null,
      cookieNames: [...this.cookies.keys()],
      lastError: this.lastError,
      generation: this.generation,
      lastAttemptAt: this.lastAttemptAt || null,
      stats: { ...this.stats }
    };
  }
}

async function waitForSignature(signature, {
  log = () => {},
  delayMs = 1000,
  maxDelayMs = 15000,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  isStopping = () => false
} = {}) {
  let delay = delayMs;
  for (;;) {
    if (isStopping()) return false;
    if (await signature.refresh({ force: true })) return true;
    if (isStopping()) return false;
    log(`反爬签名暂不可用（${signature.status().lastError || '未知错误'}），${Math.round(delay / 1000)} 秒后重试`);
    await sleep(delay);
    delay = Math.min(maxDelayMs, delay * 2);
  }
}

module.exports = { SignatureClient, SignatureError, waitForSignature };
