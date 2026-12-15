import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseJson } from '../core/json.js';
import { folded } from '../core/search.js';
import { transaction } from '../db/connection.js';
import { writeAbstractTranslation } from './paper-reading.js';
import { bylineIndex } from './byline-index.js';

export const sectionLabels = {
  background: '作者与研究背景',
  digest: '原日报内容',
  problem: '研究问题',
  contributions: '主要贡献',
  results: '实验结果与边界',
  approach: '方案机制',
  reading: '预读与原文核验',
  versionDelta: '版本变化',
} as const;
export type Section = keyof typeof sectionLabels;
const sections = Object.keys(sectionLabels) as Section[];
const entityKinds = { author: ['person'], organization: ['organization', 'team'], project: ['project'] };
type EntityRole = keyof typeof entityKinds;
const roles = Object.keys(entityKinds) as EntityRole[];

export interface EntryDraft {
  title: string;
  reasonToRead: string;
  topicId: string;
  sections: Record<Section, string>;
  sources: { label: string; url: string }[];
  entities?: Partial<Record<EntityRole, string[]>>;
}

function object(value: unknown): Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value), '需要有效的字段对象');
  return value as Record<string, unknown>;
}
function text(value: unknown, limit: number, required = false) {
  assert(typeof value === 'string', '需要文本字段');
  const normalized = value.trim();
  assert(normalized.length <= limit && (!required || normalized.length), '文本长度超出范围或缺少必填内容');
  return normalized;
}
function assertRevision(db: DatabaseSync, eventId: string, revisionId: string) {
  assert(db.prepare(
    'SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id ' +
    "WHERE r.event_id = ? AND r.id = ? AND i.state <> 'deleted'",
  ).get(eventId, revisionId), '条目或版本不存在');
}

export function saveEntry(db: DatabaseSync, input: unknown, actor: 'codex' | 'user') {
  const form = object(input);
  const eventId = text(form.eventId, 300, true);
  const revisionId = text(form.revisionId, 300, true);
  const version = form.version;
  assert(typeof version === 'number' && Number.isSafeInteger(version) && version >= 0, '版本无效');
  const draft = object(form.draft);
  const rawSections = object(draft.sections);
  const body = Object.fromEntries(sections.map(key => [key, text(rawSections[key] ?? '', 24000)])) as EntryDraft['sections'];
  assert(Array.isArray(draft.sources) && draft.sources.length <= 30, '出处数量超出范围');
  const sources = draft.sources.map(source => {
    const row = object(source);
    const url = new URL(text(row.url, 2000, true));
    assert(url.protocol === 'https:' && !url.username && !url.password, '出处需要 HTTPS 链接');
    return { label: text(row.label, 200, true), url: url.href };
  });
  const title = text(draft.title, 500, true);
  const reason = text(draft.reasonToRead, 2000);
  const topicId = text(draft.topicId, 200, true);
  const fields = draft.entities === undefined ? {} : object(draft.entities);
  const entities: NonNullable<EntryDraft['entities']> = {};
  for (const role of roles) {
    if (!Object.hasOwn(fields, role)) continue;
    const values = fields[role];
    assert(Array.isArray(values) && values.length <= 100, '条目关联对象数量超出范围');
    const names = values.map(value => text(value, 250, true));
    entities[role] = [...new Map(names.map(name => [folded(name), name])).values()];
  }

  return transaction(db, () => {
    assertRevision(db, eventId, revisionId);
    assert(db.prepare('SELECT 1 FROM topic WHERE id = ?').get(topicId), '主题不存在');
    const saved = db.prepare('SELECT version FROM entry_edit WHERE revision_id = ?').get(revisionId);
    assert(Number(saved?.version ?? 0) === version, '条目已更新，请刷新后再保存');
    if (draft.abstractTranslation !== undefined) {
      const translation = object(draft.abstractTranslation);
      const translated = text(translation.text, 24000, true);
      assert(/\p{Script=Han}/u.test(translated), '需要完整的中文摘要译文');
      writeAbstractTranslation(db, eventId, revisionId, translated, text(translation.originalHash, 64, true));
    }
    const byRole = new Map(roles.map(role => [role,
      new Map(watchOptions(db, entityKinds[role]).map(target => [folded(target.name), target.id]))]));
    db.prepare(
      'INSERT INTO entry_edit VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (revision_id) DO UPDATE SET ' +
      'version = excluded.version, title = excluded.title, reason_to_read = excluded.reason_to_read, ' +
      'topic_id = excluded.topic_id, data_json = excluded.data_json, updated_at_utc = excluded.updated_at_utc, actor = excluded.actor',
    ).run(revisionId, version + 1, title, reason, topicId, JSON.stringify({ sections: body, sources, entities }), new Date().toISOString(), actor);
    db.prepare('DELETE FROM entry_target WHERE revision_id = ?').run(revisionId);
    const remember = db.prepare('INSERT INTO watch_target (id, kind, name, tracking_enabled) VALUES (?, ?, ?, 0) ON CONFLICT (id) DO NOTHING');
    const bind = db.prepare('INSERT INTO entry_target VALUES (?, ?, ?)');
    for (const role of roles) {
      for (const name of entities[role] ?? []) {
        const key = folded(name);
        const kind = entityKinds[role][0];
        const id = byRole.get(role)?.get(key) ?? 'entry:' + kind + ':' + createHash('sha256').update(key).digest('hex');
        remember.run(id, kind, name);
        bind.run(revisionId, id, role);
      }
    }
    return { version: version + 1 };
  });
}

export function readEntryEdit(db: DatabaseSync, revisionId: string) {
  return readEntryEdits(db, [revisionId]).get(revisionId) ?? null;
}

export function readEntryEdits(db: DatabaseSync, revisionIds: string[]) {
  const rows = db.prepare('SELECT * FROM entry_edit WHERE revision_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(revisionIds));
  return new Map(rows.map(row => [String(row.revision_id), parseEdit(row)]));
}

function parseEdit(row: Record<string, unknown>) {
  const data = parseJson(String(row.data_json)) as Pick<EntryDraft, 'sections' | 'sources' | 'entities'>;
  const draft: EntryDraft = { title: String(row.title), reasonToRead: String(row.reason_to_read), topicId: String(row.topic_id), ...data };
  return { draft, version: Number(row.version), actor: String(row.actor) };
}

export function addComment(db: DatabaseSync, input: unknown) {
  const form = object(input);
  const eventId = text(form.eventId, 300, true);
  const revisionId = text(form.revisionId, 300, true);
  const section = text(form.section, 30, true);
  assert(section === 'entry' || Object.hasOwn(sectionLabels, section), '评论对应章节不存在');
  const quote = text(form.quote ?? '', 1000);
  const body = text(form.body, 4000, true);
  const id = randomUUID();
  assertRevision(db, eventId, revisionId);
  const created_at_utc = new Date().toISOString();
  db.prepare('INSERT INTO entry_comment VALUES (?, ?, ?, ?, ?, ?)').run(id, revisionId, section, quote, body, created_at_utc);
  return { id, section, quote, body, created_at_utc };
}

export function listComments(db: DatabaseSync, revisionId: string) {
  return db.prepare('SELECT id, section, quote, body, created_at_utc FROM entry_comment WHERE revision_id = ? ORDER BY created_at_utc, id').all(revisionId);
}

function labelValues(values: unknown) {
  assert(Array.isArray(values) && values.length > 0 && values.length <= 10, '请输入 1 至 10 个标签');
  return new Map(values.map(value => {
    const label = text(value, 60, true);
    const key = folded(label);
    assert(key, '标签不能为空');
    return [key, label];
  }));
}

export function changeLabel(db: DatabaseSync, input: unknown, expected?: string[]) {
  const form = object(input);
  const eventId = text(form.eventId, 300, true);
  const action = form.action;
  assert(action === 'add' || action === 'remove', '标签操作无效');
  const labels = labelValues(action === 'add' && form.labels !== undefined ? form.labels : [form.label]);
  return transaction(db, () => {
    assert(db.prepare(
      "SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id WHERE r.event_id = ? AND i.state <> 'deleted'",
    ).get(eventId), '条目不存在');
    if (expected) assert(JSON.stringify(listLabels(db, eventId)) === JSON.stringify(expected),
      '该条目的标签已变化，请重新生成变更预览。');
    if (action === 'add') {
      const insert = db.prepare('INSERT INTO entry_label VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
      for (const [key, label] of labels) insert.run(eventId, key, label);
    } else {
      db.prepare('DELETE FROM entry_label WHERE event_id = ? AND label_key = ?').run(eventId, labels.keys().next().value!);
    }
    return { labels: listLabels(db, eventId) };
  });
}

export function addBatchLabels(db: DatabaseSync, input: unknown) {
  const form = object(input);
  assert(Array.isArray(form.itemIds) && form.itemIds.length > 0 && form.itemIds.length <= 300, '请选择 1 至 300 条资讯');
  const ids = [...new Set(form.itemIds.map(id => text(id, 300, true)))];
  const labels = labelValues(form.labels);
  return transaction(db, () => {
    const find = db.prepare("SELECT r.event_id FROM review_item i JOIN event_revision r ON r.id = i.revision_id WHERE i.id = ? AND i.state <> 'deleted'");
    const events = new Set(ids.map(id => {
      const event = find.get(id)?.event_id;
      assert(typeof event === 'string', '部分所选条目已不可用，请刷新列表');
      return event;
    }));
    const insert = db.prepare('INSERT INTO entry_label VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
    for (const eventId of events) for (const [key, label] of labels) insert.run(eventId, key, label);
    return { items: [...events].map(eventId => ({ eventId, labels: listLabels(db, eventId) })), choices: listLabels(db) };
  });
}

export function listLabels(db: DatabaseSync, eventId?: string) {
  const rows = eventId
    ? db.prepare('SELECT label FROM entry_label WHERE event_id = ? ORDER BY label_key').all(eventId)
    : db.prepare('SELECT MIN(label) AS label FROM entry_label GROUP BY label_key ORDER BY label_key').all();
  return rows.map(row => String(row.label));
}

export function labelEventIds(db: DatabaseSync, label: string) {
  const [key] = labelValues([label]).keys();
  return db.prepare(`SELECT l.event_id FROM entry_label l WHERE l.label_key = ? AND EXISTS (
      SELECT 1 FROM event_revision r JOIN review_item i ON i.revision_id = r.id
      WHERE r.event_id = l.event_id AND i.state <> 'deleted')
    ORDER BY l.event_id`).all(key).map(row => String(row.event_id));
}

export function renameEntryLabel(db: DatabaseSync, from: string, to: string, expected: string[]) {
  const [fromKey] = labelValues([from]).keys();
  const [[toKey, display]] = labelValues([to]);
  transaction(db, () => {
    const ids = labelEventIds(db, from);
    assert(ids.length && ids.length === expected.length && ids.every((id, index) => id === expected[index]),
      '使用该标签的条目已变化，请重新生成变更预览。');
    if (fromKey === toKey) {
      const update = db.prepare('UPDATE entry_label SET label = ? WHERE event_id = ? AND label_key = ?');
      for (const id of ids) update.run(display, id, fromKey);
    } else {
      const insert = db.prepare('INSERT INTO entry_label VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
      const remove = db.prepare('DELETE FROM entry_label WHERE event_id = ? AND label_key = ?');
      for (const id of ids) {
        insert.run(id, toKey, display);
        remove.run(id, fromKey);
      }
    }
  });
}

export function targetOptions(db: DatabaseSync, kinds: string[], archivedOnly = false) {
  if (kinds.every(kind => kind === 'project')) return watchOptions(db, kinds, archivedOnly);
  const index = bylineIndex(db);
  const credits = [...(kinds.includes('person') ? index.author : []),
    ...(kinds.some(kind => kind === 'organization' || kind === 'team') ? index.organization : [])];
  const rows = credits.filter(item => !archivedOnly || [...item.revisions].some(id => index.archived.has(id)))
    .map(({ id, ids, name }) => ({ id, ids, name }));
  if (kinds.includes('project')) rows.push(...watchOptions(db, ['project'], archivedOnly));
  return rows;
}

function watchOptions(db: DatabaseSync, kinds: string[], archivedOnly = false) {
  const unique = new Map<string, { id: string; name: string; ids: string[] }>();
  const targets = db.prepare(`
    SELECT id, name, kind FROM watch_target t
    WHERE ($archivedOnly = 0 AND tracking_enabled = 1) OR EXISTS (
      SELECT 1 FROM effective_revision_target rt WHERE rt.target_id = t.id
        AND ($archivedOnly = 0 OR EXISTS (
          SELECT 1 FROM review_item i WHERE i.revision_id = rt.revision_id AND i.state = 'archived')))
    ORDER BY tracking_enabled DESC, name, id
  `).all({ $archivedOnly: Number(archivedOnly) });
  for (const row of targets) {
    if (!kinds.includes(String(row.kind))) continue;
    const name = String(row.name);
    const key = folded(name);
    const id = String(row.id);
    const existing = unique.get(key);
    if (existing) existing.ids.push(id);
    else unique.set(key, { id, name, ids: [id] });
  }
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function revisionEntities(db: DatabaseSync, revisionId: string) {
  return entitiesByRevision(db, [revisionId]).get(revisionId)!;
}

export function entitiesByRevision(db: DatabaseSync, revisionIds: string[]) {
  const result = new Map<string, Record<EntityRole, string[]>>();
  for (const id of revisionIds) result.set(id, { author: [], organization: [], project: [] });
  const seen = new Set<string>();
  const rows = db.prepare(`
    SELECT rt.revision_id, rt.role, t.name FROM effective_revision_target rt
    JOIN watch_target t ON t.id = rt.target_id WHERE rt.revision_id IN (SELECT value FROM json_each(?))
    ORDER BY rt.revision_id, t.tracking_enabled DESC, t.name
  `).all(JSON.stringify(revisionIds));
  for (const row of rows) {
    const id = String(row.revision_id);
    const role = String(row.role) as EntityRole;
    const name = String(row.name);
    const key = JSON.stringify([id, role, folded(name)]);
    if (seen.has(key)) continue;
    result.get(id)![role].push(name);
    seen.add(key);
  }
  return result;
}
