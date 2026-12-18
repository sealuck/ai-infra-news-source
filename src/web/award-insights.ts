import type { DatabaseSync } from 'node:sqlite';
import { awardInsights, type AwardWork } from '../app/award-insights.js';
import { awardStatus } from '../app/award-updates.js';
import { compactPaperAward } from '../app/paper-credits.js';
import type { CatalogPaperAward } from '../app/paper-award-catalog.js';
import { root } from '../db/connection.js';
import { folded } from '../core/search.js';
import { esc, safeLink } from './views.js';

type Insights = ReturnType<typeof awardInsights>;
const number = (n: number) => n.toLocaleString('zh-CN');

function overview(stats: Insights) {
  const max = Math.max(1, ...stats.years.map(([, count]) => count));
  return '<div class="award-overview"><dl>'
    + '<div><dt>收录会议</dt><dd>' + stats.conferences + '</dd></div>'
    + '<div><dt>奖项记录</dt><dd>' + number(stats.count) + '</dd></div>'
    + '<div><dt>已核实获奖作者</dt><dd>' + number(stats.recipients) + '</dd></div></dl>'
    + '<figure><figcaption>各年收录奖项（条）</figcaption><ol>'
    + stats.years.map(([year, count]) => '<li><span>' + number(count) + '</span>'
      + '<i aria-hidden="true" style="height:' + (count / max * 68) + 'px"></i><time>' + year + '</time></li>').join('')
    + '</ol></figure></div>';
}

const pageSize = 5;
type List = 'author' | 'source';
const fields = {
  author: ['authorQ', 'authorPage', 'author', 'papersPage', 'awardsPage'],
  source: ['sourceQ', 'sourceYear', 'sourcePage', 'source', 'worksPage'],
};

function awardQuery(tabs: URLSearchParams) {
  const query = new URLSearchParams({ tab: 'awards' });
  for (const key of [...fields.author, ...fields.source]) {
    const value = tabs.get(key)?.trim().slice(0, 160);
    if (value) query.set(key, value);
  }
  return query;
}

function link(query: URLSearchParams, target: string) {
  return esc('/configure?' + query + '#award-' + target);
}

function reset(query: URLSearchParams, list: List, from: 'search' | 'page' | 'row' = 'search') {
  const next = new URLSearchParams(query);
  const start = from === 'search' ? 0 : fields[list].indexOf(from === 'page' ? list + 'Page' : list);
  for (const key of fields[list].slice(start)) next.delete(key);
  return next;
}

function hiddenFields(query: URLSearchParams, except?: string) {
  return [...query].filter(([key]) => key !== except).map(([key, value]) =>
    '<input type="hidden" name="' + key + '" value="' + esc(value) + '">').join('');
}

function listHeader(query: URLSearchParams, list: List, title: string, label: string, years?: Insights['years']) {
  const other = reset(query, list);
  const term = query.get(list + 'Q') ?? '';
  return '<header><div><h3>' + title + '</h3><form class="settings-search" action="/configure#award-' + list + '">'
    + hiddenFields(other) + (years ? '<select name="sourceYear" aria-label="获奖年份"><option value="">年份</option>'
      + years.slice().reverse().map(([year]) => '<option' + (query.get('sourceYear') === String(year) ? ' selected' : '')
        + '>' + year + '</option>').join('') + '</select>' : '')
    + '<input type="search" name="' + list + 'Q" maxlength="160" value="' + esc(term)
    + '" aria-label="' + label + '" placeholder="' + label + '"><button class="secondary">查找</button>'
    + (term || (years && query.has('sourceYear')) ? '<a href="' + link(other, list) + '">清除</a>' : '') + '</form></div>';
}

function paginate<T>(items: T[], query: URLSearchParams, key: string, target: string, label: string) {
  const total = Math.ceil(items.length / pageSize);
  const requested = Number(query.get(key));
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, total || 1) : 1;
  const start = (page - 1) * pageSize;
  const rows = items.slice(start, start + pageSize);
  if (total < 2) return { rows, nav: '' };
  const base = key === 'authorPage' ? reset(query, 'author', 'page')
    : key === 'sourcePage' ? reset(query, 'source', 'page') : new URLSearchParams(query);
  function go(n: number, text: string) {
    if (n < 1 || n > total) return '<span aria-disabled="true">' + text + '</span>';
    if (n === 1) base.delete(key);
    else base.set(key, String(n));
    return '<a href="' + link(base, target) + '">' + text + '</a>';
  }
  const nav = '<nav class="award-pages" data-page="' + key + '" aria-label="' + label + '分页">'
    + go(page - 1, '上一页') + '<span>' + page + ' / ' + total + '</span>' + go(page + 1, '下一页')
    + (total > 7 ? '<form action="/configure#award-' + target + '">'
      + hiddenFields(base, key)
      + '<input aria-label="' + label + '页码" type="number" name="' + key + '" min="1" max="' + total
      + '" required><button class="secondary">跳转</button></form>' : '') + '</nav>';
  return { rows, nav };
}

function disclosure(query: URLSearchParams, list: List, id: string, cells: string, detail: () => string, expandSingle = false) {
  const open = query.get(list) === id || (expandSingle && !query.has(list));
  const next = reset(query, list, 'row');
  if (!open) next.set(list, id);
  else if (expandSingle) next.set(list, '-');
  return '<div class="award-author" id="award-' + list + '-row-' + esc(id) + '">'
    + '<a class="award-columns' + (list === 'source' ? ' award-source' : '') + '" aria-expanded="' + open
    + '" href="' + link(next, list + '-row-' + encodeURIComponent(id)) + '">' + cells + '</a>'
    + (open ? '<div>' + detail() + '</div>' : '') + '</div>';
}

function archiveAuthors(stats: Insights, query: URLSearchParams) {
  const section = '<section id="award-author" class="settings-list award-archive">';
  if (!stats.authors.length) return section + '<header><h3>归档中的获奖作者</h3><p>' + (stats.archived
    ? '已归档 ' + stats.archived + ' 篇论文，暂未匹配到身份已核实的获奖作者。'
    : '还没有归档论文。归档后，这里会按论文篇数列出获奖作者。') + '</p></header></section>';
  const term = folded(query.get('authorQ') ?? '');
  const results = term ? stats.authors.filter(a => folded(a.name).includes(term)) : stats.authors;
  const { rows, nav } = paginate(results, query, 'authorPage', 'author', '获奖作者');
  const body = rows.map(author => {
    const cells = '<span><b>' + esc(author.name) + '</b><small>'
      + esc(compactPaperAward(author.awards[0].awardInfo, true)) + '</small></span>'
      + '<strong>' + author.papers.size + ' 篇</strong><span>' + author.awards.length + ' 项</span>';
    return disclosure(query, 'author', author.id.split('/').at(-1)!, cells, () => {
      const papers = paginate([...author.papers.values()], query, 'papersPage', 'papers', '归档论文');
      const awards = paginate(author.awards, query, 'awardsPage', 'awards', '获奖记录');
      return '<h4 id="award-papers">归档论文</h4><ul>' + papers.rows.map(paper =>
        '<li><a href="/events/' + encodeURIComponent(paper.id) + '">' + esc(paper.title) + '</a></li>').join('')
        + '</ul>' + papers.nav + '<h4 id="award-awards">获奖记录</h4><ul>'
        + awards.rows.map(entry => '<li>' + safeLink(entry.url, compactPaperAward(entry.awardInfo, true))
          + (entry.awardInfo.position === 'co-first' ? ' · 共同一作' : entry.awardInfo.position ? ' · 第 ' + entry.awardInfo.position + ' 作者' : '')
          + '<br>' + esc(entry.title) + '</li>').join('') + '</ul>' + awards.nav;
    });
  }).join('');
  return section + listHeader(query, 'author', '归档中的获奖作者', '搜索作者')
    + '<p>' + (term ? '找到 ' + results.length + ' 位作者。' : stats.archived + ' 篇归档论文中，' + stats.matched
      + ' 篇有获奖作者参与，共 ' + stats.authors.length + ' 人。每人每篇只计一次。') + '</p></header>'
    + (body ? '<div class="award-columns award-head"><span>作者及最近奖项</span><span>归档论文</span><span>获奖记录</span></div>'
      + body + nav : '') + '</section>';
}

function awardName(record: CatalogPaperAward) {
  return compactPaperAward({ venue: record.venue, year: record.year, name: record.award }, true);
}

function paperRow({ record, archived }: AwardWork) {
  const url = record.paperUrl || (record.doi && 'https://doi.org/' + record.doi)
    || (record.arxivId && 'https://arxiv.org/abs/' + record.arxivId) || record.workIndex;
  const names = record.authors?.length ? record.authors : record.matchedAuthors?.map(person => person.name) ?? [];
  const byline = names.length > 8 ? '<details><summary>' + esc(names.slice(0, 3).join('、')) + ' 等 '
    + names.length + ' 人</summary>' + esc(names.join('、')) + '</details>' : esc(names.join('、'));
  return '<li><b>' + esc(awardName(record)) + '</b> · ' + safeLink(record.sourceUrl, '获奖公告')
    + '<div class="award-title">' + safeLink(url, record.paperTitle || record.title) + '</div>' + byline
    + (archived.size ? '<div class="award-matched">归档作者 · ' + esc([...archived.values()].join('、')) + '</div>' : '') + '</li>';
}

function sources(stats: Insights, query: URLSearchParams) {
  const terms = folded(query.get('sourceQ') ?? '').split(' ').filter(Boolean);
  const year = query.get('sourceYear');
  const filtered = Boolean(terms.length || year);
  const results = !filtered ? stats.venues : stats.venues.flatMap(source => {
    const works = new Map([...source.works].filter(([, { record, archived }]) => {
      if (year && String(record.year) !== year) return false;
      if (!terms.length) return true;
      const text = folded([source.kind, record.venue, record.year, record.title, record.paperTitle, record.award,
        awardName(record), record.doi, record.arxivId, ...record.authors ?? [], ...archived.values(),
        ...record.matchedAuthors?.map(author => author.name) ?? []].join(' '));
      return terms.every(term => text.includes(term));
    }));
    const authors = new Set([...works.values()].flatMap(work => [...work.archived.keys()]));
    return works.size ? [{ ...source, works, count: works.size, authors }] : [];
  });
  const { rows, nav } = paginate(results, query, 'sourcePage', 'source', '奖项来源');
  const body = rows.map(source => {
    const count = source.authors.size;
    const label = esc(source.venue) + (source.kind === '会议' ? '' : ' · ' + source.kind);
    const bar = count ? '<i aria-hidden="true" style="width:' + (100 * count / stats.venues[0].authors.size) + '%"></i>' : '';
    const cells = '<span>' + label + bar + '</span><strong>' + count + ' 人</strong><span>' + source.count + ' 条</span>';
    return disclosure(query, 'source', source.venue, cells, () => {
      const works = [...source.works.values()].sort((a, b) => b.record.year - a.record.year);
      const page = paginate(works, query, 'worksPage', 'works', '获奖作品');
      return '<ul id="award-works">' + page.rows.map(paperRow).join('') + '</ul>' + page.nav;
    }, filtered && results.length === 1);
  }).join('');
  return '<section id="award-source" class="settings-list award-sources">'
    + listHeader(query, 'source', '奖项来源', '搜索会议、论文或作者', stats.years)
    + '<p>' + (filtered ? '找到 ' + results.length + ' 个来源。共 ' + results.reduce((n, v) => n + v.count, 0) + ' 条获奖记录。'
      : '共收录 ' + stats.venues.length + ' 个来源。展开查看历年获奖论文。') + '</p></header>'
    + (body ? '<div class="award-columns award-head"><span>会议、期刊及学会</span><span>归档作者</span><span>'
      + (filtered ? '匹配奖项' : '库内奖项') + '</span></div>' + body + nav : '') + '</section>';
}

export function awardLists(stats: Insights, tabs: URLSearchParams, list?: List) {
  const query = awardQuery(tabs);
  return (list === 'source' ? '' : archiveAuthors(stats, query)) + (list === 'author' ? '' : sources(stats, query));
}

export function awardsPanel(db: DatabaseSync, tabs: URLSearchParams, result: string | null) {
  const status = awardStatus(root);
  const stats = awardInsights(db);
  const message = result === 'updated' ? '奖项库已更新。' : result === 'current' ? '已是最新版本。' : '';
  return '<div class="settings-section-head"><h2>论文奖项</h2>'
    + '<form method="post" action="/configure?tab=awards"><button name="action" value="update">更新奖项库</button></form></div>'
    + (message ? '<p role="status">' + message + '</p>' : '')
    + '<div class="award-dashboard"><div class="settings-list award-settings">' + overview(stats)
    + '<div class="award-update"><form method="post" action="/configure?tab=awards"><input type="hidden" name="action" value="auto">'
    + '<label for="award-auto">每月首次启动时自动检查更新</label>'
    + '<button type="submit" role="switch" id="award-auto" aria-checked="' + status.auto + '" name="auto" value="'
    + (status.auto ? 'off' : 'on') + '"></button></form>'
    + '<p class="settings-help">' + (status.version === '内置' ? '内置版本' : '版本 ' + esc(status.version)) + ' · '
    + (status.checked ? '上次检查 ' + esc(new Date(status.checked).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })) : '尚未检查更新')
    + (status.pending ? ' · 公共库中 ' + status.pending + ' 条尚未核实全部作者身份' : '') + '</p></div></div>'
    + awardLists(stats, tabs) + '</div>';
}

// Preserve native links and GET forms for clients without JavaScript.
export const awardClient = String.raw`
{
  const dashboard = document.querySelector('.award-dashboard');
  if (dashboard) {
    const keys = ${JSON.stringify(fields)};
    const inFlight = new Map();
    const update = async (control, params) => {
      const section = control.closest('section');
      const list = section.id === 'award-author' ? 'author' : 'source';
      const pager = control.closest('.award-pages');
      const row = control.closest('.award-author')?.id;
      // The sibling list may have changed since this link was rendered.
      const destination = () => {
        const url = new URL('/configure?tab=awards', location.origin);
        const current = new URLSearchParams(location.search);
        for (const [part, names] of Object.entries(keys)) for (const name of names) {
          const value = (part === list ? params : current).get(name);
          if (value) url.searchParams.set(name, value);
        }
        return url;
      };
      inFlight.get(list)?.abort();
      const request = new AbortController();
      inFlight.set(list, request);
      section.setAttribute('aria-busy', 'true');
      try {
        const response = await fetch(destination(), {
          signal: AbortSignal.any([request.signal, signal]), headers: { 'X-Award-List': list }
        });
        if (!response.ok) throw new Error();
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        const next = doc.getElementById(section.id);
        if (!next) throw new Error();
        if (request.signal.aborted || signal.aborted || !section.isConnected) return;
        const hadFocus = section.contains(document.activeElement);
        const y = window.scrollY;
        const top = pager?.getBoundingClientRect().top;
        // A shorter last page must not force the viewport up at the bottom of the document.
        const footerSpace = parseFloat(getComputedStyle(dashboard.closest('main')).paddingBottom);
        dashboard.style.minHeight = Math.max(0, window.innerHeight - dashboard.getBoundingClientRect().top - footerSpace) + 'px';
        section.replaceWith(next);
        const nextPager = pager && next.querySelector('[data-page="' + pager.dataset.page + '"]');
        // Reserve missing rows on the last page without stretching the other panels.
        if (nextPager && pager.parentElement === section && !section.querySelector('[aria-expanded=true]')) {
          const gap = top - nextPager.getBoundingClientRect().top;
          if (gap > 0) nextPager.style.marginTop = gap + 'px';
        }
        history.replaceState(history.state, '', destination());
        if (hadFocus) {
          const focus = nextPager ? [...nextPager.querySelectorAll('a,button')].find(el => el.textContent === control.textContent)
            || nextPager.querySelector('a') : row ? document.getElementById(row)?.querySelector('a') : next.querySelector('input[type=search]');
          focus?.focus({ preventScroll: true });
        }
        window.scrollTo(0, y);
      } catch {
        if (request.signal.aborted || signal.aborted) return;
        let notice = section.querySelector('[role=alert]');
        if (!notice) {
          notice = document.createElement('p');
          notice.setAttribute('role', 'alert');
          section.querySelector('header').append(notice);
        }
        notice.textContent = '未能加载，请重试。';
      } finally {
        if (inFlight.get(list) === request) {
          inFlight.delete(list);
          section.removeAttribute('aria-busy');
        }
      }
    };
    onPage(dashboard, 'click', event => {
      const a = event.target.closest('a[href]');
      if (!a || !a.closest('section') || event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const url = new URL(a.href);
      if (url.origin !== location.origin || url.pathname !== '/configure' || url.searchParams.get('tab') !== 'awards') return;
      event.preventDefault();
      void update(a, url.searchParams);
    });
    onPage(dashboard, 'submit', event => {
      const form = event.target;
      if (!form.closest('section') || form.method !== 'get') return;
      event.preventDefault();
      void update(event.submitter || form, new URLSearchParams(new FormData(form)));
    });
  }
}
`;
