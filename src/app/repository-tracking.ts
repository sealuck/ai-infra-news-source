import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';
import { paperCodeRepositories, repositoryLinks, trackedRepository } from '../core/paper-code.js';
import { submittedCategories } from './tracking-categories.js';

type Repository = { repository: string; project: string; categories: string[]; enabled: boolean };
const defaults = readJson(join(root, 'config', 'tracked-repositories.json')) as (Omit<Repository, 'categories'> & {
  category: string; trackPullRequests?: boolean;
})[];
const defaultCategories = new Map(defaults.map(item => [item.repository.toLowerCase(), item.category]));
const defaultPullRequests = new Set(defaults.filter(item => item.trackPullRequests).map(item => item.repository.toLowerCase()));

export function trackedRepositories(db?: DatabaseSync, includeRemoved = false) {
  const rows = db?.prepare(`SELECT r.*, c.paper_id, c.paper_title FROM tracked_repository r
    LEFT JOIN repository_candidate c ON c.repository = r.repository AND c.status = 'approved'`).all() ?? [];
  const repositories = rows.length || db?.prepare('SELECT 1 FROM watch_target LIMIT 1').get()
    ? rows.filter(row => includeRemoved || row.removed !== 1).map(row => ({
      repository: String(row.repository), project: String(row.project), enabled: row.enabled === 1,
      categories: row.categories_json === null
        ? [String(row.category ?? defaultCategories.get(String(row.repository).toLowerCase()) ?? 'other')]
        : JSON.parse(String(row.categories_json)) as string[],
      note: String(row.note), removed: row.removed === 1,
      trackPullRequests: row.track_pull_requests === null ? defaultPullRequests.has(String(row.repository).toLowerCase()) : row.track_pull_requests === 1,
      paper: row.paper_id ? { id: String(row.paper_id), title: String(row.paper_title) } : null,
    })) : defaults.map(({ category, ...item }) => ({ ...item, categories: [category], note: '', removed: false, paper: null,
      trackPullRequests: item.trackPullRequests === true }));
  return repositories.map(item => {
    const result = { ...item, categories: item.categories.filter(category => category !== 'other'),
      source: item.paper ? (item.paper.id.startsWith('arxiv:') ? '来源于论文' : '来源于资讯') : defaultCategories.has(item.repository.toLowerCase()) ? '项目预置' : '手动添加' };
    return { ...result, version: hash(result) };
  });
}

export function seedTrackedRepositories(db: DatabaseSync) {
  if (db.prepare('SELECT 1 FROM watch_target LIMIT 1').get() || db.prepare('SELECT 1 FROM tracked_repository LIMIT 1').get()) return;
  const insert = db.prepare('INSERT INTO tracked_repository (repository, project, category, enabled) VALUES (?, ?, ?, ?)');
  for (const item of defaults) insert.run(item.repository, item.project, item.category, Number(item.enabled));
}

function repositoryNote(form: URLSearchParams) {
  const note = form.get('note')?.trim();
  assert(note === undefined || note.length <= 1200, '备注最多 1200 个字符。');
  return note;
}

function pullRequestsSetting(form: URLSearchParams) {
  const value = form.get('trackPullRequests');
  if (value === null) return undefined;
  assert(value === '0' || value === '1', '请选择仓库采集范围。');
  return value === '1' ? 1 : 0;
}

export function saveTrackedRepository(db: DatabaseSync, form: URLSearchParams) {
  const value = form.get('repository')?.trim() ?? '';
  const target = trackedRepository(value);
  assert(target, '请填写 GitHub 或 GitCode 仓库链接。');
  const repository = target.key;
  const categories = submittedCategories(form);
  const note = repositoryNote(form);
  const pullRequests = pullRequestsSetting(form);
  return transaction(db, () => {
    seedTrackedRepositories(db);
    const previous = trackedRepositories(db, true).find(item => item.repository.toLowerCase() === repository.toLowerCase());
    assert(form.has('version') ? previous && !previous.removed && previous.version === form.get('version') : !previous || previous.removed,
      form.has('version') ? '仓库设置已更新，请刷新后重试。' : '该仓库已在跟踪列表中。');
    const identity = previous?.repository ?? repository;
    db.prepare(`INSERT INTO tracked_repository (repository, project, category, enabled, categories_json, note, track_pull_requests)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repository) DO UPDATE SET category = excluded.category, enabled = excluded.enabled,
        categories_json = excluded.categories_json, note = excluded.note, removed = 0,
        track_pull_requests = COALESCE(excluded.track_pull_requests, tracked_repository.track_pull_requests)`)
      .run(identity, previous?.project ?? target.fullName.split('/')[1], categories[0] ?? null,
        Number(form.has('enabled')), JSON.stringify(categories), note ?? previous?.note ?? '', pullRequests ?? null);
    return identity;
  });
}

export function removeTrackedRepository(db: DatabaseSync, form: URLSearchParams) {
  transaction(db, () => {
    const repository = trackedRepository(form.get('repository')?.trim() ?? '')?.key.toLowerCase();
    const repo = trackedRepositories(db).find(item => item.repository.toLowerCase() === repository);
    assert(repo && repo.version === form.get('version'), '仓库设置已更新，请刷新后重试。');
    db.prepare('UPDATE tracked_repository SET enabled = 0, removed = 1 WHERE repository = ?').run(repo.repository);
  });
}

export function paperSourcesByRevision(db: DatabaseSync, revisionIds: string[]) {
  const sources = new Map<string, (Parameters<typeof paperCodeRepositories>[1][number] & { id: string })[]>();
  if (!revisionIds.length) return sources;
  const rows = db.prepare(`SELECT re.revision_id, s.id, s.source, s.canonical_url, s.payload_json
    FROM revision_evidence re JOIN source_record s ON s.id = re.source_record_id
    WHERE re.revision_id IN (SELECT value FROM json_each(?))`).iterate(JSON.stringify(revisionIds));
  for (const row of rows) {
    const revision = String(row.revision_id);
    const items = sources.get(revision) ?? [];
    items.push({ id: String(row.id), url: String(row.canonical_url),
      payload: JSON.parse(String(row.payload_json)), isPaperSource: row.source === 'arxiv' });
    sources.set(revision, items);
  }
  return sources;
}

export function revisionCodeRepositories(db: DatabaseSync, revisionId: string, summary: unknown) {
  return paperCodeRepositories(summary, paperSourcesByRevision(db, [revisionId]).get(revisionId) ?? []);
}

export function proposeArchivedRepositories(db: DatabaseSync, revisionId: string, verified: string[] = []) {
  const paper = db.prepare(`SELECT r.event_id, r.title, r.primary_topic_id, r.summary_json FROM event_revision r
    JOIN review_item i ON i.revision_id = r.id WHERE r.id = ? AND i.state = 'archived'`).get(revisionId);
  if (!paper) return;
  const summary = JSON.parse(String(paper.summary_json)) as { projects?: string[] };
  const known = db.prepare('SELECT 1 FROM tracked_repository WHERE repository = ?');
  const insert = db.prepare(`INSERT INTO repository_candidate (repository, project, category, paper_id, paper_title)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(repository) DO NOTHING`);
  const topic = String(paper.primary_topic_id).split('/')[0];
  const category = topic === 'runtime' ? 'inference' : topic === 'compiler' ? 'compiler' : '';
  const id = String(paper.event_id);
  const primary = /^(?:github-(?:release|pr)|project):([^@#]+)(?:[@#]|$)/i.exec(id)?.[1];
  const sources = paperSourcesByRevision(db, [revisionId]).get(revisionId) ?? [];
  const explicit = sources.flatMap(source => /^git(?:hub|code)-(?:pr|release):/i.test(id)
    ? repositoryLinks(source.url).filter(repo => id.toLowerCase().includes(repo.fullName.toLowerCase())).map(repo => repo.key) : []);
  const repos = new Set([...paperCodeRepositories(summary, sources), ...explicit, ...verified]);
  if (primary && trackedRepository(primary)) repos.add(primary);
  for (const value of repos) {
    const repo = trackedRepository(value)?.key;
    if (!repo) continue;
    if (known.get(repo)) continue;
    const fallback = repo.split('/').at(-1)!;
    const project = Array.isArray(summary.projects) ? summary.projects.find(value => typeof value === 'string'
      && value.toLowerCase().replace(/\W/g, '') === fallback.toLowerCase().replace(/\W/g, '')) ?? fallback : fallback;
    insert.run(repo, project, category, String(paper.event_id), String(paper.title));
  }
  return [...repos].flatMap(value => trackedRepository(value)?.key ?? []);
}

export function pendingRepositories(db: DatabaseSync) {
  return db.prepare(`SELECT c.* FROM repository_candidate c LEFT JOIN tracked_repository r ON r.repository = c.repository
    WHERE c.status = 'pending' AND r.repository IS NULL ORDER BY c.rowid DESC`).all().map(row => ({
    repository: String(row.repository), project: String(row.project), categories: row.category && row.category !== 'other' ? [String(row.category)] : [],
    paperId: String(row.paper_id), paperTitle: String(row.paper_title),
  }));
}

export function decideRepository(db: DatabaseSync, form: URLSearchParams) {
  const repo = trackedRepository(form.get('repository') ?? '')?.key;
  const action = form.get('action');
  assert(repo && (action === 'approve' || action === 'skip'), '无效的仓库审核操作。');
  const categories = action === 'approve' ? submittedCategories(form) : [];
  const note = action === 'approve' ? repositoryNote(form) : undefined;
  const pullRequests = action === 'approve' ? pullRequestsSetting(form) : undefined;
  transaction(db, () => {
    seedTrackedRepositories(db);
    const candidate = db.prepare("UPDATE repository_candidate SET status = ? WHERE repository = ? AND status = 'pending' RETURNING project")
      .get(action === 'approve' ? 'approved' : 'skipped', repo);
    assert(candidate, '该候选已处理，请刷新。');
    if (action === 'approve') {
      db.prepare(`INSERT INTO tracked_repository (repository, project, category, enabled, categories_json, note, track_pull_requests)
        VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT(repository) DO NOTHING`)
        .run(repo, String(candidate.project), categories[0] ?? null, JSON.stringify(categories), note ?? '', pullRequests ?? null);
    }
  });
}
