import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';
import { validIdentity, watchNamespaces, type Identity } from './watch-proposals.js';

export interface WatchCatalog {
  targets: { id: string; kind: string; name: string; trackingEnabled: boolean; added?: boolean }[];
  identifiers: { targetId: string; namespace: string; value: string; sourceUrl: string }[];
}

export function watchCatalog(db?: DatabaseSync): WatchCatalog {
  if (!db || !db.prepare('SELECT 1 FROM watch_target LIMIT 1').get()) {
    return readJson(join(root, 'config', 'watchlist.seed.json')) as WatchCatalog;
  }
  return {
    targets: db.prepare(`SELECT id, kind, name, tracking_enabled,
      EXISTS (SELECT 1 FROM watch_proposal p WHERE p.approved_target_id = watch_target.id) AS approved
      FROM watch_target ORDER BY tracking_enabled DESC, name COLLATE NOCASE, id`).all().map(row => ({
        id: String(row.id), kind: String(row.kind), name: String(row.name), trackingEnabled: row.tracking_enabled === 1,
        added: row.approved === 1 || String(row.id).startsWith('manual:'),
      })),
    identifiers: db.prepare('SELECT * FROM watch_identifier ORDER BY namespace, value').all().map(row => ({
      targetId: String(row.target_id), namespace: String(row.namespace), value: String(row.value), sourceUrl: String(row.source_url),
    })),
  };
}

export function editableWatchTargets(db: DatabaseSync) {
  const catalog = watchCatalog(db);
  return catalog.targets.flatMap(target => {
    const identities = catalog.identifiers.filter(item => item.targetId === target.id && watchNamespaces.some(key => key === item.namespace));
    return identities.length ? [{ ...target, identities, version: hash([target, identities]) }] : [];
  });
}

function submittedValues(form: URLSearchParams, namespace: string) {
  const lines = (form.get(namespace) ?? '').split(/\r?\n/).map(line => line.normalize('NFKC').trim());
  const values = namespace === 'x' ? lines.map(line => line.replace(/^@/, '')) : lines;
  return [...new Map(values.filter(Boolean).map(value => [value.toLowerCase(), value])).values()];
}

export function saveWatchTarget(db: DatabaseSync, form: URLSearchParams) {
  const id = form.get('id') || 'manual:' + randomUUID();
  const name = form.get('name')?.trim();
  assert(name && name.length <= 120, '请填写关注名称，最多 120 个字符。');
  const newKind = form.get('kind');
  const identities = watchNamespaces.flatMap(namespace => submittedValues(form, namespace).map(value => [namespace, value] as Identity));
  assert(identities.length && identities.length <= 20 && identities.every(validIdentity), '请填写 1 至 20 个有效标识。GitHub 项目用 owner/repo，arXiv 用作者英文全名。');
  transaction(db, () => {
    const previous = form.has('id') ? editableWatchTargets(db).find(target => target.id === id) : undefined;
    assert(!form.has('id') || previous?.version === form.get('version'), '该关注对象已更新，请刷新后重试。');
    const kind = previous?.kind ?? newKind;
    assert(kind && ['person', 'project', 'team', 'organization'].includes(kind), '请选择关注对象类型。');
    db.prepare(`INSERT INTO watch_target VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, tracking_enabled = excluded.tracking_enabled`).run(id, kind, name, Number(form.has('enabled')));
    db.prepare('INSERT OR IGNORE INTO watch_target_setting VALUES (?)').run(id);
    const owned = new Set(identities.map(([namespace, value]) => namespace + ':' + value.toLowerCase()));
    const remove = db.prepare('DELETE FROM watch_identifier WHERE namespace = ? AND value = ? AND target_id = ?');
    for (const previousIdentity of previous?.identities ?? []) {
      if (!owned.has(previousIdentity.namespace + ':' + previousIdentity.value.toLowerCase())) remove.run(previousIdentity.namespace, previousIdentity.value, id);
    }
    const existing = db.prepare('SELECT value, target_id FROM watch_identifier WHERE namespace = ?');
    const insert = db.prepare('INSERT INTO watch_identifier VALUES (?, ?, ?, ?)');
    for (const [namespace, value] of identities) {
      const found = existing.all(namespace).find(row => String(row.value).normalize('NFKC').toLowerCase() === value.toLowerCase());
      assert(!found || found.target_id === id, '该标识已在其他关注对象中使用：' + value);
      if (!found) insert.run(namespace, value, id, namespace === 'x' ? 'https://x.com/' + value
        : namespace === 'arxiv-author' ? 'https://arxiv.org/search/?searchtype=author&query=' + encodeURIComponent(value) : 'https://github.com/' + value);
    }
  });
}
