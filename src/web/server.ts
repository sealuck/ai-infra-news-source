import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { root } from '../db/connection.js';
import { DEFAULT_HISTORY_MONTHS, getEvent, historyFilters, historyMonths, latestEdition, listHistoryPage, listItems, listTopics, type Filters, type ReviewListState } from '../app/queries.js';
import { beijingDate } from '../core/time.js';
import { folded } from '../core/search.js';
import { loadPaperInterests, savePaperTopic } from '../app/paper-interests.js';
import { saveWatchTarget } from '../app/watch-settings.js';
import { saveTrackedRepository } from '../app/repository-tracking.js';
import { settingsPage, watchCandidatesPath } from './settings.js';
import { addBatchLabels, addComment, changeLabel, listLabels, saveEntry, targetOptions } from '../app/entries.js';
import { agentSearchPanel, archiveActions, draftFor, hasReadingDetail, readingCards, revisionWorkspace, saveRevisionSection, topicControls, workspaceClient } from './workspace.js';
import { searchWithLlm } from '../app/llm-search.js';
import { llmSettings } from '../app/llm-assessment.js';
import { createArchiveVerifier } from '../app/approval.js';
import { decideBatch } from '../app/review.js';
import { decideWatchProposal } from '../app/watch-proposals.js';
import { saveToZotero, zoteroStatus } from '../app/zotero.js';
import { paperLinks } from '../app/paper-reading.js';
import { kimiPage } from '../collectors/kimi.js';
import { cards, client, zoteroClient, esc, labelChoices, labelControls, labelPickerFields, page, readOnlyLabels, safeLink } from './views.js';


function send(res: ServerResponse, status: number, body: string | Buffer, contentType: string, referrerPolicy = 'no-referrer') {
  res.writeHead(status, { 'Content-Type': contentType + (typeof body === 'string' ? '; charset=utf-8' : ''), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': referrerPolicy,
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
  res.end(body);
}
const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), 'application/json');
const katexTypes = new Map([
  ['.css', 'text/css'], ['.js', 'text/javascript'], ['.woff2', 'font/woff2'], ['.woff', 'font/woff'], ['.ttf', 'font/ttf'],
]);

function sendKatexAsset(res: ServerResponse, asset: string) {
  if (!/^(?:katex\.min\.(?:css|js)|contrib\/auto-render\.min\.js|fonts\/KaTeX_[A-Za-z0-9-]+\.(?:woff2?|ttf))$/.test(asset)) {
    return json(res, 404, { error: 'Asset not found' });
  }
  const type = katexTypes.get(extname(asset))!;
  const path = join(root, 'node_modules', 'katex', 'dist', asset);
  try {
    return send(res, 200, readFileSync(path), type);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return json(res, 404, { error: 'Asset not found' });
    throw error;
  }
}

function filters(params: URLSearchParams): Filters {
  return {
    topic: params.get('topicId') || undefined, from: params.get('from') || undefined,
    through: params.get('through') || undefined, organization: params.get('organization') || undefined,
    author: params.get('author') || undefined, project: params.get('project') || undefined,
    keyword: params.get('keyword') || undefined, labels: params.getAll('label'),
    onlyPapers: params.get('kind') === 'paper',
    onlyOther: params.get('kind') === 'other',
  };
}

function sharedListQuery(params: URLSearchParams) {
  const query = new URLSearchParams();
  for (const key of ['keyword', 'kind', 'topicId', 'organization', 'author', 'project', 'from', 'through']) {
    const value = params.get(key);
    if (value?.trim() && (key !== 'kind' || value === 'paper' || value === 'other')) query.set(key, value);
  }
  for (const value of params.getAll('label')) if (value.trim()) query.append('label', value);
  for (const key of ['filterPanel', 'labelPanel']) {
    const value = params.get(key);
    if (value === 'open' || value === 'closed') query.set(key, value);
  }
  const months = Number(params.get('months'));
  if (Number.isSafeInteger(months) && months > 0) query.set('months', String(months));
  return query.size ? '?' + query.toString() : '';
}

function panelOpen(params: URLSearchParams, key: string, fallback: boolean) {
  const state = params.get(key);
  return state === 'open' || (state !== 'closed' && fallback);
}

type ReviewPage = Exclude<ReviewListState, 'pending'>;
const reviewPaths = new Map<string, ReviewPage>([['/inbox', 'current'], ['/history', 'history'], ['/archive', 'archived']]);
const reviewTitles = { current: '当日资讯', history: '历史资讯', archived: '已归档' };
const windowCookie = 'history_months=';

function historyPreference(req: IncomingMessage, query: URLSearchParams) {
  const requested = query.get('months');
  const saved = req.headers.cookie?.split(';').map(cookie => cookie.trim()).find(cookie => cookie.startsWith(windowCookie));
  return historyMonths(requested ?? saved?.slice(windowCookie.length));
}

function nextHistoryPage(query: URLSearchParams, next: string | null) {
  if (!next) return null;
  const params = new URLSearchParams(sharedListQuery(query));
  params.set('after', next);
  return '/history?' + params;
}

function topicLabels(db: DatabaseSync) {
  const labels = new Map(listTopics(db).map(topic => [topic.id, topic.label]));
  return (id: string) => String(labels.get(id) ?? id);
}

function listing(db: DatabaseSync, query: URLSearchParams, state: ReviewPage, filter: Filters, months?: number, readOnly = false) {
  const listQuery = sharedListQuery(query);
  const label = topicLabels(db);
  const projects = targetOptions(db, ['project'], state === 'archived');
  const projectId = filter.project;
  const archiveProject = state === 'archived' && projectId
    ? targetOptions(db, ['project']).find(option => option.ids.includes(projectId)) : undefined;
  const archiveProjectOption = archiveProject && projects.find(option => option.ids.some(id => archiveProject.ids.includes(id)));
  const unavailableProject = archiveProjectOption ? undefined : archiveProject;
  const targetSelect = (name: string, title: string, kinds: string[]) => '<div class="topic-control" data-filter-picker="' + title + '">'
    + '<span>' + title + '</span><select aria-label="' + title + '" name="' + name + '">'
    + '<option value="">全部</option>'
    + (name === 'project' && unavailableProject ? '<option value="' + esc(filter.project) + '" selected disabled>'
      + esc(unavailableProject.name) + '（暂无归档）</option>' : '')
    + (name === 'project' ? projects : targetOptions(db, kinds)).map(target => '<option value="' + esc(target.id) + '"'
      + (target.ids.includes(query.get(name) ?? '') || (name === 'project' && target === archiveProjectOption) ? ' selected' : '')
      + '>' + esc(target.name) + '</option>').join('')
    + '</select><details hidden><summary><span>全部</span></summary><div class="topic-panel">'
    + '<input type="search" aria-label="查找' + title + '" placeholder="输入' + title + '名称">'
    + '<div class="picker-options"></div><p class="picker-empty muted" role="status" hidden>没有匹配的选项</p>'
    + '</div></details></div>';
  const labels = listLabels(db);
  const archived = state === 'archived';
  const tagOptions = '<div data-filter-labels>' + labels.map(tag => '<label class="filter-checkbox"><input type="checkbox" name="label" value="'
    + esc(tag) + '"' + (filter.labels?.some(value => folded(value) === folded(tag)) ? ' checked' : '') + '>' + esc(tag) + '</label>').join('') + '</div>';
  const tagVisibility = labels.length ? '' : ' hidden';
  const showTags = archived || !readOnly || filter.includeLabels;
  const tags = showTags ? '<section class="tag-filter" aria-labelledby="tag-filter-title"' + tagVisibility
    + '><h2 id="tag-filter-title">按标签</h2>' + tagOptions + '</section>' : '';
  const field = (name: string, title: string, type: string, placeholder = '') =>
    '<label>' + title + '<input type="' + type + '" name="' + name + '" value="' + esc(query.get(name))
    + (placeholder ? '" placeholder="' + esc(placeholder) : '') + '"></label>';
  const history = state === 'history';
  const extraActive = panelOpen(query, 'filterPanel', Boolean(filter.topic || filter.organization || filter.author || filter.project
    || query.get('from') || query.get('through')));
  const search = '<form class="filters" method="get" data-shared-filters>'
    + '<input type="hidden" name="filterPanel" value="' + (extraActive ? 'open' : 'closed') + '">'
    + '<input type="hidden" name="labelPanel" value="' + (showTags && labels.length ? 'open' : 'closed') + '">'
    + (months !== undefined || query.has('months') ? '<input type="hidden" name="months" value="' + esc(months ?? query.get('months')) + '">' : '')
    + '<div class="filter-primary">'
    + field('keyword', '关键词', 'search', '搜索标题或正文')
    + '<label>类型<select name="kind"><option value="">全部</option>'
    + '<option value="paper"' + (filter.onlyPapers ? ' selected' : '') + '>论文</option>'
    + '<option value="other"' + (filter.onlyOther ? ' selected' : '') + '>其他</option></select></label>'
    + '<div class="filter-actions"><button type="submit">筛选</button><a href="'
    + ({ current: '/inbox', history: '/history?months=' + DEFAULT_HISTORY_MONTHS, archived: '/archive' })[state]
    + '" aria-label="重置筛选">重置</a></div></div>' + tags
    + '<details class="filter-more"' + (extraActive ? ' open' : '') + '><summary>其他筛选</summary>'
    + '<div class="filter-grid">' + topicControls(db, filter.topic)
    + targetSelect('organization', '组织', ['organization', 'team'])
    + targetSelect('author', '作者', ['person']) + targetSelect('project', '项目', ['project'])
    + field('from', '开始日期', 'date')
    + field('through', '结束日期', 'date') + '</div></details></form>';
  const historyPage = history ? listHistoryPage(db, filter, query.get('after') ?? undefined) : null;
  const rows = historyPage?.rows ?? listItems(db, state, filter);
  const actions = state === 'archived'
    ? '<button class="secondary" type="submit" value="restore" disabled>取消归档</button>'
      + '<button class="secondary danger" type="submit" value="delete" disabled>删除所选</button>'
    : '<label>归档备注<input name="note" maxlength="1000"></label><button type="submit" value="archive" disabled>归档所选</button>';
  const edition = state === 'current' ? latestEdition(db) : null;
  const date = edition ? beijingDate(edition) : '';
  let context = history ? '收录范围 ' + esc(filter.from) + ' 至 ' + esc(filter.through)
    : date ? '最新一期 <time datetime="' + esc(date) + '">' + esc(date) + '</time>' : '';
  if (state === 'archived') {
    let first = '', last = '';
    for (const row of rows) {
      if (typeof row.date !== 'string') continue;
      if (!first || row.date < first) first = row.date;
      if (row.date > last) last = row.date;
    }
    context = '收录范围 ' + (first ? esc(first) + (first === last ? '' : ' 至 ' + esc(last)) : '暂无日期');
  }
  const listContext = context ? '<span class="edition-date">' + context + '</span>' : '';
  const interests = loadPaperInterests(db);
  const paperScope = state !== 'archived' && filter.onlyPapers && interests.enabled
    ? '<span class="list-scope">论文范围：' + interests.topicRoots.map(root => esc(label(root))).join('、') + '</span>' : '';
  const batchForm = !readOnly && rows.length
    ? '<form id="review-list" class="list-batch" data-review="list"><div class="actions" data-review-actions hidden>' + actions
      + '<details class="label-add batch-label-add" data-batch-labels><summary>给所选加标签</summary><div class="label-picker">'
      + labelPickerFields() + '<button type="submit" value="label" disabled>添加标签</button></div></details>'
      + '</div><p class="status" role="status"></p></form>' : '';
  const searchQuery = new URLSearchParams(listQuery);
  searchQuery.set('scope', state);
  if (months !== undefined) searchQuery.set('months', String(months));
  const tools = readOnly ? '<div class="public-list-context">' + listContext + '</div>'
    : agentSearchPanel('/api/agent-search?' + searchQuery, paperScope, listContext, batchForm);
  const entries = readingCards(db, rows, readOnly);
  const projectQuery = unavailableProject ? '?' + new URLSearchParams({ project: unavailableProject.id }) : '';
  const results = unavailableProject && !entries.length
    ? '<p class="card">已归档中没有 ' + esc(unavailableProject.name) + ' 条目。查看 '
      + '<a data-filter-destination href="/inbox' + esc(projectQuery) + '">当日资讯</a> 或 <a data-filter-destination href="/history' + esc(projectQuery) + '">历史资讯</a>。</p>'
    : cards(entries, label, history, listQuery, readOnly);
  const list = rows.length ? '<div class="feed-list" data-review-results>' + results + '</div>' : results;
  const next = historyPage && nextHistoryPage(query, historyPage.next);
  const pagination = next ? '<div class="history-pagination"><a href="' + esc(next) + '" data-history-next>加载更多</a>'
    + '<p role="status" data-history-status></p></div>' : '';
  const math = Boolean(next) || entries.some(entry => entry.blocks.some(block => /[$]|\\[\[(]/.test(block.text)));
  const layout = '<div class="listing-layout"><aside class="filter-sidebar" aria-label="资讯筛选">' + search
    + '</aside><div class="listing-column">' + tools + list + pagination + '</div></div>';
  return page(reviewTitles[state], layout + (readOnly ? '' : labelChoices(labels)), { math, activeList: state, listQuery, readOnly });
}

function eventPage(db: DatabaseSync, id: string, listQuery: string, readOnly = false): { redirect: string } | { html: string } {
  const event = getEvent(db, id);
  const detailed = event.revisions.slice().reverse().map(revision => ({ revision, prepared: draftFor(db, event, revision) }))
    .filter(({ revision, prepared }) => hasReadingDetail(event, revision, prepared));
  if (!detailed.length) {
    const latest = event.revisions.at(-1)!;
    const first = event.reports.find(report => report.revisionId === latest.id);
    const edition = latestEdition(db);
    const historical = latest.state === 'skipped' || (first && edition && first.issue < beijingDate(edition));
    const path = latest.state === 'archived' ? '/archive' : historical ? '/history' : '/inbox';
    return { redirect: path + listQuery + '#review-' + encodeURIComponent(latest.item_id) };
  }
  const [latest] = detailed;
  const sections = detailed.map(({ revision, prepared }, index) => revisionWorkspace(db, event, revision, prepared, index === 0, readOnly));
  const versions = sections.slice(1).map((html, index) => '<details class="previous-revisions"><summary>此前版本 '
    + esc(detailed[index + 1].revision.revision_key) + '</summary>' + html + '</details>').join('');
  const paperId = event.kind === 'paper' ? /^arxiv:(\d{4}\.\d{4,5})$/.exec(id)?.[1] : undefined;
  const links = paperId ? paperLinks(id, latest.revision.revision_key) : null;
  const kimi = links ? safeLink(kimiPage(links.key), 'Kimi 预读') : '';
  const paperActions = kimi ? '<div class="paper-actions">' + kimi + '</div>' : '';
  const editions = event.reports.length ? '<p class="muted">日报收录 ' + event.reports.map(report =>
    esc(report.issue) + (report.section === 'new' ? '（本期新增）' : '')).join(' · ') + '</p>' : '';
  const tags = listLabels(db, id);
  const labels = readOnly ? readOnlyLabels(tags) : labelControls(id, tags);
  const headerTools = paperId ? '<div class="paper-meta">' + editions + labels + paperActions + '</div>' : editions + labels;
  return { html: page(latest.prepared.draft.title, headerTools + sections[0] + versions
    + (readOnly ? '' : labelChoices(listLabels(db))), {
      math: true, titleActions: readOnly ? '' : archiveActions(latest.revision), titleKind: event.kind, listQuery, readOnly,
    }) };
}

async function readBody(req: IncomingMessage, type: string) {
  assert(req.headers['content-type']?.split(';')[0] === type, 'Unexpected request format');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    size += data.length;
    assert(size <= 200_000, 'Request body too large');
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function body(req: IncomingMessage) {
  return JSON.parse(await readBody(req, 'application/json')) as { items?: unknown[]; eventId?: unknown };
}

async function decisions(db: DatabaseSync, req: IncomingMessage) {
  const input = await body(req);
  assert(Array.isArray(input?.items) && input.items.length > 0 && input.items.length <= 50, 'Expected 1 to 50 items');
  return decideBatch(db, input.items);
}

export function createReviewServer(db: DatabaseSync, port: number, { readOnly = false, publicHost, publicLabels = false }: {
  readOnly?: boolean; publicHost?: string; publicLabels?: boolean;
} = {}) {
  assert(!publicHost || readOnly, 'A public host requires read-only mode');
  const verifier = readOnly ? null : createArchiveVerifier(db);
  const server = createServer(async (req, res) => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : port;
    const expected = ['127.0.0.1:' + boundPort, 'localhost:' + boundPort];
    const allowedHost = expected.includes(req.headers.host ?? '') || (publicHost && req.headers.host === publicHost);
    const allowedOrigin = !req.headers.origin || expected.some(host => req.headers.origin === 'http://' + host)
      || (publicHost && req.headers.origin === 'https://' + publicHost);
    if (!allowedHost || !allowedOrigin) {
      return json(res, 403, { error: 'Use the configured review address' });
    }
    const url = new URL(req.url ?? '/', 'http://' + expected[0]);
    try {
      if (readOnly) {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method unsupported' });
        if (!['/', '/inbox', '/history', '/archive', '/app.js', '/api/history/page'].includes(url.pathname)
          && !url.pathname.startsWith('/events/') && !url.pathname.startsWith('/assets/katex/')) {
          return json(res, 404, { error: 'Page not found' });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/agent-search') {
        const scope = url.searchParams.get('scope');
        assert(scope === 'current' || scope === 'history' || scope === 'archived', '请选择检索范围。');
        const input = await body(req) as { question?: unknown };
        const question = typeof input?.question === 'string' ? input.question.trim() : '';
        assert(question.length > 0 && question.length <= 500, '请输入 1–500 字的检索问题。');
        const requested = filters(url.searchParams);
        const filter = scope === 'history' ? historyFilters(requested, historyPreference(req, url.searchParams)) : requested;
        if (!process.env.AI_NEWS_LLM_MODEL?.trim() || !process.env.AI_NEWS_LLM_BASE_URL?.trim()) {
          return json(res, 503, { error: '尚未配置后端模型。请在服务环境设置 AI_NEWS_LLM_BASE_URL 和 AI_NEWS_LLM_MODEL 后重启。' });
        }
        const result = await searchWithLlm(db, scope, filter, question, llmSettings());
        return json(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/review/decisions') {
        const items = await decisions(db, req);
        json(res, 200, { items });
        if (items.some(item => item.ok && item.state === 'archived')) verifier?.wake();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/watchlist') {
        const input = new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded'));
        const action = input.get('action');
        try {
          decideWatchProposal(db, input.get('id'), action);
        } catch (error) {
          if (!(error instanceof assert.AssertionError)) throw error;
          return send(res, 400, settingsPage(db, new URL(watchCandidatesPath, url).searchParams, undefined, error.message), 'text/html', 'same-origin');
        }
        res.writeHead(303, { Location: watchCandidatesPath + '&reviewed=' + action, 'Cache-Control': 'no-store' }); res.end(); return;
      }
      if (url.pathname === '/configure' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded'));
        const tab = url.searchParams.get('tab');
        const next = new URLSearchParams({ tab: tab === 'papers' || tab === 'repositories' ? tab : 'watch', saved: '1' });
        try {
          if (tab === 'papers') next.set('direction', savePaperTopic(db, form));
          else if (tab === 'repositories') next.set('repository', saveTrackedRepository(db, form));
          else saveWatchTarget(db, form);
        } catch (error) {
          if (!(error instanceof assert.AssertionError)) throw error;
          return send(res, 400, settingsPage(db, url.searchParams, form, error.message), 'text/html', 'same-origin');
        }
        const keyword = url.searchParams.get('q');
        if (tab !== 'papers' && keyword) next.set('q', keyword.slice(0, 120));
        res.writeHead(303, { Location: '/configure?' + next, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/zotero/save') {
        const input = await body(req);
        assert(typeof input?.eventId === 'string' && /^arxiv:\d{4}\.\d{4,5}$/.test(input.eventId), 'Invalid paper ID');
        return json(res, 200, await saveToZotero(db, input.eventId));
      }
      if (req.method === 'POST' && url.pathname === '/api/entries/edit') return json(res, 200, saveEntry(db, await body(req), 'user'));
      if (req.method === 'POST' && url.pathname === '/api/entries/section') return json(res, 200, saveRevisionSection(db, await body(req)));
      if (req.method === 'POST' && url.pathname === '/api/entries/comments') return json(res, 200, addComment(db, await body(req)));
      if (req.method === 'POST' && url.pathname === '/api/entries/labels/batch') return json(res, 200, addBatchLabels(db, await body(req)));
      if (req.method === 'POST' && url.pathname === '/api/entries/labels') {
        const result = changeLabel(db, await body(req));
        return json(res, 200, url.searchParams.has('choices') ? { ...result, choices: listLabels(db) } : result);
      }
      if (req.method !== 'GET') return json(res, 405, { error: 'Method unsupported' });
      if (url.pathname === '/') {
        res.writeHead(302, { Location: '/inbox' }); res.end(); return;
      }
      if (url.pathname === '/app.js') return send(res, 200, client + zoteroClient + workspaceClient, 'text/javascript');
      const katexPrefix = '/assets/katex/';
      if (url.pathname.startsWith(katexPrefix)) return sendKatexAsset(res, url.pathname.slice(katexPrefix.length));
      if (url.pathname === '/api/zotero/status') {
        const eventId = url.searchParams.get('eventId') ?? '';
        assert(/^arxiv:\d{4}\.\d{4,5}$/.test(eventId), 'Invalid paper ID');
        return json(res, 200, await zoteroStatus(db, eventId));
      }
      if (url.pathname === '/candidates') {
        const query = new URLSearchParams();
        const kind = url.searchParams.get('kind') ?? (url.searchParams.get('source') === 'arxiv' ? 'paper' : '');
        if (kind === 'paper' || kind === 'other') query.set('kind', kind);
        const keyword = url.searchParams.get('keyword');
        if (keyword) query.set('keyword', keyword);
        res.writeHead(302, { Location: '/inbox' + (query.size ? '?' + query.toString() : ''), 'Cache-Control': 'no-store' });
        res.end(); return;
      }
      if (url.pathname === '/api/topics') return json(res, 200, listTopics(db));
      // A native POST under no-referrer can carry Origin: null, which the local origin check rejects.
      if (url.pathname === '/watchlist') {
        res.writeHead(302, { Location: watchCandidatesPath, 'Cache-Control': 'no-store' }); res.end(); return;
      }
      if (url.pathname === '/configure') return send(res, 200, settingsPage(db, url.searchParams), 'text/html', 'same-origin');
      const asApi = url.pathname.startsWith('/api/');
      const historyFragment = url.pathname === '/api/history/page';
      const listState = historyFragment ? 'history' : reviewPaths.get(asApi ? url.pathname.slice(4) : url.pathname);
      if (listState) {
        const query = url.searchParams;
        const months = listState === 'history' ? historyPreference(req, query) : undefined;
        const requested = filters(query);
        if (readOnly && listState !== 'archived') {
          if (!publicLabels) requested.labels = [];
          requested.includeLabels = publicLabels;
          requested.publicEditions = true;
        }
        const cutoff = readOnly ? latestEdition(db) : null;
        const filter = listState === 'history' ? historyFilters(requested, months, cutoff ? beijingDate(cutoff) : undefined) : requested;
        if (historyFragment) {
          const { rows, total, next } = listHistoryPage(db, filter, query.get('after') ?? undefined);
          const html = rows.length ? cards(readingCards(db, rows, readOnly), topicLabels(db), true, sharedListQuery(query), readOnly) : '';
          return json(res, 200, { html, total, next: nextHistoryPage(query, next) });
        }
        if (asApi) return json(res, 200, listItems(db, listState, filter));
        const html = listing(db, query, listState, filter, months, readOnly);
        if (months !== undefined && query.has('months')) {
          res.setHeader('Set-Cookie', windowCookie + months + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict');
        }
        return send(res, 200, html, 'text/html');
      }
      if (url.pathname.startsWith('/api/events/')) return json(res, 200, getEvent(db, decodeURIComponent(url.pathname.slice(12))));
      if (url.pathname.startsWith('/events/')) {
        const entry = eventPage(db, decodeURIComponent(url.pathname.slice(8)), sharedListQuery(url.searchParams), readOnly);
        if ('redirect' in entry) {
          res.writeHead(302, { Location: entry.redirect, 'Cache-Control': 'no-store' }); res.end(); return;
        }
        return send(res, 200, entry.html, 'text/html');
      }
      return json(res, 404, { error: 'Page not found' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith('Unknown event: ') ? 404 : 400;
      return url.pathname.startsWith('/api/') ? json(res, status, { error: message })
        : send(res, status, page('无法打开', '<p>' + esc(message) + '</p>', { readOnly }), 'text/html');
    }
  });
  if (!verifier) return server;
  let timer: NodeJS.Timeout;
  server.on('listening', () => {
    verifier.wake();
    timer = setInterval(verifier.wake, 5000).unref();
  });
  server.on('close', () => {
    clearInterval(timer);
    verifier.stop();
  });
  return server;
}
