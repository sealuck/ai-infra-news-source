import assert from 'node:assert/strict';
import test from 'node:test';
import { awardInsights, summarizeAwards } from '../src/app/award-insights.js';
import { importDigests } from '../src/app/import-digests.js';
import { listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import { settingsPage } from '../src/web/settings.js';
import { awardLists } from '../src/web/award-insights.js';
import { createReviewServer } from '../src/web/server.js';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

const first = 'https://openalex.org/A1';
const other = 'https://openalex.org/A2';
const name = 'Casey Chen';
const record = (venue: string, year: number, ids: string[]) => ({
  venue, year, title: 'Work ' + year, award: 'Best Paper', sourceUrl: 'https://example.org/awards',
  workIndex: 'https://openalex.org/W' + year, authors: [name], matchedAuthors: ids.map(id => ({ name, id })),
});
const paper = (id: string, ids: string[]) => ({
  id, title: 'Paper ' + id, authors: [name], byline: [], evidence: [{ date: '2020-01-01', notes: [],
    identities: ids.map(authorId => ({ name, authorId, paper: 'https://openalex.org/W1' })) }],
});

test('large award lists page independently and only render requested details', () => {
  const items = Array.from({ length: 1000 }, (_, i) => {
    const suffix = String(i + 1).padStart(4, '0');
    const id = 'https://openalex.org/A' + (i + 1);
    const person = 'Author ' + suffix;
    const entry = record('Venue ' + suffix, 2025, [id]);
    entry.authors = [person];
    entry.matchedAuthors[0].name = person;
    entry.title = 'Award work ' + suffix;
    const archived = paper(suffix, [id]);
    archived.authors = [person];
    archived.evidence[0].identities[0].name = person;
    return { entry, archived };
  });
  const stats = summarizeAwards(items.map(x => x.entry), items.map(x => x.archived));
  const render = (q: string) => awardLists(stats, new URLSearchParams(q));
  const firstPage = render('');
  assert.equal(firstPage.match(/class="award-author"/g)?.length, 10);
  assert.doesNotMatch(firstPage, /Author 0006|Venue 0006|Award work|收起|\/events\//);
  assert.match(firstPage, /1 \/ 200/);
  assert.match(firstPage, /跳转/);
  const next = render('authorPage=2&sourcePage=3&author=A6&source=Venue+0011');
  assert.match(next, /Author 0006/);
  assert.match(next, /Award work 0006/);
  assert.match(next, /Award work 0011/);
  assert.doesNotMatch(next, /Award work 0007|Award work 0012/);
  assert.match(next, /sourcePage=3&amp;source=Venue\+0011&amp;authorPage=3#award-author/);
  assert.match(render('authorPage=9999&sourcePage=-1'), /Author 1000/);
  assert.match(render('authorQ=AUTHOR+0999&sourceQ=unknown'), /找到 1 位作者。/);
  assert.match(render('authorQ=AUTHOR+0999&sourceQ=unknown'), /找到 0 个来源。/);
  assert.doesNotMatch(render('authorQ=%22%3E%3Cscript%3E'), /<script>/);
});

test('long paper lists, personal awards and venue works have separate detail pages', () => {
  const stats = summarizeAwards(Array.from({ length: 12 }, (_, i) => record('PLDI', 2026 - i, [first])),
    Array.from({ length: 12 }, (_, i) => paper(String(i), [first])));
  const html = awardLists(stats, new URLSearchParams('author=A1&papersPage=3&awardsPage=2&source=PLDI'));
  assert.equal(html.match(/href="\/events\//g)?.length, 2);
  assert.match(html, /Paper 11/);
  assert.match(html, /Work 2021/);
  assert.match(html, /Work 2026/);
  assert.doesNotMatch(html, /Work 2015|Paper 9/);
});

test('award analysis ranks by distinct archived papers, counts all awards and rejects ambiguous signatures', () => {
  const stats = summarizeAwards([
    record('PLDI', 2026, [first, first]), record('PLDI', 2025, [other]), record('ACM', 2025, [other]),
    record('TRETS', 2024, [other]), record('IEEE TC', 2022, []),
  ], [paper('a', [first]), paper('a', [first]), paper('b', [other]), paper('c', [first]),
    paper('unknown', []), paper('ambiguous', [first, other])]);
  assert.equal(stats.conferences, 1);
  assert.equal(stats.count, 5);
  assert.equal(stats.recipients, 2);
  assert.equal(stats.archived, 5);
  assert.equal(stats.matched, 3);
  assert.deepEqual(stats.authors.map(a => [a.id, a.papers.size, a.awards.length]), [[first, 2, 1], [other, 1, 3]]);
  assert.deepEqual(stats.years, [[2022, 1], [2024, 1], [2025, 2], [2026, 1]]);
  assert.equal(stats.venues[0].authors.size, 2);
  assert.equal(stats.venues[0].works.size, 2);
});

test('a shared award groups archived coauthors once and ranks ahead of larger unrelated venues', () => {
  const shared = record('ASPLOS', 2026, [first]);
  shared.authors.push('Sam Lee');
  shared.matchedAuthors.push({ name: 'Sam Lee', id: other });
  const joint = paper('a', [first]);
  joint.authors.push('Sam Lee');
  joint.evidence[0].identities.push({ name: 'Sam Lee', authorId: other, paper: 'https://openalex.org/W1' });
  const stats = summarizeAwards([shared, record('ICML', 2025, []), record('ICML', 2024, [])], [joint]);
  assert.equal(stats.matched, 1);
  assert.equal(stats.venues[0].venue, 'ASPLOS');
  assert.equal(stats.venues[0].authors.size, 2);
  assert.deepEqual([...stats.venues[0].works.values()].map(work => [...work.archived.values()]), [[name, 'Sam Lee']]);
});

test('year and text search include unindexed awards and filter the archive counts too', () => {
  const older = record('ICML', 2024, [first]);
  const latest = { ...record('ICML', 2026, []), title: 'New <Paper>', authors: ['Alex Chen'], workIndex: undefined,
    paperUrl: 'https://openreview.net/forum?id=demo' };
  const stats = summarizeAwards([older, latest], [paper('a', [first])]);
  const render = (q: string) => awardLists(stats, new URLSearchParams(q), 'source');
  const html = render('sourceYear=2026&sourceQ=icml+Alex+Paper');
  assert.match(html, /0 人/);
  assert.match(html, /New &lt;Paper&gt;/);
  assert.match(html, /openreview.net\/forum\?id=demo/);
  assert.match(html, /Alex Chen/);
  assert.match(html, /获奖公告/);
  assert.doesNotMatch(html, /Work 2024|归档作者 ·/);
  assert.match(render('sourceYear=2024'), /归档作者 · Casey Chen/);
  assert.match(render('sourceYear=2025'), /找到 0 个来源/);
  assert.match(render('source=ICML'), /New &lt;Paper&gt;[\s\S]*Work 2024/);
});

test('award page requests return only the selected list and keep year filters between pages', async t => {
  const db = openDatabase(':memory:');
  const server = createReviewServer(db, 0, { enrichWatchAuthors: false }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); db.close(); });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/configure?tab=awards&sourceYear=2026';
  const load = async (list: string, params = '') => (await fetch(url + params, { headers: { 'X-Award-List': list } })).text();
  const html = await load('source');
  assert.match(html, /^<section id="award-source"/);
  assert.match(html, /<option value="">年份<\/option><option selected>2026<\/option>/);
  assert.doesNotMatch(html, /id="award-author"|award-overview|<main/);
  assert.match(html, /sourceYear=2026&amp;sourcePage=2/);
  assert.match(await load('author'), /^<section id="award-author"/);
  const winners = await load('source', '&sourceQ=NeurIPS');
  assert.match(winners, /2026 NeurIPS/);
  assert.match(winners, /worksPage=2/);
  assert.doesNotMatch(winners, /2025 NeurIPS/);
});

test('archive and restore update the awards dashboard, including corrected author IDs and links', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const id = '2611.25636';
  const issue = '2026-12-07';
  const author = 'Niansong Zhang';
  importDigests(db, { schemaVersion: 1, id: 'award-archive', source: 'test', entries: [{
    eventId: 'arxiv:' + id, eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler',
    title: '编译器论文', reasonToRead: '署名', targets: [], summary: { digest: '编译过程', authorEvidence: {
      date: '2026-11-30', identities: [{ name: author, authorId: 'https://openalex.org/A5161493748',
        paper: 'https://openalex.org/W7237262569' }], notes: [] } },
    reports: [{ issue, section: 'new' }], references: [],
    primary: { source: 'arxiv', scope: id, externalId: id, revisionKey: 'v1',
      url: 'https://arxiv.org/abs/' + id + 'v1', published: { precision: 'instant', utc: issueWindow(issue).from },
      submitted: null, payload: { authors: [author], title: 'Compiler work', abstract: 'We present an MLIR compiler.' } },
  }] });
  const itemId = listItems(db, 'pending')[0].id;
  assert.equal(awardInsights(db).archived, 0);
  decide(db, { itemId, action: 'archive', expectedVersion: 0, requestId: 'archive-paper' });
  const stats = awardInsights(db);
  assert.equal(stats.matched, 1);
  assert.equal(stats.authors[0].id, 'https://openalex.org/A5059293268');
  const initial = settingsPage(db, new URLSearchParams('tab=awards'));
  assert.doesNotMatch(initial, /href="\/events\//);
  const html = settingsPage(db, new URLSearchParams('tab=awards&author=A5059293268'));
  assert.match(html, /Niansong Zhang/);
  assert.match(html, /href="\/events\/arxiv%3A2611\.25636"/);
  assert.match(html, /2025 ISPD 最佳论文/);
  decide(db, { itemId, action: 'restore', expectedVersion: 1, requestId: 'restore-paper' });
  assert.equal(awardInsights(db).authors.length, 0);
});
