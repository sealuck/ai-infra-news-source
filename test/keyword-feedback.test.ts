import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { importDigests } from '../src/app/import-digests.js';
import { archivedPaperSample } from '../src/app/keyword-feedback.js';
import { decide } from '../src/app/review.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

function paper(id: string, version = 'v1', title = 'Optimizing GPU kernels ' + id, abstract = 'We tune kernels in ' + version) {
  const issue = version === 'v10' ? '2026-12-11' : '2026-12-10';
  return {
    eventId: 'arxiv:' + id, revisionKey: version, eventKind: 'paper', topicId: 'compiler/mlir',
    title: '本地标题', reasonToRead: '本地推荐理由', targets: [], references: [], reports: [{ issue, section: 'new' }],
    summary: { digest: '本地简评', originalAbstract: 'Unverified text', abstractTranslation: '摘要译文' },
    primary: { source: 'arxiv', scope: 'cs.PL', externalId: id, revisionKey: version, url: 'https://arxiv.org/abs/' + id + version,
      published: { precision: 'instant', utc: issueWindow(issue).from }, submitted: null,
      payload: { title, abstract, authors: ['Example Author'] } },
  };
}

function fixture(t: TestContext, entries: unknown[]) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  importDigests(db, { schemaVersion: 1, id: 'keyword-feedback', source: 'test', entries });
  const set = (entry: { eventId: string; revisionKey: string }, action: 'archive' | 'restore' = 'archive') => {
    const row = db.prepare('SELECT i.id, i.state_version, r.id AS revision FROM review_item i JOIN event_revision r ON r.id=i.revision_id '
      + 'WHERE r.event_id=? AND r.revision_key=?').get(entry.eventId, entry.revisionKey)!;
    decide(db, { itemId: String(row.id), action, expectedVersion: Number(row.state_version), requestId: action + row.state_version,
      note: 'Private archive note' });
    return row.revision;
  };
  return { db, set };
}

test('only an active archive decision for a paper supplies feedback, including after re-archiving', t => {
  const article = paper('2611.20101');
  const release = { ...article, eventId: 'github-release:example@1', eventKind: 'release', revisionKey: '1',
    primary: { ...article.primary, source: 'github-release', scope: 'example', revisionKey: '1', externalId: 'example@1',
      url: 'https://github.com/example/compiler/releases/tag/v1' } };
  const { db, set } = fixture(t, [article, release, paper('2611.20102')]);
  set(release);
  assert.deepEqual(archivedPaperSample(db), []);
  set(article);
  const expected = [{ id: '2611.20101v1', title: article.primary.payload.title, abstract: article.primary.payload.abstract }];
  assert.deepEqual(archivedPaperSample(db), expected);
  set(article, 'restore');
  assert.equal(db.prepare('SELECT count(*) AS n FROM archive_entry').get()?.n, 2);
  assert.deepEqual(archivedPaperSample(db), []);
  set(article);
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(archivedPaperSample(db), expected);
});

test('one vote per paper uses the highest currently archived numeric version and deduplicates repeat titles', t => {
  const earlier = paper('2611.20101', 'v2');
  const later = paper('2611.20101', 'v10');
  const duplicate = paper('2611.20102', 'v1', 'OPTIMIZING    GPU kernels 2611.20101');
  const { db, set } = fixture(t, [earlier, later, duplicate]);
  set(earlier);
  set(duplicate);
  assert.deepEqual(archivedPaperSample(db).map(row => row.id), ['2611.20101v2']);
  set(later);
  assert.deepEqual(archivedPaperSample(db), [{ id: '2611.20101v10', title: later.primary.payload.title,
    abstract: later.primary.payload.abstract }]);
  set(later, 'restore');
  assert.deepEqual(archivedPaperSample(db).map(row => row.id), ['2611.20101v2']);
});

test('an abstract can only be recovered from the matching reading, never an edited summary or another source', t => {
  const article = paper('2611.20101', 'v1', 'GPU kernel compilation', '  ');
  const { db, set } = fixture(t, [article]);
  const revision = set(article);
  assert.deepEqual(archivedPaperSample(db), []);
  const metadata = (title: string) => db.prepare('INSERT OR REPLACE INTO paper_reading(revision_id, evidence_json) VALUES (?, ?)')
    .run(revision, JSON.stringify({ metadata: { title, abstract: 'A recovered abstract.' } }));
  metadata('A different article');
  assert.deepEqual(archivedPaperSample(db), []);
  metadata(article.primary.payload.title);
  assert.deepEqual(archivedPaperSample(db), [{ id: '2611.20101v1', title: article.primary.payload.title, abstract: 'A recovered abstract.' }]);
  db.prepare('DELETE FROM revision_evidence WHERE revision_id=?').run(revision);
  assert.deepEqual(archivedPaperSample(db), []);
});

test('a mismatched arXiv ID, source revision or version link is never accepted', t => {
  const papers = [paper('2611.20101'), paper('2611.20102'), paper('2611.20103')];
  const { db, set } = fixture(t, papers);
  for (const entry of papers) set(entry);
  assert.equal(archivedPaperSample(db).length, 3);
  db.exec("UPDATE source_record SET external_id='2611.20199' WHERE external_id='2611.20101';"
    + "UPDATE source_record SET revision_key='v2' WHERE external_id='2611.20102';"
    + "UPDATE source_record SET canonical_url='https://arxiv.org/abs/2611.20103v2' WHERE external_id='2611.20103';");
  assert.deepEqual(archivedPaperSample(db), []);
});
