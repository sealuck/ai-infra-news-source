import assert from 'node:assert/strict';
import { dateOnly } from '../core/time.js';
import { esc, page } from './views.js';

interface AnalyticsSnapshot {
  updatedAt: string;
  daily: { date: string; visits: number; views: number }[];
  papers: { path: string; views: number }[];
}

const format = new Intl.NumberFormat('zh-CN');
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const count = (value: number) => Number.isSafeInteger(value) && value >= 0;

export function validateAnalyticsSnapshot(input: unknown): AnalyticsSnapshot {
  const snapshot = input as AnalyticsSnapshot | null;
  assert(snapshot && typeof snapshot.updatedAt === 'string' && Number.isFinite(Date.parse(snapshot.updatedAt))
    && Array.isArray(snapshot.daily) && snapshot.daily.length === 7 && Array.isArray(snapshot.papers), 'Invalid analytics snapshot');
  const dates = new Set(snapshot.daily.map(row => dateOnly(row.date)));
  assert(dates.size === 7 && snapshot.daily.every(row => count(row.visits) && count(row.views)), 'Invalid daily analytics counts');
  assert(snapshot.papers.every(row => row && typeof row.path === 'string' && count(row.views)), 'Invalid paper analytics count');
  return snapshot;
}

export function analyticsPage(snapshot: AnalyticsSnapshot | null, titles: ReadonlyMap<string, string>, endpoint?: string) {
  const pending = '<p class="traffic-empty" data-traffic-pending>访问统计暂未同步。</p>';
  if (!snapshot && !endpoint) return page('访问统计', pending, { readOnly: true });
  if (snapshot) validateAnalyticsSnapshot(snapshot);
  const { daily = [], papers = [], updatedAt } = snapshot ?? {};
  const ranked = new Map<string, number>();
  for (const { path, views } of papers) {
    const canonical = path.replace(/(?:\/index\.html|\/+)?$/, '/');
    if (views && titles.has(canonical)) ranked.set(canonical, (ranked.get(canonical) ?? 0) + views);
  }
  const totals = daily.reduce((total, row) => ({ visits: total.visits + row.visits, views: total.views + row.views }), { visits: 0, views: 0 });
  const days = [...daily].sort((a, b) => b.date.localeCompare(a.date));
  const rows = days.map(row => '<tr><th scope="row"><time datetime="' + esc(row.date) + '">' + esc(row.date)
    + '</time></th><td>' + format.format(row.visits) + '</td><td>' + format.format(row.views) + '</td></tr>').join('');
  const ranking = [...ranked].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10)
    .map(([path, views]) => '<li><a href="' + esc(path) + '">' + esc(titles.get(path) ?? '')
      + '</a><span aria-label="浏览量">' + format.format(views) + '</span></li>').join('');
  const attributes = (endpoint ? ' data-analytics-url="' + esc(endpoint) + '"' : '')
    + (updatedAt ? ' data-analytics-updated-at="' + esc(updatedAt) + '"' : '') + (snapshot ? '' : ' hidden');
  return page('访问统计', (snapshot ? '' : pending) + '<div class="traffic-dashboard"' + attributes + '><p class="traffic-meta">'
    + (updatedAt ? '最近 7 天 · 北京时间 · 更新于 ' + esc(time.format(new Date(updatedAt))) : '') + '</p><dl class="traffic-totals">'
    + '<div><dt>访问次数</dt><dd>' + format.format(totals.visits) + '</dd></div>'
    + '<div><dt>页面浏览量</dt><dd>' + format.format(totals.views) + '</dd></div></dl>'
    + '<div class="traffic-sections"><section aria-labelledby="traffic-daily"><h2 id="traffic-daily">每日访问</h2>'
    + '<table class="traffic-table" aria-labelledby="traffic-daily"><thead><tr><th scope="col">日期</th><th scope="col">访问</th>'
    + '<th scope="col">浏览量</th></tr></thead><tbody>' + rows + '</tbody></table></section>'
    + '<section aria-labelledby="traffic-papers"><h2 id="traffic-papers">热门论文</h2>'
    + '<ol class="traffic-ranking"' + (ranking ? '' : ' hidden') + '>' + ranking + '</ol>'
    + '<p class="traffic-empty" data-traffic-no-papers' + (ranking ? ' hidden' : '') + '>这段时间暂无论文浏览记录。</p>'
    + '</section></div></div>' + (endpoint ? '<script type="module" src="/analytics-client.js"></script>' : ''), { readOnly: true });
}
