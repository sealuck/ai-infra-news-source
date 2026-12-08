import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { setupPaperUrl } from '../collectors/arxiv-setup.js';
import { folded } from '../core/search.js';
import { hash } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { changeLabel, labelEventIds, listLabels, renameEntryLabel } from './entries.js';
import { eventLink } from './news-policy.js';
import { assertPaperKeywordEvidence, comparePaperKeyword, verifyPaperTopic } from './paper-backtest.js';
import { loadPaperInterests, paperTopicRules, savePaperTopic } from './paper-interests.js';
import { listTopics } from './queries.js';
import { editableWatchTargets, saveWatchTarget, watchCatalog } from './watch-settings.js';

interface ProjectChange {
  title: string;
  details: { text: string; href?: string }[];
  applicable?: boolean;
  confirm: () => string;
}

export async function prepareProjectAction(db: DatabaseSync, action: unknown, input: unknown, signal?: AbortSignal) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '需要结构化操作参数。');
  const fields = input as Record<string, unknown>;
  const text = (key: string) => {
    const value = fields[key];
    assert(typeof value === 'string' && value.trim(), '缺少字段 ' + key);
    return value.trim();
  };
  switch (action) {
    case 'follow-author': return followAuthor(db, text('name'), text('handle'));
    case 'add-label':
    case 'remove-label': {
      assert(Array.isArray(fields.labels) && fields.labels.every(label => typeof label === 'string'), 'labels 必须是字符串数组。');
      return entryLabels(db, text('entry'), action === 'add-label' ? 'add' : 'remove', fields.labels);
    }
    case 'rename-label': return renameLabel(db, text('from'), text('to'));
    case 'backtest-keyword': return backtestKeyword(db, text('keyword'), text('topic'), { signal });
    default: throw new Error('未知项目操作。');
  }
}

const detailUrl = (id: string) => '/events/' + encodeURIComponent(id);
const watchUrl = (id: string) => '/configure?tab=watch&target=' + encodeURIComponent(id) + '#watch-' + encodeURIComponent(id);

export function followAuthor(db: DatabaseSync, name: string, handle: string): ProjectChange {
  handle = handle.replace(/^@/, '');
  assert(name.trim() && name.length <= 120 && /^[a-z0-9_]{1,15}$/i.test(handle), '需要作者姓名和有效的 X 用户名。');
  const catalog = watchCatalog(db);
  const owner = catalog.identifiers.find(item => item.namespace === 'x' && folded(item.value) === folded(handle));
  const previous = editableWatchTargets(db).find(item => item.id === owner?.targetId);
  assert(!previous, '该账号已在关注名单中：' + (previous?.name ?? handle));
  return {
    title: '新增关注作者',
    details: [{ text: name + ' · @' + handle }],
    confirm: () => {
      assert(!editableWatchTargets(db).some(target => target.identities.some(item =>
        item.namespace === 'x' && folded(item.value) === folded(handle))), '该账号已在关注名单中。');
      return watchUrl(saveWatchTarget(db, new URLSearchParams({ name, x: handle, kind: 'person', enabled: '1' })));
    },
  };
}

function findEntry(db: DatabaseSync, target: string) {
  const url = URL.parse(target, 'http://localhost');
  const local = /^(?:localhost|127\.0\.0\.1)$/.test(url?.hostname ?? '') ? url?.pathname.match(/^\/events\/([^/]+)\/?$/)?.[1] : undefined;
  const linked = local ? decodeURIComponent(local) : eventLink(target);
  const rows = db.prepare(`SELECT e.id, e.kind, r.title FROM event e JOIN event_revision r ON r.event_id = e.id
    JOIN review_item i ON i.revision_id = r.id WHERE i.state <> 'deleted'
    AND (? IS NULL OR e.id = ?) ORDER BY r.rowid DESC`).all(linked, linked);
  const entries = [...new Map(rows.map(row => [String(row.id), {
    id: String(row.id), title: newsTitle(String(row.title), String(row.kind)),
  }] as const).reverse()).values()];
  const key = folded(target);
  const exact = entries.filter(entry => entry.id === target || folded(entry.title) === key);
  const matches = linked ? entries : exact.length ? exact : entries.filter(entry => folded(entry.title).includes(key));
  assert(matches.length === 1, matches.length ? '这个标题匹配多条资讯。请发站内详情链接或更完整的标题。'
    : '找不到这条资讯。请发站内详情链接或准确标题。');
  return matches[0];
}

export function entryLabels(db: DatabaseSync, target: string, action: 'add' | 'remove', labels: string[]): ProjectChange {
  assert(labels.length && labels.length <= 10 && labels.every(label => label.length <= 60), '请输入 1 至 10 个标签，每个最多 60 字。');
  const entry = findEntry(db, target);
  const href = detailUrl(entry.id);
  assert(action === 'add' || labels.length === 1, '移除标签时请一次指定一个标签。');
  const before = listLabels(db, entry.id);
  const changed = labels.filter(label => before.some(existing => folded(label) === folded(existing)) === (action === 'remove'));
  assert(changed.length, action === 'add' ? '该条目已经有这些标签。' : '该条目没有这个标签。');
  const verb = action === 'add' ? '添加' : '移除';
  return {
    title: verb + '资讯标签',
    details: [{ text: entry.title, href }, { text: verb + '「' + changed.join('、') + '」' }],
    confirm: () => {
      changeLabel(db, { eventId: entry.id, action, labels: changed, label: changed[0] }, before);
      return href;
    },
  };
}

export function renameLabel(db: DatabaseSync, from: string, to: string): ProjectChange {
  assert(from && to && from !== to, '请提供不同的旧标签与新标签。');
  assert(to.length <= 60, '标签最多 60 字。');
  const ids = labelEventIds(db, from);
  assert(ids.length, '没有资讯使用「' + from + '」标签。');
  const merge = folded(from) !== folded(to) && labelEventIds(db, to).length > 0;
  const title = merge ? '合并资讯标签' : '重命名资讯标签';
  return {
    title,
    details: [{ text: '「' + from + '」 → 「' + to + '」' }, { text: '影响 ' + ids.length + ' 条资讯' }],
    confirm: () => {
      renameEntryLabel(db, from, to, ids);
      return '/history?label=' + encodeURIComponent(to);
    },
  };
}

export async function backtestKeyword(db: DatabaseSync, word: string, direction: string,
  options: Parameters<typeof verifyPaperTopic>[2] = {}): Promise<ProjectChange> {
  const before = loadPaperInterests(db);
  const labels = new Map(listTopics(db).map(topic => [String(topic.id), String(topic.label)]));
  const named = before.topics.filter(topic => direction === topic.id || folded(labels.get(topic.id) ?? '') === folded(direction));
  const matches = (named.length ? named : before.topics.filter(topic => folded(labels.get(topic.id) ?? '').includes(folded(direction))))
    .filter(topic => topic.enabled);
  assert(matches.length === 1 && direction, '请指定唯一的论文方向名称或 ID。');
  const [topic] = matches;
  assert(!topic.terms.some(term => folded(term) === folded(word)), '「' + word + '」已经在该方向的关键词中。');
  const form = new URLSearchParams({ id: topic.id, version: hash(topic), terms: [...topic.terms, word].join('\n'),
    requiresAny: (topic.requiresAny ?? []).join('\n') });
  const rules = paperTopicRules(form);
  const after = { ...before, topics: before.topics.map(item => item.id === topic.id ? { id: item.id, ...rules } : item) };
  const evidence = await verifyPaperTopic(db, form, options);
  const result = comparePaperKeyword(evidence.sample?.papers ?? [], before, after, topic.id);
  const label = labels.get(topic.id) ?? topic.id;
  const describeDates = (dates: string[]) => dates.length > 1 ? dates.at(-1) + ' 至 ' + dates[0] : dates[0] ?? '无';
  return {
    title: '论文关键词回测',
    applicable: Boolean(evidence.proof),
    details: [
      { text: '「' + label + '」新增关键词 ' + word },
      { text: '本地回测 ' + (evidence.sample?.papers.length ?? 0) + ' 个论文版本。RSS 批次（UTC）'
        + describeDates(evidence.sample?.rssDates ?? []) + '，日报期次 ' + describeDates(evidence.sample?.manifestDates ?? []) + '。' },
      { text: '新增方向命中 ' + result.hits.length + ' 个，其中新增兴趣范围命中 ' + result.newEligible
        + ' 个。' },
      ...evidence.results.map(check => ({ text: '标题或贡献句有 ' + check.samples.length + ' 篇独立论文支持。' })),
      { text: evidence.proof ? '关键词验证通过。候选论文仍需按实际贡献复核。' : '关键词验证未通过，无法应用。' },
      ...(evidence.incomplete ? [{ text: '部分历史检索未完成。' }] : []),
      ...evidence.results.flatMap(check => check.samples.slice(0, 6).map(paper => ({
        href: setupPaperUrl(paper), text: paper.title,
      }))),
    ],
    confirm: () => {
      savePaperTopic(db, form, assertPaperKeywordEvidence(evidence));
      return '/configure?tab=papers&saved=1&direction=' + encodeURIComponent(topic.id) + '#paper-' + encodeURIComponent(topic.id);
    },
  };
}
