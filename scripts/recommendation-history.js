'use strict';
/** 固定连续观测样本的七日稳定性检查；不是历史全站排行榜。 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { median } = require('../src/util');
const { groupTitle } = require('../src/season');
const { buildRecommendationContext, computeRecommendationScore, SCORE_VERSION } = require('../src/recommend');
const { computeSevenDayTrend, aggregateSevenDayTrends, isReleasedSeason } = require('../src/trends');

const KEYS = [
  ['我合成了全世界', 'g:7690107600024636441'], ['凡人百世书', 'g:7642249516577459225'],
  ['满院亲戚全是上古大妖', 'g:7674554522668108824'], ['花茶人偶苗疆少主他又争又抢', 'g:7649963398494440510'],
  ['全球终考', 'g:7703077109895269401'], ['异域新序', 'g:7715402318966967321']
];
const SUBS = ['s_heat','s_fav','s_like','s_rating','s_heat_d7','s_fav_d7','s_like_d7'];
const LIMITS = [20, 50, 100];
const dayAdd = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0,10);
const dayEnd = day => Date.parse(day + 'T23:59:59.999+08:00');

function parseArgs(argv) {
  const args = {};
  for(let i=0;i<argv.length;i+=2){assert.ok(['--snapshot','--output'].includes(argv[i]) && argv[i+1], '未知参数或缺少值');args[argv[i]]=path.resolve(argv[i+1]);}
  assert.ok(args['--snapshot'] && args['--output'], '需要 --snapshot 和 --output');
  assert.equal(path.extname(args['--output']), '.json');
  return args;
}

function decode(columns, rows, required, label) {
  assert.ok(Array.isArray(columns) && Array.isArray(rows), label + ' 格式无效');
  assert.equal(new Set(columns).size, columns.length, label + ' 字段重复');
  for(const field of required) assert.ok(columns.includes(field), label + ' 缺少 ' + field);
  return rows.map((values,i)=>{assert.ok(Array.isArray(values) && values.length===columns.length, label+' 行长度错误 '+i);return Object.fromEntries(columns.map((key,j)=>[key,values[j]]));});
}

function cohort(snapshot) {
  assert.equal(snapshot.format,1);
  assert.match(snapshot.day,/^\d{4}-\d{2}-\d{2}$/);
  assert.equal(snapshot.from,dayAdd(snapshot.day,-13), '必须包含十四日端点');
  const members=decode(snapshot.seriesColumns,snapshot.series,['id','group_id','name','episodes','first_visible','offline','upcoming'],'series');
  const stats=decode(snapshot.statColumns,snapshot.stats,['id','day','heat','favorites','likes','rating','rating_count'],'stats');
  const ids=new Set(members.map(row=>row.id));
  assert.equal(ids.size,members.length,'季ID重复');
  const points=new Map();
  for(const row of stats){assert.ok(ids.has(row.id),'stats 缺少季元数据');assert.ok(row.day>=snapshot.from && row.day<=snapshot.day,'stats 日期越界');const map=points.get(row.id)||new Map();assert.ok(!map.has(row.day),'重复日快照');map.set(row.day,row);points.set(row.id,map);}
  const days=Array.from({length:14},(_,i)=>dayAdd(snapshot.from,i));
  const evalDays=days.slice(7);
  const selected=members.filter(member=>isReleasedSeason(member,dayEnd(evalDays[0])) && days.every(day=>{
    const row=points.get(member.id)?.get(day);return row && ['heat','favorites','likes'].every(key=>Number.isFinite(row[key]) && row[key]>=0);
  }));
  assert.ok(selected.length>0,'没有连续十四日观测样本');
  const groups=new Map();
  for(const member of selected){const key=member.group_id==null?'s:'+member.id:'g:'+member.group_id;const rows=groups.get(key)||[];rows.push(member);groups.set(key,rows);}
  const validPair=row=>Number.isFinite(row?.rating) && row.rating>0 && row.rating<=10 && Number.isSafeInteger(row.rating_count) && row.rating_count>0;
  const knownPairs=new Map();
  for(const member of selected){
    const history=new Map();let pair=null;
    for(const day of days){const current=points.get(member.id).get(day);const before=pair;if(validPair(current))pair={rating:current.rating,rating_count:current.rating_count,sourceDay:day};
      if(!validPair(current))assert.equal(pair,before,'NULL 不能抹去此前已知评分');
      if(pair)assert.ok(pair.sourceDay<=day,'评分来源不能在未来');
      history.set(day,pair);
    }
    knownPairs.set(member.id,history);
  }
  const rowsAt=(day,replay)=>[...groups].map(([gkey,rows])=>{
    const current=rows.map(member=>points.get(member.id).get(day));
    const trends=rows.map((member,i)=>({...member,...computeSevenDayTrend(current[i],points.get(member.id).get(dayAdd(day,-7))),delta_day:day}));
    const pairs=replay?rows.map(member=>knownPairs.get(member.id).get(day)).filter(Boolean):current.filter(validPair).map(row=>({...row,sourceDay:day}));
    for(const pair of pairs)assert.ok(pair.sourceDay<=day,'不得使用未来评分证据');
    const count=pairs.reduce((sum,row)=>sum+row.rating_count,0);
    const rating=count?pairs.reduce((sum,row)=>sum+row.rating*row.rating_count,0)/count:null;
    const sourceDays=pairs.map(row=>row.sourceDay).sort();
    return {gkey,title:groupTitle(rows),offline:0,upcoming:0,heat:median(current.map(row=>row.heat),true),favorites:median(current.map(row=>row.favorites),true),likes:median(current.map(row=>row.likes),true),rating,rating_count:count,
      ratingSources:{knownSeasons:pairs.length,carriedSeasons:pairs.filter(row=>row.sourceDay<day).length,lastObservedDay:sourceDays.at(-1)??null,firstObservedDay:sourceDays[0]??null},
      ...aggregateSevenDayTrends(trends,dayEnd(day),day)};
  });
  const dayRows=evalDays.map(day=>rowsAt(day,false));
  const replayRows=evalDays.map(day=>rowsAt(day,true));
  return { members,stats,selected,groups,evalDays,dayRows,replayRows,unknownReleaseDates:selected.filter(row=>!row.first_visible).length };
}

function rankDay(rows, context, day) {
  const scored=rows.map(row=>{const value=computeRecommendationScore(row,context);assert.ok(Number.isFinite(value.rec_score)&&value.rec_score>=0&&value.rec_score<=100);for(const key of SUBS)assert.ok(Number.isFinite(value[key])&&value[key]>=0&&value[key]<=1);assert.equal(row.trend_seasons,row.heat_d7_count);assert.equal(row.trend_seasons,row.fav_d7_count);assert.equal(row.trend_seasons,row.like_d7_count);
    if(!(row.rating>0&&row.rating_count>0))assert.equal(value.s_rating,.5,'首条评分证据之前必须为中性');
    if(row.ratingSources.lastObservedDay)assert.ok(row.ratingSources.lastObservedDay<=day,'聚合评分来源不能在未来');
    return {key:row.gkey,title:row.title,score:value.rec_score,rating:row.rating,ratingCount:row.rating_count,ratingSources:row.ratingSources,heat:row.heat,coverageSeasons:row.trend_seasons};});
  scored.sort((a,b)=>b.score-a.score||b.heat-a.heat||a.key.localeCompare(b.key,'en'));
  const rank=new Map(), averageRank=new Map();
  for(let start=0;start<scored.length;){let end=start+1;while(end<scored.length&&scored[end].score===scored[start].score)end++;const average=(start+1+end)/2;for(let i=start;i<end;i++){rank.set(scored[i].key,i+1);averageRank.set(scored[i].key,average);}start=end;}
  return {day,scored,rank,averageRank,calibration:{eligiblePanelGroups:rows.length,calibrationRows:context.activeCount,metricSamples:Object.fromEntries(Object.entries(context.metrics).map(([k,v])=>[k,v.count])),ratingSamples:context.ratings.count,trendScales:context.scales}};
}

function spearman(a,b){
  const n=a.size;assert.equal(n,b.size);
  const mean=(n+1)/2;let covariance=0,varA=0,varB=0;
  for(const [key,x]of a){assert.ok(b.has(key),'固定池key不一致');const dx=x-mean,dy=b.get(key)-mean;covariance+=dx*dy;varA+=dx*dx;varB+=dy*dy;}
  return varA&&varB?covariance/Math.sqrt(varA*varB):null;
}

function describe(mode, days, keys) {
  const adjacent=days.slice(1).map((day,i)=>{
    const previous=days[i];return {from:previous.day,to:day.day,spearman:spearman(previous.averageRank,day.averageRank),overlap:Object.fromEntries(LIMITS.map(limit=>{const before=new Set(previous.scored.slice(0,limit).map(x=>x.key));const same=day.scored.slice(0,limit).filter(x=>before.has(x.key)).length;return [limit,{same,fraction:same/before.size}];}))};
  });
  const observations=KEYS.map(([title,key])=>{
    const trajectory=days.map(day=>{const row=day.scored.find(x=>x.key===key);return {day:day.day,rank:day.rank.get(key)??null,score:row?.score??null,rating:row?.rating??null,ratingCount:row?.ratingCount??null,ratingSources:row?.ratingSources??null};});
    const positions=trajectory.map(x=>x.rank).filter(x=>x!=null);
    return {title,key,covered:positions.length===7,reason:positions.length?'固定池中的连续观测季代表该系列；不是完整官方系列':'未满足上线及连续十四日热度/收藏/点赞观测条件',trajectory,missingRatingDays:trajectory.filter(row=>row.rank!=null && !(row.rating>0 && row.ratingCount>0)).map(row=>row.day),rankSpan:positions.length?Math.max(...positions)-Math.min(...positions):null};
  });
  const spans=keys.map(key=>{const ranks=days.map(day=>day.rank.get(key));return Math.max(...ranks)-Math.min(...ranks);}).sort((a,b)=>a-b);
  const summary={adjacentSpearmanMin:Math.min(...adjacent.map(x=>x.spearman)),adjacentSpearmanMean:adjacent.reduce((s,x)=>s+x.spearman,0)/adjacent.length,medianRankSpan:spans[Math.floor(spans.length/2)],maxRankSpan:spans.at(-1),meanTopOverlap:Object.fromEntries(LIMITS.map(limit=>[limit,adjacent.reduce((s,x)=>s+x.overlap[limit].fraction,0)/adjacent.length]))};
  return {mode,summary,adjacent,observations,days:days.map(day=>({day:day.day,unratedGroups:day.scored.filter(row=>!(row.rating>0&&row.ratingCount>0)).length,carriedRatingSeasons:day.scored.reduce((sum,row)=>sum+row.ratingSources.carriedSeasons,0),calibration:day.calibration,top100:day.scored.slice(0,100)}))};
}

function render(report) {
  const lines=['# 综合推荐 v3 七日固定观测池验证','', '- 日期：'+report.snapshot.from+' 至 '+report.snapshot.day+'；评估 '+report.dataset.evalDays.join('、'),
    '- 固定池：'+report.dataset.fixedSeasons+' 季 / '+report.dataset.fixedGroups+' 系列；十四日每天热度、收藏、点赞齐全。观察窗口共出现 '+report.dataset.observedSeriesUniverse+' 季，筛选占比 '+(report.dataset.selectedSeasonFraction*100).toFixed(2)+'%。',
    '- 这是连续观测样本的稳定性检查，不是历史全站65万系列排名；样本筛选不用于生产推荐门槛。',
    '- 分组、剧名、当前在架/预约状态和上线元数据来自导出时，没有历史下架状态、历史题材标签。',
    '- known-rating-replay 从窗口首日按时间重放有效评分/人数成对证据，NULL沿用此前证据；没有任何此前证据才取中性分，不使用未来或今天的groups评分。窗口开始前的评分种子不可知。',
    '- snapshot-only-diagnostic 只读当天字段，是缺字段造成评分假消失的负面诊断；不能当作生产持久化行为。趋势始终由同季D/D-7计算。',
    '- known-rating-replay-daily 每天重新校准；fixed-scale 使用七个评估日合并校准，只作事后敏感性检查，不当成可实时预测的结果。',''];
  for(const mode of report.modes){lines.push('## '+mode.mode,'','| 相邻日期 | Spearman（同分平均秩） | 前20重合 | 前50重合 | 前100重合 |','|---|---:|---:|---:|---:|');for(const x of mode.adjacent)lines.push('| '+x.from+' → '+x.to+' | '+x.spearman.toFixed(6)+' | '+LIMITS.map(limit=>(x.overlap[limit].fraction*100).toFixed(1)+'%').join(' | ')+' |');lines.push('','| 观察样本 | 七日名次轨迹 | 名次跨度 |','|---|---|---:|');for(const x of mode.observations)lines.push('| '+x.title+' | '+(x.covered?x.trajectory.map(p=>p.rank).join(' → '):x.reason)+' | '+(x.rankSpan??'—')+' |');}
  lines.push('','snapshot-only-diagnostic 把当日缺字段当成没有评分，产生部分样本的假跳变；主重放模式沿用已经观测过的成对评分证据。各日评分来源、沿用季数和首条证据前缺失日期在JSON中列明。',
    '验证通过：固定池每天key一致、所有分数/子分范围合法、精确七日覆盖分子等于固定季分母。此报告只说明固定观测池内的排名稳定性，不证明个人口味准确率。','');
  return lines.join('\n');
}

function main(){
  const args=parseArgs(process.argv.slice(2));const compressed=fs.readFileSync(args['--snapshot']);const snapshot=JSON.parse(zlib.gunzipSync(compressed));const data=cohort(snapshot);
  console.log('固定池 '+data.selected.length+' 季 / '+data.groups.size+' 系列，计算七日…');
  const diagnostic=data.dayRows.map((rows,i)=>rankDay(rows,buildRecommendationContext(rows),data.evalDays[i]));
  const daily=data.replayRows.map((rows,i)=>rankDay(rows,buildRecommendationContext(rows),data.evalDays[i]));
  const fixedContext=buildRecommendationContext(data.replayRows.flat());
  const fixed=data.replayRows.map((rows,i)=>rankDay(rows,fixedContext,data.evalDays[i]));
  const universe=snapshot.observedSeriesUniverse??data.members.length;
  assert.ok(Number.isSafeInteger(universe)&&universe>=data.members.length,'历史观察样本总数无效');
  const sourceHashes=Object.fromEntries(['src/recommend.js','src/trends.js'].map(name=>[name,crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'..',name))).digest('hex')]));
  const report={generatedAt:new Date().toISOString(),sourceHashes,version:SCORE_VERSION,snapshot:{path:args['--snapshot'],sha256:crypto.createHash('sha256').update(compressed).digest('hex'),capturedAt:snapshot.capturedAt,day:snapshot.day,from:snapshot.from},dataset:{observedSeriesUniverse:universe,prefilteredComplete14Days:snapshot.prefilteredComplete14Days===true,exportedSeasons:data.members.length,stats:data.stats.length,fixedSeasons:data.selected.length,fixedGroups:data.groups.size,selectedSeasonFraction:data.selected.length/universe,unknownReleaseDates:data.unknownReleaseDates,evalDays:data.evalDays,metadata:'current, not historical',coverageDenominator:'fixed-panel seasons only',ratingSeedBeforeWindow:'unknown; no future/current-groups seed'},validation:{status:'passed',exactSevenDays:true,completeFourteenDayHFL:true,fixedGroupKeys:true,finiteScoresAndSubscores:true,fullPanelTrendCoverage:true,noFutureRatingEvidence:true,nullDoesNotEraseKnownRating:true,neutralBeforeFirstRatingEvidence:true,historicalWholeCatalog:false},modes:[describe('known-rating-replay-daily',daily,[...data.groups.keys()]),describe('known-rating-replay-fixed-scale-posthoc',fixed,[...data.groups.keys()]),describe('snapshot-only-diagnostic',diagnostic,[...data.groups.keys()])]};
  fs.mkdirSync(path.dirname(args['--output']),{recursive:true});fs.writeFileSync(args['--output'],JSON.stringify(report,null,2)+'\n','utf8');fs.writeFileSync(args['--output'].replace(/\.json$/,'.md'),render(report),'utf8');
  console.log(JSON.stringify({status:report.validation.status,dataset:report.dataset,modes:report.modes.map(x=>({mode:x.mode,summary:x.summary,observations:x.observations}))},null,2));
}
main();
