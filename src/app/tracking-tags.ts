import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db/connection.js';
import { trackedRepositories } from './repository-tracking.js';
import { editableWatchTargets } from './watch-settings.js';
import { maxTrackingCategories, submittedCategories } from './tracking-categories.js';

export function changeTrackingTags(db: DatabaseSync, action: 'add' | 'remove', input: unknown): {
  scope: 'watch' | 'repositories'; categories: string[]; added: string[]; version: string;
} {
  assert(input && typeof input === 'object', '请选择要修改的标签。');
  const { scope, id, version, category, values } = input as Record<string, unknown>;
  assert((scope === 'watch' || scope === 'repositories') && typeof id === 'string'
    && typeof version === 'string', '请选择要修改的标签。');
  return transaction(db, () => {
    const current = () => scope === 'watch'
      ? editableWatchTargets(db).find(item => item.id === id)
      : trackedRepositories(db).find(item => item.repository === id);
    const item = current();
    assert(item && item.version === version, '条目已更新，请刷新后重试。');
    let categories = item.categories;
    let added: string[] = [];
    if (action === 'remove') {
      assert(typeof category === 'string' && categories.includes(category), '未找到要移除的标签。');
      categories = categories.filter(name => name !== category);
    } else {
      assert(Array.isArray(values) && values.length > 0 && values.length <= maxTrackingCategories
        && values.every(name => typeof name === 'string'), '请选择或输入要添加的标签。');
      const submitted = submittedCategories(new URLSearchParams(values.map(name => ['category', name])));
      assert(submitted.length, '请选择或输入要添加的标签。');
      const keys = new Set(categories.map(name => name.normalize('NFKC').toLowerCase()));
      added = submitted.filter(name => !keys.has(name.toLowerCase()));
      if (!added.length) return { scope, categories, added, version: item.version };
      categories = [...categories, ...added];
      assert(categories.length <= maxTrackingCategories, '每个条目最多添加 ' + maxTrackingCategories + ' 个标签。');
    }
    if (scope === 'watch') {
      db.prepare(`INSERT INTO watch_target_setting (target_id, categories_json) VALUES (?, ?)
        ON CONFLICT(target_id) DO UPDATE SET categories_json = excluded.categories_json`).run(id, JSON.stringify(categories));
    } else {
      const updated = db.prepare('UPDATE tracked_repository SET category = ?, categories_json = ? WHERE repository = ? AND removed = 0')
        .run(categories[0] ?? null, JSON.stringify(categories), id);
      assert(updated.changes === 1, '仓库设置已更新，请刷新后重试。');
    }
    return { scope, categories, added, version: current()!.version };
  });
}
