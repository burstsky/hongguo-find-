'use strict';
/**
 * 配置：默认值 ← config.json ← 环境变量 ← 命令行参数。
 * 所有抓取共用一个全局限速器：速度在 [minRequestsPerSecond, maxRequestsPerSecond] 之间自适应，
 * 不会因为多个任务同时运行而放大对红果官网的请求量。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8686,
  dataDir: path.join(ROOT, 'data'),
  site: 'https://hongguoduanju.com',
  // 缩略图：浏览器直接从红果图片 CDN 加载（无签名地址可按宽度缩放），本站不下载、不存储图片
  coverCdn: 'https://p3-novel.byteimg.com',
  coverWidth: 180,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',

  // ---- 全局限速（所有任务共用，自适应）----
  // 2026-12-13 实测（详情页）：5~60 次/秒逐档冲击均无限流；以 40、60 次/秒为上限各持续跑 5~9 分钟，
  // 实际 39、56 次/秒，5xx 约 0.15%（零星），无 429/403/444，响应时间不变。
  // 部署上限设为 200 次/秒；实际速度从 10 次/秒起步，由自适应限速逐步提升，
  // 无错误就每 50 次成功 +1 次/秒；遇到 429/403/444 立刻减半，某类页面 5xx/超时 >8% 或明显变慢时降到 70%。
  // 可以用 `npm run speedtest` 在自己的网络上重新测，结果会写进 config.json。
  maxRequestsPerSecond: 200,    // 速度上限
  startRequestsPerSecond: 10,   // 起步速度（之后会记住上次稳定运行的速度）
  minRequestsPerSecond: 1,      // 速度下限
  adaptiveRate: true,           // false = 固定按上限速度跑
  maxConcurrency: 400,          // 同时进行的请求数上限（单页响应约 1.4~2 秒，200 次/秒约需 280~400 个并发）
  requestTimeoutMs: 20000,
  flaresolverrUrl: '',
  signatureProbePath: '',
  proxyCheckPath: '',
  poolChallengePauseThreshold: 12,
  poolChallengeWindowMs: 120000,
  adminUsername: 'admin',
  adminPasswordHash: '',

  // ---- 任务 ----
  crawlEnabled: true,
  rankIntervalMinutes: 60,      // 榜单抓取间隔（同一榜日会覆盖为最新）
  categoryIntervalMinutes: 60,  // 分类列表抓取间隔
  sitemapIntervalMinutes: 60,   // 站点地图同步间隔
  detailIntervalMinutes: 1,     // 扫描到期详情和当日缺失指标的间隔（分钟）
  detailQueueBatch: 100,        // 每类扫描每轮最多主动入队数；实际请求由 DetailWorker 限速控制
  categoryMaxPages: 34,         // 官网分类每个筛选最多 800 部（34 页）
  detailWorkers: 360,           // 详情页并发名额（只是排队名额，真实速度由自适应限速决定）
  jobConcurrency: 6,            // 定时任务（榜单/分类/站点地图）同时抓几页
  jobRetryDelays: [15000, 60000, 240000], // 定时任务里失败的页面：本轮最后按 15 秒、1 分钟、4 分钟退避重试
  backfillEnabled: true,        // 是否按站点地图逐步补全全部老剧（60 万+ 部，需要数天）
  // 详情页刷新周期（天）：上线 30 天内、31~180 天、超过 180 天分别使用 recent/mid/old
  refreshDays: { recent: 1, mid: 7, old: 45 },
  groupDiscoverHours: 6         // 同一系列补季搜索的最小间隔
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`配置文件 ${file} 解析失败：${error.message}`);
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-crawl') out.crawlEnabled = false;
    else if (arg === '--open') out.open = true;
    else if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--host') out.host = argv[++i];
    else if (arg === '--data') out.dataDir = path.resolve(argv[++i]);
    else if (arg === '--once') out.once = argv[++i];
    else if (arg === '--config') out.configFile = path.resolve(argv[++i]);
    else if (arg === '--levels') out.speedLevels = String(argv[++i]).split(',').map(Number).filter(n => n > 0);
    else if (arg === '--seconds') out.speedSeconds = Number(argv[++i]);
    else if (arg === '--no-save') out.speedSave = false;
    else if (arg === '--rps') out.maxRequestsPerSecond = Number(argv[++i]);
  }
  return out;
}

function loadConfig(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const file = args.configFile || path.join(ROOT, 'config.json');
  const fromFile = readJson(file);
  const env = {};
  if (process.env.HG_PORT) env.port = Number(process.env.HG_PORT);
  if (process.env.HG_HOST) env.host = process.env.HG_HOST;
  if (process.env.HG_DATA) env.dataDir = path.resolve(process.env.HG_DATA);
  if (process.env.HG_RPS) env.maxRequestsPerSecond = Number(process.env.HG_RPS);
  if (process.env.HG_FLARESOLVERR_URL) env.flaresolverrUrl = process.env.HG_FLARESOLVERR_URL;
  if (process.env.HG_ADMIN_USERNAME) env.adminUsername = process.env.HG_ADMIN_USERNAME;
  if (process.env.HG_ADMIN_PASSWORD_HASH) env.adminPasswordHash = process.env.HG_ADMIN_PASSWORD_HASH;
  const config = {
    ...DEFAULTS,
    ...fromFile,
    ...env,
    ...args,
    refreshDays: { ...DEFAULTS.refreshDays, ...(fromFile.refreshDays || {}) }
  };
  if (fromFile.dataDir && !path.isAbsolute(fromFile.dataDir)) config.dataDir = path.resolve(ROOT, fromFile.dataDir);
  config.root = ROOT;
  config.publicDir = path.join(ROOT, 'public');
  config.configFile = file;
  config.maxConcurrency = clamp(config.maxConcurrency, 1, 512);
  config.maxRequestsPerSecond = clamp(config.maxRequestsPerSecond, 0.2, 200);
  config.minRequestsPerSecond = clamp(config.minRequestsPerSecond, 0.1, config.maxRequestsPerSecond);
  config.startRequestsPerSecond = clamp(config.startRequestsPerSecond, config.minRequestsPerSecond, config.maxRequestsPerSecond);
  config.detailWorkers = clamp(config.detailWorkers, 1, config.maxConcurrency);
  config.jobConcurrency = clamp(config.jobConcurrency, 1, 32);
  config.rankIntervalMinutes = clamp(config.rankIntervalMinutes, 1, 7 * 24 * 60);
  config.categoryIntervalMinutes = clamp(config.categoryIntervalMinutes, 1, 7 * 24 * 60);
  config.sitemapIntervalMinutes = clamp(config.sitemapIntervalMinutes, 1, 7 * 24 * 60);
  config.detailIntervalMinutes = clamp(config.detailIntervalMinutes, 1, 7 * 24 * 60);
  config.detailQueueBatch = Math.floor(clamp(config.detailQueueBatch, 1, 100000));
  config.poolChallengePauseThreshold = clamp(config.poolChallengePauseThreshold, 1, 1000);
  config.poolChallengeWindowMs = clamp(config.poolChallengeWindowMs, 10000, 3600000);
  return config;
}

function clamp(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}

module.exports = { loadConfig, DEFAULTS, ROOT };
