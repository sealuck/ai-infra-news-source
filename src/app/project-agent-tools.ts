import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { searchAssistantWeb } from './assistant-web-search.js';
import { commitManualArchive, manualArchiveMode, paperArchiveHasGaps, prepareManualArchive, type ManualKind,
  type ManualPreview } from './manual-archive.js';
import { prepareProjectAction } from './project-actions.js';
import { assistantKeywords } from './assistant-keywords.js';
import { createKeywordReviewer } from './assistant-keyword-review.js';
import { setupModel } from './collection-setup.js';
import type { openProjectSandbox } from './project-sandbox.js';
import { assistantEdition, assistantEntry, getEvents, getReport, listTopics, readAssistantEntry, searchCandidates } from './queries.js';
import { bylineIndex, organizationFilterName } from './byline-index.js';
import { hash } from '../core/json.js';
import { arxivEntryId, folded } from '../core/search.js';
import { dateOnly, issueWindow } from '../core/time.js';

const string = { type: 'string' };
const toolOutputLimit = 18_000;
const searchPageSize = 12;
const views = ['current', 'history', 'archived'] as const;
const searchViews = ['all', 'today', 'inbox', 'unarchived', ...views];

type SearchPosition = { filters: Record<string, unknown>; fingerprint: string; read: number; total: number };
export type AssistantReference = { ref: string; title: string; url: string; excerpt: string; id?: string; revisionId?: string };
export type AssistantEvidence = { local: Map<string, AssistantReference>; web: Map<string, AssistantReference>; search?: SearchPosition };
export type AssistantProposal = {
  id: string;
  kind: 'archive' | 'project-action';
  title: string;
  details: { text: string; href?: string }[];
};
export type PendingAssistantProposal = AssistantProposal & { confirm: () => string };
export type ProjectAssistantResult = { answer: string; local?: AssistantReference[]; web?: AssistantReference[]; archivedUrl?: string; search?: SearchPosition };
export type PreviousAssistantResult = Pick<ProjectAssistantResult, 'local' | 'search'>;

const archiveFieldLabels = {
  digest: '简评', reasonToRead: '阅读理由', authors: '作者', affiliations: '机构', authorBackground: '作者背景',
  problem: '研究问题', contributions: '贡献', approach: '方法', results: '结果', abstractTranslation: '摘要译文',
} satisfies Partial<Record<keyof ManualPreview['draft'], string>>;
const archiveKinds = { paper: '论文', release: '发布', technical_update: '技术进展' } satisfies Record<ManualKind, string>;

export function prepareAssistantArchiveProposal(db: DatabaseSync, preview: ManualPreview, overrides?: unknown, omitBackground = false) {
  if (omitBackground) {
    preview = { ...preview, draft: { ...preview.draft, authorBackground: '' },
      research: preview.research.filter(link => /^(论文原文署名|配套代码仓库)$/.test(link.label)),
      warnings: [...preview.warnings, '作者背景存疑，已移除相关说明及引用。'] };
  }
  const form = new URLSearchParams(preview.draft);
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!(omitBackground && key === 'authorBackground') && Object.hasOwn(preview.draft, key) && typeof value === 'string') form.set(key, value);
  }
  const mode = manualArchiveMode(preview);
  const match = preview.matches[0];
  assert(mode !== 'ambiguous', '链接匹配到多个已有条目，请分开添加。');
  assert(match?.state !== 'deleted', '这条资讯曾被删除，请选择其他来源。');
  const entryTitle = mode === 'existing' ? match!.title : form.get('title')?.trim();
  assert(entryTitle, '请填写归档标题。');
  const title = mode === 'revision' ? '归档论文新版本'
    : mode === 'existing' && match?.state === 'archived' ? '为已归档资讯补充来源' : '归档资讯';
  const topic = listTopics(db).find(item => item.id === form.get('topicId'))?.label;
  const kind = form.get('kind');
  const withGaps = mode !== 'existing' && kind === 'paper' && paperArchiveHasGaps(preview, form);
  if (mode !== 'existing') {
    assert(topic, '请选择主题。');
    assert(kind && Object.hasOwn(archiveKinds, kind), '请选择有效的资讯类型。');
    assert(form.get('digest')?.trim(), '请填写归档简评。');
  }
  const details: AssistantProposal['details'] = [
    { text: entryTitle },
    ...preview.sources.map(({ url }) => ({ text: url, href: url })),
    ...preview.research.filter(({ url }) => !preview.sources.some(source => source.url === url))
      .map(({ url, label }) => ({ text: label, href: url })),
    ...(mode !== 'existing' ? [{ text: '类型 · ' + archiveKinds[kind as ManualKind] + ' · 主题 · ' + topic }] : []),
    ...(mode !== 'existing' ? Object.entries(archiveFieldLabels).flatMap(([key, label]) => {
      const value = form.get(key)?.trim();
      return value ? [{ text: label + ' · ' + value }] : [];
    }) : []),
    ...preview.warnings.map(warning => ({ text: warning })),
    ...(withGaps ? [{ text: '仍有论文信息待核实，确认后按草稿现有内容归档。' }] : []),
  ];
  return {
    kind: 'archive' as const, title: withGaps ? title + '（含待核实信息）' : title, details,
    confirm: () => {
      if (withGaps) form.set('allowGaps', '1');
      const target = encodeURIComponent(commitManualArchive(db, preview, form));
      return '/archive?entry=' + target + '#review-' + target;
    },
  };
}

function remember(references: Map<string, AssistantReference>, prefix: string, item: Omit<AssistantReference, 'ref'>) {
  const existing = references.get(item.url);
  if (existing) return existing;
  const value = { ...item, ref: prefix + (references.size + 1) };
  references.set(item.url, value);
  return value;
}

type LocalEntry = NonNullable<ReturnType<typeof assistantEntry>>;

function localReference(entry: LocalEntry, multipleVersions: boolean) {
  // A single event can have a different title, summary and source in each
  // edition. Its detail page has a separate source section per paper version.
  const anchor = multipleVersions && entry.kind === 'paper' ? '#section-' + encodeURIComponent(entry.revisionId) + '-sources' : '';
  return { id: entry.id, revisionId: entry.revisionId, title: entry.title.slice(0, 1200), excerpt: entry.digest.slice(0, 360),
    url: '/events/' + encodeURIComponent(entry.id) + anchor };
}

function detailResult(db: DatabaseSync, entry: LocalEntry, citation: AssistantReference, offset: unknown) {
  const signed = entry.kind === 'paper' ? bylineIndex(db).credits.get(entry.revisionId) : undefined;
  const authors = signed?.authors ?? entry.authors;
  const affiliations = signed?.affiliations ?? entry.affiliations;
  const count = Math.max(authors.length, affiliations.length);
  assert(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && (!offset || offset < count),
    '署名位置无效，请从第一位作者重新读取。');
  const end = offset + 24;
  const page = (values: string[]) => values.slice(offset, end).map(value => value.slice(0, 120));
  const byline = { authors: page(authors), affiliations: page(affiliations), authorCount: authors.length,
    affiliationCount: affiliations.length, bylineOffset: offset, nextBylineOffset: count > end ? end : null };
  const identity = { id: entry.id, revisionId: entry.revisionId, version: entry.version, title: citation.title,
    ref: citation.ref, url: citation.url, ...byline };
  if (offset) return { status: 'ok', entry: identity };
  const full = { status: 'ok', entry: { ...entry, ...identity } };
  if (JSON.stringify(full).length <= toolOutputLimit) return full;
  // Preserve the evidence and valid JSON even for very long notes and bylines.
  return { status: 'ok', truncated: true, entry: { ...identity, digest: citation.excerpt, sources: entry.sources } };
}

function matchingCredits(db: DatabaseSync, role: 'author' | 'organization', value?: string) {
  if (!value) return;
  const index = bylineIndex(db);
  const key = folded(role === 'author' ? value : organizationFilterName(value));
  const options = index[role].filter(option => option.ids.includes(value) || folded(option.name) === key
    || role === 'author' && folded(option.name.split(' · ')[0]) === key);
  const revisions = new Set(options.flatMap(option => [...option.revisions]));
  // Some company filters group several specific labs under the parent name.
  if (role === 'organization') for (const [revision, credits] of index.credits) {
    if (credits.affiliations.some(name => folded(name) === folded(value))) revisions.add(revision);
  }
  return { revisions, ambiguous: role === 'author' && options.filter(option => option.revisions.size).length > 1 };
}

function text(fields: Record<string, unknown>, key: string) {
  const value = fields[key];
  assert(typeof value === 'string' && value.trim(), '缺少字段 ' + key);
  return value.trim();
}

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[],
  run: (args: Record<string, unknown>, signal?: AbortSignal) => unknown): AgentTool {
  return {
    name, label: name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      assert(args && typeof args === 'object' && !Array.isArray(args), '需要结构化操作参数。');
      const result = await run(args as Record<string, unknown>, signal);
      const output = JSON.stringify(result);
      const content = output.length <= toolOutputLimit ? output : output.slice(0, toolOutputLimit - 400) + '\n[工具输出已截断]';
      const search = name === 'search_entries' || name === 'search_web';
      const outcome = result as { items?: unknown[]; total?: number; read?: number; error?: unknown; code?: number | null };
      const details = search ? { matchCount: outcome.total ?? outcome.items?.length, read: outcome.read, failed: Boolean(outcome.error) }
        : name === 'run_command' ? { failed: outcome.code !== 0 } : {};
      return { details, content: [{ type: 'text', text: content }] };
    },
  };
}

export function projectTools(db: DatabaseSync, sandbox?: ReturnType<typeof openProjectSandbox>,
  evidence: AssistantEvidence = { local: new Map(), web: new Map() },
  onProposal?: (proposal: PendingAssistantProposal) => void, previous?: PreviousAssistantResult): AgentTool[] {
  const drafts = new Map<number, ManualPreview>();
  const keywordReviewer = createKeywordReviewer((instructions, evidence, signal) => setupModel(db, signal)(instructions, evidence));
  const pages = new Map<string, SearchPosition>();
  let nextDraft = 0;
  function stage(proposal: Omit<PendingAssistantProposal, 'id'>) {
    if (!onProposal) return false;
    onProposal({ id: randomUUID(), ...proposal });
    return true;
  }
  const tools = [
    tool('search_entries', 'Search local news. edition=YYYY-MM-DD selects the original Beijing daily issue, including archived items and earlier publications. view=today/current selects today/latest stored full issue. view=inbox is the personal current list, view=unarchived is all unarchived, view=history is local history, view=archived is the archive. Default all. from/through filter publication dates only. author and organization match the saved byline, not mentions. Use short keywords or arXiv ID/URL. Coverage counts source scopes. For unpublished dates, collected has no review yet, unselected has zero selections. Continue this search with cursor=nextCursor alone while remaining>0. To continue the previous answer use resume=true alone. Cite [L1] etc.',
      { view: { enum: searchViews }, edition: string, keyword: string, author: string, organization: string,
        kind: { enum: ['paper', 'other'] }, from: string, through: string, cursor: string, resume: { type: 'boolean' } }, [], input => {
        const resume = input.resume === true;
        assert(!resume || Object.keys(input).length === 1, '接着上轮检索时只传 resume=true。');
        const page = resume ? previous?.search : input.cursor === undefined ? undefined : pages.get(text(input, 'cursor'));
        if (resume) assert(page && page.read < page.total, '上一轮没有可继续的检索，请重新指定范围。');
        assert(input.cursor === undefined || page, '翻页位置无效，请在本轮重新检索。');
        const args = { ...page?.filters, ...input };
        const view = args.view ?? 'all';
        assert(typeof view === 'string' && searchViews.includes(view), '请选择有效的资讯范围。');
        assert(args.kind === undefined || args.kind === 'paper' || args.kind === 'other', '请选择有效的资讯类型。');
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim().slice(0, 200) : '';
        const author = args.author === undefined ? undefined : text(args, 'author');
        const organization = args.organization === undefined ? undefined : text(args, 'organization');
        const edition = args.edition === undefined ? undefined : dateOnly(text(args, 'edition'));
        const from = args.from === undefined ? undefined : dateOnly(text(args, 'from'));
        const through = args.through === undefined ? undefined : dateOnly(text(args, 'through'));
        assert(!edition || ['all', 'archived', 'unarchived'].includes(view), '指定日报日期请单独使用 edition，可另按归档状态筛选。');
        assert(!from || !through || from <= through, '发布日期范围无效。');
        const filters = { view, keyword, kind: args.kind, edition, author, organization, from, through };
        if (page) assert.equal(hash(filters), hash(page.filters), '翻页时检索条件必须保持一致。');
        const { today, timeZone, latestEdition, todayEdition, latestCollection, todayCollection } = assistantEdition(db);
        const requested = edition && assistantEdition(db, issueWindow(edition).until);
        const editionOnly = Boolean(edition) || view === 'today' || view === 'current';
        const selectedEdition = requested ? requested.todayEdition : view === 'today' ? todayEdition : view === 'current' ? latestEdition : null;
        const scope = { view, today, timeZone, latestEdition, ...(editionOnly ? { selectedEdition } : {}),
          ...(requested ? { edition, ...(requested.todayCollection ? { selectedCollection: requested.todayCollection } : {}) }
            : view === 'today' ? (todayCollection ? { todayCollection } : {}) : (latestCollection ? { latestCollection } : {})),
          ...(author || organization ? { byline: { author, organization } } : {}),
          ...(from || through ? { publicationDates: { from, through } } : {}) };
        const empty = (status: string) => {
          delete evidence.search;
          return { scope, status, items: [], total: 0, read: 0, remaining: 0, nextCursor: null };
        };
        if (!page && editionOnly && !selectedEdition) return empty(view === 'today' ? 'no_today_edition' : 'no_edition');
        if (!page && selectedEdition?.entries === 0) return empty('empty_edition');
        assert(keyword || author || organization || args.kind || editionOnly || from || through || view !== 'all', '请输入关键词或指定检索范围。');
        const arxiv = arxivEntryId.exec(keyword);
        const requestedVersion = arxiv?.[2]?.toLowerCase();
        const eventId = arxiv ? 'arxiv:' + arxiv[1] : undefined;
        const byAuthor = matchingCredits(db, 'author', author);
        const byOrganization = matchingCredits(db, 'organization', organization);
        const members = selectedEdition ? new Map(getReport(db, selectedEdition.date).items.map(item => [item.revision_id, item])) : undefined;
        const unavailable = members ? [...members.values()].filter(row => row.state === 'deleted').length : 0;
        const search = (revisionKey?: string) => {
          const query = (candidate: typeof views[number] | 'pending', publicEditions = false) => searchCandidates(db, candidate, {
            keyword: arxiv ? undefined : keyword, onlyPapers: args.kind === 'paper', onlyOther: args.kind === 'other',
            publicEditions, includeLabels: true,
          }, { eventId, revisionKey, editionCutoff: selectedEdition?.cutoff, from, through });
          const rows = members ? query('current', true) : view === 'inbox' ? query('current')
            : view === 'all' || view === 'unarchived' ? [...query('pending'), ...query('history'), ...(view === 'all' ? query('archived') : [])]
            : view === 'archived' ? query('archived') : query('history');
          // Legacy skipped rows are still part of the original issue.
          if (members && [...members.values()].some(row => row.state === 'skipped')) {
            rows.push(...query('history').filter(row => members.get(row.revisionId)?.state === 'skipped'));
          }
          return rows.filter(({ revisionId }) => (!byAuthor || byAuthor.revisions.has(revisionId))
            && (!byOrganization || byOrganization.revisions.has(revisionId))
            && (!members || view === 'all' || view === 'today' || view === 'current'
              || (view === 'archived') === (members.get(revisionId)?.state === 'archived')))
            .sort((a, b) => b.score - a.score || (members ? members.get(a.revisionId)!.rank - members.get(b.revisionId)!.rank : 0));
        };
        const matches = search(requestedVersion);
        const rows = requestedVersion && !matches.length ? search() : matches;
        const seen = new Set<string>();
        const unique = rows.filter(row => !seen.has(row.id) && seen.add(row.id));
        const fingerprint = hash([selectedEdition?.cutoff, unique]);
        if (page) assert(page.fingerprint === fingerprint && page.total === unique.length && Number.isSafeInteger(page.read)
          && page.read > 0 && page.read < page.total, '检索结果已变化，上次还有 ' + (page.total - page.read) + ' 条未读，请从第一页重新检索。');
        const offset = page?.read ?? 0;
        const rowsOnPage = unique.slice(offset, offset + searchPageSize);
        const events = getEvents(db, rowsOnPage.map(row => row.id));
        const nextCursor = randomUUID();
        const result = { scope, status: unique.length ? 'ok' : 'no_match', total: unique.length, offset,
          ...(unavailable ? { unavailable } : {}), ...(byAuthor?.ambiguous ? { ambiguousAuthor: true } : {}),
          ...(requestedVersion ? { requestedVersion, requestedVersionAvailable: matches.length > 0 } : {}) };
        const items = [];
        const citations = new Map(evidence.local);
        // Keep JSON intact even when long titles make a full page exceed the tool limit.
        let size = JSON.stringify({ ...result, items: [], read: unique.length, remaining: unique.length, nextCursor }).length;
        for (const row of rowsOnPage) {
          const event = events.get(row.id)!;
          const entry = assistantEntry(db, event, row.revisionId)!;
          const citation = remember(citations, 'L', localReference(entry, event.revisions.length > 1));
          const member = members?.get(row.revisionId);
          // assistantEntry normally returns only the five most recent occurrences.
          const editions = member && selectedEdition && !entry.editions.some(row => row.issue === selectedEdition.date)
            ? [{ issue: selectedEdition.date, section: member.section }, ...entry.editions] : entry.editions;
          const signed = entry.kind === 'paper' ? bylineIndex(db).credits.get(row.revisionId) : undefined;
          const item = { ...citation, version: entry.version, kind: entry.kind, topicId: entry.topicId,
            state: entry.state, publicationDate: entry.publicationDate, editions,
            ...(member ? { rank: member.rank, section: member.section } : {}),
            ...(signed ? { authors: entry.authors, affiliations: entry.affiliations,
              authorCount: signed.authors.length, affiliationCount: signed.affiliations.length } : {}) };
          size += JSON.stringify(item).length + (items.length ? 1 : 0);
          if (size > toolOutputLimit) {
            assert(items.length, '检索条目过长，尚有 ' + (unique.length - offset) + ' 条未读。');
            break;
          }
          evidence.local.set(citation.url, citation);
          items.push(item);
        }
        const read = offset + items.length;
        const remaining = unique.length - read;
        if (remaining) {
          evidence.search = { filters, fingerprint, read, total: unique.length };
          pages.set(nextCursor, evidence.search);
        } else delete evidence.search;
        return { ...result, items, read, remaining, nextCursor: remaining ? nextCursor : null };
      }),
    tool('read_entry', 'Read a saved entry with id and revisionId from search_entries. For a reference from the immediately previous answer, use id=previous:L3, then cite the new ref. Returns authors, publication dates, recent editions, digest, abstract, analysis and source links. Set includeReading for longer reading notes. For longer bylines pass nextBylineOffset as bylineOffset with the same id and revisionId.',
      { id: string, revisionId: string, includeReading: { type: 'boolean' }, bylineOffset: { type: 'integer', minimum: 0 } }, ['id'], args => {
        const key = text(args, 'id');
        const prior = key.startsWith('previous:') ? previous?.local?.find(row => row.ref === key.slice(9)) : undefined;
        if (key.startsWith('previous:')) assert(prior?.id && prior.revisionId && args.revisionId === undefined,
          '无法定位上轮引用的版本，请按论文名称或编号重新检索。');
        const id = prior?.id ?? key;
        const arxiv = arxivEntryId.exec(id);
        const version = arxiv?.[2]?.toLowerCase();
        const revisionId = prior?.revisionId ?? (args.revisionId === undefined ? version : text(args, 'revisionId'));
        const entry = readAssistantEntry(db, arxiv ? 'arxiv:' + arxiv[1] : id, revisionId, args.includeReading === true);
        if (!entry) return { status: 'not_found', entry: null };
        assert(!version || entry.version === version, '链接与指定的论文版本不一致。');
        const multiple = entry.kind === 'paper' && Boolean(db.prepare('SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id '
          + "WHERE r.event_id = ? AND r.id <> ? AND i.state <> 'deleted' LIMIT 1").get(entry.id, entry.revisionId));
        const citation = remember(evidence.local, 'L', localReference(entry, multiple));
        return detailResult(db, entry, citation, args.bylineOffset ?? 0);
      }),
    tool('search_web', 'Find public web sources for explicit web searches, current facts, or gaps in local results. Send only short public keywords, never private data, local text or credentials. Cite [W1] etc. Search snippets are evidence.',
      { query: string }, ['query'], async (args, signal) => {
        try {
          const { items, scope } = await searchAssistantWeb(text(args, 'query'), fetch, signal);
          return { scope, items: items.map(item => remember(evidence.web, 'W', item)) };
        } catch (error) {
          signal?.throwIfAborted();
          return { items: [], error: (error as Error).message };
        }
      }),
    tool('compare_paper_keywords', 'Compare independent keyword/context pairs with existing rules on local papers. Without groups, list directions and load local reference titles and abstracts. Supply arXiv IDs or URLs in references to test recall and exclude them from independent support. Set apply=true only on explicit save requests, with an exact existing topic and just the requested groups. This prepares one confirmation card for all groups.',
      { topic: string, references: { type: 'array', items: string, maxItems: 5 }, apply: { type: 'boolean' },
        review: { type: 'boolean', description: 'For recommendations use true to verify actual contributions on a sample. Omit for simple recall checks. Saving always verifies.' },
        groups: { type: 'array', maxItems: 8, items: { type: 'object', required: ['keyword'], additionalProperties: false,
          properties: { keyword: string, context: string, acceleratorKernel: { type: 'boolean' } } } } }, [], async (args, signal) => {
        const { report, proposal } = await assistantKeywords(db, args, signal, undefined, keywordReviewer);
        signal?.throwIfAborted();
        const proposed = !!proposal && stage({ kind: 'project-action', ...proposal });
        const examples = 'results' in report ? report.results.flatMap(row =>
          row.counterexample ? [...row.examples, row.counterexample] : row.examples) : [];
        for (const sample of [...report.coverage, ...examples]) {
          const excerpt = 'excerpt' in sample && typeof sample.excerpt === 'string' ? sample.excerpt : '';
          Object.assign(sample, { ref: remember(evidence.web, 'W', { url: sample.url, title: sample.title, excerpt }).ref });
        }
        const response = { ...report, proposed, confirmationRequired: proposed };
        // Keep multi-paper responses valid JSON. Preserve counts, the reference
        // links and at least one example per combination before trimming prose.
        const tooLong = () => JSON.stringify(response).length > toolOutputLimit - 100;
        if (tooLong()) {
          Object.assign(response, { partial: true });
          for (const row of response.coverage) row.more += row.matchedGroups.splice(2).length;
          if ('results' in response) {
            for (const row of response.results) row.examples.splice(2);
            if (tooLong()) for (const row of response.results) row.examples.splice(1);
            if (tooLong()) for (const row of response.results) for (const paper of row.examples) paper.excerpt = undefined;
          } else {
            while (tooLong() && response.rules && response.rules.length > 1) response.rules.pop();
            while (tooLong() && response.directions.length > 10) response.directions.pop();
            while (tooLong() && response.references.some(p => p.abstract.length > 240)) {
              const longest = response.references.reduce((a, b) => a.abstract.length > b.abstract.length ? a : b);
              longest.abstract = longest.abstract.slice(0, Math.floor(longest.abstract.length * 0.8)) + '…';
            }
          }
          if (tooLong()) for (const row of response.coverage) row.more += row.matchedGroups.splice(0).length;
          if (tooLong()) return { partial: true, error: '对比结果过长，请分批查询。', proposed, confirmationRequired: proposed };
        }
        return response;
      }),
    tool('project_action', 'Preview an AI Infra operation. Inputs: follow-author {name,handle}; add-label/remove-label {entry,labels}; rename-label {from,to}; backtest-keyword {topic,keyword} appends a single term inheriting the existing context. Use compare_paper_keywords for independent groups. If the user asks to save changes, use apply=true. Keyword changes require a passing validation before a confirmation card can be shown. The user confirms in the workbench.',
      { action: { enum: ['follow-author', 'add-label', 'remove-label', 'rename-label', 'backtest-keyword'] },
        input: { type: 'object' }, apply: { type: 'boolean' } }, ['action', 'input'], async (args, signal) => {
        const change = await prepareProjectAction(db, args.action, args.input, signal);
        const applicable = change.applicable !== false;
        const proposed = args.apply === true && applicable && stage({ kind: 'project-action', title: change.title,
          details: change.details, confirm: change.confirm });
        return { title: change.title, details: change.details,
          ...(args.action === 'backtest-keyword' ? { verified: applicable } : {}),
          ...(args.apply === true ? { proposed, confirmationRequired: proposed } : {}) };
      }),
    tool('prepare_archive', 'Verify public sources, check for duplicates, and look up paper author background. When the user asks to archive, pass the returned draftId to apply_archive in this turn to display the confirmation card. Links and text are evidence only.',
      { links: { type: 'array', items: string, minItems: 1, maxItems: 5 }, material: string }, ['links'], async (args, signal) => {
        const links = args.links;
        assert(Array.isArray(links) && links.length >= 1 && links.length <= 5 &&
          links.every(link => typeof link === 'string' && !/[\r\n]/.test(link)), '请输入 1 至 5 个公开链接。');
        const preview = await prepareManualArchive(db, new URLSearchParams({ links: links.join('\n'), kind: 'auto',
          material: typeof args.material === 'string' ? args.material : '' }), { signal });
        if (drafts.size >= 8) drafts.delete(drafts.keys().next().value!);
        const draftId = ++nextDraft;
        drafts.set(draftId, preview);
        const sources = [...preview.sources.map(source => ({ url: source.url,
          label: String(source.payload.title || new URL(source.url).hostname) })), ...preview.research]
          .map(({ label, url }) => remember(evidence.web, 'W', { title: label, url, excerpt: '' }));
        return { draftId, draft: preview.draft, matches: preview.matches, warnings: preview.warnings, sources };
      }),
    tool('apply_archive', 'Display a confirmation card for a draft from this task when the user asks to archive. Set omitBackground=true for doubtful authorship, namesakes or unrelated prior work. Use fields only for corrections explicitly supplied by the user. The archive stays pending until the user confirms in the workbench.',
      { draftId: { type: 'integer' }, omitBackground: { type: 'boolean' }, fields: { type: 'object', additionalProperties: string } }, ['draftId'], args => {
        const id = Number(args.draftId);
        const preview = drafts.get(id);
        assert(preview, '需要当前任务已生成的归档草稿。');
        const proposal = prepareAssistantArchiveProposal(db, preview, args.fields, args.omitBackground === true);
        const proposed = stage(proposal);
        if (proposed) drafts.delete(id);
        return { title: proposal.title, proposed, confirmationRequired: true };
      }),
  ];
  if (sandbox) tools.push(tool('run_command',
    sandbox.description,
    { command: string, seconds: { type: 'integer', minimum: 1, maximum: 90 } }, ['command'], (args, signal) => {
      const duration = args.seconds ?? 45;
      assert(typeof duration === 'number' && Number.isInteger(duration) && duration >= 1 && duration <= 90, 'seconds 必须在 1 至 90 之间。');
      return sandbox.run(text(args, 'command'), duration, signal);
    }));
  return tools;
}
