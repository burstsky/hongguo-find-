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
 *  - 验证页计入真实失败，不立即重试。详情页频繁要求验证时单独暂停，恢复期逐个检查结果。
 */
const { sleep } = require('./util');
const { readRouterData } = require('./parse');

/** 限流信号：服务器明确拒绝或丢弃连接 */
const THROTTLE_STATUS = new Set([429, 403, 444]);

const CHALLENGE_MARKERS = ['byted_acrawler', 'TTGCaptcha'];
const SIGNATURE_COOKIE_NAMES = new Set(['ttwid', '__ac_nonce', '__ac_signature']);
const PAUSE_MS = 5 * 60000;
const MAX_DETAIL_PAUSE_MS = 60 * 60000;
const DETAIL_WINDOW = 10;
const RECOVERY_SUCCESSES = 5;
const SITE_MIN_SAMPLES = 40;

/** 反爬验证页：只有验证脚本、没有页面数据 */
function isChallengePage(text) {
  if (!CHALLENGE_MARKERS.some(marker => text.includes(marker))) return false;
  let data;
  try {
    data = readRouterData(text)?.loaderData;
  } catch (error) {
    if (error instanceof SyntaxError) return true;
    throw error;
  }
  if (!data) return true;
  if ('detail_page' in Object(data)) return !data.detail_page?.seriesDetail?.series_id;
  return !Object.values(data).some(page => page && typeof page === 'object' && Object.keys(page).length);
}

class HttpError extends Error {
  constructor(message, status, kind = 'error') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.kind = kind; // server | throttle | challenge | paused | timeout | network | client
    this.retriable = ['server', 'throttle', 'challenge', 'denied', 'invalid', 'timeout', 'network'].includes(kind);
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
    for (const window of this.windows.values()) window.samples = 0;
    this.lastChange = { at: Date.now(), from: before, to: this.current, reason };
    if (before !== this.current) this.log(`降速 ${before} → ${this.current} 次/秒（${reason}）`);
  }

  /**
   * @param kind ok | notfound | throttle | challenge | server | timeout | network
   * @param latencyMs 响应时间
   * @param cls 页面类型（detail / category / rank / sitemap …），错误率按类型分开统计
   */
  record(kind, latencyMs, cls = 'all') {
    const ok = kind === 'ok' || kind === 'notfound';
    if (!this.windows.has(cls)) this.windows.set(cls, { results: [], samples: 0 });
    const window = this.windows.get(cls);
    const win = window.results;
    window.samples++;
    win.push(ok);
    if (win.length > this.windowSize) win.shift();
    if (!ok) this.okSinceChange = 0;
    if (!this.adaptive) return;
    if (kind === 'throttle') return this.decrease(0.5, '官网返回限流状态码', this.holdMs * 2);
    if (!ok) {
      const errors = win.filter(x => !x).length;
      // 窗口攒满（默认 100 次）才判断，避免开头几次偶发错误就误判
      if (window.samples >= this.windowSize && errors / win.length > this.maxErrorRate) {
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
    for (const [cls, { results: win }] of this.windows) {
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
  constructor(config, log = () => {}, {
    startRps,
    detailPause,
    saveDetailPause = () => {},
    request = fetch,
    beginProxyRequest = () => null,
    reportProxyResult = () => {},
    signature = null
  } = {}) {
    this.site = new URL(config.site);
    this.request = request;
    this.beginProxyRequest = beginProxyRequest;
    this.reportProxyResult = reportProxyResult;
    this.signature = signature;
    this.userAgent = config.userAgent;
    this.timeoutMs = config.requestTimeoutMs || 20000;
    this.maxConcurrency = config.maxConcurrency || 64;
    this.poolChallengePauseThreshold = config.poolChallengePauseThreshold || 12;
    this.poolChallengeWindowMs = config.poolChallengeWindowMs || 120000;
    this.log = log;
    this.rate = new RateController({
      ceiling: config.maxRequestsPerSecond || 40,
      floor: config.minRequestsPerSecond || 1,
      start: detailPause ? config.minRequestsPerSecond : (startRps || config.startRequestsPerSecond || 10),
      adaptive: config.adaptiveRate !== false,
      log
    });
    this.active = 0;
    this.waiting = [];
    this.timer = null;
    this.nextSlot = 0;
    this.cookieJars = new Map();
    this.poolConsecutiveRotations = 0;
    this.challengeEvents = [];
    this.pausedUntil = 0;
    this.detailPause = detailPause || null;
    this.saveDetailPause = saveDetailPause;
    this.recoverySuccesses = 0;
    this.activeDetails = 0;
    this.detailResults = [];
    this.recent = [];
    this.errorLog = [];
    this.stats = { requests: 0, ok: 0, notFound: 0, errors: 0, server: 0, throttle: 0, challenge: 0, timeout: 0, network: 0, bytes: 0, started: Date.now(), signatureRefreshes: 0, signatureFailures: 0, challengePauses: 0 };
    this.closed = false;
  }

  get cookies() {
    return this.cookieJar('direct');
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const w of this.waiting.splice(0)) w.reject(new Error('客户端已关闭'));
  }

  get detailPausedUntil() {
    return Math.max(this.pausedUntil, this.detailPause?.until || 0);
  }

  paused(cls) {
    return Date.now() < (cls === 'detail' ? this.detailPausedUntil : this.pausedUntil);
  }

  pauseError() {
    return new HttpError('官网访问暂时受限，请稍后再试', 503, 'paused');
  }

  rejectPaused() {
    this.waiting = this.waiting.filter(job => {
      if (!this.paused(job.cls)) return true;
      job.reject(this.pauseError());
      return false;
    });
  }

  /** 申请一个请求名额：prio 2 用户打开 > 1 定时任务 > 0 后台补库 */
  acquire(prio, cls) {
    if (this.closed) return Promise.reject(new Error('客户端已关闭'));
    if (this.paused(cls)) return Promise.reject(this.pauseError());
    return new Promise((resolve, reject) => {
      this.waiting.push({ prio, cls, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.timer || this.closed) return;
    while (this.waiting.length && this.active < this.maxConcurrency) {
      const now = Date.now();
      const at = this.nextSlot;
      if (at > now) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, at - now);
        return;
      }
      let best = -1;
      for (const [i, job] of this.waiting.entries()) {
        if (this.detailPause && this.activeDetails && job.cls === 'detail') continue;
        if (best < 0 || job.prio > this.waiting[best].prio) best = i;
      }
      if (best < 0) return;
      const w = this.waiting.splice(best, 1)[0];
      this.active++;
      if (w.cls === 'detail') this.activeDetails++;
      this.nextSlot = Math.max(now, this.nextSlot) + 1000 / this.rate.rps;
      w.resolve();
    }
  }

  release(cls) {
    this.active--;
    if (cls === 'detail') this.activeDetails--;
    this.pump();
  }

  proxyKey(source) {
    return source?.id || 'direct';
  }

  cookieJar(key) {
    let jar = this.cookieJars.get(key);
    if (!jar) {
      jar = new Map();
      this.cookieJars.set(key, jar);
    }
    return jar;
  }

  cookieHeader(key = 'direct', signatureCookies = this.signature?.cookies) {
    const cookies = new Map();
    if (signatureCookies?.size) {
      for (const [name, value] of signatureCookies) cookies.set(name, value);
    }
    const jar = this.cookieJars.get(key);
    if (jar) {
      for (const [name, value] of jar) {
        if (!cookies.has(name)) cookies.set(name, value);
      }
    }
    return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  storeCookies(headers, key = 'direct') {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    if (!list.length) return;
    const jar = this.cookieJar(key);
    for (const line of list) {
      const m = /^\s*([^=;\s]+)=([^;]*)/.exec(line);
      if (!m) continue;
      // 求解器提供的签名 Cookie 是完整的一组，不能被验证页下发的半套 Cookie 覆盖。
      if (this.signature?.configured && SIGNATURE_COOKIE_NAMES.has(m[1])) continue;
      jar.set(m[1], m[2]);
    }
  }

  recordDetail(kind, now) {
    const challenged = kind === 'challenge' || kind === 'denied';
    if (this.detailPause) {
      if (!challenged) {
        this.recoverySuccesses = kind === 'ok' || kind === 'notfound' ? this.recoverySuccesses + 1 : 0;
        if (this.recoverySuccesses >= RECOVERY_SUCCESSES) {
          this.detailPause = null;
          if (this.rate.adaptive) this.rate.decrease(0, '详情页恢复后低速起步', this.rate.holdMs);
          this.saveDetailPause(null);
          this.log('详情页已连续正常响应，恢复调度');
        }
        return;
      }
    } else {
      this.detailResults.push({ t: now, challenged });
      while (this.detailResults.length > DETAIL_WINDOW || now - this.detailResults[0].t > PAUSE_MS) this.detailResults.shift();
      if (kind !== 'denied' && (!challenged || this.detailResults.filter(r => r.challenged).length < DETAIL_WINDOW / 2)) return;
    }
    const delay = this.detailPause ? Math.min(MAX_DETAIL_PAUSE_MS, this.detailPause.delay * 2) : PAUSE_MS;
    this.detailPause = { until: now + delay, delay };
    this.detailResults = [];
    this.recoverySuccesses = 0;
    this.slowStart('详情页访问受限');
    this.saveDetailPause(this.detailPause);
    this.log(`详情页访问受限（${kind}），暂停详情请求 ${delay / 60000} 分钟，保留待处理任务`);
  }

  slowStart(reason) {
    if (this.rate.adaptive) this.rate.decrease(0, reason, this.rate.holdMs);
    this.rejectPaused();
  }

  clearChallengeCookies(key) {
    const jar = this.cookieJars.get(key);
    if (!jar) return;
    // 保留 ttwid：它是把首访挑战率从约 65% 降到约 20% 的有效会话；
    // 只丢掉没有配套签名的 nonce/signature，避免下一次继续撞验证页。
    jar.delete('__ac_nonce');
    jar.delete('__ac_signature');
  }

  trackChallenge(source) {
    const now = Date.now();
    this.challengeEvents.push({ t: now, id: this.proxyKey(source) });
    while (this.challengeEvents.length && now - this.challengeEvents[0].t > this.poolChallengeWindowMs) {
      this.challengeEvents.shift();
    }
    const distinct = new Set(this.challengeEvents.map(event => event.id)).size;
    const needed = Math.min(3, source?.poolSize || 3);
    if (this.challengeEvents.length < this.poolChallengePauseThreshold || distinct < needed) return;

    const count = this.challengeEvents.length;
    this.challengeEvents = [];
    this.pausedUntil = now + PAUSE_MS;
    this.stats.challengePauses++;
    this.slowStart('代理池连续出现验证页');
    this.log(`代理池连续出现验证页（近 ${Math.round(this.poolChallengeWindowMs / 1000)} 秒 ${count} 次，${distinct} 个节点），暂停抓取 5 分钟`);
  }

  recordProxy(kind, latencyMs, message, feedback, cls, source, status) {
    const key = this.proxyKey(source);
    if (kind === 'challenge' || kind === 'denied') {
      this.clearChallengeCookies(key);
      this.trackChallenge(source);
    }
    const rotated = Boolean(this.reportProxyResult(source, { kind, status }));
    const ok = kind === 'ok' || kind === 'notfound';
    let poolExhausted = false;
    if (source?.mode === 'pool') {
      if (ok) this.poolConsecutiveRotations = 0;
      else if (rotated) {
        this.poolConsecutiveRotations++;
        if (this.poolConsecutiveRotations >= Math.max(2, source.poolSize || 1)) {
          poolExhausted = true;
          this.poolConsecutiveRotations = 0;
        }
      }
    }
    this.record(kind, latencyMs, message, feedback, cls, { poolMode: source?.mode === 'pool' && !poolExhausted });
  }

  async refreshSignature() {
    if (!this.signature?.configured) return false;
    return this.signature.refresh();
  }

  signatureSnapshot() {
    if (!this.signature) return { generation: 0, cookies: null };
    if (typeof this.signature.snapshot === 'function') return this.signature.snapshot();
    return { generation: this.signature.generation || 0, cookies: this.signature.cookies };
  }

  /** 记录一次结果：统计、速度控制、熔断 */
  record(kind, latencyMs, message, feedback = true, cls = 'all', { poolMode = false } = {}) {
    // 已知会被拒绝的实验性接口（官网搜索等）：不计入统计、不影响限速和熔断
    if (!feedback) {
      this.stats.probes = (this.stats.probes || 0) + 1;
      return;
    }
    const now = Date.now();
    const ok = kind === 'ok' || kind === 'notfound';
    // 代理池中的节点失败只说明该出口失败，不计入站点级熔断和限速。
    const poolFailure = poolMode && !ok;
    // 在途请求仍如实计数，但不让旧结果触发下一轮暂停。详情验证由独立窗口处理。
    const siteSample = !poolFailure && !this.paused(cls) &&
      !(cls === 'detail' && (kind === 'challenge' || kind === 'denied'));
    this.recent.push({ t: now, ok, siteSample });
    while (this.recent.length && now - this.recent[0].t >= PAUSE_MS) this.recent.shift();
    if (kind === 'ok') this.stats.ok++;
    else if (kind === 'notfound') this.stats.notFound++;
    else {
      this.stats.errors++;
      this.stats[kind] = (this.stats[kind] || 0) + 1;
      this.errorLog.unshift({ t: now, kind, message });
      this.errorLog.length = Math.min(this.errorLog.length, 30);
    }
    if (!poolFailure) this.rate.record(kind, latencyMs, cls);
    if (this.paused(cls)) return;
    if (!poolFailure && cls === 'detail') this.recordDetail(kind, now);
    if (!ok && siteSample) {
      const samples = this.recent.filter(x => x.siteSample && x.t >= this.pausedUntil);
      const failures = samples.filter(x => !x.ok).length;
      if (samples.length >= SITE_MIN_SAMPLES && failures / samples.length > 0.5) {
        this.pausedUntil = now + PAUSE_MS;
        this.slowStart('官网连续请求失败');
        this.log(`官网连续请求失败（近 5 分钟 ${failures}/${samples.length}），暂停抓取 5 分钟`);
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
        if (attempt >= retries || !isRetriable(error) || ['challenge', 'denied', 'invalid'].includes(error.kind) || this.closed) throw error;
        await sleep(1000 * (attempt + 1));
      }
    }
  }

  async once(url, { accept = 'text/html,application/xhtml+xml', headers = {}, maxBytes = 12 * 1024 * 1024, priority = 0, feedback = true, parse } = {}) {
    let target = new URL(url, this.site);
    const cls = target.pathname.split('/')[1] || 'home'; // detail / category / rank / sitemap / api …
    await this.acquire(priority, cls);
    const proxy = this.beginProxyRequest();
    const cookieKey = this.proxyKey(proxy);
    const isHtml = accept.includes('text/html');
    const started = Date.now();
    let signatureRetries = 0;
    let requestGeneration = 0;
    try {
      for (let hop = 0; hop < 5; hop++) {
        if (target.origin !== this.site.origin) throw new HttpError(`拒绝跳转到站外地址 ${target.origin}`, 400, 'client');
        this.stats.requests++;
        const snapshot = this.signatureSnapshot();
        requestGeneration = snapshot.generation;
        const cookie = this.cookieHeader(cookieKey, snapshot.cookies);
        const res = await this.request(target, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            'User-Agent': this.userAgent,
            Accept: accept,
            'Accept-Language': 'zh-CN,zh;q=0.9',
            Referer: `${this.site.origin}/`,
            'Sec-Ch-Ua': '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"',
            'Sec-Ch-Ua-Mobile': '?0',
            'Sec-Ch-Ua-Platform': '"Windows"',
            ...(isHtml
              ? { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1' }
              : { 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-origin' }),
            ...(cookie ? { Cookie: cookie } : {}),
            ...headers
          },
          ...(proxy?.dispatcher ? { dispatcher: proxy.dispatcher } : {})
        });
        this.storeCookies(res.headers, cookieKey);
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          await res.body?.cancel();
          target = new URL(res.headers.get('location'), target);
          continue;
        }
        const text = await res.text();
        const latency = Date.now() - started;
        if (text.length > maxBytes) {
          this.recordProxy('invalid', latency, '响应超过大小限制', feedback, cls, proxy, 413);
          throw new HttpError('响应过大', 413, 'invalid');
        }
        this.stats.bytes += text.length;
        // 404 是正常的“剧集已下架”业务结果，不轮转代理。
        if (res.status === 404) {
          this.recordProxy('notfound', latency, null, feedback, cls, proxy, res.status);
          return { status: res.status, text, url: target.toString(), latency };
        }
        if (res.status === 401 || (cls === 'detail' && res.status === 403)) {
          this.recordProxy('denied', latency, `HTTP ${res.status} ${target.pathname}`, feedback, cls, proxy, res.status);
          throw new HttpError(`官网拒绝访问 HTTP ${res.status}`, res.status, 'denied');
        }
        if (THROTTLE_STATUS.has(res.status)) {
          this.recordProxy('throttle', latency, `HTTP ${res.status} ${target.pathname}`, feedback, cls, proxy, res.status);
          throw new HttpError(`官网限流 HTTP ${res.status}`, res.status, 'throttle');
        }
        if (res.status >= 500) {
          this.recordProxy('server', latency, `官网返回 HTTP ${res.status}`, feedback, cls, proxy, res.status);
          throw new HttpError(`官网返回 HTTP ${res.status}`, res.status, 'server');
        }
        if (isChallengePage(text)) {
          if (this.signature?.configured && signatureRetries < 2) {
            signatureRetries++;
            const currentGeneration = this.signature.generation || 0;
            if (requestGeneration < currentGeneration) continue;
            if (await this.refreshSignature()) continue;
          }
          this.recordProxy('challenge', latency, `验证页 ${target.pathname}`, feedback, cls, proxy, res.status);
          throw new HttpError('官网返回反爬验证页', res.status, 'challenge');
        }
        if (res.status !== 200) {
          this.recordProxy('invalid', latency, `HTTP ${res.status} ${target.pathname}`, feedback, cls, proxy, res.status);
          throw new HttpError(`官网响应异常 HTTP ${res.status}`, res.status, 'invalid');
        }
        const result = { status: res.status, text, url: target.toString(), latency };
        if (parse) {
          try {
            result.parsed = parse(text);
          } catch (error) {
            this.recordProxy('invalid', latency, error.message, feedback, cls, proxy, 502);
            throw new HttpError(error.message, 502, 'invalid');
          }
        }
        this.recordProxy('ok', latency, null, feedback, cls, proxy, res.status);
        return result;
      }
      throw new HttpError('跳转次数过多', 508, 'client');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const timeout = error.name === 'TimeoutError' || error.name === 'AbortError';
      const kind = timeout ? 'timeout' : 'network';
      const message = timeout ? `请求超时 ${target.pathname}` : `网络错误 ${error.cause?.code || error.message}`;
      this.recordProxy(kind, Date.now() - started, message, feedback, cls, proxy, timeout ? 504 : 0);
      throw new HttpError(message, timeout ? 504 : 0, kind);
    } finally {
      this.release(cls);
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
    const signature = this.signature?.status() || null;
    return {
      ...this.stats,
      signatureRefreshes: signature?.stats?.successes ?? 0,
      signatureFailures: signature?.stats?.failures ?? 0,
      active: this.active,
      queued: this.waiting.length,
      currentRps: Math.round((lastMinute.length / 60) * 100) / 100,
      rate: this.rate.status(),
      pausedUntil: this.pausedUntil > now ? this.pausedUntil : 0,
      detailPausedUntil: this.detailPause?.until > now ? this.detailPause.until : 0,
      detailRecovering: Boolean(this.detailPause && this.detailPausedUntil <= now),
      signature,
      recentErrors: this.errorLog.slice(0, 10)
    };
  }
}

module.exports = { HttpClient, HttpError, RateController, isRetriable, isChallengePage, THROTTLE_STATUS };
