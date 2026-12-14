'use strict';
/**
 * 剧名里的“季”识别。
 *
 * 官网的分组以详情页 seasonDetail.season_info.series_group_id 为准（同一系列的各季共享该编号，
 * FAQ 里的“官网当前已上线 N 季”就是这一组的数量）。剧名解析只用于两件事：
 *   1. 在还没抓到详情页（不知道分组编号）之前，找出“可能是同系列”的候选剧，再用详情页核实；
 *   2. 给每一季显示“第 N 季”，以及给合并后的系列取一个不带季号的名字。
 * 所以这里宁可保守：认不出来就当作没有季号，不会因此把两部不同的剧合并。
 */

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 阿拉伯数字或中文数字（一 ~ 九百九十九）转整数；无法识别返回 null */
function numberFrom(text) {
  const s = String(text || '').normalize('NFKC').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  let total = 0;
  let current = 0;
  let pending = false;
  for (const ch of s) {
    if (ch in CN_DIGIT) {
      current = CN_DIGIT[ch];
      pending = true;
    } else if (ch === '十') {
      total += (pending && current ? current : 1) * 10;
      current = 0;
      pending = false;
    } else if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
      pending = false;
    } else {
      return null;
    }
  }
  return total + current;
}

// 同时兼容半角与全角数字（不对整个剧名做全角转半角，保证显示名与官网一致）
const NUM = '([0-9０-９]{1,3}|[零〇一二两三四五六七八九十百]{1,6})';
const SEP = '[\\s·・:：\\-—_,，、|｜/]*';
const EDITION = '(完结篇|最终篇|终章|大结局|上部|下部|上篇|下篇|前篇|后篇|上|下)?';
// 结尾的季号：……第九季 / ……第5季 / ……40季 / ……（第二季）/ ……第三季完结篇 / ……第三部
const RE_END = new RegExp(`^(.*?)${SEP}[（(【\\[]?\\s*(第)?\\s*${NUM}\\s*(季|部)\\s*${EDITION}\\s*[)）】\\]]?$`);
// 中间的季号：皇帝城第二季：不肖子孙气晕朕
const RE_MID = new RegExp(`^(.{2,}?)${SEP}第\\s*${NUM}\\s*(季|部)[:：·・\\-—|｜\\s]+(.+)$`);
// 结尾的数字：车粉人狠8 / 她自夜而来6 / 惊悚游戏：我只是身家有点厚·2
const RE_TAIL_DIGIT = /^(.*?[^0-9０-９\s·・:：\-—_])[\s·・:：\-—_]*([0-9０-９]{1,2})$/;

function cleanBase(text) {
  return String(text || '').replace(/[\s·・:：\-—_,，、|｜/（(【[]+$/u, '').trim();
}

/**
 * 解析剧名。
 * @returns {{title:string, base:string, season:number|null, explicit:boolean, subtitle:string}}
 *   season 为 null 表示剧名里没有季号（可能是第一季，也可能是独立剧/番外）。
 *   explicit 表示季号是“第N季/第N部”这类明确写法；结尾数字（如“车粉人狠8”）为 false。
 */
function parseTitle(raw) {
  const title = String(raw || '').replace(/\s+/g, ' ').trim();
  const none = { title, base: title, season: null, explicit: false, subtitle: '' };
  if (!title) return none;

  let m = RE_END.exec(title);
  if (m) {
    const hasDi = Boolean(m[2]);
    const isArabic = /^[0-9０-９]+$/.test(m[3]);
    // 不带“第”时只接受阿拉伯数字 + 季（如“40季”），避免把“一年三季”之类剧名拆开
    if (hasDi || (isArabic && m[4] === '季')) {
      const season = numberFrom(m[3]);
      const base = cleanBase(m[1]);
      if (season && season <= 999 && base) return { title, base, season, explicit: true, subtitle: m[5] || '' };
    }
  }

  m = RE_MID.exec(title);
  if (m) {
    const season = numberFrom(m[2]);
    const base = cleanBase(m[1]);
    if (season && season <= 999 && base) return { title, base, season, explicit: true, subtitle: m[4].trim() };
  }

  m = RE_TAIL_DIGIT.exec(title);
  if (m) {
    const season = numberFrom(m[2]);
    const base = cleanBase(m[1]);
    if (season >= 1 && season <= 60 && base.length >= 2 && !/第$/.test(base)) {
      return { title, base, season, explicit: false, subtitle: '' };
    }
  }
  return none;
}

/** 归一化的比较键：全角转半角、去掉空白与标点 */
function baseKey(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 系列显示名：成员剧名去掉季号后出现最多的那个；并列时取最早上线的一季 */
function groupTitle(members) {
  if (!members.length) return '';
  if (members.length === 1 && !(members[0].group_official > 1)) return members[0].name;
  const counts = new Map();
  const order = [...members].sort(byRelease);
  for (const m of order) {
    const base = parseTitle(m.name).base;
    if (!base) continue;
    counts.set(base, (counts.get(base) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const m of order) {
    const base = parseTitle(m.name).base;
    const n = counts.get(base) || 0;
    if (n > bestCount) {
      best = base;
      bestCount = n;
    }
  }
  return best || order[0].name;
}

function releaseTime(m) {
  return m.first_visible || m.id_time || 0;
}

function byRelease(a, b) {
  return releaseTime(a) - releaseTime(b) || (a.season_no || 0) - (b.season_no || 0) || String(a.id).localeCompare(String(b.id));
}

/** 给系列内各成员排出顺序并标注“第N季”“衍生” */
function orderSeasons(members, title) {
  const titleKey = baseKey(title);
  const list = [...members].sort((a, b) => {
    const sa = a.season_no || (baseKey(parseTitle(a.name).base) === titleKey ? 1 : null);
    const sb = b.season_no || (baseKey(parseTitle(b.name).base) === titleKey ? 1 : null);
    if (sa && sb && sa !== sb) return sa - sb;
    return byRelease(a, b);
  });
  return list.map(m => {
    const parsed = parseTitle(m.name);
    let label;
    if (parsed.season) label = `第${parsed.season}季`;
    else if (baseKey(parsed.base) === titleKey) label = '第1季';
    else label = '衍生';
    return { ...m, label };
  });
}

module.exports = { numberFrom, parseTitle, baseKey, groupTitle, orderSeasons, byRelease };
