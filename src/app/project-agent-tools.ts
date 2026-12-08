import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { searchAssistantWeb } from './assistant-web-search.js';
import { commitManualArchive, manualArchiveMode, paperArchiveHasGaps, prepareManualArchive, type ManualKind,
  type ManualPreview } from './manual-archive.js';
import { prepareProjectAction } from './project-actions.js';
import type { openProjectSandbox } from './project-sandbox.js';
import { assistantEdition, assistantEntry, getEvents, listTopics, readAssistantEntry, searchCandidates } from './queries.js';
import { dateOnly } from '../core/time.js';

const string = { type: 'string' };
const views = ['current', 'history', 'archived'] as const;
const arxivEntryId = /^(?:arxiv:|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)?(\d{4}\.\d{4,5})(v[1-9]\d*)?(?:\.pdf)?$/i;

export type AssistantReference = { ref: string; title: string; url: string; excerpt: string };
export type AssistantEvidence = { local: Map<string, AssistantReference>; web: Map<string, AssistantReference> };
export type AssistantProposal = {
  id: string;
  kind: 'archive' | 'project-action';
  title: string;
  details: { text: string; href?: string }[];
};
export type PendingAssistantProposal = AssistantProposal & { confirm: () => string };
export type ProjectAssistantResult = { answer: string; local?: AssistantReference[]; web?: AssistantReference[]; archivedUrl?: string };

const archiveFieldLabels = {
  digest: '简评', reasonToRead: '阅读理由', authors: '作者', affiliations: '机构', authorBackground: '作者背景',
  problem: '研究问题', contributions: '贡献', approach: '方法', results: '结果', abstractTranslation: '摘要译文',
} satisfies Partial<Record<keyof ManualPreview['draft'], string>>;
const archiveKinds = { paper: '论文', release: '发布', technical_update: '技术进展' } satisfies Record<ManualKind, string>;

export function prepareAssistantArchiveProposal(db: DatabaseSync, preview: ManualPreview, overrides?: unknown) {
  const form = new URLSearchParams(preview.draft);
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (Object.hasOwn(preview.draft, key) && typeof value === 'string') form.set(key, value);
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
      const content = output.length <= 18000 ? output : output.slice(0, 17600) + '\n[工具输出已截断]';
      const search = name === 'search_entries' || name === 'search_web';
      const outcome = result as { items?: unknown[]; total?: number; error?: unknown; code?: number | null };
      const details = search ? { matchCount: outcome.total ?? outcome.items?.length, failed: Boolean(outcome.error) }
        : name === 'run_command' ? { failed: outcome.code !== 0 } : {};
      return { details, content: [{ type: 'text', text: content }] };
    },
  };
}

export function projectTools(db: DatabaseSync, sandbox?: ReturnType<typeof openProjectSandbox>,
  evidence: AssistantEvidence = { local: new Map(), web: new Map() },
  onProposal?: (proposal: PendingAssistantProposal) => void): AgentTool[] {
  const drafts = new Map<number, ManualPreview>();
  let nextDraft = 0;
  function stage(proposal: Omit<PendingAssistantProposal, 'id'>) {
    if (!onProposal) return false;
    onProposal({ id: randomUUID(), ...proposal });
    return true;
  }
  const tools = [
    tool('search_entries', 'Search the local news library. view=today means the edition dated today in China; view=current means the latest stored edition. Default all. An edition can be missing or have incomplete source coverage. Use a short keyword or arXiv ID/URL; omit keyword for edition overviews. from/through are publication dates (YYYY-MM-DD). Cite [L1] etc. Follow up with read_entry for authors, evidence or analysis.',
      { view: { enum: ['all', 'today', ...views] }, keyword: string, kind: { enum: ['paper', 'other'] }, from: string, through: string }, [], args => {
        const view = args.view ?? 'all';
        assert(view === 'all' || view === 'today' || views.some(candidate => candidate === view), '请选择有效的资讯范围。');
        assert(args.kind === undefined || args.kind === 'paper' || args.kind === 'other', '请选择有效的资讯类型。');
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim().slice(0, 200) : '';
        const from = args.from === undefined ? undefined : dateOnly(text(args, 'from'));
        const through = args.through === undefined ? undefined : dateOnly(text(args, 'through'));
        assert(!from || !through || from <= through, '发布日期范围无效。');
        const { today, timeZone, latestEdition, todayEdition } = assistantEdition(db);
        const editionOnly = view === 'today' || view === 'current';
        const selectedEdition = view === 'today' ? todayEdition : view === 'current' ? latestEdition : null;
        const scope = { view, today, timeZone, latestEdition, ...(editionOnly ? { selectedEdition } : {}),
          ...(from || through ? { publicationDates: { from, through } } : {}) };
        if (view === 'today' && !selectedEdition) return { scope, status: 'no_today_edition', items: [], total: 0 };
        if (editionOnly && !selectedEdition) return { scope, status: 'no_edition', items: [], total: 0 };
        if (selectedEdition?.entries === 0) return { scope, status: 'empty_edition', items: [], total: 0 };
        assert(keyword || editionOnly || from || through || view !== 'all', '请输入关键词或指定检索范围。');
        const arxiv = arxivEntryId.exec(keyword);
        const requestedVersion = arxiv?.[2]?.toLowerCase();
        const eventId = arxiv ? 'arxiv:' + arxiv[1] : undefined;
        const search = (revisionKey?: string) => views.filter(candidate => editionOnly ? candidate === 'current' : view === 'all' || candidate === view)
          .flatMap(candidate => searchCandidates(db, candidate, {
            keyword: arxiv ? undefined : keyword, onlyPapers: args.kind === 'paper', onlyOther: args.kind === 'other',
            publicEditions: editionOnly, includeLabels: true,
          }, { eventId, revisionKey, editionCutoff: selectedEdition?.cutoff, from, through })).sort((a, b) => b.score - a.score);
        const matches = search(requestedVersion);
        const rows = requestedVersion && !matches.length ? search() : matches;
        const seen = new Set<string>();
        const unique = rows.filter(row => !seen.has(row.id) && seen.add(row.id));
        const page = unique.slice(0, 12);
        const events = getEvents(db, page.map(row => row.id));
        const items = page.map(row => {
          const entry = assistantEntry(db, events.get(row.id)!, row.revisionId)!;
          const citation = remember(evidence.local, 'L', { title: entry.title, url: '/events/' + encodeURIComponent(entry.id), excerpt: entry.digest.slice(0, 360) });
          return { ...citation, title: entry.title, excerpt: entry.digest.slice(0, 360), id: entry.id, revisionId: entry.revisionId, version: entry.version,
            kind: entry.kind, topicId: entry.topicId, state: entry.state, publicationDate: entry.publicationDate, editions: entry.editions };
        });
        return { scope, status: items.length ? 'ok' : 'no_match', items, total: unique.length,
          ...(requestedVersion ? { requestedVersion, requestedVersionAvailable: matches.length > 0 } : {}) };
      }),
    tool('read_entry', 'Read one saved entry and its version. Use id and revisionId from search_entries. Returns authors, publication dates, saved edition, digest, abstract and analysis; includeReading also returns the saved longer reading notes when available. Read only.',
      { id: string, revisionId: string, includeReading: { type: 'boolean' } }, ['id'], args => {
        const id = text(args, 'id');
        const arxiv = arxivEntryId.exec(id);
        const revisionId = args.revisionId === undefined ? arxiv?.[2]?.toLowerCase() : text(args, 'revisionId');
        const entry = readAssistantEntry(db, arxiv ? 'arxiv:' + arxiv[1] : id, revisionId, args.includeReading === true);
        if (!entry) return { status: 'not_found', entry: null };
        const citation = remember(evidence.local, 'L', { title: entry.title, url: '/events/' + encodeURIComponent(entry.id), excerpt: entry.digest.slice(0, 360) });
        return { status: 'ok', entry: { ...entry, ref: citation.ref, url: citation.url } };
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
    tool('project_action', 'Preview an AI Infra operation. Inputs: follow-author {name,handle}; add-label/remove-label {entry,labels}; rename-label {from,to}; backtest-keyword {topic,keyword}. If the user asks to save changes, use apply=true. Keyword changes require a passing validation before a confirmation card can be shown. The user confirms in the workbench.',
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
    tool('apply_archive', 'Display a confirmation card for a draft from this task when the user asks to archive. Use fields only for corrections explicitly supplied by the user. The archive stays pending until the user confirms in the workbench.',
      { draftId: { type: 'integer' }, fields: { type: 'object', additionalProperties: string } }, ['draftId'], args => {
        const id = Number(args.draftId);
        const preview = drafts.get(id);
        assert(preview, '需要当前任务已生成的归档草稿。');
        const proposal = prepareAssistantArchiveProposal(db, preview, args.fields);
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
