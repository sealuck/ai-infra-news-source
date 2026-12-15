import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { getEvent, getReport, historyFilters, listHistoryPage, listItems } from '../src/app/queries.js';
import { importDigests } from '../src/app/import-digests.js';
import { replay } from '../src/app/replay.js';
import { decide } from '../src/app/review.js';
import { loadFixture } from '../src/collectors/replay.js';
import { issueWindow, sectionFor } from '../src/core/time.js';
import { openDatabase, root } from '../src/db/connection.js';
import { readJson } from '../src/core/json.js';

const fixture = loadFixture();
const first = '2026-11-23';
const second = '2026-11-24';

function inMemory(body: (db: DatabaseSync) => void) {
  const db = openDatabase(':memory:');
  try { body(db); } finally { db.close(); }
}

function count(db: DatabaseSync, statement: string) {
  return db.prepare(statement).get()?.n;
}

test('Beijing issues exclude their 09:00 cutoff, and date precision stays date-only', () => {
  const w = issueWindow(first);
  assert.equal(w.from, '2026-11-22T01:00:00.000Z');
  assert.equal(w.until, '2026-11-23T01:00:00.000Z');
  assert.equal(sectionFor({ precision: 'instant', utc: w.from }, w), 'new');
  assert.equal(sectionFor({ precision: 'instant', utc: '2026-11-23T00:59:59.999Z' }, w), 'new');
  assert.equal(sectionFor({ precision: 'instant', utc: w.until }, w), 'future');
  assert.equal(sectionFor({ precision: 'instant', utc: w.until }, issueWindow(second)), 'new');
  assert.equal(sectionFor({ precision: 'date', calendarDate: first }, w), 'recent');
  assert.throws(() => issueWindow('2026-02-30'), /Invalid calendar date/);
});

test('the first 13:00 edition starts at the last 09:00 cutoff', () => {
  const prior = issueWindow('2026-12-02');
  const transition = issueWindow('2026-12-03');
  const regular = issueWindow('2026-12-04');
  assert.equal(prior.until, '2026-12-02T01:00:00.000Z');
  assert.equal(transition.from, prior.until);
  assert.equal(transition.until, '2026-12-03T05:00:00.000Z');
  assert.equal(regular.from, transition.until);
  assert.equal(regular.until, '2026-12-04T05:00:00.000Z');
  assert.equal(sectionFor({ precision: 'instant', utc: transition.from }, transition), 'new');
  assert.equal(sectionFor({ precision: 'instant', utc: transition.until }, transition), 'future');
});

test('historical replay deduplicates identical capture and groups GitHub, npm and author X', () => inMemory(db => {
  const report = replay(db, fixture, first);
  assert.equal(report.items.length, 4);
  assert.equal(report.items.filter(item => item.event_id === 'wllama-4').length, 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM source_record'), 7);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM source_observation'), 7);
  assert.equal(getEvent(db, 'wllama-4').evidence.length, 3);
  assert.deepEqual(getEvent(db, 'wllama-4').firstPublished, { precision: 'instant', utc: '2026-11-22T18:57:34.916Z' });
  assert.equal(getEvent(db, 'llama-token-aware-parsing').evidence.length, 2);
  const paper = getEvent(db, 'tenon');
  assert.deepEqual(paper.firstPublished, { precision: 'unknown' });
  assert.deepEqual(paper.evidence[0].submitted, { precision: 'instant', utc: '2026-11-19T07:23:03.000Z' });
  assert.equal(report.items.find(item => item.event_id === 'tenon')?.section, 'recent');
  assert(report.coverage.some(row => row.status === 'failed' && row.error));
  assert.deepEqual(replay(db, fixture, first), report);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM review_item'), 4);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM schema_migration'),
    readdirSync(join(root, 'src/db/migrations')).filter(name => /^\d+_.*\.sql$/.test(name)).length);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}));

test('late attribution enriches an existing event across issues without another review item', () => inMemory(db => {
  replay(db, fixture, first);
  const newReport = replay(db, fixture, second);
  assert.equal(newReport.items.length, 0);
  assert.equal(getEvent(db, 'wllama-4').evidence.length, 4);
  assert.equal(getEvent(db, 'wllama-4').revisions.length, 1);
  assert.equal(listItems(db, 'pending').length, 4);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM source_record'), 8);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM source_observation'), 9);
  assert.deepEqual(replay(db, fixture, second), newReport);
}));

test('unarchived editions roll into searchable history, including legacy skips', () => inMemory(db => {
  replay(db, fixture, first);
  const dateRange = { from: '2026-11-20', through: second };
  assert.equal(listItems(db, 'current').length, 4);
  assert.deepEqual(listItems(db, 'history', dateRange), []);
  const oldSkip = getEvent(db, 'wllama-4').revisions[0].item_id;
  db.prepare("UPDATE review_item SET state = 'skipped', state_version = 1 WHERE id = ?").run(oldSkip);
  assert.equal(listItems(db, 'current').length, 3);
  assert.equal(listItems(db, 'history', dateRange)[0].event_id, 'wllama-4');

  replay(db, fixture, second);
  assert.deepEqual(listItems(db, 'current'), []);
  assert.equal(listItems(db, 'history', dateRange).length, 4);
  const [match] = listItems(db, 'history', { ...dateRange, topic: 'compiler', keyword: 'tenon' });
  assert.equal(match.event_id, 'tenon');
  assert.equal(match.included_on, first);
  assert.deepEqual(listItems(db, 'history', historyFilters({}, 3, '2027-02-24')), []);
  assert.equal(listItems(db, 'history', historyFilters({}, 4, '2027-02-24')).length, 4);
  assert.equal(historyFilters({}, 3, '2027-05-31').from, '2027-02-28');

  assert.equal(decide(db, { itemId: oldSkip, action: 'archive', expectedVersion: 1, requestId: 'archive-old-skip' }).state, 'archived');
  assert.equal(listItems(db, 'history', dateRange).length, 3);
  decide(db, { itemId: oldSkip, action: 'restore', expectedVersion: 2, requestId: 'restore-archive' });
  assert.equal(listItems(db, 'history', dateRange).length, 4);
  assert.deepEqual(listItems(db, 'current'), []);
}));

test('digest import preserves edition membership and does not duplicate entries', () => inMemory(db => {
  const input = readJson(join(root, 'inputs', 'digests-2026-11-16-to-23.json'));
  const first = importDigests(db, input);
  assert.equal(first.created, 70);
  assert.equal(first.linked, 77);
  assert.equal(getReport(db, '2026-11-23').items.length, 13);
  assert.equal(listItems(db, 'pending').length, 70);
  const current = listItems(db, 'current');
  assert.equal(current.length, 13);
  assert(current.some(item => item.event_id === 'arxiv:2611.26268' && item.topic_id === 'runtime'));
  const range = historyFilters({}, 3, '2026-11-23');
  assert.equal(listItems(db, 'history', range).length, 57);
  const vllm = getEvent(db, 'github-release:vllm-project/vllm@v0.34.0');
  assert.equal(vllm.revisions.length, 1);
  assert.equal(vllm.reports.length, 3);
  for (const publicEditions of [false, true]) {
    const history = (from: string, through: string) => listHistoryPage(db, { from, through, publicEditions })
      .rows.filter(row => row.event_id === 'github-release:vllm-project/vllm@v0.34.0')
      .map(row => [row.included_on, row.report_section]);
    assert.deepEqual(history('2026-11-18', '2026-11-18'), [['2026-11-18', 'recent']]);
    assert.deepEqual(history('2026-11-17', '2026-11-19'), [['2026-11-17', 'new']]);
  }
  assert.deepEqual(listItems(db, 'pending', { project: 'digest:project|arknife' }), []);
  assert.deepEqual(listItems(db, 'pending', { project: 'digest:project|kernelopt' }).map(item => item.event_id), ['arxiv:2609.30059']);
  assert.deepEqual(listItems(db, 'pending', { project: 'digest:project|obaleth' }).map(item => item.event_id), ['arxiv:2611.18145']);
  const second = importDigests(db, input);
  assert.equal(second.created, 0);
  assert.equal(second.linked, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}));

test('material revision links its predecessor, and invalid replay is atomic', () => inMemory(db => {
  replay(db, fixture, first);
  const scenario = structuredClone(fixture);
  const initial = scenario.issues[first].decisions.find(item => item.kind === 'new_event' && item.eventId === 'wllama-4');
  assert(initial?.kind === 'new_event');
  const revision = {
    ...initial, kind: 'material_revision' as const, revisionKey: 'test-v2',
    previousKey: 'missing', title: 'Synthetic material revision for the test',
    evidence: ['wllamaFollowup'],
  };
  scenario.issues[second].decisions = [revision];
  assert.throws(() => replay(db, scenario, second), /current predecessor/);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM run'), 1);
  assert.equal(getEvent(db, 'wllama-4').evidence.length, 3);
  assert.throws(() => getReport(db, second), /No offline report/);

  revision.previousKey = 'initial';
  replay(db, scenario, second);
  const revisions = getEvent(db, 'wllama-4').revisions;
  assert.equal(revisions.length, 2);
  assert.equal(revisions[1].previous_revision_id, revisions[0].id);
  assert.equal(listItems(db, 'pending').length, 5);
  assert.throws(() => replay(db, fixture, second), /different fixture, evidence or assessment/);
}));

test('a later assessment cannot reuse a revision key with a changed summary', () => inMemory(db => {
  replay(db, fixture, first);
  const scenario = structuredClone(fixture);
  const original = scenario.issues[first].decisions.find(item => item.kind === 'new_event' && item.eventId === 'wllama-4');
  assert(original?.kind === 'new_event');
  scenario.issues[second].decisions = [{ ...original, summary: { change: 'Different claim' }, evidence: ['wllamaRelease'] }];
  assert.throws(() => replay(db, scenario, second), /Revision key already has another summary/);
  assert.equal(getEvent(db, 'wllama-4').revisions.length, 1);
  assert.throws(() => getReport(db, second), /No offline report/);
}));

test('topic trees include descendants and intersect date, author, organization and project', () => inMemory(db => {
  replay(db, fixture, first);
  const ids = (filters: Parameters<typeof listItems>[2]) => listItems(db, 'pending', filters).map(item => item.event_id);
  assert.deepEqual(new Set(ids({ topic: 'compiler' })), new Set(['helion-metal-register-matmul', 'tenon']));
  assert.deepEqual(ids({ topic: 'compiler/codegen' }), ['helion-metal-register-matmul']);
  assert.deepEqual(ids({ topic: 'compiler/lowering', author: 'niansong-zhang', organization: 'cornell' }), ['tenon']);
  const match = { topic: 'compiler', organization: 'pytorch', project: 'helion', from: first, through: first };
  assert.deepEqual(ids(match), ['helion-metal-register-matmul']);
  assert.deepEqual(ids({ ...match, from: second, through: second }), []);
  assert.deepEqual(ids({ topic: 'compiler/scheduling' }), []);
  assert.throws(() => ids({ topic: 'compiler/typo' }), /Unknown topic/);
}));

test('archive is idempotent, rejects stale decisions and survives reopening the file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ai-infra-replay-'));
  const path = join(directory, 'replay.sqlite');
  let db = openDatabase(path);
  try {
    replay(db, fixture, first);
    const [item] = listItems(db, 'pending', { topic: 'compiler/lowering' });
    const request = { itemId: item.id, action: 'archive' as const, expectedVersion: item.state_version,
      requestId: 'archive-tenon-offline', note: 'Read the layout algebra section' };
    const result = decide(db, request, '2026-11-23T01:35:00Z');
    assert.deepEqual(decide(db, request), result);
    assert.throws(() => decide(db, { ...request, note: 'Different' }), /different input/);
    assert.throws(() => decide(db, { ...request, requestId: 'stale' }), /Stale review version/);
    db.close();
    db = openDatabase(path);
    seedDatabase(db);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM review_decision'), 1);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM archive_entry'), 1);
    const [archived] = listItems(db, 'archived', { topic: 'compiler', organization: 'cornell', from: first, through: first });
    assert.equal(archived.event_id, 'tenon');
    const snapshot = archived.snapshot as { note: string; evidence: { url: string }[] };
    assert.equal(snapshot.note, request.note);
    assert.equal(snapshot.evidence[0].url, 'https://arxiv.org/abs/2611.25636');
    assert.equal(getEvent(db, 'tenon').revisions[0].state, 'archived');
    assert.equal(getReport(db, first).items.find(entry => entry.event_id === 'tenon')?.state, 'archived');
    assert.equal(listItems(db, 'pending').length, 3);
  } finally {
    db.close();
    for (const suffix of ['', '-shm', '-wal']) rmSync(path + suffix, { force: true });
    rmdirSync(directory);
  }
});
