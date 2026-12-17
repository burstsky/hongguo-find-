'use strict';
/**
 * 抓取任务：
 *  crawlRanks      官网 20 个榜单（7 种榜 × 全部/漫剧/真人剧/AI剧），每个最多 100 名 → 榜单快照
 *  crawlCategories 官网分类（漫剧/真人剧/AI剧 × 全部题材，每个筛选最多 800 部）→ 活跃剧的每日指标
 *  syncSitemap     官网站点地图（全部剧集编号，约 70 万）→ 待抓详情队列（全量补库）
 *  fetchDetail     详情页 → 上线时间、官方系列编号、已上线季数、原著、相关作品
 *  discoverGroup   某系列的季没找全时（已找到 < 官网“已上线 N 季”），寻找缺失的季
 *  computeDeltas   用每日指标快照计算日增、近 7 天增量
 *
 * 失败处理（500/503/429/403/444/超时/网络错误）：
 *  - 定时任务里的页面：先跳过，等本轮其它页面全部抓完，再按 15 秒 → 1 分钟 → 4 分钟退避重试；
 *  - 详情页队列：挪到同优先级队尾，按 30 秒起翻倍的指数退避再抓（见 db.js queueRetry）。
 * 全程不请求任何图片。
 */
const { parseDetail, parseRank, parseCategory, parseSitemapIndex, parseSitemap, parseSearchResult } = require('./parse');
const { bjDay, dayAdd, parseBoardDay, idTimeSec, sleep } = require('./util');
const { baseKey, groupTitle, parseTitle } = require('./season');
const { HttpError, isRetriable } = require('./http');

const BOARDS = [
  { board: 'hot', name: '热播榜', kinds: ['all', 'comic', 'real', 'ai'], metric: '热度', desc: '按红果内观看、互动等综合热度排序' },
  { board: 'prestige', name: '臻果榜', kinds: ['all'], metric: '评分', desc: '已开分真人剧按评分排序' },
  { board: 'subscribe', name: '预约榜', kinds: ['all'], metric: '期待值', desc: '待上线剧按预约/期待值排序' },
  { board: 'new', name: '新剧榜', kinds: ['all', 'comic', 'real', 'ai'], metric: '热度', desc: '上架 3 天内的剧按热度排序' },
  { board: 'hot-search', name: '热搜榜', kinds: ['all', 'comic', 'real', 'ai'], metric: '热搜', desc: '按搜索热度排序' },
  { board: 'must-watch', name: '必看榜', kinds: ['all', 'real', 'ai'], metric: '最高热度', desc: '2025 年后的剧按历史最高热度排序' },
  { board: 'followed', name: '收藏榜', kinds: ['all', 'real', 'ai'], metric: '收藏', desc: '按累计收藏人数排序' }
];
const KIND_NAMES = { all: '全部', comic: '漫剧', real: '真人剧', ai: 'AI剧' };
const CATEGORY_SLUGS = { comic: 'comic-drama', real: 'real-drama', ai: 'ai-drama' };
const PRIO = { user: 2, job: 1, background: 0 };

const boardSlug = (board, kind) => (kind === 'all' ? `${board}-drama` : `${board}-${kind}-drama`);
const yieldLoop = () => new Promise(resolve => setImmediate(resolve));

class Crawler {
  constructor({ store, http, config, log = () => {} }) {
    this.store = store;
    this.http = http;
    this.config = config;
    this.log = log;
    this.discoverAt = new Map();
    this.apiOffUntil = { relatedWorks: 0, search: 0 };
    this.detailStats = { ok: 0, offline: 0, failed: 0, requeued: 0 };
  }

  // ------------------------------------------------------------------ 定时任务的页面调度

  /**
   * 并发抓一批页面（任务内部的小队列）。
   * 每个 task = { path, accept?, label?, handle(res) }，handle 可以返回后续要抓的 task 数组（例如第 1 页得知总页数后再排后面的页）。
   * 失败且值得重试的页面放到本轮最后：其它页面全部抓完后，按 jobRetryDelays 退避，再整批重试。
   */
  async runQueue(tasks, { label = '', concurrency = this.config.jobConcurrency || 6, onProgress = () => {} } = {}) {
    const delays = this.config.jobRetryDelays || [15e3, 60e3, 240e3];
    let queue = [...tasks];
    let deferred = [];
    const failed = [];
    let done = 0;
    let round = 0;
    for (;;) {
      await new Promise((resolve, reject) => {
        let active = 0;
        let paused;
        const next = () => {
          if (paused || this.http.pausedUntil > Date.now()) {
            if (active === 0) reject(paused || new HttpError('官网访问已暂停', 503, 'paused'));
            return;
          }
          if (!queue.length && active === 0) return resolve();
          while (active < concurrency && queue.length) {
            const task = queue.shift();
            active++;
            this.http.get(task.path, { accept: task.accept, priority: PRIO.job })
              .then(res => task.handle(res))
              .then(more => {
                done++;
                if (Array.isArray(more) && more.length) queue.push(...more);
              })
              .catch(error => {
                if (error.kind === 'paused') paused = error;
                else if (isRetriable(error) && !['challenge', 'denied'].includes(error.kind)) deferred.push(task);
                else {
                  failed.push({ path: task.path, error: error.message });
                  this.log(`${label}页面失败（不重试）${task.path}：${error.message}`);
                }
              })
              .finally(() => {
                active--;
                onProgress(`${label} 已完成 ${done} 页${queue.length ? `，待抓 ${queue.length}` : ''}${deferred.length ? `，${deferred.length} 页待重试` : ''}`);
                next();
              });
          }
        };
        next();
      });
      if (!deferred.length) break;
      if (round >= delays.length) {
        for (const task of deferred) failed.push({ path: task.path, error: '多次重试仍失败' });
        this.log(`${label}有 ${deferred.length} 个页面重试 ${delays.length} 轮仍失败，本次跳过`);
        break;
      }
      const wait = delays[round++];
      onProgress(`${label}：${deferred.length} 个页面失败，${Math.round(wait / 1000)} 秒后重试（第 ${round}/${delays.length} 轮）`);
      await sleep(wait);
      queue = deferred;
      deferred = [];
    }
    return { done, failed };
  }

  // ------------------------------------------------------------------ 详情页

  async fetchDetail(id, { reason = 'manual' } = {}) {
    id = String(id);
    if (!/^\d{6,30}$/.test(id)) throw new HttpError('无效的剧集编号', 400, 'client');
    const user = reason === 'user';
    const res = await this.http.get(`/detail?series_id=${id}`, {
      priority: user ? PRIO.user : PRIO.background, retries: user ? 1 : 0,
      parse: text => parseDetail(text, id)
    });
    return this.ingestDetail(id, res, reason);
  }

  /** 把详情页响应写入数据库（也供速度测试复用） */
  ingestDetail(id, res, reason = 'manual') {
    const now = Date.now();
    const store = this.store;
    if (res.status === 404) return this.offline(id, now);
    if (res.status !== 200) throw new HttpError(`详情页 HTTP ${res.status}`, res.status, res.status >= 500 ? 'server' : 'client');
    const detail = res.parsed === undefined ? parseDetail(res.text, id) : res.parsed;
    if (!detail) return this.offline(id, now);
    store.tx(() => {
      const oldKey = store.groupKeyOfId(id);
      store.upsertFromDetail(detail, now);
      store.addStats(bjDay(now), id, detail);
      const newKey = store.groupKeyOfId(id);
      if (oldKey && oldKey !== newKey) store.recomputeGroup(oldKey, now);
      store.recomputeGroup(newKey, now);
      // 同系列的“相关作品”（前 6 部）加入待抓取，用于发现其它季；剧名相近的大概率是同系列的季，优先核实
      if (detail.groupId) {
        const known = store.prep('SELECT detail_at FROM series WHERE id = @id');
        const myKey = baseKey(parseTitle(detail.name).base);
        for (const r of detail.related) {
          if (known.get({ id: r.id })?.detail_at) continue;
          const key = baseKey(parseTitle(r.name).base);
          const n = Math.min(myKey.length, key.length, 6);
          const likely = n >= 3 && myKey.slice(0, n) === key.slice(0, n);
          store.enqueue(r.id, likely ? 91 : 75, likely ? 'group' : 'related', now);
        }
      }
    });
    this.detailStats.ok++;
    if (detail.groupId && detail.groupOfficial > 1 && reason !== 'sitemap') {
      this.discoverGroup(detail.groupId).catch(error => this.log(`补季失败 ${detail.name}：${error.message}`));
    }
    return { status: 'ok', detail };
  }

  offline(id, now) {
    const store = this.store;
    store.tx(() => {
      const oldKey = store.groupKeyOfId(id);
      store.markOffline(id, now);
      if (oldKey) store.recomputeGroup(oldKey, now);
    });
    this.detailStats.offline++;
    return { status: 'offline' };
  }

  /** 季没找全时补找：库内同名候选 → 官网相关作品接口 → 官网搜索（后两者官网目前会拒绝，失败自动停用 12 小时） */
  async discoverGroup(groupId, { force = false } = {}) {
    const store = this.store;
    const now = Date.now();
    const members = store.groupMembers(groupId);
    if (!members.length) return { found: 0, official: null, candidates: 0 };
    const online = members.filter(m => !m.offline);
    const official = Math.max(0, ...members.map(m => m.group_official || 0)) || null;
    if (!force && official && online.length >= official) return { complete: true, found: online.length, official, candidates: 0 };
    // 本地候选每次都查（很便宜）；访问官网接口的补查按系列限频
    const last = this.discoverAt.get(groupId) || 0;
    const allowRemote = force || now - last >= (this.config.groupDiscoverHours || 6) * 3600e3;
    if (allowRemote) this.discoverAt.set(groupId, now);

    const memberIds = new Set(members.map(m => m.id));
    const keys = new Set(members.map(m => m.base_key).filter(k => k && k.length >= 2));
    const candidates = new Set();
    // 1) 本地库：剧名去掉季号后相同、互为前缀，且还没核实过系列编号的剧
    const exact = store.prep('SELECT id FROM series WHERE base_key = @k AND detail_at IS NULL LIMIT 60');
    const prefix = store.prep('SELECT id FROM series WHERE base_key > @k AND base_key < @hi AND detail_at IS NULL LIMIT 60');
    for (const k of keys) {
      for (const r of exact.all({ k })) candidates.add(r.id);
      if (k.length >= 4) for (const r of prefix.all({ k, hi: `${k}\uffff` })) candidates.add(r.id);
      for (let len = 4; len < k.length; len++) for (const r of exact.all({ k: k.slice(0, len) })) candidates.add(r.id);
    }
    const similar = name => {
      const k = baseKey(name);
      for (const mk of keys) {
        const n = Math.min(mk.length, k.length, 6);
        if (n >= 3 && mk.slice(0, n) === k.slice(0, n)) return true;
      }
      return false;
    };
    // 这两个接口官网目前会拒绝程序访问；它们的失败不计入自适应限速（feedback: false）
    const apiOptions = { headers: { 'X-Xs-From-Web': '1', 'Content-Type': 'application/json' }, retries: 0, feedback: false, priority: PRIO.background };
    // 2) 官网网页“相关作品”的补充接口（与官网前端调用方式一致）
    if (allowRemote && this.apiOffUntil.relatedWorks < now) {
      this.apiOffUntil.relatedWorks = now + 120000; // 请求进行中，避免并发重复尝试
      try {
        const anchor = online[0] || members[0];
        const exclude = [...memberIds].filter(x => x !== anchor.id).slice(0, 40).join(',');
        const res = await this.http.getJson(`/api/detail/related-works?aid=8662&series_id=${anchor.id}&exclude_ids=${encodeURIComponent(exclude)}`, apiOptions);
        const list = res.status === 200 && Array.isArray(res.json?.relatedDramas) ? res.json.relatedDramas : null;
        if (!list) throw new Error(`HTTP ${res.status}`);
        for (const r of list) if (/^\d{6,}$/.test(String(r?.series_id || ''))) candidates.add(String(r.series_id));
        this.apiOffUntil.relatedWorks = 0;
      } catch (error) {
        this.apiOffUntil.relatedWorks = now + 12 * 3600e3;
        this.log(`官网相关作品接口暂不可用（${error.message}），12 小时内改用其它方式补季`);
      }
    }
    // 3) 官网搜索
    if (allowRemote && this.apiOffUntil.search < now) {
      this.apiOffUntil.search = now + 120000;
      try {
        const query = groupTitle(online.length ? online : members);
        const res = await this.http.getJson(`/api/search/result?aid=8662&query=${encodeURIComponent(query)}&page=1`, apiOptions);
        if (res.status !== 200 || !Array.isArray(res.json?.searchList)) throw new Error(res.json?.code || `HTTP ${res.status}`);
        for (const r of parseSearchResult(res.json)) if (similar(r.name)) candidates.add(r.id);
        this.apiOffUntil.search = 0;
      } catch (error) {
        this.apiOffUntil.search = now + 12 * 3600e3;
        this.log(`官网搜索接口暂不可用（${error.message}），12 小时内不再尝试`);
      }
    }
    let queued = 0;
    for (const id of candidates) {
      if (memberIds.has(id)) continue;
      const row = store.getSeries(id);
      if (row?.detail_at && row.group_id !== String(groupId) && now - row.detail_at < 86400e3) continue;
      store.enqueue(id, 91, 'group', now);
      queued++;
    }
    return { found: online.length, official, candidates: queued };
  }

  // ------------------------------------------------------------------ 榜单

  async crawlRanks({ onProgress = () => {} } = {}) {
    const store = this.store;
    const now = Date.now();
    const today = bjDay(now);
    const unavailable = store.getMeta('rank:unavailable', {});
    const boards = new Map(); // slug → { b, kind, updatedText, totalPages, pages: Map(page → items), saved }
    let saved = 0;
    let entries = 0;

    // 一个榜单的所有页到齐就立刻入库，不等其它榜单（失败页的重试不会拖住已经完整的榜单）
    const finalize = (slug, entry, final = false) => {
      if (entry.saved) return;
      const missing = entry.totalPages - entry.pages.size;
      if (!entry.totalPages || (missing > 0 && !final)) return;
      const items = [...entry.pages.values()].flat();
      if (!items.length) return;
      entry.saved = true;
      const { b, kind } = entry;
      const seen = new Set();
      const unique = items.filter(x => !seen.has(x.rank) && seen.add(x.rank)).sort((a, b2) => a.rank - b2.rank);
      const day = parseBoardDay(entry.updatedText, now) || today;
      // 有页面最终没抓到时，不用残缺数据覆盖同一榜日已有的更完整快照（下次定时抓取会再补）
      const existing = store.prep('SELECT count FROM rank_days WHERE board = @board AND kind = @kind AND day = @day').get({ board: b.board, kind, day });
      const keepExisting = missing > 0 && existing && existing.count > unique.length;
      if (keepExisting) this.log(`榜单 ${slug} 本次不完整（${unique.length} 条），保留已有的 ${existing.count} 条快照`);
      store.tx(() => {
        if (!keepExisting) store.saveRank(b.board, kind, day, entry.updatedText, unique, now);
        const check = store.prep('SELECT detail_at FROM series WHERE id = @id');
        for (const it of unique) {
          store.upsertFromList({ ...it, name: it.title, type: it.type || (kind === 'all' ? null : kind), tags: it.genres }, { typeSrc: 3, now });
          store.addStats(today, it.id, it);
          const row = check.get({ id: it.id });
          // 热播榜（全部）最先核实，其它榜单其次
          if (!row?.detail_at || now - row.detail_at > 20 * 3600e3) store.enqueue(it.id, b.board === 'hot' && kind === 'all' ? 92 : 90, 'rank', now);
        }
        store.recomputeGroupsForIds(unique.map(x => x.id), now);
      });
      saved++;
      entries += unique.length;
    };

    const pageTask = (slug, page) => ({
      path: `/rank/${slug}${page > 1 ? `?page=${page}` : ''}`,
      handle: res => {
        const entry = boards.get(slug);
        if (res.status === 404) {
          if (page === 1) unavailable[slug] = now + 7 * 86400e3;
          return;
        }
        const parsed = parseRank(res.text);
        if (!parsed) throw new HttpError(`榜单 ${slug} 第 ${page} 页解析失败`, 0, 'server');
        entry.pages.set(page, parsed.items);
        const more = [];
        if (page === 1) {
          entry.updatedText = parsed.updatedText;
          entry.totalPages = Math.min(10, parsed.totalPages);
          for (let p = 2; p <= entry.totalPages; p++) more.push(pageTask(slug, p));
        }
        finalize(slug, entry);
        return more;
      }
    });
    const tasks = [];
    for (const b of BOARDS) {
      for (const kind of b.kinds) {
        const slug = boardSlug(b.board, kind);
        if ((unavailable[slug] || 0) > now) continue;
        boards.set(slug, { b, kind, updatedText: '', totalPages: 0, pages: new Map(), saved: false });
        tasks.push(pageTask(slug, 1));
      }
    }
    await this.runQueue(tasks, { label: '榜单', onProgress });
    for (const [slug, entry] of boards) finalize(slug, entry, true);
    store.setMeta('rank:unavailable', unavailable);
    return { boards: saved, entries };
  }

  // ------------------------------------------------------------------ 分类列表

  ingestCategory(parsed, type, now) {
    const store = this.store;
    const today = bjDay(now);
    const refreshMs = 7 * 86400e3;
    store.tx(() => {
      const check = store.prep('SELECT detail_at, base_key, group_id FROM series WHERE id = @id');
      const sibling = store.prep('SELECT 1 AS x FROM series WHERE base_key = @k AND group_id IS NOT NULL LIMIT 1');
      for (const it of parsed.items) {
        store.upsertFromList({ ...it, type: it.type || type }, { typeSrc: 3, castOverride: true, now });
        store.addStats(today, it.id, it);
        const row = check.get({ id: it.id });
        if (!row?.detail_at || now - row.detail_at > refreshMs) {
          // 剧名像某个已知多季系列的一季：优先核实，尽快并入系列
          const likelySeason = !row?.group_id && row?.base_key && sibling.get({ k: row.base_key });
          store.enqueue(it.id, likelySeason ? 91 : 60, likelySeason ? 'group' : 'category', now);
        }
      }
      store.recomputeGroupsForIds(parsed.items.map(x => x.id), now);
    });
  }

  async crawlCategories({ types = ['comic', 'real', 'ai'], genres = null, maxPages = this.config.categoryMaxPages, onProgress = () => {} } = {}) {
    let pages = 0;
    let items = 0;
    const pagePath = (slug, genre, page) => `/category/${slug}${genre ? `/${genre}` : ''}${page > 1 ? `?page=${page}` : ''}`;
    const pageTask = (type, genre, page, isRoot = false) => ({
      path: pagePath(CATEGORY_SLUGS[type], genre, page),
      handle: res => {
        if (res.status !== 200) return;
        const parsed = parseCategory(res.text);
        if (!parsed) throw new HttpError(`分类页解析失败 ${type}/${genre}/${page}`, 0, 'server');
        this.ingestCategory(parsed, type, Date.now());
        pages++;
        items += parsed.items.length;
        const more = [];
        if (page === 1 && parsed.items.length) {
          for (let p = 2; p <= Math.min(parsed.totalPages, maxPages); p++) more.push(pageTask(type, genre, p));
        }
        // 每个类型的首页带有题材列表：据此排上各题材的第 1 页
        if (isRoot) {
          if (parsed.genres.length) this.store.setMeta(`genres:${type}`, parsed.genres);
          for (const g of genres || parsed.genres.map(x => x.slug)) if (g) more.push(pageTask(type, g, 1));
        }
        return more;
      }
    });
    const result = await this.runQueue(types.map(type => pageTask(type, '', 1, true)), { label: '分类列表', onProgress });
    return { pages, items, failedPages: result.failed.length };
  }

  // ------------------------------------------------------------------ 站点地图

  refreshDue(row, now) {
    if (!row?.detail_at) return true;
    const born = row.first_visible || row.id_time || 0;
    const ageDays = born ? (now / 1000 - born) / 86400 : 9999;
    const days = ageDays <= 30 ? this.config.refreshDays.recent : ageDays <= 180 ? this.config.refreshDays.mid : this.config.refreshDays.old;
    return now - row.detail_at > days * 86400e3;
  }

  async ingestSitemap(rows) {
    const store = this.store;
    const recentSec = 45 * 86400;
    let added = 0;
    let changed = 0;
    const getSm = store.prep('SELECT lastmod FROM sitemap_ids WHERE id = @id');
    const putSm = store.prep('INSERT INTO sitemap_ids (id, lastmod) VALUES (@id, @lastmod) ON CONFLICT(id) DO UPDATE SET lastmod = excluded.lastmod');
    const getRow = store.prep('SELECT detail_at, first_visible, id_time FROM series WHERE id = @id');
    for (let start = 0; start < rows.length; start += 5000) {
      const now = Date.now();
      store.tx(() => {
        for (const r of rows.slice(start, start + 5000)) {
          const prev = getSm.get({ id: r.id });
          if (prev && prev.lastmod === r.lastmod) continue;
          putSm.run(r);
          const row = getRow.get({ id: r.id });
          if (!row?.detail_at) {
            const born = idTimeSec(r.id) || 0;
            const recent = now / 1000 - born < recentSec;
            if (recent || this.config.backfillEnabled) store.enqueue(r.id, recent ? 50 : 10, 'sitemap', now);
            added++;
          } else if (prev && this.refreshDue(row, now)) {
            store.enqueue(r.id, 20, 'sitemap-changed', now);
            changed++;
          }
        }
      });
      await yieldLoop();
    }
    return { added, changed };
  }

  async syncSitemap({ onProgress = () => {} } = {}) {
    const store = this.store;
    const accept = 'application/xml,text/xml';
    let files = 0;
    let ids = 0;
    let added = 0;
    let changed = 0;
    const fileTask = url => ({
      path: url,
      accept,
      handle: async res => {
        if (res.status !== 200) return;
        const rows = parseSitemap(res.text);
        const r = await this.ingestSitemap(rows);
        files++;
        ids += rows.length;
        added += r.added;
        changed += r.changed;
      }
    });
    const indexTask = {
      path: '/sitemap/hongguoduanju/index.xml',
      accept,
      handle: res => {
        if (res.status !== 200) throw new HttpError(`站点地图索引 HTTP ${res.status}`, res.status, 'client');
        const list = parseSitemapIndex(res.text);
        if (!list.length) throw new HttpError('站点地图索引为空', 0, 'server');
        return list.map(fileTask);
      }
    };
    const result = await this.runQueue([indexTask], { label: '站点地图', concurrency: 3, onProgress });
    store.setMeta('sitemap:total', store.prep('SELECT COUNT(*) AS n FROM sitemap_ids').get().n);
    if (!files && result.failed.length) throw new Error('站点地图全部抓取失败');
    return { files, ids, added, changed, failedFiles: result.failed.length };
  }

  // ------------------------------------------------------------------ 日增 / 近 7 天增量

  async computeDeltas(day = bjDay()) {
    const store = this.store;
    const rows = store.prep('SELECT id, heat, favorites, likes FROM stats WHERE day = @day').all({ day });
    const prev1 = store.prep('SELECT heat, favorites, likes FROM stats WHERE id = @id AND day < @day AND day >= @min ORDER BY day DESC LIMIT 1');
    const prev7 = store.prep('SELECT heat, favorites, likes FROM stats WHERE id = @id AND day <= @d7 AND day >= @min7 ORDER BY day DESC LIMIT 1');
    const first7 = store.prep('SELECT heat, favorites, likes FROM stats WHERE id = @id AND day > @d7 AND day < @day ORDER BY day ASC LIMIT 1');
    const update = store.prep('UPDATE series SET heat_d1 = @hd1, fav_d1 = @fd1, like_d1 = @ld1, heat_d7 = @hd7, fav_d7 = @fd7, like_d7 = @ld7, delta_day = @day WHERE id = @id');
    const min = dayAdd(day, -3);
    const d7 = dayAdd(day, -7);
    const min7 = dayAdd(day, -10);
    const diff = (a, b) => (a != null && b != null ? a - b : null);

    // 先清掉不是今天的旧增量，避免把过期的“日增”算进合并结果
    const stale = store.prep('SELECT id FROM series WHERE delta_day IS NOT NULL AND delta_day < @day').all({ day }).map(r => r.id);
    store.prep('UPDATE series SET heat_d1 = NULL, fav_d1 = NULL, like_d1 = NULL, heat_d7 = NULL, fav_d7 = NULL, like_d7 = NULL, delta_day = NULL WHERE delta_day IS NOT NULL AND delta_day < @day').run({ day });

    for (let start = 0; start < rows.length; start += 2000) {
      store.tx(() => {
        for (const r of rows.slice(start, start + 2000)) {
          const p1 = prev1.get({ id: r.id, day, min });
          const p7 = prev7.get({ id: r.id, d7, min7 }) || first7.get({ id: r.id, d7, day });
          update.run({
            id: r.id,
            day,
            hd1: diff(r.heat, p1?.heat),
            fd1: diff(r.favorites, p1?.favorites),
            ld1: diff(r.likes, p1?.likes),
            hd7: diff(r.heat, p7?.heat),
            fd7: diff(r.favorites, p7?.favorites),
            ld7: diff(r.likes, p7?.likes)
          });
        }
      });
      await yieldLoop();
    }
    const ids = [...new Set([...stale, ...rows.map(r => r.id)])];
    for (let start = 0; start < ids.length; start += 1000) {
      store.tx(() => store.recomputeGroupsForIds(ids.slice(start, start + 1000)));
      await yieldLoop();
    }
    store.setMeta('deltas:day', day);
    return { day, series: rows.length };
  }

  async backfillLikeDeltas() {
    const store = this.store;
    if (store.getMeta('deltas:likes-v1', false)) return null;
    const latest = store.prep('SELECT MAX(day) AS day FROM stats').get()?.day;
    if (!latest) return null;
    const result = await this.computeDeltas(latest);
    store.setMeta('deltas:likes-v1', true);
    return result;
  }
}

/**
 * 后台不停抓取详情页（按优先级：用户打开 > 榜单 > 补季 > 相关作品 > 分类 > 新剧 > 老剧补库）。
 * 并发数只是“同时等待的名额”，真实速度由 HttpClient 的自适应限速决定。
 * 失败的剧立刻挪到同优先级队尾并退避，工作线程马上去抓下一部，不会卡住。
 */
class DetailWorker {
  static IDLE_POLL_MS = 3000;

  constructor(crawler, { workers = 64, log = () => {} } = {}) {
    this.crawler = crawler;
    this.store = crawler.store;
    this.workers = workers;
    this.log = log;
    this.running = false;
    this.inflight = 0;
    this.nextScanAt = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < this.workers; i++) this.loop();
  }

  stop() {
    this.running = false;
  }

  get pausedUntil() {
    const http = this.crawler.http;
    return Math.max(http?.pausedUntil || 0, http?.detailPausedUntil || 0);
  }

  next(now = Date.now()) {
    if (this.pausedUntil > now || this.nextScanAt > now) return null;
    if (this.crawler.http?.detailPause && this.inflight) return null;
    const minPriority = this.crawler.config.backfillEnabled ? 0 : 11;
    const [job] = this.store.leaseQueue(1, now, minPriority);
    // 每次空扫只允许一个工作线程查询数据库，其余线程等到同一个检查时间。
    if (!job) this.nextScanAt = now + DetailWorker.IDLE_POLL_MS;
    return job || null;
  }

  async loop() {
    while (this.running) {
      let job;
      try {
        job = this.next();
      } catch (error) {
        this.log(`读取抓取队列失败：${error.message}`);
        await sleep(5000);
        continue;
      }
      if (!job) {
        const remaining = this.nextScanAt - Date.now();
        await sleep(remaining > 0 ? remaining : DetailWorker.IDLE_POLL_MS);
        continue;
      }
      this.inflight++;
      try {
        await this.crawler.fetchDetail(job.id, { reason: job.reason });
        this.store.queueDone(job.id, job);
      } catch (error) {
        if (!this.running) break;
        if (error.kind !== 'paused') this.crawler.detailStats.failed++;
        if (['paused', 'challenge', 'denied'].includes(error.kind)) {
          const message = error.kind === 'paused' ? null : error.message;
          if (this.store.queueDefer(job, this.pausedUntil, message)) this.crawler.detailStats.requeued++;
          continue;
        }
        if (isRetriable(error)) {
          // 500/503/限流/超时等：挪到同优先级队尾，指数退避后再抓
          if (this.store.queueRetry(job.id, job.attempts + 1, Date.now(), error.message, job)) this.crawler.detailStats.requeued++;
        } else {
          this.store.queueDone(job.id, job);
        }
      } finally {
        this.inflight--;
      }
    }
  }
}

module.exports = { Crawler, DetailWorker, BOARDS, KIND_NAMES, CATEGORY_SLUGS, boardSlug, PRIO };
