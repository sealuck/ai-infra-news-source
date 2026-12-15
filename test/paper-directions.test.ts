import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { applySetup, saveSetupDraft, setupKeywordChoice, setupSelection, setupSnapshot } from '../src/app/collection-setup.js';
import { seedDatabase } from '../src/app/config.js';
import { configuredSources } from '../src/app/daily.js';
import { importDigests } from '../src/app/import-digests.js';
import { loadPaperInterests, matchPaperInterest, paperDirections, savePaperTopic, setupPaperTopic } from '../src/app/paper-interests.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { listItems, listTopics } from '../src/app/queries.js';
import { collectInterestPapers } from '../src/collectors/paper-search.js';
import { hash } from '../src/core/json.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';
import { settingsPage } from '../src/web/settings.js';

const name = 'kernel generation for NPUs';
const reference = { id: '2610.31034v1', title: 'A source paper for operator development' };
const keywords = [['coding agent', 'kernel'], ['kernel evolution', 'Ascend']].map(([term, context]) => ({
  term: name, rule: { terms: [term], requiresAny: [context] }, aliases: [], validated: true, independent: 3,
}));
function fixture(t: TestContext, file = ':memory:') {
  const db = openDatabase(file);
  t.after(() => db.close());
  seedDatabase(db);
  return db;
}
function apply(db: DatabaseSync, groups = keywords) {
  const snapshot = setupSnapshot(db);
  saveSetupDraft(db, 'directions', setupSelection(snapshot), {
    keywords: groups, checked: [{ paper: reference }], suggestedRepositories: [], discoveryCoverage: [],
  } as unknown as Parameters<typeof saveSetupDraft>[3]);
  applySetup(db, new URLSearchParams([['version', snapshot.version], ['setupDraft', 'directions'],
    ...groups.map((item): [string, string] => ['keyword', setupKeywordChoice(item)])]));
}
const get = (db: DatabaseSync) => paperDirections(db).find(item => item.label === name)!;
const html = (db: DatabaseSync) => settingsPage(db, new URLSearchParams({ tab: 'papers' }));

test('one direction with two rules has one name, independent contexts and a shared history filter', t => {
  const db = fixture(t);
  apply(db);
  const group = get(db);
  const [a, b] = group.rules;
  assert.equal(group.rules.length, 2);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(a.references, [reference]);
  assert.deepEqual(b.references, [reference]);
  assert.equal(html(db).split('<strong>' + name + '</strong>').length, 2);
  assert(!html(db).includes(name + '（2）'));
  assert.equal(listTopics(db).filter(item => item.label === name).length, 1);
  const narrowed = { ...loadPaperInterests(db), topics: group.rules };
  const hits = (title: string, abstract = '') => matchPaperInterest({ title, abstract }, narrowed).topics;
  assert.deepEqual(hits('Coding agent for GPU kernels'), [a.id]);
  assert.deepEqual(hits('Kernel evolution on Ascend'), [b.id]);
  assert.deepEqual(hits('Coding agent for Ascend'), []);
  assert.deepEqual(hits('Coding agent', 'We support kernel evolution.'), []);
  assert.deepEqual(hits(name), []);
  assert.deepEqual(hits('Coding agent for kernel evolution on Ascend'), [a.id, b.id]);
  apply(db);
  assert.deepEqual(get(db), group);
});

test('RSS reads both groups and does not mix the keyword of one with the context of another', async t => {
  const db = fixture(t);
  apply(db, [keywords[0]]);
  apply(db, [keywords[1]]);
  assert.equal(get(db).rules.length, 2);
  const interests = configuredSources(db).paperTracking!.interests;
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const titles = ['Coding agent for GPU kernels', 'Kernel evolution on Ascend', 'Coding agent for Ascend'];
  const rss = '<rss><channel><pubDate>Tue, 24 Nov 2026 00:00:00 +0000</pubDate>' + titles.map((title, i) =>
    '<item><guid>oai:arXiv.org:2611.1000' + i + 'v1</guid><title>' + title + '</title>'
    + '<description>Abstract: We present a new method.</description></item>').join('') + '</channel></rss>';
  const requested: string[] = [];
  const result = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, issueWindow('2026-11-24'), undefined, async url => {
    if (url.includes('rss.arxiv.org')) return rss;
    const ids = new URL(url).searchParams.get('id_list')!.split(',');
    requested.push(...ids);
    return '<feed><opensearch:totalResults>' + ids.length + '</opensearch:totalResults>' + ids.map(id =>
      '<entry><id>https://arxiv.org/abs/' + id + '</id><title>' + titles[Number(id[9])]
      + '</title><summary>We present a new method.</summary><author><name>Example Author</name></author>'
      + '<published>2026-11-23T12:00:00Z</published><updated>2026-11-23T12:00:00Z</updated></entry>').join('') + '</feed>';
  });
  assert.deepEqual(requested.sort(), ['2611.10000v1', '2611.10001v1']);
  assert.deepEqual(result.records.map(row => row.externalId).sort(), ['2611.10000', '2611.10001']);
});

test('adding, pausing, editing and re-enabling a group through HTTP preserves its siblings and checks stale versions', async t => {
  const db = fixture(t);
  const server = createReviewServer(db, 0, { enrichWatchAuthors: false, paperKeywordHistory: async checks => ({
    papers: new Map(checks.map(check => [check.label, [1, 2, 3].map(index => ({
      id: '9901.5432' + index, title: check.terms[0] + ' for ' + check.context[0] + ' study ' + index, abstract: 'We present a model.',
    }))])), incomplete: false,
  }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const save = async (fields: Record<string, string>, status = 303) => {
    const response = await fetch(origin + '/configure?tab=papers', { method: 'POST', headers: { Origin: origin },
      body: new URLSearchParams(fields), redirect: 'manual' });
    const text = await response.text();
    assert.equal(response.status, status, text.match(/role="alert">([^<]+)/)?.[1]);
    return response.headers.get('location') ?? '';
  };
  try {
    await save({ label: name, terms: 'coding agent', requiresAny: 'kernel' });
    const { id, rules: [first] } = get(db);
    assert.equal(db.prepare('SELECT parent_id FROM topic WHERE id = ?').get(id)?.parent_id, setupPaperTopic);
    const added = await save({ directionId: id, terms: 'kernel evolution', requiresAny: 'Ascend' });
    const second = get(db).rules[1];
    assert(added.includes(encodeURIComponent(second.id)));
    const expanded = await (await fetch(origin + added)).text();
    assert(expanded.includes('id="paper-' + id + '" name="paper-editor" open'));
    assert(expanded.includes('id="paper-' + second.id + '"'));
    await save({ id: second.id, version: hash(second), action: 'disable' });
    const disabled = get(db).rules[1];
    assert(!disabled.enabled);
    assert(html(db).includes('value="enable">启用'));
    await save({ id: second.id, version: hash(second), action: 'remove' }, 400);
    await save({ id: second.id, version: hash(disabled), terms: 'kernel evolution', requiresAny: 'CANN' });
    const edited = get(db).rules[1];
    assert(!edited.enabled);
    const enable = { id: second.id, version: hash(edited), action: 'enable' };
    assert.throws(() => savePaperTopic(db, new URLSearchParams(enable)), /验证/);
    await save(enable);
    assert.deepEqual(get(db).rules, [first, { ...second, requiresAny: ['CANN'] }]);
    const removed = await save({ id: first.id, version: hash(first), action: 'remove' });
    assert(removed.includes('direction=' + encodeURIComponent(id)));
    assert.equal(get(db).rules.length, 1);
    assert.equal(get(db).id, id);
    const remaining = get(db).rules[0];
    await save({ id: remaining.id, version: hash(remaining), action: 'remove' });
    assert.equal(get(db), undefined);
    await save({ directionId: id, terms: 'new rule', requiresAny: 'Ascend' }, 400);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('removing a rule leaves historical topic links and the public selector intact without sharing settings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'grouped-paper-topics-'));
  const file = join(dir, 'fixture.sqlite');
  const db = fixture(t, file);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  apply(db);
  const original = get(db);
  const issue = '2026-11-24';
  importDigests(db, { schemaVersion: 1, id: 'group-history', source: 'test',
    entries: original.rules.map(({ id }, i) => ({
      eventId: 'github-release:demo@' + i, eventKind: 'release', revisionKey: '1', topicId: id,
      title: '研究进展 ' + i, reasonToRead: '保留方向', targets: [], summary: { digest: '核验历史' },
      reports: [{ issue, section: 'new' }], references: [],
      primary: { source: 'github-release', scope: 'demo', externalId: 'demo@' + i, revisionKey: '1',
        url: 'https://github.com/example/demo/releases/tag/v' + i, published: { precision: 'instant', utc: issueWindow(issue).from },
        submitted: null, payload: {} },
    })) });
  const second = original.rules[1];
  savePaperTopic(db, new URLSearchParams({ id: second.id, version: hash(second), action: 'remove' }));
  seedDatabase(db);
  assert.deepEqual(get(db).rules, [original.rules[0]]);
  const check = (source: DatabaseSync) => {
    assert.equal(listTopics(source).filter(row => row.label === name).length, 1);
    assert.deepEqual(listItems(source, 'current', { topic: original.id }).map(item => item.topic_id).sort(),
      original.rules.map(rule => rule.id).sort());
    assert.equal(source.prepare('PRAGMA foreign_key_check').all().length, 0);
  };
  check(db);
  for (const includeArchives of [true, false]) {
    const snapshot = publicSnapshot(file, issue, issue, { includeArchives });
    try {
      check(snapshot);
      assert.equal(snapshot.prepare('SELECT count(*) n FROM paper_topic_setting').get()?.n, 0);
    } finally { snapshot.close(); }
  }
});

test('legacy duplicate labels only yield suggestions, and a disabled legacy rule stays deleted', t => {
  const db = fixture(t);
  for (const [id, label, enabled] of [['one', name, true], ['two', name + '（2）', true], ['three', 'Old Direction', false]]) {
    db.prepare("INSERT INTO topic VALUES (?, 'compiler', ?)").run(String(id), String(label));
    db.prepare('INSERT INTO paper_topic_setting VALUES (?,?)').run(String(id), JSON.stringify({ enabled, terms: [id] }));
  }
  assert.equal(paperDirections(db).filter(item => item.label.startsWith(name)).length, 2);
  const page = html(db);
  assert(page.includes('可考虑将「' + name + '（2）」'));
  assert(!page.includes('Old Direction'));
  assert.equal(db.prepare('SELECT count(*) n FROM paper_direction_rule').get()?.n, 0);
});
