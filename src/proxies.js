'use strict';

const { randomUUID } = require('node:crypto');
const { Agent, ProxyAgent } = require('undici');
const { isChallengePage } = require('./http');

const KEY = 'http:proxies';
const CHECK_TARGET = 'https://example.com/';
const CHECK_TIMEOUT_MS = 8000;
const CHECK_CONCURRENCY = 8;
const DIRECT_ID = 'direct';
const MODES = new Set(['direct', 'fixed', 'pool']);
const ROTATE_KINDS = new Set(['server', 'throttle', 'challenge', 'denied', 'invalid', 'timeout', 'network']);

class ProxyInputError extends Error {}

function normalize(line, number) {
  const invalid = () => new ProxyInputError(`第 ${number} 行地址无效，请填写主机:端口或 HTTP(S) 代理地址，不含账号、路径和参数`);
  const match = /^(?:(https?):\/\/)?(\[[a-f\d:.]+\]|[a-z\d.-]+):(\d{1,5})\/?$/i.exec(line);
  if (!match || Number(match[3]) === 0) throw invalid();
  const url = URL.parse(`${match[1] || 'http'}://${match[2]}:${match[3]}`);
  if (!url || url.hostname.length > 253 || url.hostname.startsWith('.') || url.hostname.includes('..')) throw invalid();
  return `${url.protocol}//${url.hostname}:${Number(match[3])}`;
}

function parseLines(text) {
  if (typeof text !== 'string' || !text.trim()) throw new ProxyInputError('请输入代理地址');
  const urls = new Set();
  for (const [index, raw] of text.split(/\r\n?|\n/).entries()) {
    const line = raw.trim();
    if (line) urls.add(normalize(line, index + 1));
  }
  return urls;
}

function getUrl({ proxies }, id) {
  if (id === null || id === DIRECT_ID) return null;
  const proxy = proxies.find(item => item.id === id);
  if (!proxy) throw new ProxyInputError('代理不存在，请刷新后重试');
  return proxy.url;
}

function dispatcherFor(url) {
  return url === null ? new Agent() : new ProxyAgent(url);
}

function validateState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.proxies)) {
    throw new ProxyInputError('代理配置格式无效');
  }
  const mode = raw.mode ?? (raw.active === null ? 'direct' : 'fixed');
  if (!MODES.has(mode)) throw new ProxyInputError('代理连接模式无效');
  const active = raw.active ?? null;
  const ids = new Set();
  const urls = new Set();
  for (const [i, item] of raw.proxies.entries()) {
    if (!item || typeof item !== 'object' || !item.id || typeof item.id !== 'string' || item.id === DIRECT_ID ||
      normalize(item.url, i + 1) !== item.url) {
      throw new ProxyInputError(`代理配置第 ${i + 1} 项无效`);
    }
    if (ids.has(item.id) || urls.has(item.url)) throw new ProxyInputError(`代理配置第 ${i + 1} 项重复`);
    ids.add(item.id);
    urls.add(item.url);
  }
  const expectedOrder = new Set([DIRECT_ID, ...ids]);
  const fallbackOrder = mode === 'pool' ? [...ids, DIRECT_ID] : [DIRECT_ID, ...ids];
  const poolOrder = raw.poolOrder ?? fallbackOrder;
  if (!Array.isArray(poolOrder) || poolOrder.length !== expectedOrder.size ||
    new Set(poolOrder).size !== poolOrder.length || poolOrder.some(id => !expectedOrder.has(id))) {
    throw new ProxyInputError('代理池队列顺序无效');
  }
  let normalizedActive = raw.active ?? null;
  if (mode === 'pool' && !poolOrder.includes(normalizedActive)) normalizedActive = poolOrder[0];
  if (mode === 'direct' && normalizedActive !== null) throw new ProxyInputError('直连模式不能选择代理');
  if (mode === 'fixed' && (normalizedActive === null || !ids.has(normalizedActive))) {
    throw new ProxyInputError('固定代理模式下当前代理无效');
  }
  if (mode === 'pool' && !poolOrder.includes(normalizedActive)) {
    throw new ProxyInputError('代理池模式下当前队首无效');
  }
  return { mode, active: normalizedActive, proxies: raw.proxies, poolOrder };
}

class ProxySettings {
  constructor(store, { log = console.error, checkTarget = CHECK_TARGET, cookieHeader = () => '', autoRecheck = false } = {}) {
    this.store = store;
    this.log = log;
    this.checkTarget = checkTarget;
    this.cookieHeader = cookieHeader;
    this.autoRecheck = autoRecheck;
    this.activeEpoch = 0;
    const stored = store.getMeta(KEY, { mode: 'direct', active: null, proxies: [] }, { strict: true });
    // 不对损坏的配置自动改用直连，也不将非法地址交给客户端。
    this.current = validateState(stored);
    if (stored.mode !== this.current.mode || stored.active !== this.current.active ||
      JSON.stringify(stored.poolOrder) !== JSON.stringify(this.current.poolOrder)) {
      this.store.setMeta(KEY, this.current);
    }
    this.dispatchers = new Map();
    this.directDispatcher = null;
    this.poolCheck = store.getMeta('pool:lastCheck', null);
    this.failed = new Set(
      Array.isArray(this.poolCheck?.results)
        ? this.poolCheck.results
          .filter(result => !result.ok && this.current.poolOrder.includes(result.id))
          .map(result => result.id)
        : []
    );
    this.poolCheckPromise = null;
    if (this.current.mode === 'pool') {
      const next = this.headOf(this.current.poolOrder);
      const changed = next.active !== this.current.active ||
        next.poolOrder.some((id, index) => id !== this.current.poolOrder[index]);
      if (changed) {
        this.current = { ...this.current, ...next };
        this.store.setMeta(KEY, this.current);
      }
    }
  }

  state() {
    return this.current;
  }

  managementState() {
    return { ...this.current, check: this.poolCheck };
  }

  /** 公网状态页只读取连接模式和队列顺序，不暴露任何管理能力。 */
  publicStatus() {
    const active = this.current.mode === 'pool' ? this.current.active :
      this.current.mode === 'direct' ? DIRECT_ID : this.current.active;
    const entries = this.poolEntries();
    const currentIndex = entries.findIndex(item => item.id === active);
    return {
      mode: this.current.mode,
      active: this.current.active,
      currentPosition: currentIndex < 0 ? null : currentIndex + 1,
      total: entries.length,
      proxies: entries.map(({ id, url }, index) => ({ id, url, position: index + 1 })),
      check: this.poolCheck
    };
  }

  dispatcherFor(id) {
    if (id === null || id === DIRECT_ID) {
      if (!this.directDispatcher) this.directDispatcher = dispatcherFor(null);
      return this.directDispatcher;
    }
    let dispatcher = this.dispatchers.get(id);
    if (!dispatcher) {
      dispatcher = dispatcherFor(getUrl(this.current, id));
      this.dispatchers.set(id, dispatcher);
    }
    return dispatcher;
  }

  request(url, options = {}) {
    return fetch(url, { ...options, dispatcher: options.dispatcher || this.dispatcherFor(this.current.active) });
  }

  /** 为一次抓取请求固定使用当时的队首，响应返回后据此判断是否轮转。 */
  beginRequest() {
    const { mode, active, poolOrder } = this.current;
    return { mode, id: active, dispatcher: this.dispatcherFor(active), poolSize: poolOrder.length, epoch: this.activeEpoch };
  }

  /** 优先使用本轮未失败的节点；全部失败时回退到原队首，等待重新测速。 */
  headOf(order) {
    const active = order.find(id => !this.failed.has(id)) ?? order[0];
    return { active, poolOrder: [active, ...order.filter(id => id !== active)] };
  }

  recheckSoon() {
    if (!this.autoRecheck || this.poolCheckPromise) return;
    this.log('代理池本轮节点均已失败，自动重新测速排序');
    this.runPoolCheck().catch(error => this.log(`代理池自动测速失败：${error.message}`));
  }

  /** 只允许仍然位于队首的结果推动队列，避免同一节点的并发失败重复轮转。 */
  reportResult(source, { kind } = {}) {
    if (!source || source.mode !== 'pool' || this.current.mode !== 'pool' ||
      source.id !== this.current.active || source.epoch !== this.activeEpoch ||
      !ROTATE_KINDS.has(kind) || !this.current.poolOrder.length) {
      return false;
    }
    const remaining = this.current.poolOrder.filter(id => id !== source.id);
    this.failed.add(source.id);
    const allFailed = this.current.poolOrder.every(id => this.failed.has(id));
    if (allFailed && this.autoRecheck) {
      // 全部节点本轮都已失败：保留刚失败的节点等待复测，避免立即切到更早的失败节点。
      this.save({ ...this.current, active: source.id, poolOrder: [source.id, ...remaining] });
      this.recheckSoon();
      return true;
    }
    const next = this.headOf([...remaining, source.id]);
    this.save({ ...this.current, ...next });
    if (allFailed) this.recheckSoon();
    return true;
  }

  execute({ action, text, id }) {
    switch (action) {
      case 'add': return this.add(text);
      case 'select': return this.select(id);
      case 'pool': return this.usePool();
      case 'remove': return this.remove(id);
      case 'check': return this.check(id);
      default: throw new ProxyInputError('未知代理操作');
    }
  }

  save(next) {
    this.store.setMeta(KEY, next);
    this.current = next;
    this.activeEpoch++;
    return next;
  }

  add(text) {
    const urls = parseLines(text);
    for (const item of this.current.proxies) urls.delete(item.url);
    const additions = Array.from(urls, url => ({ id: randomUUID(), url }));
    const proxies = this.current.proxies.concat(additions);
    const poolOrder = this.current.poolOrder.concat(additions.map(item => item.id));
    if (additions.length) this.save({ ...this.current, proxies, poolOrder });
    return { ...this.current, added: additions.length };
  }

  remove(id) {
    if (id === null || id === DIRECT_ID || id === this.current.active) {
      throw new ProxyInputError('不能删除直连或正在使用的代理');
    }
    getUrl(this.current, id);
    this.failed.delete(id);
    const next = this.save({
      ...this.current,
      proxies: this.current.proxies.filter(item => item.id !== id),
      poolOrder: this.current.poolOrder.filter(item => item !== id)
    });
    const dispatcher = this.dispatchers.get(id);
    if (dispatcher) {
      this.dispatchers.delete(id);
      this.retire(dispatcher);
    }
    return next;
  }

  select(id) {
    const target = id === null ? DIRECT_ID : id;
    getUrl(this.current, target);
    const mode = target === DIRECT_ID ? 'direct' : 'fixed';
    const active = mode === 'direct' ? null : target;
    if (this.current.mode === mode && this.current.active === active) return this.current;
    return this.save({ ...this.current, mode, active });
  }

  usePool() {
    return this.save({ ...this.current, mode: 'pool', ...this.headOf(this.current.poolOrder) });
  }

  retire(dispatcher) {
    // 让切换前已发出的请求完成。
    dispatcher.close().catch(error => this.log(`关闭旧连接失败：${error.message}`));
  }

  poolEntries() {
    const byId = new Map(this.current.proxies.map(item => [item.id, item]));
    return this.current.poolOrder.map(id => id === DIRECT_ID
      ? { id: DIRECT_ID, url: '直连', direct: true }
      : { ...byId.get(id), direct: false });
  }

  async check(id) {
    const url = getUrl(this.current, id);
    const dispatcher = dispatcherFor(url);
    const start = Date.now();
    try {
      const cookie = this.cookieHeader();
      const checkOrigin = new URL(this.checkTarget).origin;
      const res = await fetch(this.checkTarget, {
        method: 'GET',
        redirect: 'manual',
        dispatcher,
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: `${checkOrigin}/`,
          ...(cookie ? { Cookie: cookie } : {})
        }
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) return { ok: false, latencyMs, error: `HTTP ${res.status}` };
      const text = await res.text();
      if (isChallengePage(text)) return { ok: false, latencyMs, error: '反爬验证页' };
      return { ok: true, latencyMs };
    } catch (error) {
      const reason = error.name === 'TimeoutError' ? '连接超时' : (error.cause?.code || error.message);
      return { ok: false, latencyMs: Date.now() - start, error: reason };
    } finally {
      await dispatcher.destroy();
    }
  }

  /**
   * 检测代理池中的直连和全部代理，并把成功节点按延迟从低到高排序。
   * 失败节点保持原来的相对顺序，统一放到成功节点之后。
   */
  async runPoolCheck({ concurrency = CHECK_CONCURRENCY, onProgress = () => {} } = {}) {
    if (this.poolCheckPromise) return this.poolCheckPromise;
    const run = this.performPoolCheck(concurrency, onProgress);
    this.poolCheckPromise = run;
    try {
      return await run;
    } finally {
      if (this.poolCheckPromise === run) this.poolCheckPromise = null;
    }
  }

  async performPoolCheck(concurrency, onProgress) {
    const entries = this.poolEntries();
    const startedAt = Date.now();
    const check = {
      running: true,
      startedAt,
      finishedAt: null,
      total: entries.length,
      done: 0,
      success: 0,
      failed: 0,
      current: [],
      results: []
    };
    this.poolCheck = check;
    const originalIndex = new Map(entries.map((entry, index) => [entry.id, index]));
    let cursor = 0;
    const workers = Math.min(entries.length, Math.max(1, Number(concurrency) || CHECK_CONCURRENCY));
    const worker = async () => {
      while (cursor < entries.length) {
        const entry = entries[cursor++];
        check.current.push(entry.url);
        const result = await this.check(entry.id);
        check.current = check.current.filter(url => url !== entry.url);
        check.done++;
        if (result.ok) check.success++;
        else check.failed++;
        check.results.push({ id: entry.id, url: entry.url, ...result });
        onProgress(`代理测速 ${check.done}/${check.total} · 成功 ${check.success} · 失败 ${check.failed}`);
      }
    };
    await Promise.all(Array.from({ length: workers }, () => worker()));

    const resultById = new Map(check.results.map(result => [result.id, result]));
    const present = this.current.poolOrder;
    const ranked = present.filter(id => resultById.has(id)).sort((a, b) => {
      const left = resultById.get(a);
      const right = resultById.get(b);
      if (left.ok !== right.ok) return left.ok ? -1 : 1;
      if (left.ok && left.latencyMs !== right.latencyMs) return left.latencyMs - right.latencyMs;
      return originalIndex.get(a) - originalIndex.get(b);
    });
    const addedDuringCheck = present.filter(id => !resultById.has(id));
    const poolOrder = ranked.concat(addedDuringCheck);
    this.failed = new Set(
      check.results.filter(result => !result.ok && poolOrder.includes(result.id)).map(result => result.id)
    );
    const next = this.current.mode === 'pool'
      ? this.headOf(poolOrder)
      : { active: this.current.active, poolOrder };
    check.running = false;
    check.finishedAt = Date.now();
    check.poolOrder = next.poolOrder;
    check.active = next.active;
    this.save({ ...this.current, active: next.active, poolOrder: next.poolOrder });
    this.store.setMeta('pool:lastCheck', check);
    this.log(`代理池测速完成：${check.success} 成功，${check.failed} 失败，用时 ${Math.round((check.finishedAt - startedAt) / 1000)} 秒`);
    return check;
  }

  close() {
    const dispatchers = [...this.dispatchers.values()];
    this.dispatchers.clear();
    if (this.directDispatcher) dispatchers.push(this.directDispatcher);
    this.directDispatcher = null;
    return Promise.all(dispatchers.map(dispatcher => dispatcher.close()));
  }
}

module.exports = { ProxySettings, ProxyInputError };
