import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/db/connection.js';
import { importDigests } from '../src/app/import-digests.js';
import { listItems, readAssistantEntry } from '../src/app/queries.js';
import { targetOptions, saveEntry } from '../src/app/entries.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { readingCards } from '../src/web/workspace.js';
import { issueWindow } from '../src/core/time.js';

const eventId = 'arxiv:2611.40001';
function add(db: ReturnType<typeof openDatabase>, n: number, names: string[], affiliations: string[]) {
  const issue = '2026-12-0' + (6 + n);
  const primary = { source: 'arxiv', scope: 'cs.PL', externalId: '2611.40001', revisionKey: 'v' + n,
    url: 'https://arxiv.org/abs/2611.40001v' + n, submitted: null, published: { precision: 'instant', utc: issueWindow(issue).from },
    payload: { title: 'MLIR Compiler', abstract: 'We describe a new compiler for MLIR.', authors: names } };
  importDigests(db, { schemaVersion: 1, id: 'edition-' + n, source: 'test', entries: [{
    eventId, eventKind: 'paper', primary, revisionKey: primary.revisionKey, title: 'MLIR 编译器', reasonToRead: '算子编译',
    topicId: 'compiler/mlir', references: [], reports: [{ issue, section: 'new' }], targets: [],
    summary: { digest: '论文摘要', background: { authors: names, affiliations } },
  }] });
  return listItems(db, 'current')[0].revision_id;
}

test('paper names and institution aliases follow the card version, edits and public snapshot without adding watch targets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'byline-'));
  const path = join(dir, 'db.sqlite');
  const db = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const old = add(db, 1, ['Original Person'], ['IBM Research']);
  const count = () => db.prepare('SELECT count(*) AS n FROM watch_target').get()?.n;
  const before = count();
  const pick = (kind: string, name: string) => targetOptions(db, [kind]).find(o => o.name === name)?.id;
  const ibm = pick('organization', 'IBM');
  assert.ok(ibm);
  const id = add(db, 2, ['First Author', 'New Person'], ['Stanford University & NVIDIA', 'Microsoft Research, USA']);
  const author = pick('person', 'New Person');
  assert.ok(author);
  assert.deepEqual(listItems(db, 'current', { author }).map(row => row.revision_id), [id]);
  assert.deepEqual(listItems(db, 'history', { organization: ibm, from: '2026-12-01', through: '2026-12-12' }).map(r => r.revision_id), [old]);
  assert.equal(listItems(db, 'current', { organization: ibm }).length, 0);
  for (const company of ['NVIDIA', 'Microsoft']) {
    const organization = pick('organization', company);
    assert.ok(organization);
    assert.equal(listItems(db, 'current', { organization, author }).length, 1);
  }
  assert.equal(count(), before);
  const reading = { metadata: { authors: ['Third Author', 'First Author'] }, html: { byline: [
    { name: 'Third Author', affiliations: ['Google, USA'] }], sections: [] } };
  db.prepare('INSERT INTO paper_reading VALUES (?, ?, NULL, NULL)').run(id, JSON.stringify(reading));
  assert.equal(listItems(db, 'current', { author }).length, 0);
  assert.deepEqual(readAssistantEntry(db, eventId, id)?.authors, reading.metadata.authors);
  const google = pick('organization', 'Google');
  assert.ok(google);
  assert.deepEqual(readingCards(db, listItems(db, 'current', { organization: google }))[0].authors, reading.metadata.authors);
  saveEntry(db, { eventId, revisionId: id, version: 0, draft: { title: 'MLIR 编辑', topicId: 'compiler/mlir', reasonToRead: '',
    sources: [], sections: {}, entities: { organization: [], author: ['Local Person'] } } }, 'user');
  assert.equal(listItems(db, 'current', { organization: google }).length, 0);
  assert.deepEqual(readAssistantEntry(db, eventId, id)?.authors, ['Local Person']);
  const snapshot = publicSnapshot(path, '2026-12-07', '2026-12-08');
  try {
    assert.ok(!targetOptions(snapshot, ['person']).some(o => o.name === 'Local Person'));
    const org = targetOptions(snapshot, ['organization']).find(o => o.name === 'Google');
    assert.ok(org);
    assert.equal(listItems(snapshot, 'current', { publicEditions: true, organization: org.id }).length, 1);
  } finally { snapshot.close(); }
});

test('confirmed homonyms and unverified signatures are not conflated across versions', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  for (const [i, orcid] of ['0000-0002-1825-0097', '0000-0001-5109-3700', undefined].entries()) {
    const revision = add(db, i + 1, ['Alex Example'], ['NotNVIDIA']);
    const html = { byline: [{ name: 'Alex Example', affiliations: [], orcid }], sections: [] };
    db.prepare('INSERT INTO paper_reading VALUES (?, ?, NULL, NULL)').run(revision, JSON.stringify({ html }));
  }
  const options = targetOptions(db, ['person']).filter(o => o.name.startsWith('Alex Example'));
  assert.equal(options.length, 3);
  for (const author of options) assert.equal(listItems(db, 'pending', { author: author.id }).length, 1);
  assert.equal(listItems(db, 'pending', { organization: 'nvidia' }).length, 0);
});

test('name search uses work-specific identity corrections and does not mistake different identifier systems for homonyms', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const addReading = db.prepare('INSERT INTO paper_reading VALUES (?, ?, NULL, NULL)');
  for (const [n, id] of ['A5161493748', 'A5059293268', undefined].entries()) {
    const name = 'Niansong Zhang';
    const revision = add(db, n + 1, [name], []);
    const data = id ? { authorEvidence: { date: '2026-11-01', notes: [], identities: [{ name,
      authorId: 'https://openalex.org/' + id, paper: 'https://openalex.org/' + (n ? 'W7124680514' : 'W7237262569') }] } }
      : { html: { byline: [{ name, affiliations: [], orcid: '0000-0002-2850-0176' }], sections: [] } };
    addReading.run(revision, JSON.stringify(data));
  }
  const option = targetOptions(db, ['person']).find(o => o.name === 'Niansong Zhang');
  assert.ok(option);
  assert.equal(listItems(db, 'pending', { author: option.id }).length, 3);
});
