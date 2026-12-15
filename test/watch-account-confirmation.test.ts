import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { applySetup, saveSetupDraft, setupSelection, setupSnapshot } from '../src/app/collection-setup.js';
import { seedDatabase } from '../src/app/config.js';
import { configuredSources } from '../src/app/daily.js';
import { importDigests } from '../src/app/import-digests.js';
import { listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { decideWatchProposal, listWatchProposals } from '../src/app/watch-proposals.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const author = 'Research Example';
const paper = '2610.31034';
const issue = '2026-11-24';
function fixture(t: TestContext) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  return db;
}
function requestAccount(db: DatabaseSync, handle = 'fresh_handle', id = paper) {
  const snapshot = setupSnapshot(db);
  const account = { name: author, kind: 'person', handle, verified: false,
    evidence: [{ title: 'Compiler work', url: 'https://arxiv.org/abs/' + id }] };
  saveSetupDraft(db, 'account', setupSelection(snapshot), {
    keywords: [], checked: [], socialAccounts: [account], suggestedRepositories: [], discoveryCoverage: [],
  } as unknown as Parameters<typeof saveSetupDraft>[3]);
  const applied = applySetup(db, new URLSearchParams({ version: snapshot.version, setupDraft: 'account', newAuthor: author + ' | @' + handle }));
  assert.equal(applied.pendingAccounts, 1);
  return listWatchProposals(db).find(item => item.pendingX?.handle === handle)!.id;
}
function archive(db: DatabaseSync, id = paper) {
  importDigests(db, { schemaVersion: 1, id: 'watch-order', source: 'test', entries: [{
    eventId: 'arxiv:' + id, eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler',
    title: '编译器论文', reasonToRead: '复核署名', targets: [], summary: { digest: '编译过程' },
    reports: [{ issue, section: 'new' }], references: [],
    primary: { source: 'arxiv', scope: id, externalId: id, revisionKey: 'v1',
      url: 'https://arxiv.org/abs/' + id + 'v1', published: { precision: 'instant', utc: issueWindow(issue).from },
      submitted: null, payload: { authors: [author], title: 'Compiler work', abstract: 'We present an MLIR compiler.' } },
  }] });
  const row = listItems(db, 'pending').find(item => item.event_id === 'arxiv:' + id)!;
  decide(db, { action: 'archive', itemId: row.id, expectedVersion: 0, requestId: 'archive-' + id });
  return listWatchProposals(db).find(item => item.itemId === row.id && item.paperName === author)!.id;
}

const targets = (db: DatabaseSync) => db.prepare('SELECT * FROM watch_target WHERE name = ?').all(author);
const xAccounts = (db: DatabaseSync) => configuredSources(db).accounts.filter(handle => handle.endsWith('_handle'));
const papers = (db: DatabaseSync) => configuredSources(db).paperTracking!.authors.filter(name => name === author);

for (const enabled of [false, true]) test('a new account cannot replace or activate a different ' + (enabled ? 'active' : 'paused') + ' X identity on the same author', t => {
  const db = fixture(t);
  db.prepare("INSERT INTO watch_target (id,kind,name,tracking_enabled) VALUES ('example','person',?,?)").run(author, Number(enabled));
  db.prepare("INSERT INTO watch_target_setting(target_id,arxiv_name,arxiv_paper_id,arxiv_enabled) VALUES ('example',?,?,1)").run(author, paper);
  db.prepare("INSERT INTO watch_identifier (target_id,namespace,value,source_url) VALUES ('example','x','prior_handle','https://x.com/prior_handle')").run();
  const before = configuredSources(db);
  const proposal = requestAccount(db);
  assert.deepEqual(configuredSources(db), before);
  assert.throws(() => decideWatchProposal(db, proposal, 'confirm-x'), /手动核对/);
  assert.deepEqual(configuredSources(db), before);
  assert.deepEqual(papers(db), [author]);
  assert.deepEqual(xAccounts(db), enabled ? ['prior_handle'] : []);
  assert.deepEqual(db.prepare("SELECT value FROM watch_identifier WHERE target_id = 'example' AND namespace = 'x'").all()
    .map(row => row.value), ['prior_handle']);
  assert.equal(db.prepare('SELECT state FROM watch_proposal WHERE id = ?').get(proposal)?.state, 'pending');
});

for (const order of ['archive-first', 'account-first', 'account-before-archive']) test('manual X confirmation and a verified byline attach to the same author, ' + order, t => {
  const db = fixture(t);
  const proposal = requestAccount(db);
  const candidate = order === 'account-before-archive' ? undefined : archive(db);
  if (order === 'archive-first') {
    decideWatchProposal(db, candidate, 'approve');
    assert.deepEqual(papers(db), [author]);
    assert.deepEqual(xAccounts(db), []);
  }
  decideWatchProposal(db, proposal, 'confirm-x');
  assert.deepEqual(xAccounts(db), ['fresh_handle']);
  if (order !== 'archive-first') {
    assert.deepEqual(papers(db), []);
    decideWatchProposal(db, candidate ?? archive(db), 'approve');
  }
  assert.deepEqual(papers(db), [author]);
  assert.deepEqual(xAccounts(db), ['fresh_handle']);
  assert.equal(targets(db).length, 1);
  assert.throws(() => decideWatchProposal(db, proposal, 'confirm-x'), /已处理/);
});

test('another X proposal cannot create a duplicate from the same source after the first was confirmed', t => {
  const db = fixture(t);
  decideWatchProposal(db, requestAccount(db), 'confirm-x');
  const other = requestAccount(db, 'second_handle');
  assert.throws(() => decideWatchProposal(db, other, 'confirm-x'), /手动核对/);
  assert.equal(targets(db).length, 1);
  assert.deepEqual(xAccounts(db), ['fresh_handle']);
  assert.deepEqual(papers(db), []);
});

test('confirming only X keeps an intentionally paused arXiv subscription disabled', t => {
  const db = fixture(t);
  db.prepare("INSERT INTO watch_target (id,kind,name,tracking_enabled) VALUES ('paused','person',?,0)").run(author);
  db.prepare("INSERT INTO watch_target_setting(target_id,arxiv_name,arxiv_paper_id,arxiv_enabled) VALUES ('paused',?,?,0)").run(author, paper);
  decideWatchProposal(db, requestAccount(db), 'confirm-x');
  assert.equal(targets(db).length, 1);
  assert.deepEqual(xAccounts(db), ['fresh_handle']);
  assert.deepEqual(papers(db), []);
  assert.equal(db.prepare("SELECT arxiv_enabled FROM watch_target_setting WHERE target_id='paused'").get()?.arxiv_enabled, 0);
});

test('the same name on an unrelated paper does not establish that two people are the same', t => {
  const db = fixture(t);
  decideWatchProposal(db, requestAccount(db), 'confirm-x');
  decideWatchProposal(db, archive(db, '2610.31035'), 'approve');
  assert.equal(targets(db).length, 2);
  assert.deepEqual(xAccounts(db), ['fresh_handle']);
  assert.deepEqual(papers(db), [author]);
});
