#!/usr/bin/env node
'use strict';
/**
 * 红果短剧情报站 —— 启动入口
 *   node server.js               启动网站 + 后台抓取
 *   node server.js --no-crawl    只启动网站（不访问红果官网）
 *   node server.js --once rank   只跑一次某个任务后退出（rank / category / sitemap / deltas）
 */

// node:sqlite 在 Node 22/23 会打印“实验特性”警告，这里屏蔽掉，避免误以为出错
const originalEmit = process.emit;
process.emit = function (event, warning, ...rest) {
  if (event === 'warning' && warning && warning.name === 'ExperimentalWarning' && /SQLite/i.test(String(warning.message))) return false;
  return originalEmit.call(this, event, warning, ...rest);
};

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`需要 Node.js 22.13 或更高版本（推荐 24 LTS），当前是 ${process.version}。请到 https://nodejs.org 下载安装。`);
  process.exit(1);
}

const { loadConfig } = require('./src/config');
const { openStore } = require('./src/db');
const { HttpClient } = require('./src/http');
const { ProxySettings } = require('./src/proxies');
const { Crawler, DetailWorker } = require('./src/crawler');
const { Scheduler } = require('./src/scheduler');
const { Api } = require('./src/api');
const { createWebServer } = require('./src/web');
const { speedTest } = require('./src/speedtest');
const { AdminAuth } = require('./src/admin-auth');
const { SignatureClient, waitForSignature } = require('./src/signature');
const { spawn } = require('node:child_process');

/** 启动后自动打开浏览器（--open） */
function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {}); // 系统没有浏览器命令时忽略
    child.unref();
  } catch { /* 打不开就算了 */ }
}

function log(message) {
  const time = new Date(Date.now() + 8 * 3600e3).toISOString().slice(5, 19).replace('T', ' ');
  console.log(`[${time}] ${message}`);
}

function probePath(store, configured) {
  if (configured) return configured;
  const row = store.prep('SELECT id FROM series WHERE offline = 0 AND detail_at IS NOT NULL ORDER BY detail_at DESC LIMIT 1').get();
  return row?.id ? `/detail?series_id=${row.id}` : '/';
}

async function main() {
  const config = loadConfig();
  const store = openStore(config.dataDir);
  const signatureProbe = probePath(store, config.signatureProbePath);
  const proxyCheck = probePath(store, config.proxyCheckPath);
  const signatureNeeded = Boolean(config.flaresolverrUrl && (config.once ? config.once === 'speedtest' : config.crawlEnabled));
  const signature = signatureNeeded
    ? new SignatureClient({
      url: config.flaresolverrUrl,
      targetUrl: new URL(signatureProbe, config.site).toString(),
      log
    })
    : null;
  const proxies = new ProxySettings(store, {
    log,
    checkTarget: new URL(proxyCheck, config.site).toString(),
    cookieHeader: () => signature?.cookieHeader() || '',
    autoRecheck: true
  });
  // 从上次稳定运行的速度起步（自适应限速会继续向上限逼近）
  const http = new HttpClient(config, log, {
    request: (url, options) => proxies.request(url, options),
    beginProxyRequest: () => proxies.beginRequest(),
    reportProxyResult: (source, result) => proxies.reportResult(source, result),
    signature,
    startRps: store.getMeta('http:rate', null),
    detailPause: store.getMeta('http:detailPause'),
    saveDetailPause: state => store.setMeta('http:detailPause', state)
  });
  const crawler = new Crawler({ store, http, config, log });
  const worker = new DetailWorker(crawler, { workers: config.detailWorkers, log });
  const scheduler = new Scheduler({
    crawler,
    worker,
    store,
    config,
    http,
    beforeJob: (_job, onProgress) => proxies.runPoolCheck({
      onProgress
    }),
    log
  });

  if (config.once !== 'deltas') {
    const backfilled = await crawler.backfillDeltas();
    if (backfilled) log(`已回填严格七日增量与推荐分（${backfilled.day}，${backfilled.series} 部）`);
  }

  if (config.once) {
    const job = config.once;
    log(`单次任务：${job}`);
    if (job === 'speedtest' && signature) {
      log('正在通过 FlareSolverr 获取反爬签名…');
      await waitForSignature(signature, { log });
      log('反爬会话已就绪');
    }
    const onProgress = text => process.stdout.write(`\r${text}                    `);
    let result;
    if (job === 'rank') result = await crawler.crawlRanks({ onProgress });
    else if (job === 'category') result = await crawler.crawlCategories({ onProgress });
    else if (job === 'sitemap') result = await crawler.syncSitemap({ onProgress });
    else if (job === 'deltas') result = await crawler.computeDeltas();
    else if (job === 'speedtest') {
      result = await speedTest({ store, crawler, http, config, log, levels: config.speedLevels || undefined, seconds: config.speedSeconds || undefined, save: config.speedSave !== false });
      result = { passed: result.passed, recommended: result.recommended, stoppedBy: result.stoppedBy };
    } else throw new Error(`未知任务 ${job}（可选 rank / category / sitemap / deltas / speedtest）`);
    process.stdout.write('\n');
    log(`完成：${JSON.stringify(result)}`);
    http.close();
    await proxies.close();
    store.close();
    return;
  }

  const api = new Api({ store, crawler, scheduler, http, config, proxyStatus: () => proxies.publicStatus() });
  const adminAuth = new AdminAuth({
    username: config.adminUsername,
    passwordHash: config.adminPasswordHash
  });
  log(adminAuth.configured ? '管理员登录已开启' : '管理员登录未配置，代理池管理将保持关闭');
  const server = createWebServer({ api, scheduler, crawler, config, proxies, adminAuth, log });
  server.listen(config.port, config.host, () => {
    const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
    const url = `http://${host}:${config.port}/`;
    log(`网站已启动：${url}`);
    if (config.open) openBrowser(url);
  });
  server.on('error', error => {
    log(error.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用，可用 --port 换一个端口` : `网站启动失败：${error.message}`);
    process.exit(1);
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log('正在退出…');
    scheduler.stop();
    http.close();
    proxies.close().catch(error => log(`关闭网络连接失败：${error.message}`));
    server.close();
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 800);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (!config.crawlEnabled) {
    log('只读模式：不会访问红果官网');
    return;
  }
  if (signature) {
    log('正在检查 FlareSolverr 反爬签名…');
    const ready = await waitForSignature(signature, { log, isStopping: () => stopping });
    if (!ready || stopping) return;
    log('反爬会话已就绪');
  }
  scheduler.start();
  log('后台抓取已开启（数据状态页可查看进度）');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
