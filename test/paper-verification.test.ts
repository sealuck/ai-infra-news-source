import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/connection.js';
import { importDigests } from '../src/app/import-digests.js';
import { enrichPaperReadings, paperVerificationStatus, readPaperReading } from '../src/app/paper-reading.js';
import { listItems } from '../src/app/queries.js';
import { saveEntry } from '../src/app/entries.js';
import { readingCards } from '../src/web/workspace.js';
import { paperBylines } from '../src/app/llm-assessment.js';

test('the first five timed out bylines cannot starve later editorial candidates', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const papers = Array.from({ length: 10 }, (_, index) => {
    const externalId = '2612.' + (11000 + index);
    return { externalId, source: 'arxiv', scope: 'cs.PL', revisionKey: 'v1',
      published: { precision: 'unknown' as const }, submitted: null, url: 'https://arxiv.org/abs/' + externalId + 'v1',
      payload: { authors: ['Jane Compiler'] } };
  });
  let attempts = 0;
  let waits = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++attempts <= 5) throw new DOMException('timeout', 'TimeoutError');
    return new Response('<article class="ltx_document"><div class="ltx_creator"><span class="ltx_personname">Jane Compiler</span>'
      + '<span class="ltx_affiliation_institution">NVIDIA</span></div></article>');
  });
  const results = await paperBylines(db, papers, async () => { waits++; });
  assert.equal(waits, 9);
  assert.deepEqual([...results.keys()], papers.slice(5).map(p => p.url));
});

test('ten selected papers have separate verification progress and failed sources retry independently', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const issue = '2026-12-08';
  const utc = '2026-12-07T10:00:00.000Z';
  const attempts: string[] = [];
  const ids = Array.from({ length: 10 }, (_, i) => '2612.' + (10000 + i));
  const person = 'Jane Compiler';
  const authorEvidence = { date: '2026-12-07', notes: [], identities: [
    { name: person, authorId: 'https://openalex.org/A54321', paper: 'https://openalex.org/W98765' },
  ] };
  importDigests(db, { schemaVersion: 1, id: 'all-selected', source: 'test', entries: ids.map(id => ({
    eventId: 'arxiv:' + id, eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler/mlir',
    title: 'MLIR for GPU ' + id, reasonToRead: '测试', targets: [], references: [], reports: [{ issue, section: 'new' }],
    summary: { digest: '编译器实现。', authorEvidence },
    primary: { source: 'arxiv', scope: id, externalId: id, revisionKey: 'v1', url: 'https://arxiv.org/abs/' + id + 'v1',
      published: { precision: 'instant', utc }, submitted: null, payload: { title: 'MLIR Compiler ' + id,
        abstract: 'We present an MLIR compiler.', authors: [person], history: [{ version: 'v1', submittedAt: utc }] } },
  })) });
  const [edited] = listItems(db, 'pending');
  saveEntry(db, { eventId: edited.event_id, revisionId: edited.revision_id, version: 0, draft: {
    title: '手动标题', topicId: edited.topic_id, reasonToRead: '测试', sections: { digest: '手动内容' },
    entities: { author: ['Manual Author'], organization: ['Manual Lab'] }, sources: [{ label: '原文', url: 'https://example.org/paper' }],
  } }, 'user');
  let failures = 5;
  t.mock.method(globalThis, 'fetch', async (url: URL | string) => {
    if (String(url).startsWith('https://arxiv.org/pdf/')) return new Response(null, { status: 404 });
    attempts.push(String(url));
    if (failures-- > 0) throw new DOMException('timed out', 'TimeoutError');
    return new Response('<article class="ltx_document"><div class="ltx_creator"><span class="ltx_personname">' + person
      + '</span><span class="ltx_affiliation_institution">NVIDIA</span></div></article>');
  });
  const run = () => enrichPaperReadings(db, undefined, undefined, issue);
  assert.equal(paperVerificationStatus(db, issue).filter(row => row.verification.authors === 'pending').length, 10);
  assert.deepEqual(paperVerificationStatus(db, '2026-12-09'), []);
  assert.equal(attempts.length, 0);
  const initial = await run();
  assert.equal(initial.length, 10);
  assert.equal(attempts.length, 10, 'reuse verified identities without new OpenAlex lookups');
  assert.equal(initial.filter(row => row.retry).length, 5);
  assert.equal(paperVerificationStatus(db, issue).filter(row => row.retryAfter && row.verification.affiliations === 'pending').length, 5);
  assert.deepEqual(await run(), []);
  const status = (id: string) => JSON.parse(String(db.prepare('SELECT evidence_json FROM paper_reading WHERE revision_id=?').get(id)?.evidence_json)).verification;
  for (const row of initial) {
    assert.equal(status(row.revisionId).affiliations, row.retry ? 'pending' : 'verified');
    assert.equal(status(row.revisionId).identities, 'verified');
    assert.equal(status(row.revisionId).awards, 'unmatched');
  }
  db.exec("UPDATE paper_reading SET retry_after_utc='2000-01-01' WHERE retry_after_utc IS NOT NULL");
  const completed = await run();
  assert.deepEqual(completed.map(r => r.revisionId).sort(), initial.filter(r => r.retry).map(r => r.revisionId).sort());
  assert.deepEqual(attempts.slice(10).sort(), attempts.slice(0, 5).sort());
  assert.equal(paperVerificationStatus(db, issue).filter(row => row.version === 'v1' && !row.retryAfter
    && row.verification.affiliations === 'verified').length, 10);
  for (const row of initial) {
    assert.equal(status(row.revisionId).affiliations, 'verified');
    assert.equal(readPaperReading(db, row.revisionId)?.delayed, false);
  }
  const cards = readingCards(db, listItems(db, 'pending'));
  assert.deepEqual(cards.find(row => row.id === edited.id)?.affiliations, ['Manual Lab']);
  assert.equal(cards.filter(row => row.affiliations.includes('NVIDIA')).length, 9);
  assert.deepEqual(await run(), []);
  // A legacy job waiting for the next author lookup still has a usable
  // byline. Reading its progress must neither claim the job nor change it.
  const legacy = initial[0];
  db.prepare(`UPDATE paper_reading SET evidence_json = json_remove(evidence_json, '$.verification'),
    retry_after_utc='2099-01-01T00:00:00.000Z' WHERE revision_id=?`).run(legacy.revisionId);
  const writes = () => db.prepare('SELECT total_changes() AS n').get()?.n;
  const before = writes();
  const restored = paperVerificationStatus(db, issue).find(item => item.eventId === legacy.eventId)!;
  assert.equal(restored.verification.affiliations, 'verified');
  assert.equal(restored.verification.identities, 'verified');
  assert.equal(restored.retryAfter, '2099-01-01T00:00:00.000Z');
  assert.equal(writes(), before);
  assert.equal(attempts.length, 15);
});
