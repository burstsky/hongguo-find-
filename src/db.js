'use strict';
/**
 * 本地数据库（Node 内置 node:sqlite，无需安装任何依赖）。
 *
 * series        每一季一行（红果的一个 series_id）。不保存封面图。
 * groups        “短剧大全”用的合并结果：同一官方系列（series_group_id）的所有季合成一行，
 *               total_episodes = 各已上线季的集数之和，热度/收藏/点赞等指标取各季中位数。
 *               没有系列编号的剧单独成一行。
 * stats         每部剧每天一条指标快照（热度/收藏/点赞/评分），用来算日增和近 7 天增量。
 * rank_entries  每个榜单每个榜日的完整名次，用来算名次升降、新进、回榜、在榜天数。
 * sitemap_ids   官网站点地图里的全部剧集编号（全量补库的来源）。
 * detail_queue  待抓取的详情页：按优先级从高到低、同优先级按 seq 从小到大处理。
 *               新加入的剧 seq = -创建时间（新剧在前）；抓取失败（500/503/限流/超时）的剧 seq 改成当前时间，
 *               即挪到同优先级队尾，并按指数退避（30 秒起翻倍，最长 6 小时）设置下次可抓时间。
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseTitle, baseKey, groupTitle, byRelease } = require('./season');
const { sqlValue, joinTags, splitTags, idTimeSec, bjDay, median: medianValue } = require('./util');
const { DELTA_VERSION, TREND_DAYS, aggregateSevenDayTrends, isReleasedSeason, computeSevenDayTrend } = require('./trends');
const { dayAdd } = require('./util');
const { SCORE_VERSION, buildRecommendationContext, computeRecommendationScore } = require('./recommend');

/** 失败重试：最多 10 次；第 n 次等待 30 秒 × 2^(n-1)，±20% 抖动，最长 6 小时 */
const MAX_ATTEMPTS = 10;
const QUEUE_LEASE_MS = 10 * 60e3;
// 旧租约完成时，不能删除或退避刚刚提优、重新领取的任务。
const QUEUE_MATCH = 'id = @id AND (@leaseUntil IS NULL OR (next_try = @leaseUntil AND priority = @priority))';
function retryDelay(attempts, random = Math.random) {
  const base = Math.min(6 * 3600e3, 30e3 * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (0.8 + random() * 0.4));
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS series (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  base_title TEXT,
  base_key TEXT,
  season_no INTEGER,
  id_time INTEGER,
  type TEXT,
  type_src INTEGER NOT NULL DEFAULT 0,
  episodes INTEGER,
  episodes_total INTEGER,
  episode_text TEXT,
  finished INTEGER,
  first_visible INTEGER,
  intro TEXT,
  tags TEXT,
  actors TEXT,
  record_no TEXT,
  group_id TEXT,
  group_official INTEGER,
  novel TEXT,
  next_season TEXT,
  heat INTEGER,
  rating REAL,
  rating_count INTEGER,
  likes INTEGER,
  favorites INTEGER,
  shares INTEGER,
  rank_label TEXT,
  reviews TEXT,
  reviews_total INTEGER,
  paid INTEGER,
  cover TEXT,
  heat_d1 INTEGER,
  fav_d1 INTEGER,
  like_d1 INTEGER,
  heat_d7 INTEGER,
  fav_d7 INTEGER,
  like_d7 INTEGER,
  heat_r7 REAL,
  delta_day TEXT,
  offline INTEGER NOT NULL DEFAULT 0,
  upcoming INTEGER NOT NULL DEFAULT 0,
  detail_at INTEGER,
  metrics_enqueued_day TEXT,
  refresh_enqueued_day TEXT,
  list_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_series_group ON series(group_id);
CREATE INDEX IF NOT EXISTS idx_series_base_key ON series(base_key);
CREATE INDEX IF NOT EXISTS idx_series_detail_at ON series(detail_at);
CREATE INDEX IF NOT EXISTS idx_series_delta_day ON series(delta_day);

CREATE TABLE IF NOT EXISTS groups (
  gkey TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  names TEXT,
  lead_id TEXT,
  latest_id TEXT,
  type TEXT,
  tags TEXT,
  intro TEXT,
  novel TEXT,
  seasons_found INTEGER,
  seasons_released INTEGER,
  seasons_official INTEGER,
  total_episodes INTEGER,
  latest_episodes INTEGER,
  heat INTEGER,
  favorites INTEGER,
  likes INTEGER,
  rating REAL,
  rating_count INTEGER,
  first_visible INTEGER,
  latest_visible INTEGER,
  visible_est INTEGER NOT NULL DEFAULT 0,
  finished INTEGER,
  offline INTEGER NOT NULL DEFAULT 0,
  upcoming INTEGER NOT NULL DEFAULT 0,
  heat_d1 INTEGER,
  fav_d1 INTEGER,
  like_d1 INTEGER,
  heat_d7 INTEGER,
  fav_d7 INTEGER,
  like_d7 INTEGER,
  heat_r7 REAL,
  heat_d7_count INTEGER NOT NULL DEFAULT 0,
  fav_d7_count INTEGER NOT NULL DEFAULT 0,
  like_d7_count INTEGER NOT NULL DEFAULT 0,
  trend_seasons INTEGER NOT NULL DEFAULT 0,
  s_heat REAL,
  s_heat_d7 REAL,
  s_fav REAL,
  s_fav_d7 REAL,
  s_like REAL,
  s_like_d7 REAL,
  s_rating REAL,
  rec_score REAL,
  rec_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_groups_heat ON groups(heat);
CREATE INDEX IF NOT EXISTS idx_groups_type_heat ON groups(type, heat);
CREATE INDEX IF NOT EXISTS idx_groups_fav ON groups(favorites);
CREATE INDEX IF NOT EXISTS idx_groups_likes ON groups(likes);
CREATE INDEX IF NOT EXISTS idx_groups_rating ON groups(rating);
CREATE INDEX IF NOT EXISTS idx_groups_latest ON groups(latest_visible);
CREATE INDEX IF NOT EXISTS idx_groups_episodes ON groups(total_episodes);
CREATE INDEX IF NOT EXISTS idx_groups_seasons ON groups(seasons_found);
CREATE INDEX IF NOT EXISTS idx_groups_hd1 ON groups(heat_d1);
CREATE INDEX IF NOT EXISTS idx_groups_fd1 ON groups(fav_d1);
CREATE INDEX IF NOT EXISTS idx_groups_hd7 ON groups(heat_d7);
CREATE INDEX IF NOT EXISTS idx_groups_fd7 ON groups(fav_d7);

CREATE TABLE IF NOT EXISTS stats (
  id TEXT NOT NULL,
  day TEXT NOT NULL,
  heat INTEGER,
  favorites INTEGER,
  likes INTEGER,
  rating REAL,
  rating_count INTEGER,
  episodes INTEGER,
  PRIMARY KEY (id, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_stats_day ON stats(day);

CREATE TABLE IF NOT EXISTS rank_entries (
  board TEXT NOT NULL,
  kind TEXT NOT NULL,
  day TEXT NOT NULL,
  rank INTEGER NOT NULL,
  id TEXT NOT NULL,
  metric INTEGER,
  metric_text TEXT,
  heat INTEGER,
  favorites INTEGER,
  likes INTEGER,
  rating REAL,
  rating_count INTEGER,
  shares INTEGER,
  episodes INTEGER,
  status_tags TEXT,
  PRIMARY KEY (board, kind, day, rank)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_rank_id ON rank_entries(board, kind, id, day);
CREATE INDEX IF NOT EXISTS idx_rank_by_series ON rank_entries(id, day);

CREATE TABLE IF NOT EXISTS rank_days (
  board TEXT NOT NULL,
  kind TEXT NOT NULL,
  day TEXT NOT NULL,
  updated_text TEXT,
  fetched_at INTEGER,
  count INTEGER,
  PRIMARY KEY (board, kind, day)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sitemap_ids (
  id TEXT PRIMARY KEY,
  lastmod INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS detail_queue (
  id TEXT PRIMARY KEY,
  priority INTEGER NOT NULL,
  reason TEXT,
  added_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS meta (
  name TEXT PRIMARY KEY,
  value TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS tag_counts (
  tag TEXT PRIMARY KEY,
  count INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_tag_counts_count ON tag_counts(count DESC, tag);
`;

class Store {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -65536;');
    this.db.exec(SCHEMA);
    this.migrate();
    this.cache = new Map();
    this.txDepth = 0;
    this.recommendationContext = null;
    this.ensureTagCounts();
    this.clearLegacySevenDayDeltas();
    this.migrateGroupMetrics();
    this.recomputeRecommendationScores();
  }

  /** 旧版本数据库补列（新增字段时保持兼容） */
  migrate() {
    const want = {
      series: { upcoming: 'INTEGER NOT NULL DEFAULT 0', cover: 'TEXT', like_d1: 'INTEGER', like_d7: 'INTEGER', heat_r7: 'REAL', reviews: 'TEXT', reviews_total: 'INTEGER', metrics_enqueued_day: 'TEXT', refresh_enqueued_day: 'TEXT' },
      groups: {
        upcoming: 'INTEGER NOT NULL DEFAULT 0', like_d1: 'INTEGER', like_d7: 'INTEGER', heat_r7: 'REAL',
        heat_d7_count: 'INTEGER NOT NULL DEFAULT 0', fav_d7_count: 'INTEGER NOT NULL DEFAULT 0',
        like_d7_count: 'INTEGER NOT NULL DEFAULT 0', trend_seasons: 'INTEGER NOT NULL DEFAULT 0',
        s_heat: 'REAL', s_heat_d7: 'REAL', s_fav: 'REAL', s_fav_d7: 'REAL',
        s_like: 'REAL', s_like_d7: 'REAL', s_rating: 'REAL', rec_score: 'REAL', rec_at: 'INTEGER'
      },
      detail_queue: { seq: 'INTEGER NOT NULL DEFAULT 0', last_error: 'TEXT' }
    };
    for (const [table, cols] of Object.entries(want)) {
      const have = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
      for (const [col, type] of Object.entries(cols)) {
        if (have.has(col)) continue;
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
        // 旧队列：按剧集编号里的创建时间补上顺序（新剧在前）
        if (table === 'detail_queue' && col === 'seq') this.db.exec('UPDATE detail_queue SET seq = -(CAST(id AS INTEGER) >> 32)');
      }
    }
    // 取队列用的索引：优先级降序、同优先级 seq 升序（失败的剧 seq 最大，排在队尾）
    this.db.exec(`
      DROP INDEX IF EXISTS idx_queue_pick;
      CREATE INDEX IF NOT EXISTS idx_queue_order ON detail_queue(priority DESC, seq ASC);
      CREATE INDEX IF NOT EXISTS idx_series_refresh ON series(offline, upcoming, refresh_enqueued_day, detail_at);
      CREATE INDEX IF NOT EXISTS idx_groups_ld1 ON groups(like_d1);
      CREATE INDEX IF NOT EXISTS idx_groups_ld7 ON groups(like_d7);
      CREATE INDEX IF NOT EXISTS idx_groups_rec ON groups(rec_score);
    `);
  }

  close() {
    try { this.db.close(); } catch { /* 已关闭 */ }
  }

  /** 预编译语句；参数用 @name，缺失的参数自动补 null，多余的字段自动忽略 */
  prep(sql) {
    let entry = this.cache.get(sql);
    if (!entry) {
      const names = [...new Set([...sql.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1]))];
      const stmt = this.db.prepare(sql);
      const bind = params => {
        if (!names.length) return [];
        const obj = {};
        for (const name of names) obj[name] = sqlValue(params ? params[name] : null);
        return [obj];
      };
      entry = {
        run: params => stmt.run(...bind(params)),
        get: params => stmt.get(...bind(params)),
        all: params => stmt.all(...bind(params))
      };
      this.cache.set(sql, entry);
    }
    return entry;
  }

  /** 事务（可嵌套，只有最外层真正提交） */
  tx(fn) {
    if (this.txDepth > 0) {
      this.txDepth++;
      try { return fn(); } finally { this.txDepth--; }
    }
    this.db.exec('BEGIN');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 忽略 */ }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  getMeta(key, fallback = null, { strict = false } = {}) {
    const row = this.prep('SELECT value FROM meta WHERE name = @name').get({ name: key });
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch (error) {
      if (strict) throw new Error(`配置 ${key} 不是有效的 JSON`, { cause: error });
      return fallback;
    }
  }

  setMeta(key, value) {
    this.prep('INSERT INTO meta (name, value) VALUES (@name, @value) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
      .run({ name: key, value: JSON.stringify(value) });
  }

  ensureTagCounts() {
    if (this.getMeta('tag_counts:ready', false)) return;
    if (this.prep('SELECT COUNT(*) AS n FROM groups').get().n) this.rebuildTagCounts();
    else this.setMeta('tag_counts:ready', true);
  }

  /** 一次性按当前口径回填已有分组指标（老数据曾使用各季求和/最高单季） */
  migrateGroupMetrics() {
    const versionKey = 'groups:metrics:median-v2-rated-samples';
    if (this.getMeta(versionKey, false)) return 0;
    const keys = this.prep("SELECT gkey FROM groups WHERE gkey LIKE 'g:%'").all().map(row => row.gkey);
    this.tx(() => {
      for (const key of keys) this.recomputeGroup(key);
      this.setMeta(versionKey, true);
    });
    return keys.length;
  }

  rebuildTagCounts() {
    const counts = new Map();
    for (const row of this.prep('SELECT tags FROM groups WHERE tags IS NOT NULL').all()) {
      for (const tag of splitTags(row.tags)) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    this.tx(() => {
      this.db.exec('DELETE FROM tag_counts');
      const insert = this.prep('INSERT INTO tag_counts (tag, count) VALUES (@tag, @count)');
      for (const [tag, count] of counts) insert.run({ tag, count });
      this.setMeta('tag_counts:ready', true);
    });
    return counts.size;
  }

  adjustTagCounts(oldTags, newTags) {
    const before = new Set(oldTags);
    const after = new Set(newTags);
    const decrease = this.prep('UPDATE tag_counts SET count = count - 1 WHERE tag = @tag');
    const remove = this.prep('DELETE FROM tag_counts WHERE tag = @tag AND count <= 0');
    const increase = this.prep(`
      INSERT INTO tag_counts (tag, count) VALUES (@tag, 1)
      ON CONFLICT(tag) DO UPDATE SET count = count + 1
    `);
    for (const tag of before) {
      if (after.has(tag)) continue;
      decrease.run({ tag });
      remove.run({ tag });
    }
    for (const tag of after) if (!before.has(tag)) increase.run({ tag });
  }

  getSeries(id) {
    return this.prep('SELECT * FROM series WHERE id = @id').get({ id: String(id) }) || null;
  }

  groupKeyOf(row) {
    if (!row) return null;
    return row.group_id ? `g:${row.group_id}` : `s:${row.id}`;
  }

  groupKeyOfId(id) {
    return this.groupKeyOf(this.prep('SELECT id, group_id FROM series WHERE id = @id').get({ id: String(id) }));
  }

  titleFields(name) {
    const parsed = parseTitle(name);
    return { base_title: parsed.base, base_key: baseKey(parsed.base), season_no: parsed.season };
  }

  /** 来自榜单 / 分类列表的数据（不含上线时间与系列编号） */
  upsertFromList(item, { typeSrc = 3, castOverride = false, now = Date.now() } = {}) {
    const name = String(item.name || item.title || '').trim();
    // 列表会把 offline 重置为 0，先保留之前排入封面队列的下架复核任务。
    this.prep(`
      UPDATE detail_queue SET reason = 'recheck' WHERE id = @id AND reason = 'cover'
        AND EXISTS (SELECT 1 FROM series WHERE id = @id AND offline = 1)
    `).run({ id: String(item.id) });
    this.prep(`
      INSERT INTO series (id, name, base_title, base_key, season_no, id_time, type, type_src, episodes, episodes_total,
        episode_text, finished, intro, tags, actors, record_no, heat, rating, rating_count, likes, favorites, shares, paid, cover,
        offline, upcoming, list_at, created_at, updated_at)
      VALUES (@id, @name, @base_title, @base_key, @season_no, @id_time, @type, @type_src, @episodes, @episodes_total,
        @episode_text, @finished, @intro, @tags, @actors, @record_no, @heat, @rating, @rating_count, @likes, @favorites, @shares, @paid, @cover,
        0, @upcoming, @now, @now, @now)
      ON CONFLICT(id) DO UPDATE SET
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE series.name END,
        base_title = CASE WHEN excluded.name <> '' THEN excluded.base_title ELSE series.base_title END,
        base_key = CASE WHEN excluded.name <> '' THEN excluded.base_key ELSE series.base_key END,
        season_no = CASE WHEN excluded.name <> '' THEN excluded.season_no ELSE series.season_no END,
        type = CASE WHEN excluded.type IS NOT NULL AND excluded.type_src >= series.type_src THEN excluded.type ELSE series.type END,
        type_src = CASE WHEN excluded.type IS NOT NULL AND excluded.type_src >= series.type_src THEN excluded.type_src ELSE series.type_src END,
        episodes = COALESCE(excluded.episodes, series.episodes),
        episodes_total = COALESCE(excluded.episodes_total, series.episodes_total),
        episode_text = COALESCE(excluded.episode_text, series.episode_text),
        finished = COALESCE(excluded.finished, series.finished),
        intro = COALESCE(excluded.intro, series.intro),
        tags = CASE WHEN excluded.tags IS NOT NULL AND (series.tags IS NULL OR length(excluded.tags) >= length(series.tags)) THEN excluded.tags ELSE series.tags END,
        actors = CASE WHEN @cast_override = 1 THEN COALESCE(excluded.actors, series.actors) ELSE COALESCE(series.actors, excluded.actors) END,
        record_no = COALESCE(excluded.record_no, series.record_no),
        heat = COALESCE(excluded.heat, series.heat),
        rating = COALESCE(excluded.rating, series.rating),
        rating_count = COALESCE(excluded.rating_count, series.rating_count),
        likes = COALESCE(excluded.likes, series.likes),
        favorites = COALESCE(excluded.favorites, series.favorites),
        shares = COALESCE(excluded.shares, series.shares),
        paid = COALESCE(excluded.paid, series.paid),
        cover = COALESCE(excluded.cover, series.cover),
        offline = 0,
        upcoming = excluded.upcoming,
        list_at = excluded.list_at,
        updated_at = excluded.updated_at
    `).run({
      id: String(item.id),
      name,
      ...this.titleFields(name),
      id_time: idTimeSec(item.id),
      type: item.type || null,
      type_src: item.type ? typeSrc : 0,
      episodes: item.episodes,
      episodes_total: item.episodesTotal,
      episode_text: item.episodeText,
      finished: item.finished,
      intro: item.intro,
      tags: joinTags(item.tags || item.genres),
      actors: item.cast && item.cast.length ? item.cast.join('、') : null,
      record_no: item.recordNo,
      heat: item.heat,
      rating: item.rating,
      rating_count: item.ratingCount,
      likes: item.likes,
      favorites: item.favorites,
      shares: item.shares,
      paid: item.paid,
      cover: item.cover || null,
      upcoming: item.reservation ? 1 : 0,
      cast_override: castOverride ? 1 : 0,
      now
    });
  }

  /** 来自详情页的完整资料（系列编号、上线时间、原著、已上线季数以详情页为准） */
  upsertFromDetail(d, now = Date.now()) {
    this.prep(`
      INSERT INTO series (id, name, base_title, base_key, season_no, id_time, type, type_src, episodes, episodes_total,
        episode_text, finished, first_visible, intro, tags, actors, record_no, group_id, group_official, novel, next_season,
        heat, rating, rating_count, likes, favorites, rank_label, reviews, reviews_total, paid, cover, offline, upcoming, detail_at, created_at, updated_at)
      VALUES (@id, @name, @base_title, @base_key, @season_no, @id_time, @type, @type_src, @episodes, @episodes_total,
        @episode_text, @finished, @first_visible, @intro, @tags, @actors, @record_no, @group_id, @group_official, @novel, @next_season,
        @heat, @rating, @rating_count, @likes, @favorites, @rank_label, @reviews, @reviews_total, @paid, @cover, 0, @upcoming, @now, @now, @now)
      ON CONFLICT(id) DO UPDATE SET
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE series.name END,
        base_title = CASE WHEN excluded.name <> '' THEN excluded.base_title ELSE series.base_title END,
        base_key = CASE WHEN excluded.name <> '' THEN excluded.base_key ELSE series.base_key END,
        season_no = CASE WHEN excluded.name <> '' THEN excluded.season_no ELSE series.season_no END,
        type = CASE WHEN series.type IS NULL AND excluded.type IS NOT NULL THEN excluded.type ELSE series.type END,
        type_src = CASE WHEN series.type IS NULL AND excluded.type IS NOT NULL THEN excluded.type_src ELSE series.type_src END,
        episodes = COALESCE(excluded.episodes, series.episodes),
        episodes_total = COALESCE(excluded.episodes_total, series.episodes_total),
        episode_text = COALESCE(excluded.episode_text, series.episode_text),
        finished = COALESCE(excluded.finished, series.finished),
        first_visible = COALESCE(excluded.first_visible, series.first_visible),
        intro = COALESCE(excluded.intro, series.intro),
        tags = COALESCE(excluded.tags, series.tags),
        actors = COALESCE(excluded.actors, series.actors),
        record_no = COALESCE(excluded.record_no, series.record_no),
        group_id = excluded.group_id,
        group_official = excluded.group_official,
        novel = COALESCE(excluded.novel, series.novel),
        next_season = excluded.next_season,
        heat = COALESCE(excluded.heat, series.heat),
        rating = COALESCE(excluded.rating, series.rating),
        rating_count = COALESCE(excluded.rating_count, series.rating_count),
        likes = COALESCE(excluded.likes, series.likes),
        favorites = COALESCE(excluded.favorites, series.favorites),
        rank_label = excluded.rank_label,
        reviews = COALESCE(excluded.reviews, series.reviews),
        reviews_total = COALESCE(excluded.reviews_total, series.reviews_total),
        paid = COALESCE(excluded.paid, series.paid),
        cover = COALESCE(excluded.cover, series.cover),
        offline = 0,
        upcoming = CASE WHEN excluded.first_visible IS NOT NULL THEN excluded.upcoming ELSE series.upcoming END,
        detail_at = excluded.detail_at,
        updated_at = excluded.updated_at
    `).run({
      id: d.id,
      name: d.name || '',
      ...this.titleFields(d.name),
      id_time: idTimeSec(d.id),
      type: d.inferredType,
      type_src: d.inferredType ? 1 : 0,
      episodes: d.episodes,
      episodes_total: d.episodesTotal,
      episode_text: d.episodeText,
      finished: d.finished,
      first_visible: d.firstVisible,
      intro: d.intro,
      tags: joinTags(d.tags),
      actors: d.cast && d.cast.length ? d.cast.join('、') : null,
      record_no: d.recordNo,
      group_id: d.groupId,
      group_official: d.groupOfficial,
      novel: d.novel,
      next_season: d.nextSeason,
      heat: d.heat,
      rating: d.rating,
      rating_count: d.ratingCount,
      likes: d.likes,
      favorites: d.favorites,
      rank_label: d.rankLabel,
      reviews: d.reviews?.length ? JSON.stringify(d.reviews) : null,
      reviews_total: d.reviews?.length ? d.reviewsTotal ?? null : null,
      paid: d.paid,
      cover: d.cover || null,
      upcoming: d.firstVisible && d.firstVisible * 1000 > now ? 1 : 0,
      now
    });
  }

  /** 详情页 404：已下架或编号无效 */
  markOffline(id, now = Date.now()) {
    this.prep(`
      INSERT INTO series (id, name, id_time, offline, detail_at, created_at, updated_at)
      VALUES (@id, '', @id_time, 1, @now, @now, @now)
      ON CONFLICT(id) DO UPDATE SET offline = CASE WHEN series.upcoming = 1 THEN 0 ELSE 1 END, detail_at = @now, updated_at = @now
    `).run({ id: String(id), id_time: idTimeSec(id), now });
  }

  addStats(day, id, m) {
    if (m.heat == null && m.favorites == null && m.likes == null && m.rating == null) return;
    this.prep(`
      INSERT INTO stats (id, day, heat, favorites, likes, rating, rating_count, episodes)
      VALUES (@id, @day, @heat, @favorites, @likes, @rating, @rating_count, @episodes)
      ON CONFLICT(id, day) DO UPDATE SET
        heat = COALESCE(excluded.heat, stats.heat),
        favorites = COALESCE(excluded.favorites, stats.favorites),
        likes = COALESCE(excluded.likes, stats.likes),
        rating = COALESCE(excluded.rating, stats.rating),
        rating_count = COALESCE(excluded.rating_count, stats.rating_count),
        episodes = COALESCE(excluded.episodes, stats.episodes)
    `).run({ id: String(id), day, heat: m.heat, favorites: m.favorites, likes: m.likes, rating: m.rating, rating_count: m.ratingCount, episodes: m.episodes });
  }

  /**
   * 当日快照缺收藏或点赞的活跃剧，从详情页补齐精确指标。
   * 同一剧一天只由本扫描入队一次；后续失败交给 DetailWorker 退避，不因每分钟扫描重置重试次数。
   */
  enqueueDailyMetrics(day, priority, limit, now = Date.now()) {
    if (limit <= 0) return 0;
    return this.tx(() => {
      const rows = this.prep(`
        SELECT s.id FROM stats st
        JOIN series s ON s.id = st.id
        WHERE st.day = @day AND (st.favorites IS NULL OR st.likes IS NULL)
          AND s.name <> '' AND s.detail_at IS NOT NULL AND s.offline = 0 AND s.upcoming = 0
          AND COALESCE(s.metrics_enqueued_day, '') <> @day
        ORDER BY st.heat DESC, s.updated_at DESC, s.id ASC
        LIMIT @limit
      `).all({ day, limit });
      const mark = this.prep('UPDATE series SET metrics_enqueued_day = @day WHERE id = @id');
      for (const row of rows) {
        mark.run({ id: row.id, day });
        this.enqueue(row.id, priority, 'metrics', now, { automatic: true });
      }
      return rows.length;
    });
  }

  /**
   * 主动扫描资料到期剧，不依赖它是否再次出现在榜单、分类或地图中。
   * first_visible/id_time 是秒，detail_at 是毫秒；两个日期字段分别比较。
   * 每日标记防止已耗尽重试的任务被下一分钟扫描重新入队。
   */
  enqueueDueDetails(day, priority, limit, now, { recentBorn, midBorn, recentBefore, midBefore, oldBefore }) {
    if (limit <= 0) return 0;
    return this.tx(() => {
      const rows = this.prep(`
        SELECT s.id FROM series s
        WHERE s.name <> '' AND s.detail_at IS NOT NULL AND s.offline = 0 AND s.upcoming = 0
          AND COALESCE(s.refresh_enqueued_day, '') <> @day
          AND s.detail_at < CASE
            WHEN COALESCE(NULLIF(s.first_visible, 0), s.id_time, 0) >= @recentBorn THEN @recentBefore
            WHEN COALESCE(NULLIF(s.first_visible, 0), s.id_time, 0) >= @midBorn THEN @midBefore
            ELSE @oldBefore
          END
        ORDER BY s.detail_at ASC, s.id ASC
        LIMIT @limit
      `).all({ day, recentBorn, midBorn, recentBefore, midBefore, oldBefore, limit });
      const mark = this.prep('UPDATE series SET refresh_enqueued_day = @day WHERE id = @id');
      for (const row of rows) {
        mark.run({ id: row.id, day });
        this.enqueue(row.id, priority, 'refresh', now, { automatic: true });
      }
      return rows.length;
    });
  }

  /**
   * 重算指定季的日增和精确七日增量，并刷新它们所属的合并系列。
   * 详情补抓会单独写入当日 stats；不在这里重算，已有增量会保持旧值直到下一轮榜单/分类任务。
   */
  recomputeDeltasForIds(ids, day = bjDay(), now = Date.now()) {
    if (!ids.length) return 0;
    const rows = this.prep('SELECT id, heat, favorites, likes FROM stats WHERE day = @day AND id IN (SELECT value FROM json_each(@ids))').all({ day, ids: JSON.stringify(ids) });
    const prev1 = this.prep('SELECT heat, favorites, likes FROM stats WHERE id = @id AND day < @day AND day >= @min ORDER BY day DESC LIMIT 1');
    const prev7 = this.prep('SELECT heat, favorites, likes FROM stats WHERE id = @id AND day = @d7');
    const update = this.prep(`UPDATE series SET heat_d1 = @hd1, fav_d1 = @fd1, like_d1 = @ld1,
      heat_d7 = @heat_d7, fav_d7 = @fav_d7, like_d7 = @like_d7, heat_r7 = @heat_r7, delta_day = @day WHERE id = @id`);
    const min = dayAdd(day, -3);
    const d7 = dayAdd(day, -TREND_DAYS);
    const diff = (a, b) => (a != null && b != null ? a - b : null);
    const updated = [];
    this.tx(() => {
      for (const row of rows) {
        const p1 = prev1.get({ id: row.id, day, min });
        const p7 = prev7.get({ id: row.id, d7 });
        update.run({
          id: row.id, day,
          hd1: diff(row.heat, p1?.heat), fd1: diff(row.favorites, p1?.favorites), ld1: diff(row.likes, p1?.likes),
          ...computeSevenDayTrend(row, p7)
        });
        updated.push(row.id);
      }
      if (updated.length) this.recomputeGroupsForIds(updated, now, day);
    });
    return updated.length;
  }

  // ---------------- 详情页抓取队列 ----------------

  /**
   * automatic：定时扫描只提升尚可领取的任务，不打断在途租约或退避。
   * 否则可能使同一剧被并发重复抓取，或绕过 worker 的失败退避。
   */
  enqueue(id, priority, reason, now = Date.now(), { automatic = false } = {}) {
    this.prep(`
      INSERT INTO detail_queue (id, priority, reason, added_at, attempts, next_try, seq)
      VALUES (@id, @priority, @reason, @now, 0, 0, @seq)
      ON CONFLICT(id) DO UPDATE SET
        seq = CASE WHEN @automatic = 1 AND detail_queue.next_try > @now THEN detail_queue.seq
                   WHEN excluded.priority > detail_queue.priority THEN excluded.seq ELSE detail_queue.seq END,
        reason = CASE WHEN @automatic = 1 AND detail_queue.next_try > @now THEN detail_queue.reason
                       WHEN excluded.priority > detail_queue.priority THEN excluded.reason ELSE detail_queue.reason END,
        next_try = CASE WHEN @automatic = 1 THEN detail_queue.next_try
                        WHEN excluded.priority >= 95 THEN 0
                        WHEN excluded.priority >= 85 AND excluded.priority > detail_queue.priority AND detail_queue.attempts < 3 THEN 0
                        ELSE detail_queue.next_try END,
        priority = CASE WHEN @automatic = 1 AND detail_queue.next_try > @now THEN detail_queue.priority
                        ELSE MAX(detail_queue.priority, excluded.priority) END
    `).run({ id: String(id), priority, reason, now, seq: -(idTimeSec(id) || 0), automatic: automatic ? 1 : 0 });
  }

  /**
   * 还没有封面 key 的剧，全部排进详情页队列（一次性补抓封面）。
   * 包含已标记下架的剧（含从没抓到过剧名的）：旧版本会把反爬验证页误判成下架，重抓一次即可纠正；
   * 真下架的会再次得到 404，状态不变。
   * 不含预约中的剧：上线前详情页是 404，拿不到封面。
   */
  enqueueMissingCovers(priority, now = Date.now()) {
    return this.tx(() => {
      const ids = this.prep('SELECT id FROM series WHERE cover IS NULL AND upcoming = 0').all();
      for (const { id } of ids) this.enqueue(id, priority, 'cover', now);
      return ids.length;
    });
  }

  /** 取出一批待抓取编号，并按 next_try 租用 10 分钟防止重复领取。 */
  leaseQueue(limit, now = Date.now(), minPriority = 0) {
    return this.tx(() => {
      const pending = this.prep(`
        SELECT id, priority, reason, attempts, @until AS leaseUntil FROM detail_queue
        WHERE priority >= @minp AND next_try <= @now ORDER BY priority DESC, seq ASC LIMIT @limit
      `);
      const fulfilled = this.prep(`
        SELECT 1 FROM series WHERE id = @id AND offline = 0 AND detail_at IS NOT NULL AND cover IS NOT NULL
      `);
      const lease = this.prep('UPDATE detail_queue SET next_try = @until WHERE id = @id');
      const jobs = [];
      while (jobs.length < limit) {
        const rows = pending.all({ now, until: now + QUEUE_LEASE_MS, limit: limit - jobs.length, minp: minPriority });
        if (!rows.length) break;
        for (const row of rows) {
          if (row.reason === 'cover' && fulfilled.get(row)) {
            this.queueDone(row.id);
            continue;
          }
          lease.run({ id: row.id, until: row.leaseUntil });
          jobs.push(row);
        }
      }
      return jobs;
    });
  }

  queueDone(id, job) {
    this.prep(`DELETE FROM detail_queue WHERE ${QUEUE_MATCH}`).run({ ...job, id: String(id) });
  }

  /** 上游要求验证或已暂停，保留单剧重试预算。未发出的任务保持原来的顺序及错误记录。 */
  queueDefer(job, pausedUntil, error, now = Date.now()) {
    const next = Math.max(pausedUntil, now + retryDelay(1));
    return this.prep(`
      UPDATE detail_queue SET next_try = @next, seq = COALESCE(@seq, seq), last_error = COALESCE(@error, last_error)
      WHERE ${QUEUE_MATCH}
    `).run({ ...job, next, seq: error ? this.tailSeq(now) : null, error }).changes;
  }

  /**
   * 抓取失败（500/503/限流/超时/网络错误）：挪到同优先级队尾，并按指数退避推迟下次抓取。
   * 第 n 次失败等待 30 秒 × 2^(n-1)（±20% 随机抖动，最长 6 小时）；连续失败 MAX_ATTEMPTS 次后移出队列，
   * 等站点地图/榜单/分类下次再遇到它时重新加入。
   */
  queueRetry(id, attempts, now = Date.now(), error = '', job) {
    if (attempts > MAX_ATTEMPTS) return this.queueDone(id, job);
    return this.prep(`UPDATE detail_queue SET attempts = @attempts, next_try = @next, seq = @seq, last_error = @error WHERE ${QUEUE_MATCH}`)
      .run({ ...job, id: String(id), attempts, next: now + retryDelay(attempts), seq: this.tailSeq(now), error: String(error).slice(0, 200) }).changes;
  }

  /** 队尾序号：当前毫秒数（总大于新剧的负序号），同一毫秒内递增 */
  tailSeq(now = Date.now()) {
    this.lastTail = Math.max(now, (this.lastTail || 0) + 1);
    return this.lastTail;
  }

  // ---------------- 系列合并 ----------------

  groupMembers(groupId) {
    return this.prep('SELECT * FROM series WHERE group_id = @g').all({ g: String(groupId) });
  }

  /** 重新计算一个合并行（g:系列编号 或 s:单剧编号） */
  recomputeGroup(key, now = Date.now(), deltaDay = bjDay(now)) {
    if (!key) return null;
    const previous = this.prep('SELECT tags FROM groups WHERE gkey = @gkey').get({ gkey: key });
    const isGroup = key.startsWith('g:');
    let members = isGroup
      ? this.prep('SELECT * FROM series WHERE group_id = @g').all({ g: key.slice(2) })
      : this.prep('SELECT * FROM series WHERE id = @id AND group_id IS NULL').all({ id: key.slice(2) });
    members = members.filter(m => m.name);
    if (!members.length) {
      this.tx(() => {
        this.adjustTagCounts(splitTags(previous?.tags), []);
        this.prep('DELETE FROM groups WHERE gkey = @gkey').run({ gkey: key });
      });
      return null;
    }
    const nowSec = Math.floor(now / 1000);
    const online = members.filter(m => !m.offline);
    const pool = online.length ? online : members;
    const released = online.filter(m => isReleasedSeason(m, now));
    const ordered = [...pool].sort(byRelease);
    const latest = ordered[ordered.length - 1];
    const hottest = pool.reduce((a, b) => ((b.heat || 0) > (a.heat || 0) ? b : a), pool[0]);

    const typeVotes = new Map();
    for (const m of pool) if (m.type) typeVotes.set(m.type, (typeVotes.get(m.type) || 0) + 1 + (m.type_src || 0));
    const type = [...typeVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;

    const tagVotes = new Map();
    for (const m of [...pool].reverse()) for (const t of splitTags(m.tags)) tagVotes.set(t, (tagVotes.get(t) || 0) + 1);
    const tags = joinTags([...tagVotes.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t));

    const numeric = field => pool
      .map(member => member[field])
      .filter(value => value != null && Number.isFinite(Number(value)))
      .map(Number);
    const median = field => medianValue(numeric(field), true);
    let ratingWeighted = 0;
    let ratingWeight = 0;
    for (const m of pool) {
      if (m.rating > 0 && m.rating <= 10 && m.rating_count > 0) {
        ratingWeighted += m.rating * m.rating_count;
        ratingWeight += m.rating_count;
      }
    }
    const rating = ratingWeight ? ratingWeighted / ratingWeight : latest.rating ?? null;

    const visibles = pool.map(m => m.first_visible).filter(Boolean);
    const estimate = !visibles.length;
    const times = estimate ? pool.map(m => m.id_time).filter(Boolean) : visibles;
    const official = Math.max(0, ...members.map(m => m.group_official || 0)) || null;

    const row = {
      gkey: key,
      title: groupTitle(pool),
      names: `|${members.map(m => m.name).join('|')}|`,
      lead_id: hottest.id,
      latest_id: latest.id,
      type,
      tags,
      intro: latest.intro || hottest.intro || null,
      novel: pool.find(m => m.novel)?.novel || null,
      seasons_found: online.length,
      seasons_released: released.length,
      seasons_official: isGroup ? official : null,
      total_episodes: released.reduce((acc, m) => acc + (m.episodes || 0), 0),
      latest_episodes: latest.episodes ?? null,
      heat: median('heat'),
      favorites: median('favorites'),
      likes: median('likes'),
      rating,
      rating_count: ratingWeight || null,
      first_visible: times.length ? Math.min(...times) : null,
      latest_visible: times.length ? Math.max(...times) : null,
      visible_est: estimate ? 1 : 0,
      finished: latest.finished ?? null,
      offline: online.length ? 0 : 1,
      upcoming: online.length && !released.length && online.every(m => m.upcoming || (m.first_visible && m.first_visible > nowSec)) ? 1 : 0,
      heat_d1: median('heat_d1'),
      fav_d1: median('fav_d1'),
      like_d1: median('like_d1'),
      ...aggregateSevenDayTrends(members, now, deltaDay),
      now
    };
    const recommendation = this.recommendationContext ? computeRecommendationScore(row, this.recommendationContext) : null;
    this.tx(() => {
      this.adjustTagCounts(splitTags(previous?.tags), splitTags(tags));
      this.prep(`
        INSERT INTO groups (gkey, title, names, lead_id, latest_id, type, tags, intro, novel, seasons_found, seasons_released,
          seasons_official, total_episodes, latest_episodes, heat, favorites, likes, rating, rating_count, first_visible,
          latest_visible, visible_est, finished, offline, upcoming, heat_d1, fav_d1, like_d1, heat_d7, fav_d7, like_d7,
          heat_r7, heat_d7_count, fav_d7_count, like_d7_count, trend_seasons, updated_at)
        VALUES (@gkey, @title, @names, @lead_id, @latest_id, @type, @tags, @intro, @novel, @seasons_found, @seasons_released,
          @seasons_official, @total_episodes, @latest_episodes, @heat, @favorites, @likes, @rating, @rating_count, @first_visible,
          @latest_visible, @visible_est, @finished, @offline, @upcoming, @heat_d1, @fav_d1, @like_d1, @heat_d7, @fav_d7, @like_d7,
          @heat_r7, @heat_d7_count, @fav_d7_count, @like_d7_count, @trend_seasons, @now)
        ON CONFLICT(gkey) DO UPDATE SET
          title = excluded.title, names = excluded.names, lead_id = excluded.lead_id, latest_id = excluded.latest_id,
          type = excluded.type, tags = excluded.tags, intro = excluded.intro, novel = excluded.novel,
          seasons_found = excluded.seasons_found, seasons_released = excluded.seasons_released,
          seasons_official = excluded.seasons_official, total_episodes = excluded.total_episodes,
          latest_episodes = excluded.latest_episodes, heat = excluded.heat, favorites = excluded.favorites,
          likes = excluded.likes, rating = excluded.rating, rating_count = excluded.rating_count,
          first_visible = excluded.first_visible, latest_visible = excluded.latest_visible,
          visible_est = excluded.visible_est, finished = excluded.finished, offline = excluded.offline, upcoming = excluded.upcoming,
          heat_d1 = excluded.heat_d1, fav_d1 = excluded.fav_d1, like_d1 = excluded.like_d1,
          heat_d7 = excluded.heat_d7, fav_d7 = excluded.fav_d7, like_d7 = excluded.like_d7,
          heat_r7 = excluded.heat_r7, heat_d7_count = excluded.heat_d7_count, fav_d7_count = excluded.fav_d7_count,
          like_d7_count = excluded.like_d7_count, trend_seasons = excluded.trend_seasons,
          updated_at = excluded.updated_at
      `).run(row);
      if (recommendation) this.saveRecommendationScore(recommendation, now);
    });
    if (this.recommendationContext && !this.recommendationContext.activeCount && !row.offline && !row.upcoming) {
      this.recomputeRecommendationScores(now);
    }
    return row;
  }

  /** 重新计算若干剧所在的合并行 */
  recomputeGroupsForIds(ids, now = Date.now(), deltaDay = bjDay(now)) {
    const keys = new Set();
    const lookup = this.prep('SELECT id, group_id FROM series WHERE id = @id');
    for (const id of ids) {
      const row = lookup.get({ id: String(id) });
      if (row) keys.add(this.groupKeyOf(row));
    }
    for (const key of keys) this.recomputeGroup(key, now, deltaDay);
    return keys.size;
  }

  /** 旧版一到十天的差值不能继续作为七日观察；原始 stats 保留以便重算。 */
  clearLegacySevenDayDeltas() {
    if (this.getMeta('deltas:version') === DELTA_VERSION) return;
    const counts = new Map();
    const now = Date.now();
    for (const member of this.prep(
      "SELECT id, group_id, offline, upcoming, episodes, first_visible FROM series WHERE name <> ''"
    ).all()) {
      if (!isReleasedSeason(member, now)) continue;
      const key = this.groupKeyOf(member);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    this.tx(() => {
      this.db.exec(`
        UPDATE series SET heat_d7 = NULL, fav_d7 = NULL, like_d7 = NULL, heat_r7 = NULL
        WHERE heat_d7 IS NOT NULL OR fav_d7 IS NOT NULL OR like_d7 IS NOT NULL OR heat_r7 IS NOT NULL;
      `);
      const update = this.prep(`UPDATE groups SET heat_d7 = NULL, fav_d7 = NULL, like_d7 = NULL, heat_r7 = NULL,
        heat_d7_count = 0, fav_d7_count = 0, like_d7_count = 0, trend_seasons = @seasons WHERE gkey = @gkey`);
      for (const { gkey } of this.prep('SELECT gkey FROM groups').all()) update.run({ gkey, seasons: counts.get(gkey) || 0 });
    });
  }

  saveRecommendationScore(score, now) {
    this.prep(`
      UPDATE groups SET s_heat = @s_heat, s_heat_d7 = @s_heat_d7, s_fav = @s_fav, s_fav_d7 = @s_fav_d7,
        s_like = @s_like, s_like_d7 = @s_like_d7, s_rating = @s_rating, rec_score = @rec_score, rec_at = @now
      WHERE gkey = @gkey
    `).run({ ...score, now });
  }

  /** 同一校准上下文用于批量与单行更新，避免当前指标配上旧评分。 */
  recomputeRecommendationScores(now = Date.now(), deltaDay = this.getMeta('deltas:day', null)) {
    const rows = this.prep(`
      SELECT gkey, heat, favorites, likes, rating, rating_count, heat_d7, fav_d7, like_d7, heat_r7,
        heat_d7_count, fav_d7_count, like_d7_count, trend_seasons, offline, upcoming
      FROM groups
    `).all();
    const context = buildRecommendationContext(rows);
    this.tx(() => {
      for (const row of rows) this.saveRecommendationScore(computeRecommendationScore(row, context), now);
      this.setMeta('rec:version', SCORE_VERSION);
      this.setMeta('rec:calibration', {
        at: now, deltaDay, weights: context.weights, priorCount: context.priorCount,
        headBaseWeight: context.headBaseWeight, headPercentile: context.headPercentile,
        activeCount: context.activeCount, ratingCount: context.ratings.count,
        metricCounts: Object.fromEntries(Object.entries(context.metrics).map(([field, ranker]) => [field, ranker.count])),
        trendSamples: context.trendSamples, trendScales: context.scales
      });
    });
    this.recommendationContext = context;
    return rows.length;
  }

  recommendationDetails(row) {
    if (row.rec_score == null) return null;
    return computeRecommendationScore(row, this.recommendationContext).rec_details;
  }

  // ---------------- 榜单 ----------------

  /** 榜单只记录“全部”榜（kind='all'），kind 列保留用于兼容旧数据库 */
  saveRank(board, day, updatedText, items, now = Date.now()) {
    const kind = 'all';
    this.tx(() => {
      this.prep('DELETE FROM rank_entries WHERE board = @board AND kind = @kind AND day = @day').run({ board, kind, day });
      const insert = this.prep(`
        INSERT OR REPLACE INTO rank_entries (board, kind, day, rank, id, metric, metric_text, heat, favorites, likes, rating,
          rating_count, shares, episodes, status_tags)
        VALUES (@board, @kind, @day, @rank, @id, @metric, @metric_text, @heat, @favorites, @likes, @rating,
          @rating_count, @shares, @episodes, @status_tags)
      `);
      for (const it of items) {
        insert.run({
          board, kind, day, rank: it.rank, id: it.id, metric: it.metric, metric_text: it.metricText, heat: it.heat,
          favorites: it.favorites, likes: it.likes, rating: it.rating, rating_count: it.ratingCount, shares: it.shares,
          episodes: it.episodes, status_tags: joinTags(it.statusTags)
        });
      }
      this.prep(`
        INSERT INTO rank_days (board, kind, day, updated_text, fetched_at, count) VALUES (@board, @kind, @day, @text, @now, @count)
        ON CONFLICT(board, kind, day) DO UPDATE SET updated_text = excluded.updated_text, fetched_at = excluded.fetched_at, count = excluded.count
      `).run({ board, kind, day, text: updatedText, now, count: items.length });
    });
  }
}

function openStore(dataDir) {
  return new Store(dataDir === ':memory:' ? ':memory:' : path.join(dataDir, 'hongguo.db'));
}

module.exports = { Store, openStore, retryDelay, MAX_ATTEMPTS };
