'use strict';
/**
 * 红果官网页面解析。只读取页面里内嵌的 JSON 数据，绝不执行页面脚本，也不下载任何图片
 * （封面只记录图片 key，由浏览器直接从红果图片 CDN 加载缩略图）。
 *
 *  - 详情页 /detail?series_id=…  → window._ROUTER_DATA.loaderData.detail_page
 *      seriesDetail（集数、上线时间、标签、season_info.series_group_id）
 *      seriesSocialInfo（评分、点赞、收藏、热度、热评）、faqs（已上线 N 季、原著）
 *    以及流式脚本 data-fn-name="r" 里的 recommendations.relatedDramas（相关作品）
 *  - 榜单页 /rank/<slug>?page=N → loaderData["rank_<slug>/page"].content.rankList
 *  - 分类页 /category/<type>/<genre>?page=N → loaderData["category_$"].recommendList
 *  - 站点地图 /sitemap/hongguoduanju/indexN.xml → 全部剧集编号 + lastmod
 */

const ENTITIES = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>', nbsp: ' ' };

function decodeHtml(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, key) => {
    if (key[0] === '#') {
      const code = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    const value = ENTITIES[key.toLowerCase()];
    return value === undefined ? entity : value;
  });
}

/** 从 start（指向 '{'）开始截取一个完整的 JSON 对象文本 */
function sliceJsonObject(text, start) {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === 92) escaped = true; // \
      else if (c === 34) quoted = false; // "
    } else if (c === 34) quoted = true;
    else if (c === 123) depth++; // {
    else if (c === 125 && --depth === 0) return text.slice(start, i + 1); // }
  }
  return null;
}

function readRouterData(html) {
  const text = String(html || '');
  const m = /_ROUTER_DATA\s*=\s*\{/.exec(text);
  if (!m) return null;
  const json = sliceJsonObject(text, m.index + m[0].length - 1);
  if (!json) return null;
  return JSON.parse(json);
}

const CHALLENGE_MARKERS = ['byted_acrawler', 'TTGCaptcha'];

/** 反爬验证页：只有验证脚本、没有页面数据 */
function isChallengePage(html) {
  const text = String(html || '');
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

/** 页面里形如 <script data-fn-name="r" data-fn-args='[...]'> 的流式数据 */
function fnScripts(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<script\b([^>]*\bdata-fn-name=[^>]*)>/gi)) {
    const attrs = m[1];
    const name = /data-fn-name=["']([^"']+)["']/.exec(attrs)?.[1];
    const raw = /data-fn-args=(?:"([^"]*)"|'([^']*)')/.exec(attrs);
    if (!name || !raw) continue;
    try {
      out.push({ name, args: JSON.parse(decodeHtml(raw[1] ?? raw[2])) });
    } catch {
      /* 个别脚本参数不是 JSON，忽略 */
    }
  }
  return out;
}

function safeJson(text) {
  try {
    return typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return null;
  }
}

/** “7789万热度” → 77890000；“1.2亿” → 120000000；数字原样返回 */
function parseCount(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  const m = /(\d+(?:\.\d+)?)\s*(亿|万|w|W|k|K)?/.exec(String(value).replace(/,/g, ''));
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (m[2] === '亿') n *= 1e8;
  else if (m[2] === '万' || m[2] === 'w' || m[2] === 'W') n *= 1e4;
  else if (m[2] === 'k' || m[2] === 'K') n *= 1e3;
  return Math.round(n);
}

function parseRating(value) {
  if (typeof value === 'number') return value > 0 ? value : null;
  const m = /(\d+(?:\.\d+)?)\s*分/.exec(String(value || ''));
  return m ? parseFloat(m[1]) : null;
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function strList(list) {
  return Array.isArray(list) ? list.map(x => String(x ?? '').trim()).filter(Boolean) : [];
}

/** 详情页内嵌的热评：官网按热评顺序返回，页面只展示前 4 条 */
function hotReviews(raw) {
  const items = [];
  for (const r of Array.isArray(raw?.reviews) ? raw.reviews : []) {
    const content = String(r?.content ?? '').trim();
    const id = String(r?.review_id ?? '').trim();
    if (!content) continue;
    items.push({
      id,
      user: String(r?.user_name ?? '').trim(),
      content,
      rating: toInt(r?.rating),
      likes: toInt(r?.digg_count),
      time: toInt(r?.create_time)
    });
    if (items.length === 4) break;
  }
  return { total: toInt(raw?.total_count), items };
}

/**
 * 封面地址 → 图片 key。详情页给的是带签名、约 60 天过期的地址，列表页给的是无签名地址，
 * 两者都形如 …/novel-pic/<key>~tplv-…，只保存 key，展示时再拼无签名的缩略图地址。
 */
function coverKey(url) {
  return /\/novel-pic\/([0-9a-f]{16,64})~/i.exec(String(url || ''))?.[1].toLowerCase() || null;
}

function castOf(celebrities) {
  return Array.isArray(celebrities) ? celebrities.map(c => String(c?.nickname || '').trim()).filter(Boolean) : [];
}

const TYPE_LABELS = { 漫剧: 'comic', 真人剧: 'real', 真人短剧: 'real', AI剧: 'ai', AI短剧: 'ai' };
const CATEGORY_TYPES = { 'comic-drama': 'comic', 'real-drama': 'real', 'ai-drama': 'ai' };

function episodeInfo(raw) {
  const info = safeJson(raw) || {};
  return {
    total: toInt(info.episode_total_cnt),
    finished: info.series_status === undefined || info.series_status === null ? null : Number(info.series_status) === 1 ? 1 : 0
  };
}

/**
 * 详情页 → 单季完整资料；官网明确表示剧不存在/已下架时返回 null。
 * 页面里根本没有数据（验证页、改版等）时抛错，由调用方重试，不能当成下架。
 */
function parseDetail(html, expectId) {
  const router = readRouterData(html);
  if (!router) throw new Error('详情页没有页面数据（可能是验证页或官网改版）');
  const page = router.loaderData?.detail_page;
  const sd = page?.seriesDetail;
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) throw new Error('详情页缺少剧集数据');
  if (page.isSuccess === false) {
    if (!router.errors && Object.keys(sd).length === 0) return null;
    throw new Error('详情页加载失败，无法确认上下架状态');
  }
  const id = String(sd.series_id);
  if ((typeof sd.series_id !== 'string' && !Number.isSafeInteger(sd.series_id)) || !/^\d{6,30}$/.test(id)) {
    throw new Error('详情页剧集编号无效');
  }
  if (expectId && id !== String(expectId)) throw new Error(`详情页剧集编号不匹配：${id} ≠ ${expectId}`);
  if (typeof sd.series_name !== 'string' || !sd.series_name.trim()) throw new Error('详情页缺少剧名');
  const social = page.seriesSocialInfo || {};
  const ep = episodeInfo(sd.series_episode_info);
  const reviews = hotReviews(social.reviews);

  let groupOfficial = null;
  let novel = null;
  let nextSeason = null;
  for (const faq of Array.isArray(page.faqs) ? page.faqs : []) {
    const q = String(faq?.question || '');
    const a = String(faq?.answer || '');
    let m;
    if ((m = /已上线\s*(\d+)\s*季/.exec(a))) groupOfficial = Number(m[1]);
    if ((m = /原著(?:小说)?(?:叫|是|为)?《(.+?)》/.exec(a))) novel = m[1].trim();
    if (/最新一季/.test(q) && a) nextSeason = a.replace(/[。.\s]+$/, '');
  }

  const rec = fnScripts(html).find(s => s.name === 'r' && s.args?.[1] === 'recommendations')?.args?.[2];
  const related = (Array.isArray(rec?.relatedDramas) ? rec.relatedDramas : [])
    .map(r => ({ id: String(r?.series_id || ''), name: String(r?.series_name || '').trim(), episodes: parseCount(r?.episode_right_text) }))
    .filter(r => /^\d{6,}$/.test(r.id) && r.name);

  const firstVisible = toInt(sd.first_visible_time);
  const cast = castOf(sd.celebrities);
  return {
    id,
    name: sd.series_name.trim(),
    episodes: toInt(sd.episode_cnt),
    episodesTotal: ep.total,
    episodeText: sd.episode_right_text || null,
    finished: ep.finished,
    cover: coverKey(sd.series_cover),
    firstVisible: firstVisible && firstVisible > 0 ? firstVisible : null,
    intro: sd.series_intro || null,
    tags: strList(sd.tags),
    cast,
    // 详情页没有“漫剧/真人剧/AI剧”字段；有真人演员表的基本是真人剧（仅作推断）
    inferredType: cast.length ? 'real' : null,
    recordNo: sd.record_number || null,
    paid: sd.pay_type === undefined ? null : Number(sd.pay_type) ? 1 : 0,
    groupId: sd.season_info?.series_group_id ? String(sd.season_info.series_group_id) : null,
    groupOfficial,
    novel,
    nextSeason,
    heat: toInt(social.hot_score_data?.score) ?? parseCount(social.hot_score_data?.text),
    rating: parseRating(social.rating),
    ratingCount: toInt(social.rating_count),
    likes: toInt(social.series_like_count),
    favorites: toInt(social.series_favorite_count),
    rankLabel: social.rank_label || null,
    reviews: reviews.items,
    reviewsTotal: reviews.total,
    related,
    hasMoreRelated: Boolean(rec?.hasMoreRelatedDramas)
  };
}

/** 榜单页 → { route, updatedText, pageNum, totalPages, items } */
function parseRank(html) {
  const router = readRouterData(html);
  const entry = Object.entries(router?.loaderData || {}).find(([key, value]) => /^rank_.+\/page$/.test(key) && value && typeof value === 'object');
  if (!entry) return null;
  const [route, page] = entry;
  let content = safeJson(page.content);
  if (!Array.isArray(content?.rankList)) {
    // 旧版页面：数据在流式脚本 mergeLoaderData 里
    for (const s of fnScripts(html)) {
      if (s.name !== 'mergeLoaderData' || s.args?.[0] !== route) continue;
      const part = (Array.isArray(s.args[1]) ? s.args[1] : []).find(x => x?.key === 'content' && x.routerDataFnName === 'p');
      if (part?.routerDataFnArgs?.[0]) content = safeJson(part.routerDataFnArgs[0]);
    }
  }
  if (!content || content.isSuccess === false || !Array.isArray(content.rankList)) return null;
  const items = [];
  const seen = new Set();
  for (const it of content.rankList) {
    const id = String(it?.seriesId || it?.id || '');
    const rank = toInt(it?.rank);
    if (!/^\d{6,}$/.test(id) || !rank || seen.has(id)) continue;
    seen.add(id);
    const tags = strList(it.tags);
    let type = null;
    if (tags.length && TYPE_LABELS[tags[0]]) type = TYPE_LABELS[tags.shift()];
    const castTag = tags.find(t => t.includes('·'));
    const heatText = typeof it.heatText === 'string' && /热度/.test(it.heatText) && !/最高/.test(it.heatText) ? it.heatText : null;
    items.push({
      id,
      rank,
      title: String(it.title || '').trim(),
      type,
      genres: tags.filter(t => !t.includes('·')),
      cast: castTag ? castTag.split('·').map(s => s.trim()).filter(Boolean) : [],
      rankType: it.rankType || null,
      reservation: Boolean(it.reservationOnly),
      metricText: String(it.primaryMetricText || it.heatText || ''),
      metric: parseCount(it.primaryMetricText || it.heatText),
      heat: heatText ? parseCount(heatText) : null,
      statusTags: strList(it.statusTags),
      rating: parseRating(it.scoreText),
      ratingCount: parseCount(it.scoreCountText),
      favorites: parseCount(it.favoriteText),
      likes: parseCount(it.likeText),
      shares: parseCount(it.shareText),
      intro: it.description || null,
      episodes: it.reservationOnly ? null : toInt(it.episodeCount),
      cover: coverKey(it.cover),
      paid: it.isPaid ? 1 : 0
    });
  }
  return {
    route,
    updatedText: String(page.updatedText || ''),
    pageNum: toInt(content.pagination?.pageNum) || toInt(page.pageNum) || 1,
    totalPages: toInt(content.pagination?.totalPages) || 1,
    items
  };
}

/** 分类页 → { type, pageNum, totalPages, total, genres, items } */
function parseCategory(html) {
  const router = readRouterData(html);
  const data = Object.values(router?.loaderData || {}).find(v => v && typeof v === 'object' && Array.isArray(v.recommendList));
  if (!data || data.isSuccess === false) return null;
  const type = CATEGORY_TYPES[data.categoryRoute?.contentType] || null;
  const genres = (Array.isArray(data.selectorList) ? data.selectorList : [])
    .flatMap(row => (Array.isArray(row?.items) ? row.items : []))
    .filter(x => /^[a-z0-9-]+$/.test(x?.selector_item_id || '') && x.show_name)
    .map(x => ({ slug: x.selector_item_id, label: String(x.show_name) }));
  const items = [];
  const seen = new Set();
  for (const x of data.recommendList) {
    const id = String(x?.series_id || '');
    if (!/^\d{6,}$/.test(id) || seen.has(id) || !x.series_name) continue;
    seen.add(id);
    const ep = episodeInfo(x.series_episode_info);
    items.push({
      id,
      name: String(x.series_name).trim(),
      type,
      episodes: toInt(x.episode_cnt),
      episodesTotal: ep.total,
      episodeText: x.episode_right_text || null,
      finished: ep.finished,
      cover: coverKey(x.series_cover),
      intro: x.series_intro || null,
      tags: strList(x.tags),
      cast: castOf(x.celebrities),
      recordNo: x.record_number || null,
      rating: parseRating(x.rating),
      likes: toInt(x.series_like_count),
      favorites: toInt(x.series_favorite_count),
      heat: toInt(x.hot_score_data?.score) ?? parseCount(x.hot_score_data?.text),
      paid: x.pay_type === undefined ? null : Number(x.pay_type) ? 1 : 0
    });
  }
  return {
    type,
    pageNum: toInt(data.pagination?.pageNum) || 1,
    totalPages: toInt(data.pagination?.totalPages) || 1,
    total: toInt(data.pagination?.total) || items.length,
    genres,
    items
  };
}

function parseSitemapIndex(xml) {
  return [...String(xml || '').matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(m => decodeHtml(m[1])).filter(u => /\.xml(\?|$)/.test(u));
}

/** 站点地图 → [{ id, lastmod(ms) }] */
function parseSitemap(xml) {
  const out = [];
  const re = /series_id=(\d{6,})\s*<\/loc>\s*(?:<lastmod>\s*([^<]+?)\s*<\/lastmod>)?/g;
  let m;
  while ((m = re.exec(xml))) {
    const t = m[2] ? Date.parse(m[2]) : NaN;
    out.push({ id: m[1], lastmod: Number.isFinite(t) ? t : null });
  }
  return out;
}

/** 官网搜索接口 /api/search/result 的结果（尽力而为，接口可能拒绝） */
function parseSearchResult(json) {
  const list = Array.isArray(json?.searchList) ? json.searchList : [];
  return list.map(item => {
    const v = item?.video_data && Object.keys(item.video_data).length ? item.video_data : item;
    return { id: String(v?.series_id || item?.series_id || ''), name: String(v?.series_name || v?.title || '').trim() };
  }).filter(x => /^\d{6,}$/.test(x.id) && x.name);
}

module.exports = {
  decodeHtml, readRouterData, isChallengePage, fnScripts, parseCount, parseRating, coverKey,
  parseDetail, parseRank, parseCategory, parseSitemapIndex, parseSitemap, parseSearchResult,
  TYPE_LABELS, CATEGORY_TYPES
};
