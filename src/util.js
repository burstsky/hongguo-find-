'use strict';
/** 时间与杂项工具。站点数据按北京时间（UTC+8，无夏令时）划分“天”。 */

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400000;

/** 北京时间的日期字符串 YYYY-MM-DD */
function bjDay(ms = Date.now()) {
  return new Date(ms + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

/** 北京时间的时分 */
function bjClock(ms = Date.now()) {
  const d = new Date(ms + BJ_OFFSET_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, date: d.getUTCDate(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

/** YYYY-MM-DD 加减天数 */
function dayAdd(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** 两个日期相差的天数（b - a） */
function dayDiff(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** 上线天数：上线当天算第 1 天 */
function onlineDays(firstVisibleSec, nowMs = Date.now()) {
  if (!firstVisibleSec) return null;
  return dayDiff(bjDay(firstVisibleSec * 1000), bjDay(nowMs)) + 1;
}

/** 红果的剧集编号高 32 位是创建时间（unix 秒），用于估算新旧与排序 */
function idTimeSec(id) {
  try {
    const sec = Number(BigInt(String(id)) >> 32n);
    return sec > 1.3e9 && sec < 2.6e9 ? sec : null;
  } catch {
    return null;
  }
}

/** “12月13日已更新” → 榜单日期；跨年时自动回退到上一年 */
function parseBoardDay(text, nowMs = Date.now()) {
  const m = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(String(text || ''));
  if (!m) return null;
  const { year } = bjClock(nowMs);
  const fmt = y => `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  let day = fmt(year);
  if (dayDiff(bjDay(nowMs), day) > 2) day = fmt(year - 1);
  return day;
}

/** "HH:MM" → 当天分钟数 */
function parseClock(text, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 把任意值转成可写入 SQLite 的值 */
function sqlValue(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

/** 列表转为 “|a|b|” 形式，便于 LIKE '%|a|%' 精确匹配单个标签 */
function joinTags(list) {
  const tags = [...new Set((list || []).map(t => String(t || '').trim()).filter(Boolean))];
  return tags.length ? `|${tags.join('|')}|` : null;
}

function splitTags(text) {
  return String(text || '').split('|').filter(Boolean);
}

/** null 表示未观测；非空坏数据必须在进入计算前报错。 */
function optionalNumber(value, field, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${field} 必须是有限数值或 null`);
  if (value < min || value > max || (integer && !Number.isInteger(value))) throw new RangeError(`${field} 超出有效范围`);
  return value;
}

function median(values, roundEven = false) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[middle];
  const value = sorted[middle - 1] / 2 + sorted[middle] / 2;
  return roundEven ? Math.round(value) : value;
}

module.exports = {
  BJ_OFFSET_MS, DAY_MS, bjDay, bjClock, dayAdd, dayDiff, onlineDays, idTimeSec,
  parseBoardDay, parseClock, sleep, sqlValue, joinTags, splitTags, optionalNumber, median
};
