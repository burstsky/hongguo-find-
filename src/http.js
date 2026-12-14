'use strict';
/**
 * 访问红果官网的 HTTP 客户端。
 *
 *  - 自适应限速（AIMD）：从 startRequestsPerSecond 起步，连续成功就逐步提速，最高到
 *    maxRequestsPerSecond；一旦出现限流信号（429/403/444）立即减半；某类页面（详情/分类/榜单…）
 *    最近 100 次里 5xx/超时超过 8%，或响应明显变慢时降到 70%，并保持一段时间再尝试提速。
 *    错误率按页面类型分开统计：分类页本身就有 2~3% 的零星 500，不能因此拖慢详情页。
 *  - 优先级调度：用户打开的页面 > 定时任务（榜单/分类/站点地图）> 后台详情补库。
 *  - 不做原地重试：失败直接抛给调用方，由调用方把它放到队列最后并按退避时间再试，
 *    不让一个出错的页面占着名额反复请求。
 *  - 自动 gzip 解压（Node fetch 内置）、连接复用、保存站点 Cookie（ttwid）。从不请求图片。
 */
const { sleep } = require('./util');

/** 限流信号：服务器明确拒绝或丢弃连接 */
const THROTTLE_STATUS = new Set([429, 403, 444]);

class HttpError extends Error {
  constructor(message, status, kind = 'error') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.kind = kind; // server | throttle | timeout | network | client
    this.retriable = kind === 'server' || kind === 'throttle' || kind === 'timeout' || kind === 'network';
  }
}

/** 是否值得稍后重试（500/503/429/超时/网络错误，以及解析异常） */
function isRetriable(error) {
  if (error instanceof HttpError) return error.retriable;
  return true;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** AIMD 速度控制：加性提速、乘性降速 */
class RateController {
  constructor({ ceiling = 40, floor = 1, start = 10, adaptive = true, step = 1, increaseEvery = 50, decreaseFactor = 0.7,
    holdMs = 60000, window = 100, maxErrorRate = 0.08, log = () => {} } = {}) {
    this.ceiling = ceiling;
    this.floor = Math.min(floor, ceiling);
    this.adaptive = adaptive;
    this.current = adaptive ? Math.min(ceiling, Math.max(this.floor, start)) : ceiling;
    this.step = step;
    this.increaseEvery = increaseEvery;
    this.decreaseFactor = decreaseFactor;
    this.holdMs = holdMs;
    this.windowSize = window;
    this.maxErrorRate = maxErrorRate;
    this.log = log;
    this.windows = new Map(); // 页面类型 → 最近 window 次结果
    this.latencies = [];
    this.baseLatency = 0;
    this.okSinceChange = 0;
    this.holdUntil = 0;
    this.lastChange = null;
  }

  get rps() {
    return this.adaptive ? this.current : this.ceiling;
  }

  decrease(factor, reason, holdMs) {
    const before = this.current;
    this.current = Math.max(this.floor, Math.round(this.current * factor * 10) / 10);
    this.holdUntil = Date.now() + holdMs;
    this.okSinceChange = 0;
    this.windows.clear();
    this.lastChange = { at: Date.now(), from: before, to: this.current, reason };
    if (before !== this.current) this.log(`降速 ${before} → ${this.current} 次/秒（${reason}）`);
  }

  /**
   * @param kind ok | notfound | throttle | server | timeout | network
   * @param latencyMs 响应时间
   * @param cls 页面类型（detail / category / rank / sitemap …），错误率按类型分开统计
   */
  record(kind, latencyMs, cls = 'all') {
    const ok = kind === 'ok' || kind === 'notfound';
    let win = this.windows.get(cls);
    if (!win) this.windows.set(cls, (win = []));
    win.push(ok);
    if (win.length > this.windowSize) win.shift();
    if (!this.adaptive) return;
    if (kind === 'throttle') return this.decrease(0.5, '官网返回限流状态码', this.holdMs * 2);
    if (!ok) {
      const errors = win.filter(x => !x).length;
      // 窗口攒满（默认 100 次）才判断，避免开头几次偶发错误就误判
      if (win.length >= this.windowSize && errors / win.length > this.maxErrorRate) {
        this.decrease(this.decreaseFactor, `${cls} 页近 ${win.length} 次失败 ${errors} 次`, this.holdMs);
      }
      return;
    }
    if (kind === 'ok' && latencyMs > 0) {
      this.latencies.push(latencyMs);
      if (this.latencies.length > 60) this.latencies.shift();
      if (this.latencies.length >= 30) {
        const med = median(this.latencies);
        if (!this.baseLatency || med < this.baseLatency) this.baseLatency = med;
        // 响应明显变慢也是服务器吃紧的信号
        if (med > Math.max(4000, this.baseLatency * 2.5)) {
          this.latencies = [];
          return this.decrease(0.8, `响应变慢（中位 ${med} 毫秒）`, this.holdMs);
        }
      }
    }
    this.okSinceChange++;
    if (Date.now() >= this.holdUntil && this.okSinceChange >= this.increaseEvery && this.current < this.ceiling) {
      this.current = Math.min(this.ceiling, Math.round((this.current + this.step) * 10) / 10);
      this.okSinceChange = 0;
    }
  }

  status() {
    const errorRates = {};
    for (const [cls, win] of this.windows) {
      if (win.length) errorRates[cls] = Math.round((win.filter(x => !x).length / win.length) * 1000) / 10;
    }
    return {
      adaptive: this.adaptive,
      targetRps: this.rps,
      ceiling: this.ceiling,
      floor: this.floor,
      windowErrorRate: Math.max(0, ...Object.values(errorRates)),
      errorRates,
      medianLatencyMs: median(this.latencies),
      baseLatencyMs: this.baseLatency,
      holdUntil: this.holdUntil > Date.now() ? this.holdUntil : 0,
      lastChange: this.lastChange
    };
  }
}

class HttpClient {
  constructor(config, log = () => {}, { startRps } = {}) {
    this.site = new URL(config.site);
    this.userAgent = config.userAgent;
    this.timeoutMs = config.requestTimeoutMs || 20000;
    this.maxConcurrency = config.maxConcurrency || 64;
    this.log = log;
    this.rate = new RateController({
      ceiling: config.maxRequestsPerSecond || 40,
      floor: config.minRequestsPerSecond || 1,
      start: startRps || config.startRequestsPerSecond || 10,
      adaptive: config.adaptiveRate !== false,
      log
    });
    this.active = 0;
    this.waiting = [];
    this.timer = null;
    this.nextSlot = 0;
    this.cookies = new Map();
    this.pausedUntil = 0;
    this.recent = []; // 最近 5 分钟的结果，用于熔断与速度统计
    this.errorLog = [];
    this.stats = { requests: 0, ok: 0, notFound: 0, errors: 0, server: 0, throttle: 0, timeout: 0, network: 0, bytes: 0, started: Date.now() };
    this.closed = false;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const w of this.waiting.splice(0)) w.reject(new Error('客户端已关闭'));
  }

  /** 申请一个请求名额：prio 2 用户打开 > 1 定时任务 > 0 后台补库 */
  acquire(prio = 0) {
    if (this.closed) return Promise.reject(new Error('客户端已关闭'));
    return new Promise((resolve, reject) => {
      this.waiting.push({ prio, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.timer || this.closed) return;
    while (this.waiting.length && this.active < this.maxConcurrency) {
      const now = Date.now();
      const at = Math.max(this.nextSlot, this.pausedUntil);
      if (at > now) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, at - now);
        return;
      }
      let best = 0;
      for (let i = 1; i < this.waiting.length; i++) if (this.waiting[i].prio > this.waiting[best].prio) best = i;
      const w = this.waiting.splice(best, 1)[0];
      this.active++;
      this.nextSlot = Math.max(now, this.nextSlot) + 1000 / this.rate.rps;
      w.resolve();
    }
  }

  release() {
    this.active--;
    this.pump();
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(headers) {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const line of list) {
      const m = /^\s*([^=;\s]+)=([^;]*)/.exec(line);
      if (m) this.cookies.set(m[1], m[2]);
    }
  }

  /** 记录一次结果：统计、速度控制、熔断 */
  record(kind, latencyMs, message, feedback = true, cls = 'all') {
    // 已知会被拒绝的实验性接口（官网搜索等）：不计入统计、不影响限速和熔断
    if (!feedback) {
      this.stats.probes = (this.stats.probes || 0) + 1;
      return;
    }
    const now = Date.now();
    const ok = kind === 'ok' || kind === 'notfound';
    this.recent.push({ t: now, ok });
    while (this.recent.length && now - this.recent[0].t > 300000) this.recent.shift();
    if (kind === 'ok') this.stats.ok++;
    else if (kind === 'notfound') this.stats.notFound++;
    else {
      this.stats.errors++;
      this.stats[kind] = (this.stats[kind] || 0) + 1;
      this.errorLog.unshift({ t: now, kind, message });
      this.errorLog.length = Math.min(this.errorLog.length, 30);
    }
    this.rate.record(kind, latencyMs, cls);
    if (!ok) {
      const failures = this.recent.filter(x => !x.ok).length;
      if (this.recent.length >= 40 && failures / this.recent.length > 0.5 && now > this.pausedUntil) {
        this.pausedUntil = now + 5 * 60000;
        this.log(`官网连续请求失败（近 5 分钟 ${failures}/${this.recent.length}），暂停抓取 5 分钟`);
      }
    }
  }

  /**
   * GET 请求，返回 { status, text, url }。404 正常返回（用于判断下架）。
   * 5xx / 429 / 403 / 444 / 超时 / 网络错误抛出 HttpError（error.retriable = true）。
   * @param {{accept?: string, headers?: object, priority?: number, retries?: number, feedback?: boolean}} options
   *   retries   原地重试次数，默认 0（失败交给调用方排到队尾退避重试；只有用户正在等的请求才原地重试）
   *   feedback  结果是否参与自适应限速（对已知会拒绝的实验性接口传 false）
   */
  async get(url, options = {}) {
    const retries = options.retries ?? 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(url, options);
      } catch (error) {
        if (attempt >= retries || !isRetriable(error) || this.closed) throw error;
        await sleep(1000 * (attempt + 1));
      }
    }
  }

  async once(url, { accept = 'text/html,application/xhtml+xml', headers = {}, maxBytes = 12 * 1024 * 1024, priority = 0, feedback = true } = {}) {
    await this.acquire(priority);
    let target = new URL(url, this.site);
    const cls = target.pathname.split('/')[1] || 'home'; // detail / category / rank / sitemap / api …
    const started = Date.now();
    try {
      for (let hop = 0; hop < 5; hop++) {
        if (target.origin !== this.site.origin) throw new HttpError(`拒绝跳转到站外地址 ${target.origin}`, 400, 'client');
        this.stats.requests++;
        const res = await fetch(target, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            'User-Agent': this.userAgent,
            Accept: accept,
            'Accept-Language': 'zh-CN,zh;q=0.9',
            Referer: `${this.site.origin}/`,
            ...(this.cookies.size ? { Cookie: this.cookieHeader() } : {}),
            ...headers
          }
        });
        this.storeCookies(res.headers);
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          await res.body?.cancel();
          target = new URL(res.headers.get('location'), target);
          continue;
        }
        const text = await res.text();
        const latency = Date.now() - started;
        if (text.length > maxBytes) throw new HttpError('响应过大', 413, 'client');
        this.stats.bytes += text.length;
        if (THROTTLE_STATUS.has(res.status)) {
          this.record('throttle', latency, `HTTP ${res.status} ${target.pathname}`, feedback, cls);
          throw new HttpError(`官网限流 HTTP ${res.status}`, res.status, 'throttle');
        }
        if (res.status >= 500) {
          this.record('server', latency, `HTTP ${res.status} ${target.pathname}`, feedback, cls);
          throw new HttpError(`官网返回 HTTP ${res.status}`, res.status, 'server');
        }
        this.record(res.status === 404 ? 'notfound' : 'ok', latency, null, feedback, cls);
        return { status: res.status, text, url: target.toString(), latency };
      }
      throw new HttpError('跳转次数过多', 508, 'client');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const timeout = error.name === 'TimeoutError' || error.name === 'AbortError';
      const kind = timeout ? 'timeout' : 'network';
      const message = timeout ? `请求超时 ${target.pathname}` : `网络错误 ${error.cause?.code || error.message}`;
      this.record(kind, Date.now() - started, message, feedback, cls);
      throw new HttpError(message, timeout ? 504 : 0, kind);
    } finally {
      this.release();
    }
  }

  async getJson(url, options = {}) {
    const res = await this.get(url, { accept: 'application/json, text/plain, */*', ...options });
    let json = null;
    try { json = JSON.parse(res.text); } catch { /* 非 JSON */ }
    return { ...res, json };
  }

  status() {
    const now = Date.now();
    const lastMinute = this.recent.filter(x => now - x.t < 60000);
    return {
      ...this.stats,
      active: this.active,
      queued: this.waiting.length,
      currentRps: Math.round((lastMinute.length / 60) * 100) / 100,
      rate: this.rate.status(),
      pausedUntil: this.pausedUntil > now ? this.pausedUntil : 0,
      recentErrors: this.errorLog.slice(0, 10)
    };
  }
}

module.exports = { HttpClient, HttpError, RateController, isRetriable, THROTTLE_STATUS };
