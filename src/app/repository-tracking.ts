import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';

export const repositoryCategories = new Map([
  ['compiler', '编译器'], ['inference', '推理引擎'], ['kernel', '算子与内核'],
  ['framework', '框架与运行时'], ['other', '其他'],
]);

type Repository = { repository: string; project: string; category: string; enabled: boolean };
const defaults = readJson(join(root, 'config', 'tracked-repositories.json')) as Repository[];
const defaultCategories = new Map(defaults.map(item => [item.repository.toLowerCase(), item.category]));

export function trackedRepositories(db?: DatabaseSync) {
  const rows = db?.prepare('SELECT * FROM tracked_repository').all() ?? [];
  const repositories: Repository[] = rows.length || db?.prepare('SELECT 1 FROM watch_target LIMIT 1').get()
    ? rows.map(row => ({
      repository: String(row.repository), project: String(row.project), enabled: row.enabled === 1,
      category: String(row.category ?? defaultCategories.get(String(row.repository).toLowerCase()) ?? 'other'),
    })) : defaults;
  return repositories.map(item => ({ ...item, version: hash(item) }));
}

export function seedTrackedRepositories(db: DatabaseSync) {
  if (db.prepare('SELECT 1 FROM watch_target LIMIT 1').get() || db.prepare('SELECT 1 FROM tracked_repository LIMIT 1').get()) return;
  const insert = db.prepare('INSERT INTO tracked_repository VALUES (?, ?, ?, ?)');
  for (const item of defaults) insert.run(item.repository, item.project, item.category, Number(item.enabled));
}

export function saveTrackedRepository(db: DatabaseSync, form: URLSearchParams) {
  const value = form.get('repository')?.trim() ?? '';
  const repository = value.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  const project = form.get('project')?.trim();
  const category = form.get('category') ?? '';
  assert(/^[a-z\d-]+\/[\w.-]+$/i.test(repository) && !/\/(\.|\.\.)$/.test(repository), '请填写 GitHub 仓库，例如 vllm-project/vllm。');
  assert(project && project.length <= 100, '请填写项目名称，最多 100 个字符。');
  assert(repositoryCategories.has(category), '请选择仓库类别。');
  transaction(db, () => {
    seedTrackedRepositories(db);
    const previous = trackedRepositories(db).find(item => item.repository.toLowerCase() === repository.toLowerCase());
    assert(form.has('version') ? previous?.version === form.get('version') : !previous,
      form.has('version') ? '仓库设置已更新，请刷新后重试。' : '该仓库已在跟踪列表中。');
    db.prepare(`INSERT INTO tracked_repository VALUES (?, ?, ?, ?)
      ON CONFLICT(repository) DO UPDATE SET project = excluded.project, category = excluded.category, enabled = excluded.enabled`)
      .run(repository, project, category, Number(form.has('enabled')));
  });
  return repository;
}
