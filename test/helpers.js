'use strict';
/** 测试辅助：用真实页面裁剪出的 JSON 拼回与官网同结构的 HTML */
const fs = require('node:fs');
const path = require('node:path');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

function htmlAttr(json) {
  return JSON.stringify(json).replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
}

function detailHtml() {
  const f = fixture('detail-s9.json');
  return `<!doctype html><html><head><title>t</title></head><body>
<script>window._ROUTER_DATA = ${JSON.stringify(f.router)}</script>
<script async data-fn-name="r" data-script-src="modern-run-router-data-fn" data-fn-args='${htmlAttr(['detail_page', 'recommendations', f.recommendations])}' suppressHydrationWarning>runRouterDataFn();</script>
</body></html>`;
}

function rankHtml() {
  const f = fixture('rank-hot.json');
  const router = { loaderData: { rank_layout: null, [f.route]: f.page }, errors: null };
  return `<html><body><script>window._ROUTER_DATA = ${JSON.stringify(router)}</script></body></html>`;
}

function categoryHtml() {
  const f = fixture('category-comic.json');
  const router = { loaderData: { category_layout: null, [f.route]: f.data }, errors: null };
  return `<html><body><script>window._ROUTER_DATA = ${JSON.stringify(router)}</script></body></html>`;
}

module.exports = { fixture, detailHtml, rankHtml, categoryHtml };
