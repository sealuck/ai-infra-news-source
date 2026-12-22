import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { root, transaction } from '../db/connection.js';
import { retryNotice } from '../app/collection-retry.js';
import { setAwardAuto, updateAwards } from '../app/award-updates.js';
import { refreshInstitutions } from '../app/paper-credits.js';
import { DEFAULT_HISTORY_MONTHS, getEvent, historyFilters, historyMonths, latestEdition, listHistoryPage, listItems, listTopics, type Filters, type ReviewListState } from '../app/queries.js';
import { beijingDate } from '../core/time.js';
import { folded } from '../core/search.js';
import { loadPaperInterests, paperDirections, savePaperTopic } from '../app/paper-interests.js';
import { assertPaperKeywordEvidence, keywordReplayStats, verifyPaperTopic } from '../app/paper-backtest.js';
import { editableWatchTargets, removeWatchTarget, saveWatchTarget } from '../app/watch-settings.js';
import { changeTrackingTags } from '../app/tracking-tags.js';
import { decideRepository, removeTrackedRepository, saveTrackedRepository } from '../app/repository-tracking.js';
import { settingsPage, updatedTrackingBadges, watchCandidatesPath, watchTargetConfigured } from './settings.js';
import { collectionSetupClient } from './collection-setup.js';
import { awardInsights } from '../app/award-insights.js';
import { awardClient, awardLists } from './award-insights.js';
import { analyzeSetup, applySetup, readSetupDraft, saveSetupDraft, setupModel, setupPageTitle, setupSelection, setupSnapshot } from '../app/collection-setup.js';
import { setupPaperIndex } from '../app/setup-paper-index.js';
import { searchSetupOpenAlex, setupDiscoveryReader } from '../app/setup-discovery.js';
import { readHtml } from '../collectors/arxiv.js';
import { addBatchLabels, addComment, changeLabel, listLabels, saveEntry, targetOptions } from '../app/entries.js';
import { archiveActions, assistantClient, draftFor, hasReadingDetail, readingCards, revisionWorkspace, saveRevisionSection, topicControls, workspaceClient } from './workspace.js';
import { navigationClient } from './navigation.js';
import { assistantMarkdownClient } from './assistant-markdown.js';
import { llmBackend, llmSettings, requestLlmJson } from '../app/llm-assessment.js';
import { modelEnvironment, prepareModelPreference, saveModelPreference } from '../app/model-preference.js';
import { createArchiveVerifier } from '../app/approval.js';
import { createWatchEnrichment } from '../app/watch-enrichment.js';
import { decideBatch } from '../app/review.js';
import { decideWatchProposal } from '../app/watch-proposals.js';
import { paperLinks } from '../app/paper-reading.js';
import { kimiPage } from '../collectors/kimi.js';
import { cards, client, esc, labelChoices, labelControls, labelPickerFields, page, readOnlyLabels, safeLink } from './views.js';
import { commitManualArchive, prepareManualArchive, type ManualPreview } from '../app/manual-archive.js';
import { manualArchivePage, manualArchivePath } from './manual-archive.js';
import type { AssistantRun, AssistantUpdate } from '../app/project-agent.js';
import type { PendingAssistantProposal, ProjectAssistantResult } from '../app/project-agent-tools.js';
import { assistantRequestId, assistantTurnStore, type AssistantTurn } from './assistant-turns.js';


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
  const labels = new Map(listTopics(db, true).map(topic => [topic.id, topic.label]));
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
  const showTags = !readOnly || filter.includeLabels;
  const labels = showTags ? listLabels(db) : [];
  const tagOptions = '<div data-filter-labels>' + labels.map(tag => '<label class="filter-checkbox"><input type="checkbox" name="label" value="'
    + esc(tag) + '"' + (filter.labels?.some(value => folded(value) === folded(tag)) ? ' checked' : '') + '>' + esc(tag) + '</label>').join('') + '</div>';
  const tagVisibility = labels.length ? '' : ' hidden';
  const tags = showTags ? '<section class="tag-filter" aria-labelledby="tag-filter-title"' + tagVisibility
    + '><h2 id="tag-filter-title">按标签</h2>' + tagOptions + '</section>' : '';
  const field = (name: string, title: string, type: string, placeholder = '') =>
    '<label>' + title + '<input type="' + type + '" name="' + name + '" value="' + esc(query.get(name))
    + (placeholder ? '" placeholder="' + esc(placeholder) : '') + '"></label>';
  const history = state === 'history';
  const extraActive = panelOpen(query, 'filterPanel', Boolean(filter.topic || filter.organization || filter.author || filter.project
    || query.get('from') || query.get('through')));
  const search = '<form class="filters" method="get" id="list-filters" data-shared-filters>'
    + '<input type="hidden" name="filterPanel" value="' + (extraActive ? 'open' : 'closed') + '">'
    + '<input type="hidden" name="labelPanel" value="' + (showTags && labels.length ? 'open' : 'closed') + '">'
    + (months !== undefined || query.has('months') ? '<input type="hidden" name="months" value="' + esc(months ?? query.get('months')) + '">' : '')
    + '<div class="filter-primary">'
    + '<label class="filter-search"><span>关键词</span><input type="search" name="keyword" value="' + esc(query.get('keyword'))
    + '" placeholder="搜索标题或正文" enterkeyhint="search"></label>'
    + '<button type="button" class="filter-toggle" aria-expanded="false" hidden>筛选</button>'
    + '<div class="selected-filters"></div>'
    + '<label class="filter-kind">类型<select name="kind"><option value="">全部</option>'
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
  const edition = !readOnly && state === 'current' ? latestEdition(db) : null;
  const date = edition ? beijingDate(edition) : '';
  const listContext = date ? '<span class="edition-date">最新一期 <time datetime="' + esc(date) + '">' + esc(date) + '</time></span>'
    : '<span>' + (state === 'current' ? '暂无已采集期次' : esc(reviewTitles[state])) + '</span>';
  const interests = !readOnly && state === 'current' && filter.onlyPapers ? loadPaperInterests(db) : null;
  const paperScope = interests?.enabled
    ? '<span class="list-scope">论文范围：' + interests.topicRoots.map(root => esc(label(root))).join('、') + '</span>' : '';
  const batchForm = !readOnly && rows.length
    ? '<form id="review-list" class="list-batch" data-review="list"><div class="actions" data-review-actions hidden>' + actions
      + '<details class="tag-add label-add batch-label-add" data-batch-labels><summary>给所选加标签</summary><div class="tag-picker label-picker">'
      + labelPickerFields(true) + '</div></details>'
      + '<button type="button" class="batch-count" aria-expanded="true" aria-controls="batch-selection" aria-live="polite"></button>'
      + '<ul id="batch-selection" aria-label="已选资讯"></ul>'
      + '</div><div class="status" role="status"></div></form>' : '';
  const searchQuery = new URLSearchParams(listQuery);
  searchQuery.set('scope', state);
  if (months !== undefined) searchQuery.set('months', String(months));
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
  const allHistory = filter.itemId ? '<p class="muted"><a href="/history">查看全部历史资讯</a></p>' : '';
  const retry = !readOnly && state === 'current' ? retryNotice(db) : '';
  const layout = '<div class="listing-layout"><aside class="filter-sidebar" aria-label="资讯筛选">' + search
    + '</aside><div class="listing-column">' + (retry ? '<p role="status" class="settings-help collection-notice">' + esc(retry) + '</p>' : '')
    + allHistory + batchForm + list + pagination + '</div></div>';
  return page(reviewTitles[state], layout + (readOnly ? '' : labelChoices(labels)), {
    math, activeList: state, listQuery, readOnly, assistantQuery: searchQuery.toString(), assistantContext: paperScope + listContext,
  });
}

function historyEntry(itemId: string) {
  const id = encodeURIComponent(itemId);
  return '/history?entry=' + id + '#review-' + id;
}

function eventPage(db: DatabaseSync, id: string, listQuery: string, readOnly = false, showLabels = true): { redirect: string } | { html: string } {
  const event = getEvent(db, id);
  if (!hasReadingDetail(event)) {
    const latest = event.revisions.at(-1)!;
    const report = event.reports.findLast(item => item.revisionId === latest.id);
    if (!readOnly && !report && latest.state === 'pending' && listItems(db, 'history', { itemId: latest.item_id }).length) {
      return { redirect: historyEntry(latest.item_id) };
    }
    const edition = latestEdition(db);
    const historical = latest.state === 'skipped' || (report && edition && report.issue < beijingDate(edition));
    const path = latest.state === 'archived' ? '/archive' : historical ? '/history' : '/inbox';
    return { redirect: path + listQuery + '#review-' + encodeURIComponent(latest.item_id) };
  }
  const detailed = event.revisions.slice().reverse().map(revision => ({ revision, prepared: draftFor(db, event, revision) }));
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
  const tags = showLabels ? listLabels(db, id) : [];
  const labels = readOnly ? readOnlyLabels(tags) : labelControls(id, tags);
  const metadata = editions + labels + (readOnly ? '' : paperActions);
  const headerTools = paperId && metadata ? '<div class="paper-meta">' + metadata + '</div>' : metadata;
  return { html: page(latest.prepared.draft.title, headerTools + sections[0] + versions
    + (readOnly ? '' : labelChoices(listLabels(db))), {
      math: true, titleActions: readOnly ? paperActions : archiveActions(latest.revision), titleKind: event.kind, listQuery, readOnly,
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
  const results = decideBatch(db, input.items);
  if (!results.some(row => row.ok && row.state === 'pending')) return results;
  const current = new Set(listItems(db, 'current').map(row => row.id));
  return results.map(row => row.ok && row.state === 'pending'
    ? { ...row, restoredUrl: current.has(row.itemId) ? '/inbox#review-' + encodeURIComponent(row.itemId) : historyEntry(row.itemId) }
    : row);
}

export function createReviewServer(db: DatabaseSync, port: number, {
  readOnly = false, publicHost, publicLabels, projectAgent, setupAnalysis = analyzeSetup, enrichWatchAuthors = true,
  paperKeywordHistory, paperKeywordSample,
}: {
  readOnly?: boolean; publicHost?: string; publicLabels?: boolean;
  projectAgent?: (task: string, run: AssistantRun) => Promise<ProjectAssistantResult>;
  setupAnalysis?: typeof analyzeSetup;
  enrichWatchAuthors?: boolean;
  paperKeywordHistory?: NonNullable<Parameters<typeof verifyPaperTopic>[2]>['history'];
  paperKeywordSample?: NonNullable<Parameters<typeof verifyPaperTopic>[2]>['sample'];
} = {}) {
  assert(!publicHost || readOnly, 'A public host requires read-only mode');
  const verifier = readOnly ? null : createArchiveVerifier(db);
  const watchEnrichment = !readOnly && enrichWatchAuthors ? createWatchEnrichment(db) : null;
  const location = readOnly ? null : db.location();
  const databaseId = location ? createHash('sha256').update(
    process.platform === 'win32' ? location.replaceAll('\\', '/').toLowerCase() : location,
  ).digest('hex') : null;
  const assistant = readOnly ? undefined : assistantTurnStore(db);
  const pendingAssistantActions = new Map<string, Map<string, PendingAssistantProposal['confirm']>>();
  let activeAssistant: { turn: AssistantTurn; controller: AbortController } | undefined;
  let assistantClosed = false;
  let projectAgentBusy = false;
  type SetupJob = { id: string; status: 'running' | 'complete' | 'failed'; stage: string; form: URLSearchParams; error?: string };
  let setupJob: SetupJob | undefined;
  const manualDrafts = new Map<string, { preview: ManualPreview; expires: number }>();
  const draftForId = (id: string) => {
    const draft = manualDrafts.get(id);
    if (draft && draft.expires > Date.now()) return { id, preview: draft.preview };
    manualDrafts.delete(id);
    return undefined;
  };
  async function prepareDraft(form: URLSearchParams) {
    const preview = await prepareManualArchive(db, form);
    for (const id of manualDrafts.keys()) draftForId(id);
    if (manualDrafts.size >= 32) manualDrafts.delete(manualDrafts.keys().next().value!);
    const id = randomUUID();
    manualDrafts.set(id, { preview, expires: Date.now() + 60 * 60 * 1000 });
    return { id, preview };
  }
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
      // Legacy snapshots expose labels on archived entries and detail pages only.
      const archivedOrDetail = url.pathname === '/archive' || url.pathname.startsWith('/events/');
      const showLabels = !readOnly || (publicLabels ?? archivedOrDetail);
      if (readOnly) {
        if (!showLabels) url.searchParams.delete('label');
        if (req.method !== 'GET') return json(res, 405, { error: 'Method unsupported' });
        if (!['/', '/inbox', '/history', '/archive', '/app.js', '/api/history/page'].includes(url.pathname)
          && !url.pathname.startsWith('/events/') && !url.pathname.startsWith('/assets/katex/') && !url.pathname.startsWith('/assets/figures/')) {
          return json(res, 404, { error: 'Page not found' });
        }
      }
      if (url.pathname === manualArchivePath && (req.method === 'GET' || req.method === 'POST')) {
        if (req.method === 'GET') {
          const id = url.searchParams.get('draft');
          const prepared = id ? draftForId(id) : undefined;
          return send(res, id && !prepared ? 404 : 200, manualArchivePage(db, undefined,
            id && !prepared ? '草稿已过期，请重新生成。' : '', prepared), 'text/html', 'same-origin');
        }
        const form = new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded'));
        let prepared: { id: string; preview: ManualPreview } | undefined;
        try {
          if (form.get('action') === 'confirm') {
            const id = form.get('draftId') ?? '';
            prepared = draftForId(id);
            assert(prepared, '草稿已过期，请重新生成。');
            const revisionId = commitManualArchive(db, prepared.preview, form);
            manualDrafts.delete(id);
            const archivedUrl = '/archive#review-' + revisionId;
            if (req.headers.accept === 'application/json') return json(res, 200, { location: archivedUrl });
            res.writeHead(303, { Location: archivedUrl, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          assert(form.get('action') === 'prepare', '未知操作。');
          return send(res, 200, manualArchivePage(db, undefined, '', await prepareDraft(form)), 'text/html', 'same-origin');
        } catch (error) {
          return send(res, 400, manualArchivePage(db, form, (error as Error).message, prepared), 'text/html', 'same-origin');
        }
      }
      if (assistant && req.method === 'GET' && url.pathname === '/api/agent-search') {
        const id = assistantRequestId(url.searchParams.get('requestId'));
        const wanted = id ? activeAssistant?.turn.id === id ? activeAssistant.turn : assistant.get(id) : undefined;
        const turns = url.searchParams.get('since') === assistant.version ? undefined
          : assistant.latest().map(turn => activeAssistant?.turn.id === turn.id ? activeAssistant.turn : turn);
        return json(res, 200, { version: assistant.version, ...(turns ? { turns } : {}), ...(id ? { requested: wanted ?? null } : {}) });
      }
      if (assistant && req.method === 'POST' && url.pathname === '/api/agent-search/stop') {
        const input = await body(req) as { requestId?: unknown; pendingQuestion?: unknown };
        const id = assistantRequestId(input?.requestId);
        assert(id, '无效的请求编号。');
        if (activeAssistant?.turn.id === id && !activeAssistant.controller.signal.aborted) {
          activeAssistant.turn.phase = 'stopping';
          assistant.save(activeAssistant.turn, true);
          activeAssistant.controller.abort();
        } else if (!assistant.get(id)) {
          const question = typeof input.pendingQuestion === 'string' ? input.pendingQuestion.trim() : '';
          if (!question || question.length > 12000) return json(res, 404, { error: '找不到这条消息。' });
          // Reserve the ID so a delayed submit cannot restart a request the user has stopped.
          assistant.add({ id, question, phase: 'stopped' });
        }
        return json(res, 200, { id });
      }
      if (assistant && req.method === 'POST' && url.pathname === '/api/agent-search/change') {
        assert(req.headers.origin && expected.some(host => req.headers.origin === 'http://' + host), '请在工作台中确认该操作。');
        const input = await body(req) as { requestId?: unknown; proposalId?: unknown; decision?: unknown };
        const id = assistantRequestId(input?.requestId);
        const proposalId = assistantRequestId(input?.proposalId);
        assert(id && proposalId && (input.decision === 'confirm' || input.decision === 'dismiss'), '无效的确认操作。');
        const turn = assistant.get(id);
        const proposal = turn?.proposals?.find(item => item.id === proposalId);
        if (!turn || !proposal) return json(res, 404, { error: '找不到这项改动。' });
        if (activeAssistant?.turn.id === id) return json(res, 409, { error: '任务结束后可以确认改动。' });
        if (proposal.state !== 'pending') return json(res, 200, { proposal });
        const actions = pendingAssistantActions.get(id);
        const confirm = actions?.get(proposalId);
        let saved = false;
        if (input.decision === 'dismiss' || !confirm) {
          proposal.state = input.decision === 'dismiss' ? 'dismissed' : 'expired';
          assistant.save(turn);
        } else {
          try {
            transaction(db, () => {
              proposal.href = confirm();
              proposal.state = 'applied';
              assistant.save(turn);
            });
            saved = true;
          } catch (error) {
            delete proposal.href;
            proposal.state = 'failed';
            proposal.error = (error as Error).message || '改动未保存，请重新生成预览。';
            assistant.save(turn);
          }
        }
        actions?.delete(proposalId);
        if (!actions?.size) pendingAssistantActions.delete(id);
        if (saved) {
          verifier?.wake();
          watchEnrichment?.wake();
        }
        return json(res, 200, { proposal });
      }
      if (assistant && req.method === 'POST' && url.pathname === '/api/agent-search') {
        if (!projectAgent) return json(res, 503, { error: '资讯助手未启用。' });
        const scope = url.searchParams.get('scope');
        assert(scope === 'current' || scope === 'history' || scope === 'archived', '请选择检索范围。');
        const input = await body(req) as { question?: unknown; requestId?: unknown };
        const question = typeof input?.question === 'string' ? input.question.trim() : '';
        assert(question.length > 0 && question.length <= 12000, '请输入问题或粘贴链接。');
        const execute = async (run: AssistantRun = {}) => {
          assert(!projectAgentBusy, '项目代理正在处理上一条任务。');
          projectAgentBusy = true;
          try {
            const turns = assistant.latest();
            const history = turns.flatMap(turn => {
              const changes = turn.proposals?.filter(proposal => proposal.state === 'applied').map(proposal => proposal.title) ?? [];
              if (!changes.length && (!turn.result || turn.phase === 'stopped')) return [];
              return [{ question: turn.question, result: turn.result?.answer.slice(0, 2400) ?? '', ...(changes.length ? { changes } : {}) }];
            }).slice(-4);
            // Only the immediately preceding completed turn can resume a search.
            // Never accept cursors or evidence supplied by the browser or model.
            const prior = turns.findLast(turn => turn.id !== activeAssistant?.turn.id);
            const previous = prior?.result && !prior.phase ? { search: prior.result.search, local: prior.result.local } : undefined;
            return await projectAgent(JSON.stringify({ question, view: scope, filters: sharedListQuery(url.searchParams), history }),
              { ...run, previous });
          } finally { projectAgentBusy = false; }
        };
        if (input.requestId === undefined) return json(res, 200, await execute());
        const id = assistantRequestId(input.requestId);
        assert(id, '无效的请求编号。');
        if (!assistant.get(id)) {
          if (activeAssistant || projectAgentBusy) {
            return json(res, 409, { error: '资讯助手正在处理上一条消息。' });
          }
          const turn: AssistantTurn = { id, question, phase: 'thinking' };
          const controller = new AbortController();
          assistant.add(turn, true);
          activeAssistant = { turn, controller };
          const visible = new Set(assistant.latest().map(item => item.id));
          for (const expired of pendingAssistantActions.keys()) {
            if (!visible.has(expired)) pendingAssistantActions.delete(expired);
          }
          const onProposal = ({ confirm, ...proposal }: PendingAssistantProposal) => {
            controller.signal.throwIfAborted();
            const actions = pendingAssistantActions.get(id) ?? new Map();
            turn.proposals ??= [];
            turn.proposals.push({ ...proposal, state: 'pending' });
            assistant.save(turn, true);
            actions.set(proposal.id, confirm);
            pendingAssistantActions.set(id, actions);
          };
          const onUpdate = (update: AssistantUpdate) => {
            if (controller.signal.aborted) return;
            if (update.type === 'model') {
              turn.phase = 'thinking';
              delete turn.partial;
            } else if (update.type === 'text') {
              if ((turn.partial?.length ?? 0) >= 24_000) return;
              turn.phase = 'writing';
              turn.partial = ((turn.partial ?? '') + update.delta).slice(0, 24_000);
            } else {
              turn.tools ??= [];
              const index = turn.tools.findIndex(tool => tool.id === update.id);
              if (index >= 0) turn.tools[index] = update;
              else turn.tools.push(update);
              if (update.state === 'running') {
                turn.phase = 'thinking';
                delete turn.partial;
              }
            }
            assistant.touch();
          };
          void execute({ signal: controller.signal, onUpdate, onProposal }).then(result => {
            if (!controller.signal.aborted || result.archivedUrl) turn.result = result;
          }, error => {
            if (!controller.signal.aborted) turn.error = (error as Error).message || '处理失败，请重试。';
          }).finally(() => {
            if (controller.signal.aborted) turn.phase = 'stopped';
            else delete turn.phase;
            if (turn.result) delete turn.partial;
            activeAssistant = undefined;
            if (!assistantClosed) assistant.save(turn);
          }).catch(error => console.error('Unable to save the assistant response:', error));
        }
        return json(res, 202, { id });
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
        if (action === 'approve' || action === 'confirm-x') watchEnrichment?.wake();
        const query = url.searchParams.get('q');
        res.writeHead(303, { Location: watchCandidatesPath + '&reviewed=' + (action === 'confirm-x' ? 'approve' : action)
          + (query ? '&q=' + encodeURIComponent(query.slice(0, 120)) : ''), 'Cache-Control': 'no-store' }); res.end(); return;
      }
      if (url.pathname === '/configure' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded'));
        const tab = url.searchParams.get('tab');
        const next = new URLSearchParams({ tab: tab === 'papers' || tab === 'model' || tab === 'repositories' || tab === 'setup' ? tab : 'watch', saved: '1' });
        try {
          if (tab === 'awards') {
            next.set('tab', 'awards');
            const action = form.get('action');
            if (action === 'update') {
              try {
                next.set('result', await updateAwards(root));
                refreshInstitutions();
              } catch {
                assert.fail('更新失败，继续使用本地奖项库。请稍后重试。');
              }
            } else {
              assert(action === 'auto', '请选择奖项库操作。');
              setAwardAuto(root, form.get('auto') === 'on');
              next.set('result', 'saved');
            }
          } else if (tab === 'setup') {
            if (form.get('action') === 'analyze') {
              if (setupJob?.status === 'running') {
                res.writeHead(303, { Location: '/configure?tab=setup&job=' + setupJob.id, 'Cache-Control': 'no-store' });
                return res.end();
              }
              const snapshot = setupSnapshot(db);
              assert(form.get('version') === snapshot.version, '采集设置已变化，请刷新后重新确认。');
              const selection = setupSelection(snapshot, form);
              const job: SetupJob = { id: randomUUID(), status: 'running', stage: '核验参考论文', form };
              const model = setupModel(db);
              setupJob = job;
              res.writeHead(303, { Location: '/configure?tab=setup&job=' + job.id, 'Cache-Control': 'no-store' });
              res.end();
              setImmediate(() => {
                void Promise.resolve().then(() => setupAnalysis(snapshot, selection, model, undefined, undefined, {
                  index: setupPaperIndex(db), onProgress: stage => { job.stage = stage; },
                  onlineIndex: process.env.OPENALEX_API_KEY?.trim()
                    ? (terms, context, onFailure) => {
                      const failures = new Set<string>();
                      const read = setupDiscoveryReader(readHtml, undefined, reason => failures.add(reason));
                      return searchSetupOpenAlex(terms, read, context, () =>
                        onFailure?.([...failures].join('、') || '返回的论文数据无法解析'));
                    } : undefined,
                })).then(result => {
                  saveSetupDraft(db, job.id, selection, result);
                  job.status = 'complete';
                }).catch(error => {
                  job.error = (error as Error).message || '分析失败，请重试。';
                  job.status = 'failed';
                });
              });
              return;
            }
            assert(form.get('action') === 'apply', '请选择分析或应用。');
            const { skippedRules, pendingAccounts } = applySetup(db, form);
            if (pendingAccounts) next.set('pendingAccounts', String(pendingAccounts));
            if (skippedRules) next.set('skippedRules', String(skippedRules));
            watchEnrichment?.wake();
            if (setupJob?.status !== 'running') setupJob = undefined;
          } else if (tab === 'model') {
            const { value, env } = prepareModelPreference(db, form);
            const testing = form.get('action') === 'test';
            if (testing) {
              assert(value.provider !== 'codex', '请选择 API 供应商后测试连接。');
              const options = llmSettings(env);
              let result: unknown;
              try {
                result = await requestLlmJson({ ...options, timeout: Math.min(options.timeout, 25) },
                  [{ role: 'user', content: 'Return exactly this JSON object: {"ok":true}' }]);
              } catch (error) {
                throw new assert.AssertionError({ message: (error as Error).message });
              }
              assert((result as { ok?: boolean } | null)?.ok === true, '模型已响应，但没有按要求返回 JSON。');
              if (req.headers.accept === 'application/json') return json(res, 200, { message: '连接成功，模型已返回 JSON。' });
              url.searchParams.set('tested', '1');
              return send(res, 200, settingsPage(db, url.searchParams, form), 'text/html', 'same-origin');
            }
            if (value.provider !== 'codex') llmSettings(env);
            saveModelPreference(db, value);
          } else if (tab === 'papers') {
            const verification = await verifyPaperTopic(db, form, { history: paperKeywordHistory, sample: paperKeywordSample });
            const id = savePaperTopic(db, form, assertPaperKeywordEvidence(verification));
            if (form.get('action') === 'remove') {
              next.delete('saved');
              next.set('removed', '1');
              const owner = db.prepare('SELECT direction_id FROM paper_direction_rule WHERE topic_id = ?').get(id)?.direction_id;
              if (typeof owner === 'string' && paperDirections(db).some(direction => direction.id === owner)) next.set('direction', owner);
            } else {
              next.set('direction', id);
              if (verification.results.length) next.set('verified', '1');
              if (verification.comparison) next.set('replay', keywordReplayStats(verification));
              if (verification.incomplete) next.set('incomplete', '1');
            }
          } else if (tab === 'repositories' && url.searchParams.get('view') === 'candidates') {
            decideRepository(db, form);
            next.delete('saved');
            next.set('view', 'candidates');
            next.set('reviewed', form.get('action')!);
          } else if (form.get('action') === 'remove') {
            if (tab === 'repositories') removeTrackedRepository(db, form);
            else {
              removeWatchTarget(db, form);
              if (url.searchParams.get('view') === 'candidates') next.set('view', 'candidates');
            }
            next.delete('saved');
            next.set('removed', '1');
          } else if (tab === 'repositories') next.set('repository', saveTrackedRepository(db, form));
          else {
            const id = saveWatchTarget(db, form);
            watchEnrichment?.wake();
            next.set('target', id);
            const target = editableWatchTargets(db).find(item => item.id === id);
            if (target && !watchTargetConfigured(target)) next.set('view', 'candidates');
          }
        } catch (error) {
          if (!(error instanceof assert.AssertionError)) throw error;
          if (tab === 'model' && req.headers.accept === 'application/json') return json(res, 400, { error: error.message });
          const draft = tab === 'setup' ? readSetupDraft(db) : undefined;
          return send(res, 400, settingsPage(db, url.searchParams, draft?.form ?? form,
            error.message, draft?.analysis, undefined, draft?.id), 'text/html', 'same-origin');
        }
        const keyword = url.searchParams.get('q');
        if (tab !== 'papers' && keyword) next.set('q', keyword.slice(0, 120));
        const anchor = [['repository', 'repository'], ['direction', 'paper'], ['target', 'watch']]
          .find(([key]) => next.has(key));
        const fragment = anchor ? '#' + anchor[1] + '-' + encodeURIComponent(next.get(anchor[0])!) : '';
        res.writeHead(303, { Location: '/configure?' + next + fragment, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (req.method === 'POST' && ['/api/settings/tracking-tags/add', '/api/settings/tracking-tags/remove'].includes(url.pathname)) {
        const result = changeTrackingTags(db, url.pathname.endsWith('/add') ? 'add' : 'remove', await body(req));
        return json(res, 200, { version: result.version, added: result.added, badges: updatedTrackingBadges(db, result.scope, result.categories) });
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
      const figure = /^\/assets\/figures\/([a-f0-9]{64})\.(jpg|png|webp)$/.exec(url.pathname);
      if (figure) {
        const asset = db.prepare('SELECT bytes FROM entry_figure WHERE digest=? AND format=? LIMIT 1').get(figure[1], figure[2]);
        if (!(asset?.bytes instanceof Uint8Array)) return json(res, 404, { error: 'Image not found' });
        return send(res, 200, Buffer.from(asset.bytes), figure[2] === 'jpg' ? 'image/jpeg' : 'image/' + figure[2]);
      }
      if (url.pathname === '/api/workbench') {
        return json(res, 200, { app: 'ai-infra', sameDatabase: !!databaseId && req.headers['x-workbench-database'] === databaseId });
      }
      if (url.pathname === '/') {
        res.writeHead(302, { Location: '/inbox' }); res.end(); return;
      }
      if (url.pathname === '/app.js') return send(res, 200, `
        let pageLifetime;
        function mountPage() {
          pageLifetime?.abort();
          const signal = (pageLifetime = new AbortController()).signal;
          const onPage = (target, type, handler, options) => target.addEventListener(type, handler, { ...options, signal });`
        + client + workspaceClient + collectionSetupClient + (readOnly ? '' : awardClient) + '\n}\nmountPage();\n'
        + (readOnly ? '' : assistantMarkdownClient + assistantClient + navigationClient), 'text/javascript');
      const katexPrefix = '/assets/katex/';
      if (url.pathname.startsWith(katexPrefix)) return sendKatexAsset(res, url.pathname.slice(katexPrefix.length));
      if (req.method === 'GET' && url.pathname === '/assets/markdown-it.js') {
        return send(res, 200, readFileSync(join(root, 'node_modules/markdown-it/dist/browser/markdown-it.umd.min.js')), 'text/javascript');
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
      if (url.pathname === '/api/settings/setup/status') {
        if (!setupJob || setupJob.id !== url.searchParams.get('job')) return json(res, 404, { error: '分析任务已结束，请返回「' + setupPageTitle + '」。' });
        return json(res, 200, { status: setupJob.status, stage: setupJob.stage });
      }
      if (url.pathname === '/configure') {
        const list = req.headers['x-award-list'];
        if (url.searchParams.get('tab') === 'awards' && (list === 'author' || list === 'source')) {
          return send(res, 200, awardLists(awardInsights(db), url.searchParams, list), 'text/html', 'same-origin');
        }
        if (url.searchParams.get('tab') !== 'setup') return send(res, 200, settingsPage(db, url.searchParams), 'text/html', 'same-origin');
        if (setupJob?.status === 'running') return send(res, 200,
          settingsPage(db, url.searchParams, setupJob.form, undefined, undefined, setupJob), 'text/html', 'same-origin');
        const draft = readSetupDraft(db);
        return send(res, 200, settingsPage(db, url.searchParams, draft?.form ?? setupJob?.form,
          setupJob?.error, draft?.analysis, undefined, draft?.id), 'text/html', 'same-origin');
      }
      const asApi = url.pathname.startsWith('/api/');
      const historyFragment = url.pathname === '/api/history/page';
      const listState = historyFragment ? 'history' : reviewPaths.get(asApi ? url.pathname.slice(4) : url.pathname);
      if (listState) {
        const query = url.searchParams;
        const months = listState === 'history' ? historyPreference(req, query) : undefined;
        const requested = filters(query);
        if (readOnly) {
          requested.includeLabels = showLabels;
          requested.publicEditions = listState !== 'archived';
        }
        const cutoff = readOnly ? latestEdition(db) : null;
        // A local restore link must survive pagination and a shorter saved history window.
        if (!readOnly && listState === 'history' && query.get('entry')) requested.itemId = query.get('entry')!;
        const filter = listState === 'history' && !requested.itemId
          ? historyFilters(requested, months, cutoff ? beijingDate(cutoff) : undefined) : requested;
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
        const entry = eventPage(db, decodeURIComponent(url.pathname.slice(8)), sharedListQuery(url.searchParams), readOnly, showLabels);
        if ('redirect' in entry) {
          if (!readOnly && req.headers['x-workspace-navigation'] === '1') {
            res.writeHead(204, { 'X-Workspace-Redirect': entry.redirect, 'Cache-Control': 'no-store' }); res.end(); return;
          }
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
  server.on('error', () => { if (!server.listening) assistant?.close(); });
  server.on('listening', () => {
    verifier.wake();
    watchEnrichment?.wake();
    timer = setInterval(verifier.wake, 5000).unref();
  });
  server.on('close', () => {
    assistantClosed = true;
    activeAssistant?.controller.abort();
    pendingAssistantActions.clear();
    clearInterval(timer);
    verifier.stop();
    watchEnrichment?.close();
    assistant?.close();
  });
  return server;
}
