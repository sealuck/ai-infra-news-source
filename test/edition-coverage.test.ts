import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createDailyManifest, prepareDailyPublication, publishDaily, registerDailyCandidates } from '../src/app/daily.js';
import { importDigests } from '../src/app/import-digests.js';
import { coverageManifestForRun, editionCoverage } from '../src/app/edition-coverage.js';
import { projectTools } from '../src/app/project-agent-tools.js';
import type { Collection } from '../src/app/publication.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { assistantEdition, getReport } from '../src/app/queries.js';
import { hash } from '../src/core/json.js';
import { beijingDate, issueWindow } from '../src/core/time.js';
import { openDatabase, root } from '../src/db/connection.js';

const issue = '2026-12-11';
const scope = (name: string, status: Collection['coverage'][number]['status']) => ({
  source: 'x', scope: name, status, cursor: status === 'partial' ? 'private-cursor' : null,
  error: status === 'failed' ? 'private-error' : null,
});

function batch(id: string, minute: number, coverage: Collection['coverage'], date = issue) {
  const window = issueWindow(date);
  const { manifestHash: _, ...data } = createDailyManifest(window, { coverage, records: [{
    source: 'x', scope: 'review_fixture', externalId: id, revisionKey: '1',
    url: 'https://x.com/review_fixture/status/' + id, published: { precision: 'instant', utc: window.from },
    submitted: null, payload: { title: 'Introduce GPU graph lowering', author: 'review_fixture', verifiedAt: window.from },
  }] });
  data.collection.observedAt = new Date(Date.parse(window.until) + minute * 60_000).toISOString();
  const manifestHash = hash(data);
  const assessment = { schemaVersion: 2, manifestHash, entries: [{
    primary: data.collection.records[0].alias, eventKind: 'technical_update', topicId: 'compiler',
    title: '编译器支持 GPU 图 lowering', reasonToRead: '新增编译路径', summary: { digest: '新增图 lowering。' },
  }] };
  return [{ ...data, manifestHash }, assessment] as const;
}

async function assistantSearch(db: DatabaseSync, view: 'current' | 'today') {
  const tool = projectTools(db).find(tool => tool.name === 'search_entries')!;
  const result = await tool.execute('check', { view });
  const block = result.content[0];
  assert(block.type === 'text');
  assert.doesNotMatch(block.text, /private-|unread_account|hidden_account/);
  return JSON.parse(block.text);
}

test('published coverage retains unselected scopes and merges retries by observation time, not import order', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'edition-coverage-'));
  const file = join(folder, 'news.sqlite');
  const db = openDatabase(file);
  t.after(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });
  const first = batch('1001', 1, [
    scope('review_fixture', 'complete'), scope('second', 'complete'), scope('third', 'complete'),
    ...Array.from({ length: 9 }, (_, i) => scope('unread_account' + i, 'partial')),
    ...Array.from({ length: 4 }, (_, i) => scope('hidden_account' + i, 'failed')),
  ]);
  registerDailyCandidates(db, first[0]);
  publishDaily(db, ...first);
  const report = getReport(db, issue);
  assert.equal(report.items.length, 1);
  assert.equal(report.coverage.length, 16);
  assert.equal(coverageManifestForRun(db, report.runId), first[0].manifestHash);
  assert.deepEqual((await assistantSearch(db, 'current')).scope.latestEdition.coverage, [
    { source: 'x', status: 'complete', scopes: 3 },
    { source: 'x', status: 'failed', scopes: 4 },
    { source: 'x', status: 'partial', scopes: 9 },
  ]);
  const supplement = batch('1002', 3, [scope('HIDDEN_account0', 'complete')]);
  assert.equal(publishDaily(db, ...supplement).linked, 1);
  assert.equal(publishDaily(db, ...supplement).linked, 0);
  assert.equal(publishDaily(db, ...first).linked, 0);
  const late = batch('1003', 2, [scope('hidden_account0', 'partial')]);
  registerDailyCandidates(db, late[0]);
  const updated = getReport(db, issue);
  assert.equal(updated.items.length, 2);
  assert.equal(updated.coverage.length, 16);
  assert.equal(updated.coverage.filter(scope => scope.status === 'complete').length, 4);
  assert.equal(updated.coverage.find(row => row.scope_key.toLowerCase() === 'hidden_account0')?.error, null);
  const raw = db.prepare('SELECT coverage_json FROM edition_coverage ORDER BY observed_at_utc').all();
  assert.equal(raw.length, 3);
  assert.match(String(raw[0].coverage_json), /private-error/);
  const snapshot = publicSnapshot(file, issue, issue);
  try {
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM edition_coverage').get()?.n, 0);
    assert.equal(getReport(snapshot, issue).coverage.length, 0);
  } finally { snapshot.close(); }
});

test('zero selections stay separate from unpublished candidates and from an absent run in assistant tools', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const today = beijingDate(new Date().toISOString());
  const [manifest, assessment] = batch('1001', 1, [scope('hidden_account', 'failed')], today);
  assert.equal(editionCoverage(db, today).status, 'unknown');
  assert.equal((await assistantSearch(db, 'today')).scope.todayCollection, undefined);
  registerDailyCandidates(db, manifest);
  assert.equal((await assistantSearch(db, 'today')).scope.todayCollection.status, 'collected');
  publishDaily(db, manifest, { ...assessment, entries: [] });
  registerDailyCandidates(db, manifest);
  const current = await assistantSearch(db, 'current');
  const result = await assistantSearch(db, 'today');
  assert.equal(result.status, 'no_today_edition');
  assert.equal(result.scope.selectedEdition, null);
  assert.deepEqual(result.scope.todayCollection, { date: today, status: 'unselected',
    coverage: [{ source: 'x', status: 'failed', scopes: 1 }] });
  assert.deepEqual(current.scope.latestCollection, result.scope.todayCollection);
  assert.throws(() => getReport(db, today), /No offline report/);
  publishDaily(db, manifest, assessment);
  assert.equal(editionCoverage(db, today).status, 'published');
  assert.equal(assistantEdition(db).todayCollection, null);
  assert.deepEqual(getReport(db, today).coverage.map(c => c.scope_key), ['hidden_account']);
});

test('digest evidence is unknown without a manifest, read-only legacy candidates and migration restore only real observations', t => {
  const folder = mkdtempSync(join(tmpdir(), 'legacy-coverage-'));
  const file = join(folder, 'news.sqlite');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const db = openDatabase(file);
  const first = batch('1001', 1, []);
  const second = batch('1002', 2, [scope('hidden_account', 'partial')], '2026-12-10');
  try {
    publishDaily(db, ...first);
    publishDaily(db, ...second);
    registerDailyCandidates(db, second[0]);
    assert.equal(getReport(db, issue).coverage[0].status, 'unknown');
    db.exec("DROP TABLE edition_coverage; DELETE FROM schema_migration WHERE version='025_edition_coverage.sql'");
  } finally { db.close(); }
  for (const readOnly of [true, false]) {
    const old = readOnly ? new DatabaseSync(file, { readOnly: true }) : openDatabase(file);
    try {
      assert.equal(getReport(old, issue).coverage[0].status, 'unknown');
      assert.equal(getReport(old, '2026-12-10').coverage[0].status, 'partial');
      assert.equal(assistantEdition(old).latestEdition?.coverage[0].status, 'unknown');
      assert.deepEqual(old.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { old.close(); }
  }
});

test('restored daily runs tolerate a newly computed quote list, but reject any changed editorial text', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const [old, draft] = batch('1001', 2, [scope('review_fixture', 'complete')]);
  const { manifestHash: _, ...body } = old;
  body.collection.records[0].record.payload.links = ['https://example.org/blog/gpu'];
  const manifest = { ...body, manifestHash: hash(body) };
  const assessment = { ...draft, manifestHash: manifest.manifestHash };
  const entries = prepareDailyPublication(db, manifest, assessment);
  assert.ok(Array.isArray(entries[0].summary.socialSources));
  delete entries[0].summary.socialSources;
  importDigests(db, { schemaVersion: 1, id: 'daily-collector', source: 'daily-collector', entries },
    { issue, manifestHash: manifest.manifestHash, collection: body.collection });
  const before = db.prepare('SELECT * FROM assessment_record').all();
  assert.equal(publishDaily(db, manifest, assessment).linked, 0);
  assessment.entries[0].summary.digest = '另一份摘要。';
  assert.throws(() => publishDaily(db, manifest, assessment), /changed under the same import ID/);
  assert.deepEqual(db.prepare('SELECT * FROM assessment_record').all(), before);
});

test('offline recovery requires matching assessments and original evidence, and writes once only on request', t => {
  const folder = mkdtempSync(join(tmpdir(), 'restore-coverage-'));
  const file = join(folder, 'news.sqlite');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const initial = openDatabase(file);
  const [manifest, assessment] = batch('1001', 2, [scope('hidden_account', 'failed')]);
  try {
    publishDaily(initial, manifest, assessment);
    initial.exec('DELETE FROM edition_coverage');
  } finally { initial.close(); }
  const write = (prefix: string, content: unknown) => writeFileSync(join(folder, prefix + issue + '.json'), JSON.stringify(content));
  const restore = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    '--no-warnings', join(root, 'scripts/restore-edition-coverage.mjs'), '--db', file, '--outputs', folder, ...args,
  ], { encoding: 'utf8' }));
  write('daily-assessment-', assessment);
  assert.equal(restore('--apply').skipped.length, 1);
  write('daily-verified-manifest-', { ...manifest, collection: { ...manifest.collection, coverage: [] } });
  assert.equal(restore('--apply').skipped.length, 1);
  write('daily-verified-manifest-', manifest);
  write('daily-assessment-', { ...assessment, entries: [{ ...assessment.entries[0], primary: 'other' }] });
  assert.equal(restore('--apply').skipped.length, 1);
  write('daily-assessment-', assessment);
  assert.deepEqual(restore(), { mode: 'dry-run', verified: 1, written: 0, existing: 0, skipped: [] });
  assert.equal(restore('--apply').written, 1);
  assert.deepEqual(restore('--apply'), { mode: 'apply', verified: 0, written: 0, existing: 1, skipped: [] });
  const restored = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(getReport(restored, issue).coverage.map(c => [c.scope_key, c.status]), [['hidden_account', 'failed']]);
  } finally { restored.close(); }
});
