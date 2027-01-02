'use strict';
const { optionalNumber, median, bjDay } = require('./util');

const TREND_DAYS = 7;
// v3：详情补抓写入当日端点后也重算增量，部署时用新版本号回填旧缓存。
const DELTA_VERSION = 'v3-detail-recompute';
const METRICS = [['heat', 'heat_d7'], ['favorites', 'fav_d7'], ['likes', 'like_d7']];

/** 调用方只传入同一季、相隔整七天的两个快照。 */
function computeSevenDayTrend(current, previous) {
  const values = METRICS.map(([metric]) => [
    optionalNumber(current?.[metric], `current.${metric}`, { min: 0 }),
    optionalNumber(previous?.[metric], `previous.${metric}`, { min: 0 })
  ]);
  const result = Object.fromEntries(METRICS.map(([, field], index) => {
    const [latest, before] = values[index];
    return [field, latest == null || before == null ? null : latest - before];
  }));
  const [latest, before] = values[0];
  const scale = latest == null || before == null ? null : Math.max(latest, before);
  result.heat_r7 = scale == null ? null : scale === 0 ? 0
    : 2 * (latest / scale - before / scale) / (latest / scale + before / scale);
  return result;
}

function isReleasedSeason(member, now = Date.now()) {
  return !member.offline && !member.upcoming && (member.episodes || 0) > 0
    && !(member.first_visible && member.first_visible > now / 1000);
}

/** 先按季计算，再合并；未观测季不冒充零增长，也不计入覆盖分子。 */
function aggregateSevenDayTrends(members, now = Date.now(), endDay = bjDay(now)) {
  const windowNow = Math.min(now, Date.parse(`${endDay}T23:59:59.999+08:00`));
  if (!Number.isFinite(windowNow)) throw new Error('七日窗口结束日期无效');
  const released = members.filter(member => isReleasedSeason(member, windowNow));
  const observed = released.filter(member => member.delta_day === endDay);
  const numeric = field => observed.map(member => optionalNumber(member[field], field)).filter(value => value != null);
  const rates = observed.map(member => optionalNumber(member.heat_r7, 'heat_r7', { min: -2, max: 2 })).filter(value => value != null);
  const heat = numeric('heat_d7');
  const favorites = numeric('fav_d7');
  const likes = numeric('like_d7');
  return {
    heat_d7: median(heat, true),
    fav_d7: median(favorites, true),
    like_d7: median(likes, true),
    heat_r7: median(rates),
    heat_d7_count: rates.length,
    fav_d7_count: favorites.length,
    like_d7_count: likes.length,
    trend_seasons: released.length
  };
}

module.exports = { TREND_DAYS, DELTA_VERSION, computeSevenDayTrend, aggregateSevenDayTrends, isReleasedSeason };
