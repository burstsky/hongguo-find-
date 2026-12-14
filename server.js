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
const { Crawler, DetailWorker } = require('./src/crawler');
const { Scheduler } = require('./src/scheduler');
const { Api } = require('./src/api');
const { createWebServer } = require('./src/web');
const { speedTest } = require('./src/speedtest');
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

async function main() {
  const config = loadConfig();
  const store = openStore(config.dataDir);
  // 从上次稳定运行的速度起步（自适应限速会继续向上限逼近）
  const http = new HttpClient(config, log, { startRps: store.getMeta('http:rate', null) });
  const crawler = new Crawler({ store, http, config, log });
  const worker = new DetailWorker(crawler, { workers: config.detailWorkers, log });
  const scheduler = new Scheduler({ crawler, worker, store, config, http, log });

  if (config.once) {
    const job = config.once;
    log(`单次任务：${job}`);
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
    store.close();
    return;
  }

  const api = new Api({ store, crawler, scheduler, http, config });
  const server = createWebServer({ api, scheduler, crawler, config, log });
  server.listen(config.port, config.host, () => {
    const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
    const url = `http://${host}:${config.port}/`;
    log(`网站已启动：${url}`);
    if (config.open) openBrowser(url);
    log(config.crawlEnabled ? '后台抓取已开启（数据状态页可查看进度）' : '只读模式：不会访问红果官网');
  });
  server.on('error', error => {
    log(error.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用，可用 --port 换一个端口` : `网站启动失败：${error.message}`);
    process.exit(1);
  });
  scheduler.start();

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log('正在退出…');
    scheduler.stop();
    http.close();
    server.close();
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 800);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
