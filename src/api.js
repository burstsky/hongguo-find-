'use strict';
/** 网站数据接口（JSON）。 */
const { BOARDS } = require('./crawler');
const { orderSeasons } = require('./season');
const { bjDay, dayAdd, dayDiff, onlineDays, splitTags, BJ_OFFSET_MS, DAY_MS } = require('./util');

const TYPE_NAMES = { comic: '漫剧', real: '真人短剧', ai: 'AI短剧' };
const SORTS = {
  rec: 'g.rec_score DESC NULLS LAST, g.heat DESC NULLS LAST',
  heat: 'g.heat DESC NULLS LAST',
  heat_d1: 'g.heat_d1 DESC NULLS LAST',
  heat_d7: 'g.heat_d7 DESC NULLS LAST',
  favorites: 'g.favorites DESC NULLS LAST',
  fav_d1: 'g.fav_d1 DESC NULLS LAST',
  fav_d7: 'g.fav_d7 DESC NULLS LAST',
  likes: 'g.likes DESC NULLS LAST',
  like_d1: 'g.like_d1 DESC NULLS LAST',
  like_d7: 'g.like_d7 DESC NULLS LAST',
  rating: 'g.rating DESC NULLS LAST, g.rating_count DESC NULLS LAST',
  newest: 'g.latest_visible DESC NULLS LAST',
  episodes: 'g.total_episodes DESC NULLS LAST',
  seasons: 'g.seasons_found DESC, g.heat DESC NULLS LAST'
};
const ONLINE_RANGES = { '1-3': [1, 3], '4-7': [4, 7], '8-14': [8, 14], '15-30': [15, 30], '31-60': [31, 60], '61-365': [61, 365], '366-': [366, 100000] };
const MAX_EPISODES = 1e9;
const COVER_PRIORITY = 15;

/** 北京时间某天 0 点对应的 unix 秒 */
function dayStartSec(day) {
  return Math.floor((Date.parse(`${day}T00:00:00Z`) - BJ_OFFSET_MS) / 1000);
}

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, ch => `\\${ch}`);
}

function parseEpisodeFilter(value) {
  const raw = String(value ?? '').trim().replace(/\s*集$/, '');
  if (!raw) return null;
  const text = raw.replace(/\s+/g, '');
  let match;
  if ((match = /^(\d+)\+$/.exec(text))) {
    const n = Number(match[1]);
    return Number.isSafeInteger(n) && n <= MAX_EPISODES ? [n, MAX_EPISODES] : null;
  }
  if ((match = /^(>=|>|<=|<|=)(\d+)$/.exec(text))) {
    const n = Number(match[2]);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_EPISODES) return null;
    if (match[1] === '>=') return [n, MAX_EPISODES];
    if (match[1] === '>') return [Math.min(MAX_EPISODES, n + 1), MAX_EPISODES];
    if (match[1] === '<=') return [0, n];
    if (match[1] === '<') return [0, Math.max(0, n - 1)];
    return [n, n];
  }
  if ((match = /^(\d*)-(\d*)$/.exec(text))) {
    if (!match[1] && !match[2]) return null;
    const min = match[1] ? Number(match[1]) : 0;
    const max = match[2] ? Number(match[2]) : MAX_EPISODES;
    return Number.isSafeInteger(min) && Number.isSafeInteger(max) && min <= max ? [min, max] : null;
  }
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) && n <= MAX_EPISODES ? [n, n] : null;
  }
  return null;
}

class Api {
  constructor({ store, crawler, scheduler, http, config, proxyStatus = () => null }) {
    this.store = store;
    this.crawler = crawler;
    this.scheduler = scheduler;
    this.http = http;
    this.config = config;
    this.proxyStatus = proxyStatus;
    this.countCache = { at: 0, value: null };
  }

  counts() {
    const now = Date.now();
    if (this.countCache.value && now - this.countCache.at < 20000) return this.countCache.value;
    const one = sql => this.store.prep(sql).get()?.n ?? 0;
    const value = {
      series: one('SELECT COUNT(*) AS n FROM series'),
      seriesOnline: one("SELECT COUNT(*) AS n FROM series WHERE offline = 0 AND name <> ''"),
      detailed: one('SELECT COUNT(*) AS n FROM series WHERE detail_at IS NOT NULL'),
      covers: one('SELECT COUNT(*) AS n FROM series WHERE cover IS NOT NULL AND offline = 0'),
      groups: one('SELECT COUNT(*) AS n FROM groups WHERE offline = 0'),
      multiSeason: one('SELECT COUNT(*) AS n FROM groups WHERE seasons_found > 1 AND offline = 0'),
      sitemap: one('SELECT COUNT(*) AS n FROM sitemap_ids'),
      queue: one('SELECT COUNT(*) AS n FROM detail_queue'),
      queueHigh: one('SELECT COUNT(*) AS n FROM detail_queue WHERE priority >= 50'),
      rankDays: one('SELECT COUNT(DISTINCT day) AS n FROM rank_days'),
      statDays: one('SELECT COUNT(DISTINCT day) AS n FROM stats')
    };
    this.countCache = { at: now, value };
    return value;
  }

  meta({ filters = true } = {}) {
    const store = this.store;
    const today = bjDay();
    const counts = this.counts();
    const boards = BOARDS.map(b => ({
      board: b.board,
      name: b.name,
      metric: b.metric,
      desc: b.desc
    }));
    if (!filters) return { today, boards, counts, typeNames: TYPE_NAMES };
    const genres = {};
    for (const type of ['comic', 'real', 'ai']) genres[type] = store.getMeta(`genres:${type}`, []);
    const bigLabels = new Set(Object.values(genres).flatMap(items => items.map(item => item.label)));
    const subGenres = store.prep('SELECT tag, count FROM tag_counts WHERE count > 0 ORDER BY count DESC, tag ASC').all()
      .filter(row => !bigLabels.has(row.tag))
      .map(row => ({ label: row.tag, count: row.count }));
    return { today, boards, genres, subGenres, counts, typeNames: TYPE_NAMES };
  }

  // ------------------------------------------------------------------ 排行榜

  rank({ board = 'hot', day = '' } = {}) {
    const store = this.store;
    const b = BOARDS.find(x => x.board === board) || BOARDS[0];
    const days = store.prep("SELECT day, updated_text, fetched_at, count FROM rank_days WHERE board = @board AND kind = 'all' ORDER BY day DESC LIMIT 120")
      .all({ board: b.board });
    const base = { board: b.board, boardName: b.name, metric: b.metric, desc: b.desc, days: days.map(d => d.day) };
    if (!days.length) return { ...base, day: null, items: [], dropped: [], counts: {}, summary: '' };
    const cur = days.find(d => d.day === day) || days[0];
    const prev = days.find(d => d.day < cur.day) || null;
    const nowMs = Date.now();

    const rows = store.prep(`
      SELECT e.rank, e.id, e.metric, e.heat AS e_heat, e.favorites AS e_fav, e.likes AS e_likes, e.rating AS e_rating,
        e.rating_count AS e_rc, e.shares AS e_shares, e.episodes AS e_eps, e.status_tags,
        s.name, s.type, s.episodes, s.finished, s.first_visible, s.intro, s.tags,
        s.novel, s.group_id, s.offline, s.cover,
        g.gkey, g.seasons_found, g.seasons_official, g.total_episodes
      FROM rank_entries e
      LEFT JOIN series s ON s.id = e.id
      LEFT JOIN groups g ON g.gkey = CASE WHEN s.group_id IS NOT NULL THEN 'g:' || s.group_id ELSE 's:' || e.id END
      WHERE e.board = @board AND e.kind = 'all' AND e.day = @day
      ORDER BY e.rank
    `).all({ board: b.board, day: cur.day });
    const ids = rows.map(r => r.id);
    const idsJson = JSON.stringify(ids);

    const prevRows = prev
      ? store.prep("SELECT id, rank, heat, favorites FROM rank_entries WHERE board = @board AND kind = 'all' AND day = @day").all({ board: b.board, day: prev.day })
      : [];
    const prevMap = new Map(prevRows.map(r => [r.id, r]));
    const seenBefore = new Set(store.prep(`
      SELECT DISTINCT id FROM rank_entries
      WHERE board = @board AND kind = 'all' AND day < @day AND id IN (SELECT value FROM json_each(@ids))
    `).all({ board: b.board, day: cur.day, ids: idsJson }).map(r => r.id));

    // 在榜天数：从当前榜日往前数，相邻榜日连续在榜
    const window = days.filter(d => d.day <= cur.day).slice(0, 60).map(d => d.day);
    const presence = new Map();
    if (window.length > 1) {
      for (const r of store.prep(`
        SELECT id, day FROM rank_entries
        WHERE board = @board AND kind = 'all' AND day >= @from AND day <= @to AND id IN (SELECT value FROM json_each(@ids))
      `).all({ board: b.board, from: window[window.length - 1], to: cur.day, ids: idsJson })) {
        if (!presence.has(r.id)) presence.set(r.id, new Set());
        presence.get(r.id).add(r.day);
      }
    }
    const streak = id => {
      const set = presence.get(id);
      if (!set) return { days: 1, plus: window.length <= 1 };
      let n = 0;
      for (let i = 0; i < window.length; i++) {
        if (!set.has(window[i])) return { days: n, plus: false };
        n++;
        if (i + 1 < window.length && dayDiff(window[i + 1], window[i]) > 1) return { days: n, plus: true };
      }
      return { days: n, plus: true };
    };

    // 上一次数据（用于日增）与 7 天前的数据（用于近 7 天收藏增量）
    const prevStat = store.prep('SELECT heat, favorites FROM stats WHERE id = @id AND day < @day AND day >= @min ORDER BY day DESC LIMIT 1');
    const weekStat = store.prep(`SELECT favorites FROM stats WHERE id = @id AND day <= @d7 AND day >= @min7 AND favorites IS NOT NULL ORDER BY day DESC LIMIT 1`);
    const weekFirst = store.prep(`SELECT favorites FROM stats WHERE id = @id AND day > @d7 AND day < @day AND favorites IS NOT NULL ORDER BY day ASC LIMIT 1`);
    const d7 = dayAdd(cur.day, -7);

    let best = null;
    const items = rows.map(r => {
      const p = prevMap.get(r.id);
      let move = null;
      let moveBy = 0;
      if (prev) {
        if (p) {
          moveBy = p.rank - r.rank;
          move = moveBy > 0 ? 'up' : moveBy < 0 ? 'down' : 'flat';
        } else move = seenBefore.has(r.id) ? 'back' : 'new';
      }
      const heat = r.e_heat;
      const fav = r.e_fav;
      let heatDelta = null;
      let favDelta = null;
      if (p && heat != null && p.heat != null) heatDelta = heat - p.heat;
      if (p && fav != null && p.favorites != null) favDelta = fav - p.favorites;
      if (heatDelta == null || favDelta == null) {
        const ps = prevStat.get({ id: r.id, day: cur.day, min: dayAdd(cur.day, -3) });
        if (ps) {
          if (heatDelta == null && heat != null && ps.heat != null) heatDelta = heat - ps.heat;
          if (favDelta == null && fav != null && ps.favorites != null) favDelta = fav - ps.favorites;
        }
      }
      let fav7 = null;
      if (fav != null) {
        const w = weekStat.get({ id: r.id, d7, min7: dayAdd(cur.day, -10) }) || weekFirst.get({ id: r.id, d7, day: cur.day });
        if (w) fav7 = fav - w.favorites;
      }
      if (fav7 != null && fav7 > 0 && (!best || fav7 > best.fav7)) best = { name: r.name || '', fav7 };
      const s = streak(r.id);
      const days = onlineDays(r.first_visible, nowMs);
      return {
        rank: r.rank,
        move,
        moveBy,
        daysOnBoard: s.days,
        daysPlus: s.plus,
        id: r.id,
        name: r.name || '',
        cover: this.coverUrl(r.cover),
        type: r.type,
        typeName: TYPE_NAMES[r.type] || '',
        episodes: r.e_eps ?? r.episodes,
        finished: r.finished,
        onlineDays: days,
        group: this.groupBrief(r),
        metric: r.metric,
        heat,
        heatDelta,
        favorites: fav,
        favDelta,
        likes: r.e_likes,
        rating: r.e_rating,
        ratingCount: r.e_rc,
        shares: r.e_shares,
        statusTags: splitTags(r.status_tags),
        intro: r.intro,
        tags: splitTags(r.tags).slice(0, 6),
        novel: r.novel,
        offline: r.offline
      };
    });

    const current = new Set(ids);
    const dropped = prevRows.filter(r => !current.has(r.id)).sort((a, b) => a.rank - b.rank).map(r => {
      const s = store.prep('SELECT name, type FROM series WHERE id = @id').get({ id: r.id }) || {};
      return { id: r.id, name: s.name || '', typeName: TYPE_NAMES[s.type] || '', prevRank: r.rank };
    });

    const counts = { up: 0, down: 0, flat: 0, new: 0, back: 0, new7: 0, dropped: dropped.length, comic: 0, real: 0, ai: 0, unknownType: 0 };
    for (const it of items) {
      if (it.move) counts[it.move]++;
      if (it.onlineDays != null && it.onlineDays <= 7) counts.new7++;
      if (counts[it.type] !== undefined) counts[it.type]++;
      else counts.unknownType++;
    }
    const newRecent = items.filter(it => (it.move === 'new') && it.onlineDays != null && it.onlineDays <= 7).length;
    const boardLabel = `红果${b.name}`;
    let summary = `${cur.day} ${boardLabel}`;
    if (prev) summary += `：${counts.up} 部上升、${counts.down} 部下降、新进 ${counts.new} 部${counts.new ? `（${newRecent} 部上线 7 天内）` : ''}`;
    else summary += '：这是本站记录的第一个榜日，从下一个榜日起显示名次升降与日增';
    if (items[0]) summary += `，榜首《${items[0].name}》`;
    summary += '。';
    if (best) summary += `近 7 天收藏涨得最多的是《${best.name}》（+${formatWan(best.fav7)}）。`;

    return { ...base, day: cur.day, prevDay: prev?.day || null, updatedText: cur.updated_text, fetchedAt: cur.fetched_at, items, dropped, counts, summary };
  }

  groupBrief(r) {
    if (!r.gkey) return null;
    const found = r.seasons_found || 0;
    const official = r.seasons_official || null;
    const multi = Boolean(r.group_id) && (found > 1 || (official || 0) > 1);
    if (!multi) return null;
    return {
      multi: true,
      seasonsFound: found,
      seasonsOfficial: official,
      totalEpisodes: r.total_episodes ?? null
    };
  }

  // ------------------------------------------------------------------ 短剧大全（多季合并）

  scan(params = {}) {
    const store = this.store;
    const where = [];
    const args = {};
    // 默认包含已下架，offline=0 时排除
    if (params.offline === '0') where.push('g.offline = 0');
    // 预约中、还没上线的剧默认不显示（状态选“待上线”时只看它们）
    where.push(params.status === 'upcoming' ? 'g.upcoming = 1' : 'g.upcoming = 0');
    const q = String(params.q || '').trim().slice(0, 60);
    if (q) {
      where.push("(g.title LIKE @q ESCAPE '\\' OR g.names LIKE @q ESCAPE '\\')");
      args.q = `%${escapeLike(q)}%`;
    }
    if (TYPE_NAMES[params.type]) {
      where.push('g.type = @type');
      args.type = params.type;
    } else if (params.type === 'unknown') where.push('g.type IS NULL');
    const asValues = value => Array.isArray(value) ? value : [value];
    const tagValues = [...asValues(params.genre), ...asValues(params.tag)];
    const tags = [...new Set(tagValues.map(tag => String(tag || '').trim().slice(0, 30)).filter(Boolean))];
    for (const [index, tag] of tags.entries()) {
      where.push(`g.tags LIKE @tag${index} ESCAPE '\\'`);
      args[`tag${index}`] = `%|${escapeLike(tag)}|%`;
    }
    const today = bjDay();
    const range = ONLINE_RANGES[params.online];
    if (range) {
      // 上线天数（最新一季）：上线当天算第 1 天
      where.push('g.latest_visible >= @visFrom AND g.latest_visible < @visTo');
      args.visFrom = dayStartSec(dayAdd(today, -(range[1] - 1)));
      args.visTo = dayStartSec(dayAdd(today, -(range[0] - 1))) + 86400;
    }
    const eps = parseEpisodeFilter(params.episodes);
    if (params.episodes && !eps) {
      return { status: 400, error: '总集数格式无效，可使用 >500、>=500、<=300、300-600 等写法' };
    }
    if (eps) {
      where.push('g.total_episodes BETWEEN @epMin AND @epMax');
      args.epMin = eps[0];
      args.epMax = eps[1];
    }
    if (params.multi === '1') where.push('(g.seasons_found > 1 OR g.seasons_official > 1)');
    else if (params.multi === '0') where.push('g.seasons_found <= 1 AND COALESCE(g.seasons_official, 1) <= 1');
    if (params.novel === '1') where.push("g.novel IS NOT NULL AND g.novel <> ''");
    else if (params.novel === '0') where.push("(g.novel IS NULL OR g.novel = '')");
    if (params.status === 'finished') where.push('g.finished = 1');
    else if (params.status === 'ongoing') where.push('g.finished = 0');
    if (params.sort === 'rating') where.push('g.rating_count >= 100');

    const sortKey = SORTS[params.sort] ? params.sort : 'rec';
    const size = Math.min(50, Math.max(5, Number(params.size) || 20));
    const page = Math.min(500, Math.max(1, Number(params.page) || 1));
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = store.prep(`SELECT COUNT(*) AS n FROM groups g ${whereSql}`).get(args).n;
    const rows = store.prep(`SELECT g.* FROM groups g ${whereSql} ORDER BY ${SORTS[sortKey]}, g.gkey LIMIT @limit OFFSET @offset`)
      .all({ ...args, limit: size, offset: (page - 1) * size });

    // 每个系列的分季明细
    const groupIds = rows.filter(r => r.gkey.startsWith('g:')).map(r => r.gkey.slice(2));
    const singleIds = rows.filter(r => r.gkey.startsWith('s:')).map(r => r.gkey.slice(2));
    const members = new Map();
    const cols = 'id, name, season_no, episodes, first_visible, id_time, offline, group_id, group_official, heat, cover';
    if (groupIds.length) {
      for (const m of store.prep(`SELECT ${cols} FROM series WHERE group_id IN (SELECT value FROM json_each(@ids))`).all({ ids: JSON.stringify(groupIds) })) {
        const key = `g:${m.group_id}`;
        if (!members.has(key)) members.set(key, []);
        members.get(key).push(m);
      }
    }
    if (singleIds.length) {
      for (const m of store.prep(`SELECT ${cols} FROM series WHERE id IN (SELECT value FROM json_each(@ids))`).all({ ids: JSON.stringify(singleIds) })) {
        members.set(`s:${m.id}`, [m]);
      }
    }
    const nowMs = Date.now();
    const items = rows.map(g => this.groupView(g, members.get(g.gkey) || [], nowMs));
    return {
      total, page, size, pages: Math.ceil(total / size), sort: sortKey, items,
      deltaDay: store.getMeta('deltas:day', null), recommendation: store.getMeta('rec:calibration', null),
      recommendationVersion: store.getMeta('rec:version', null)
    };
  }

  officialUrl(id) {
    return `${this.config.site}/detail?series_id=${id}`;
  }

  /** 一次性补抓封面（顺带复核已标记下架的剧）：排在日常更新（≥20）之后、老剧补全（10）之前 */
  enqueueMissingCovers() {
    return this.store.enqueueMissingCovers(COVER_PRIORITY);
  }

  coverUrl(key) {
    return key ? `${this.config.coverCdn}/novel-pic/${key}~tplv-shrink:${this.config.coverWidth}:0.webp` : null;
  }

  groupView(g, members, nowMs = Date.now()) {
    const nowSec = nowMs / 1000;
    const seasons = orderSeasons(members.filter(m => m.name), g.title).map(m => ({
      id: m.id,
      name: m.name,
      label: m.label,
      episodes: m.episodes,
      firstVisible: m.first_visible,
      offline: m.offline,
      upcoming: Boolean(m.first_visible && m.first_visible > nowSec),
      heat: m.heat ?? null,
      favorites: m.favorites ?? null,
      rating: m.rating ?? null,
      ratingCount: m.rating_count ?? null,
      finished: m.finished ?? null,
      verified: m.detail_at === undefined ? undefined : Boolean(m.detail_at),
      officialUrl: this.officialUrl(m.id),
      cover: this.coverUrl(m.cover)
    }));
    const multi = g.gkey.startsWith('g:') && ((g.seasons_found || 0) > 1 || (g.seasons_official || 0) > 1);
    return {
      key: g.gkey,
      title: g.title,
      multi,
      latestId: g.latest_id,
      leadId: g.lead_id,
      // 系列封面取最新一季（季序靠后）中有封面的那一季
      cover: seasons.findLast(x => x.cover)?.cover ?? null,
      type: g.type,
      typeName: TYPE_NAMES[g.type] || '',
      tags: splitTags(g.tags),
      intro: g.intro,
      novel: g.novel,
      seasonsFound: g.seasons_found,
      seasonsReleased: g.seasons_released,
      seasonsOfficial: g.seasons_official,
      complete: !g.seasons_official || (g.seasons_found || 0) >= g.seasons_official,
      totalEpisodes: g.total_episodes,
      latestEpisodes: g.latest_episodes,
      heat: g.heat,
      favorites: g.favorites,
      likes: g.likes,
      rating: g.rating,
      ratingCount: g.rating_count,
      firstVisible: g.first_visible,
      latestVisible: g.latest_visible,
      onlineDays: onlineDays(g.latest_visible, nowMs),
      visibleEst: Boolean(g.visible_est),
      finished: g.finished,
      offline: g.offline,
      upcoming: g.upcoming,
      heatD1: g.heat_d1,
      favD1: g.fav_d1,
      likeD1: g.like_d1,
      heatD7: g.heat_d7,
      favD7: g.fav_d7,
      likeD7: g.like_d7,
      recScore: g.rec_score ?? null,
      recUpdatedAt: g.rec_at ?? null,
      recSubscores: g.rec_score == null ? null : {
        heat: g.s_heat, favorites: g.s_fav, likes: g.s_like, rating: g.s_rating,
        heatD7: g.s_heat_d7, favD7: g.s_fav_d7, likeD7: g.s_like_d7
      },
      recDiagnostics: this.store.recommendationDetails(g),
      seasons
    };
  }

  // ------------------------------------------------------------------ 单剧 / 系列详情

  async series(id, { refresh = false } = {}) {
    const store = this.store;
    id = String(id || '');
    if (!/^\d{6,30}$/.test(id)) return { status: 400, error: '无效的剧集编号' };
    let row = store.getSeries(id);
    let fetchError = null;
    const stale = !row || !row.detail_at || Date.now() - row.detail_at > 6 * 3600e3;
    if ((stale || refresh) && this.config.crawlEnabled !== false) {
      try {
        await withTimeout(this.crawler.fetchDetail(id, { reason: 'user' }), 25000);
      } catch (error) {
        fetchError = error.message;
        if (!row && ['paused', 'challenge', 'denied', 'invalid'].includes(error.kind)) {
          return { status: 503, error: fetchError };
        }
      }
      row = store.getSeries(id);
    }
    if (!row || (!row.name && row.offline)) return { status: 404, error: row?.offline ? '这部剧已下架或编号无效' : '本地还没有这部剧的数据', fetchError };
    const key = store.groupKeyOf(row);
    let groupRow = store.prep('SELECT * FROM groups WHERE gkey = @key').get({ key });
    if (!groupRow) groupRow = store.recomputeGroup(key) && store.prep('SELECT * FROM groups WHERE gkey = @key').get({ key });
    const members = row.group_id ? store.groupMembers(row.group_id) : [row];
    const group = groupRow ? this.groupView(groupRow, members) : null;
    let completing = false;
    if (row.group_id && group && !group.complete && this.config.crawlEnabled !== false) {
      completing = true;
      this.crawler.discoverGroup(row.group_id).catch(() => {});
    }
    // 没核实过系列编号的同系列成员，排进高优先级队列
    for (const m of members) if (!m.detail_at) store.enqueue(m.id, 95, 'user');

    // 预约中的下一季（详情页通常还打不开，按剧名匹配，只做展示、不计入总集数）
    const keys = [...new Set(members.map(m => m.base_key).filter(Boolean))];
    const memberIds = new Set(members.map(m => m.id));
    const upcoming = keys.length
      ? store.prep(`SELECT id, name FROM series WHERE upcoming = 1 AND base_key IN (SELECT value FROM json_each(@keys))`).all({ keys: JSON.stringify(keys) })
        .filter(u => !memberIds.has(u.id))
      : [];
    const history = store.prep('SELECT day, heat, favorites, likes, rating FROM stats WHERE id = @id ORDER BY day DESC LIMIT 60').all({ id }).reverse();
    const latestDays = new Map(store.prep("SELECT board, MAX(day) AS day FROM rank_days WHERE kind = 'all' GROUP BY board").all().map(r => [r.board, r.day]));
    const ranks = store.prep("SELECT board, day, rank FROM rank_entries WHERE id = @id AND kind = 'all' ORDER BY day DESC LIMIT 300").all({ id })
      .filter(r => latestDays.get(r.board) === r.day)
      .map(r => ({ ...r, boardName: BOARDS.find(b => b.board === r.board)?.name || r.board }));
    return {
      series: {
        id: row.id,
        name: row.name,
        cover: this.coverUrl(row.cover),
        type: row.type,
        typeName: TYPE_NAMES[row.type] || '',
        episodes: row.episodes,
        episodesTotal: row.episodes_total,
        episodeText: row.episode_text,
        finished: row.finished,
        firstVisible: row.first_visible,
        onlineDays: onlineDays(row.first_visible),
        intro: row.intro,
        tags: splitTags(row.tags),
        actors: row.actors,
        recordNo: row.record_no,
        novel: row.novel,
        nextSeason: row.next_season,
        heat: row.heat,
        rating: row.rating,
        ratingCount: row.rating_count,
        likes: row.likes,
        favorites: row.favorites,
        rankLabel: row.rank_label,
        reviews: row.reviews ? JSON.parse(row.reviews) : [],
        reviewsTotal: row.reviews_total ?? null,
        offline: row.offline,
        upcoming: row.upcoming,
        detailAt: row.detail_at,
        officialUrl: this.officialUrl(row.id)
      },
      group,
      upcoming,
      history,
      ranks,
      completing,
      fetchError
    };
  }

  status() {
    const store = this.store;
    const queueByPriority = store.prep('SELECT priority, COUNT(*) AS n FROM detail_queue GROUP BY priority ORDER BY priority DESC').all();
    // 失败后挪到队尾、等待退避重试的剧
    const retrying = store.prep(`SELECT COUNT(*) AS n, MIN(next_try) AS next, MAX(attempts) AS maxAttempts FROM detail_queue WHERE attempts > 0`).get();
    const retryErrors = store.prep(`SELECT id, attempts, next_try, last_error FROM detail_queue WHERE attempts > 0 ORDER BY seq DESC LIMIT 5`).all();
    return {
      counts: this.counts(),
      queueByPriority,
      retrying: { count: retrying.n, nextTry: retrying.next, maxAttempts: retrying.maxAttempts, latest: retryErrors },
      http: this.http.status(),
      proxy: this.proxyStatus(),
      details: this.crawler.detailStats,
      apis: this.crawler.apiOffUntil,
      scheduler: this.scheduler.status(),
      speedtest: store.getMeta('speedtest:last', null),
      config: {
        maxConcurrency: this.config.maxConcurrency,
        maxRequestsPerSecond: this.config.maxRequestsPerSecond,
        minRequestsPerSecond: this.config.minRequestsPerSecond,
        adaptiveRate: this.config.adaptiveRate,
        detailWorkers: this.config.detailWorkers,
        rankIntervalMinutes: this.config.rankIntervalMinutes,
        categoryIntervalMinutes: this.config.categoryIntervalMinutes,
        sitemapIntervalMinutes: this.config.sitemapIntervalMinutes,
        detailIntervalMinutes: this.config.detailIntervalMinutes,
        detailQueueBatch: this.config.detailQueueBatch,
        backfillEnabled: this.config.backfillEnabled,
        crawlEnabled: this.config.crawlEnabled
      },
      deltaDay: store.getMeta('deltas:day', null)
    };
  }
}

function formatWan(n) {
  if (n == null) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e8) return `${(n / 1e8).toFixed(abs >= 1e9 ? 1 : 2).replace(/\.?0+$/, '')}亿`;
  if (abs >= 1e7) return `${Math.round(n / 1e4)}万`;
  if (abs >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, '')}万`;
  return String(n);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('抓取超时，请稍后刷新')), ms); })
  ]);
}

module.exports = { Api, TYPE_NAMES, formatWan, dayStartSec, DAY_MS };
