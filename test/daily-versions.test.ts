import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/db/connection.js';
import { seedDatabase } from '../src/app/config.js';
import { createDailyManifest, prepareDailyPublication, publishDaily } from '../src/app/daily.js';
import { importDigests } from '../src/app/import-digests.js';
import { readEntryEdit, saveEntry } from '../src/app/entries.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { assistantEntry, getEvent, getReport } from '../src/app/queries.js';
import { draftFor } from '../src/web/workspace.js';
import { decide } from '../src/app/review.js';
import { issueWindow } from '../src/core/time.js';

const paper = '2611.10001';
const other = '2611.10002';
const eventId = 'arxiv:' + paper;

function batch(issue: string, versions: [string, string][]) {
  const window = issueWindow(issue);
  const manifest = createDailyManifest(window, { coverage: [], records: versions.map(([externalId, revisionKey]) => ({
    externalId, revisionKey, source: 'arxiv', scope: 'cs.PL', url: 'https://arxiv.org/abs/' + externalId + revisionKey,
    published: { precision: 'instant', utc: window.from }, submitted: { precision: 'instant', utc: window.from },
    payload: { title: 'MLIR Compiler ' + externalId, abstract: 'We introduce a new compiler for MLIR.', authors: ['Test Author'] },
  })) });
  const assessment = { schemaVersion: 2, manifestHash: manifest.manifestHash, entries: manifest.collection.records.map(({ alias, record }) => ({
    primary: alias, references: [], eventKind: 'paper', topicId: 'compiler/mlir', title: 'MLIR 编译器 ' + record.externalId,
    reasonToRead: '编译器研究', summary: {
      digest: '新方案研究 MLIR 的编译方法。', abstractTranslation: '我们提出了一个编译器。',
      background: { affiliations: [] }, authorBackground: '署名机构待核实。', researchLinks: [{ label: '署名依据', url: record.url }],
      problem: '研究编译问题。', approach: '使用多层中间表示。', contributions: ['给出编译方案。'],
      results: [{ result: '摘要未报告实验结果。', conditions: '实验条件待核实。' }],
    },
  })) };
  return [manifest, assessment] as const;
}

test('daily publication appends an arXiv version and an unrelated article atomically, preserving the archived original', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  publishDaily(db, ...batch('2026-12-09', [[paper, 'v1']]));
  const original = getEvent(db, eventId);
  const v1 = original.revisions[0];
  const draft = draftFor(db, original, v1).draft;
  saveEntry(db, { eventId, revisionId: v1.id, version: 0, draft: { ...draft, title: '人工校正的标题' } }, 'user');
  decide(db, { itemId: v1.item_id, action: 'archive', requestId: 'archive-before-upgrade', expectedVersion: 0, note: '阅读记录' });
  const before = getEvent(db, eventId).revisions[0];
  const next = batch('2026-12-10', [[paper, 'v2'], [other, 'v1']]);
  const result = publishDaily(db, ...next);
  assert.equal(result.created, 2);
  assert.equal(result.linked, 2);
  assert.equal(publishDaily(db, ...next).created, 0);
  const { revisions } = getEvent(db, eventId);
  assert.deepEqual(revisions[0], before);
  assert.equal(readEntryEdit(db, v1.id)?.draft.title, '人工校正的标题');
  assert.equal(readEntryEdit(db, revisions[1].id), null);
  assert.equal(revisions[1].previous_revision_id, before.id);
  assert.equal(revisions[1].state, 'pending');
  assert.equal(getReport(db, '2026-12-09')!.items[0].revision_id, before.id);
  assert.equal(getReport(db, '2026-12-10')!.items.find(row => row.event_id === eventId)?.revision_id, revisions[1].id);
  assert.equal(getReport(db, '2026-12-10')!.items.length, 2);
  assert.equal(publishDaily(db, ...batch('2026-12-11', [[paper, 'v2']])).created, 0);
  assert.equal(getEvent(db, eventId).revisions.length, 2);
});

test('a rejected historical insert restores the previous version chain and the original publication date', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  publishDaily(db, ...batch('2026-12-08', [[paper, 'v1']]));
  publishDaily(db, ...batch('2026-12-11', [[paper, 'v3']]));
  const before = getEvent(db, eventId);
  const entries = prepareDailyPublication(db, ...batch('2026-12-09', [[paper, 'v2']]));
  entries[0].topicId = 'invalid-missing-topic';
  assert.throws(() => importDigests(db, { schemaVersion: 1, id: 'bad-version', source: 'test', entries }), /FOREIGN KEY/);
  assert.deepEqual(getEvent(db, eventId), before);
  assert.throws(() => getReport(db, '2026-12-09'), /No offline report/);
});

test('historical backfill keeps numeric arXiv version order in the workbench and exported editions', t => {
  const directory = mkdtempSync(join(tmpdir(), 'versions-'));
  const path = join(directory, 'news.sqlite');
  const db = openDatabase(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  seedDatabase(db);
  publishDaily(db, ...batch('2026-12-11', [[paper, 'v10']]));
  publishDaily(db, ...batch('2026-12-08', [[paper, 'v1']]));
  publishDaily(db, ...batch('2026-12-09', [[paper, 'v2']]));
  const snapshot = publicSnapshot(path, '2026-12-08', '2026-12-11');
  try {
    for (const source of [db, snapshot]) {
      const event = getEvent(source, eventId);
      const { revisions, firstPublished } = event;
      assert.deepEqual(revisions.map(r => r.revision_key), ['v1', 'v2', 'v10']);
      assert.deepEqual(revisions.map(r => r.previous_revision_id), [null, revisions[0].id, revisions[1].id]);
      assert.deepEqual(firstPublished, revisions[0].published);
      for (const revision of revisions) {
        const expected = ['https://arxiv.org/abs/' + paper + revision.revision_key];
        assert.deepEqual(assistantEntry(source, event, revision.id)?.sources.map(s => s.url), expected);
        assert.deepEqual(draftFor(source, event, revision).draft.sources.map(s => s.url), expected);
      }
      assert.equal(getReport(source, '2026-12-11')!.items[0].revision_id, revisions[2].id);
      assert.deepEqual(source.prepare('PRAGMA foreign_key_check').all(), []);
    }
  } finally { snapshot.close(); }
});

test('a different version for an already published event in the same issue rolls back its supplement explicitly', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const issue = '2026-12-10';
  publishDaily(db, ...batch(issue, [[paper, 'v1']]));
  const entries = prepareDailyPublication(db, ...batch(issue, [[paper, 'v2'], [other, 'v1']]));
  entries.sort((a, b) => b.eventId.localeCompare(a.eventId));
  assert.throws(() => importDigests(db, { schemaVersion: 1, source: 'supplement', id: 'supplement', entries }), /同一期.*v1.*v2/);
  assert.equal(getReport(db, issue)!.items.length, 1);
  assert.equal(getEvent(db, eventId).revisions.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM event').get()?.n, 1);
});

test('one historical digest can contain several versions across issues but only one per issue', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const earlier = prepareDailyPublication(db, ...batch('2026-12-08', [[paper, 'v1']]))[0];
  const later = prepareDailyPublication(db, ...batch('2026-12-11', [[paper, 'v2']]))[0];
  const history = { schemaVersion: 1, id: 'weekly-history', source: 'test', entries: [later, earlier] };
  assert.throws(() => importDigests(db, { ...history, entries: [earlier, { ...later, reports: earlier.reports }] }),
    /同一期.*v1.*v2/);
  assert.equal(importDigests(db, history).created, 2);
  assert.equal(importDigests(db, history).linked, 0);
  const event = getEvent(db, eventId);
  assert.deepEqual(event.reports.map(r => r.revisionId), event.revisions.map(r => r.id));
});

test('direct digest import checks byline ownership even when both papers have the same author', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const entries = prepareDailyPublication(db, ...batch('2026-12-11', [[paper, 'v1'], [other, 'v1']]));
  entries[0].summary.researchLinks = [{ label: '署名依据', url: entries[1].primary.url }];
  const digest = { schemaVersion: 1, source: 'test', id: 'byline-test', entries };
  assert.throws(() => importDigests(db, digest), /署名依据/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM event').get()?.n, 0);
  entries[0].summary.researchLinks = [{ label: '署名依据', url: entries[0].primary.url }];
  assert.equal(importDigests(db, digest).created, 2);
});

test('an old daily digest without a manifest can be supplemented without replacing its assessment', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const issue = '2026-12-11';
  const original = prepareDailyPublication(db, ...batch(issue, [[paper, 'v1']]));
  importDigests(db, { schemaVersion: 1, id: 'daily-collector', source: 'daily-collector', entries: original });
  const prior = getReport(db, issue);
  const supplement = batch(issue, [[other, 'v1']]);
  assert.equal(publishDaily(db, ...supplement).linked, 1);
  assert.equal(publishDaily(db, ...supplement).linked, 0);
  assert.equal(getReport(db, issue).runId, prior.runId);
  assert.equal(getReport(db, issue).items.length, 2);
  assert.deepEqual(getReport(db, issue).items[0], prior.items[0]);
  supplement[1].entries[0].title = '对同一清单的不同评审';
  assert.throws(() => publishDaily(db, ...supplement), /changed under the same import ID/);
});
