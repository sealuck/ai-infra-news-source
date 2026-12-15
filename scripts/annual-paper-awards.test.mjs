import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fetchAwards, parseAnnouncements, reconcileAwards } from './annual-paper-awards.mjs';
import { verify } from './paper-award-matching.mjs';
import { auditAwards } from './award-coverage.mjs';

const post = (venue, title, rendered) => ({
  date: '2027-12-09T18:00:00', title: { rendered: venue + ' 2027 ' + title },
  link: 'https://blog.' + venue.toLowerCase() + '.cc/2027/12/09/results/', content: { rendered },
});
const row = id => '<h3><a href="https://openreview.net/forum?id=' + id + '">Research &amp; ' + id + '</a></h3>'
  + '<p><a href="https://openreview.net/profile?id=~Jo1">Jo Lee</a>, Ana García</p>';
const sample = '<p>one Best Paper Award and one Best Paper Runner-Up award</p>'
  + '<h2>1. Main Track</h2><p>Best Paper</p>' + row('one')
  + '<h2>2. Evaluations and Datasets Track</h2><p><b>Best Paper Runner-Up</b></p>' + row('two');
const parse = html => parseAnnouncements('NeurIPS', 2027, [post('NeurIPS', 'Best Paper Awards', html)]);

test('NeurIPS uses the announcement year and preserves ordered authors, track and runner-up distinction', async () => {
  const records = await fetchAwards('NeurIPS', 2027, async url => {
    assert.equal(url.hostname, 'blog.neurips.cc');
    assert.match(url.searchParams.get('after'), /^2027/);
    return Response.json([post('NeurIPS', 'Best Paper Awards', sample), post('NeurIPS', 'Test of Time Award',
      '<p><strong><a href="https://proceedings.neurips.cc/paper/2017/file/x.pdf">Earlier work</a></strong><br>A Lee, B Chen</p>')]);
  });
  assert.equal(records.length, 3);
  assert.equal(records[2].award, 'Test of Time Award');
  assert.equal(records[0].title, 'Research & one');
  assert.equal(records[0].announcedOn, '2027-12-09');
  assert.deepEqual(records[0].authors, ['Jo Lee', 'Ana García']);
  assert.equal(records[0].award, 'Best Paper Award');
  assert.equal(records[1].award, 'Best Paper Runner-Up (Evaluations and Datasets Track)');
  assert.equal(records[1].paperUrl, 'https://openreview.net/forum?id=two');
  assert.deepEqual(parseAnnouncements('NeurIPS', 2028, [post('NeurIPS', 'Best Paper Awards', sample)]), []);
});

test('reviewed author order only applies to the original announcement and publication', () => {
  const [published] = parse(sample);
  const announced = { ...published, authors: published.authors.toReversed() };
  const reviewed = { ...published, bylineReview: {
    announced: announced.authors, published: published.authors, announcementUrl: announced.sourceUrl,
    publicationUrl: published.paperUrl, note: 'Checked against proceedings',
  } };
  assert.deepEqual(reconcileAwards([reviewed], [announced]).accepted[0].authors, published.authors);
  for (const change of [{ sourceUrl: 'https://example.org/new' }, { authors: ['Other', 'Author'] }]) {
    assert.equal(reconcileAwards([reviewed], [{ ...announced, ...change }]).conflicts.length, 1);
  }
  assert.equal(reconcileAwards([{ ...reviewed, authors: ['Other'] }], [announced]).conflicts.length, 1);
});

test('grouped winners and runners-up require counts and keep existing track information', () => {
  const rows = parse('<p>best and runner-up paper awards including one best paper and one runner-up</p>'
    + row('one') + '<h3>Runners Up</h3>' + row('two'));
  assert.equal(rows[1].award, 'Best Paper Runner-Up');
  const old = { ...rows[0], award: 'Best Paper Award (Datasets & Benchmarks Track)' };
  assert.equal(reconcileAwards([old], rows).accepted[0].award, old.award);
  assert.equal(reconcileAwards([old], [{ ...rows[0], award: 'Best Paper Award (Different Track)' }]).conflicts.length, 1);
  assert.throws(() => parse(sample.replace('one Best Paper Award', 'three Best Paper Awards')), /数量/);
  assert.throws(() => parse(sample.replace(row('two'), '')), /数量/);
  assert.throws(() => parse(sample.replaceAll('profile?', 'unknown?')), /作者行/);
  assert.throws(() => parse(sample.replace(row('two'), row('one'))), /重复/);
});

test('unexpected origin, incomplete responses, and partial lists cannot replace verified awards', async () => {
  const r = post('NeurIPS', 'Best Paper Awards', sample);
  assert.throws(() => parseAnnouncements('NeurIPS', 2027, [{ ...r, link: 'https://example.com/2027/12/09/' }]));
  await assert.rejects(fetchAwards('NeurIPS', 2027, async () => Response.json([r], { headers: { 'x-wp-totalpages': '2' } })));
  await assert.rejects(fetchAwards('NeurIPS', 2027, async () => new Response('', { status: 503 })));
  const [old] = parse(sample);
  const changes = [{ ...old, authors: old.authors.toReversed() }, { ...old, award: 'Best Paper Runner-Up' }];
  const { accepted, conflicts } = reconcileAwards([old], changes);
  assert.equal(accepted.length, 0);
  assert.equal(conflicts.length, 2);
});

test('ICLR, ICML and AAAI distinguish winners from mentions and other tracks', () => {
  const [winner, mention] = parseAnnouncements('ICLR', 2027, [post('ICLR', 'Outstanding Papers',
    '<h3>Outstanding Papers</h3><p><a href="https://openreview.net/forum?id=one">First</a>, by A Lin, B Lee</p>'
    + '<h3>Honorable Mention</h3><p><a href="https://openreview.net/forum?id=two">Second</a>, by C Lee</p>')]);
  assert.equal(winner.award, 'Outstanding Paper Award');
  assert.deepEqual(winner.authors, ['A Lin', 'B Lee']);
  assert.equal(mention.award, 'Honorable Mention');
  const papers = parseAnnouncements('ICML', 2027, [post('ICML', 'Awards',
    '<p>ICML 2027 Outstanding Paper Award:</p><p><a href="https://icml.cc/virtual/2027/oral/12">Title</a><br/>A Person</p>'
    + '<h2>Selection</h2><p><a href="https://icml.cc/virtual/2027/oral/12">Title</a><br/>A Person</p>')]);
  assert.equal(papers.length, 1);
  assert.deepEqual(papers[0].authors, ['A Person']);
  const rows = parseAnnouncements('AAAI', 2027,
    '<h4>AAAI-27 Outstanding Paper Awards</h4><p><strong>One<br></strong>Jo Lee; Ari P</p>'
    + '<h4>AAAI-27 Best Paper Award – AI Track</h4><p><strong>Two</strong></p><p>Sam A</p>'
    + '<h4>AAAI-27 Best Demonstration Awards</h4><p><strong>Demo</strong>Other</p>');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].award, 'Best Paper Award – AI Track');
  assert.deepEqual(rows[0].authors, ['Jo Lee', 'Ari P']);
  assert.throws(() => parseAnnouncements('AAAI', 2027, '<p>Unavailable</p>'), /年度列表/);
});

test('sync CLI previews, imports once, and later fills missing identities without losing reviewed evidence', t => {
  const tmp = mkdtempSync(join(fileURLToPath(new URL('../', import.meta.url)), '.test-awards-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, 'scripts'));
  mkdirSync(join(tmp, 'config'));
  for (const script of ['annual-paper-awards.mjs', 'import-paper-awards.mjs', 'paper-award-matching.mjs', 'award-coverage.mjs']) {
    copyFileSync(new URL('./' + script, import.meta.url), join(tmp, 'scripts', script));
  }
  const target = join(tmp, 'config', 'paper-awards.json');
  const read = () => JSON.parse(readFileSync(target, 'utf8'));
  writeFileSync(target, '[]');
  const announcement = post('NeurIPS', 'Best Paper Awards', sample);
  const indexed = { id: 'https://openalex.org/W123', title: 'Research & one', publication_year: 2027,
    authorships: [{ raw_author_name: 'Jo Lee', author: { id: null } },
      { raw_author_name: 'Ana García', author: { id: 'https://openalex.org/A22' } }] };
  writeFileSync(join(tmp, 'offline.mjs'), 'globalThis.fetch = async url => { switch (url.hostname) {'
    + 'case "blog.neurips.cc": return Response.json(' + JSON.stringify([announcement]) + ');'
    + 'case "api.openalex.org": return Response.json(' + JSON.stringify(indexed) + ');'
    + 'default: throw Error("unexpected request"); } };');
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    ['--import', './offline.mjs', 'scripts/import-paper-awards.mjs', ...args],
    { cwd: tmp, encoding: 'utf8', env: { ...process.env, OPENALEX_API_KEY: 'offline' } }));
  const sync = (...args) => run('--sync', '--venue', 'NeurIPS', '--year', '2027', '--metadata-only', ...args);
  assert.equal(sync('--dry-run').added, 2);
  assert.deepEqual(read(), []);
  assert.equal(sync().added, 2);
  assert.equal(sync().changed, 0);
  const [first] = read();
  first.workIndex = indexed.id;
  const reviewed = { name: 'Jo Lee', id: 'https://openalex.org/A11', evidenceUrls: ['https://example.org/author'] };
  first.matchedAuthors = [reviewed];
  writeFileSync(target, JSON.stringify([first]));
  assert.equal(run('--recheck-partial').changed, 1);
  assert.deepEqual(read()[0].matchedAuthors, [reviewed, { name: 'Ana García', id: 'https://openalex.org/A22' }]);
  assert.equal(run('--recheck-partial').changed, 0);
  const extra = { ...first, venue: 'PLDI' };
  writeFileSync(target, JSON.stringify([...read(), extra]));
  assert.deepEqual(run('--list').map(x => x.venue), ['NeurIPS', 'PLDI']);
  const incoming = { ...extra, title: 'New research', paperUrl: 'https://example.org/paper' };
  const batch = join(tmp, 'batch.json');
  writeFileSync(batch, JSON.stringify([incoming, incoming, { ...extra, authors: extra.authors.toReversed() }]));
  const append = (...args) => run('--append-only', '--metadata-only', batch, ...args);
  assert.equal(append('--dry-run').added, 1);
  assert.equal(read().length, 2);
  assert.equal(append().conflicts.length, 1);
  assert.equal(read().length, 3);
  assert.deepEqual(read().find(r => r.venue === 'PLDI' && r.title === extra.title), extra);
  assert.equal(append().changed, 0);
  writeFileSync(batch, JSON.stringify([{ ...incoming, award: 'Distinguished Artifact Award' }]));
  assert.equal(append().added, 1);
  assert.equal(append().conflicts.length, 0);
  assert.equal(append().changed, 0);
});

test('coverage requires each award, its announced count, evidence and ordered authors for every venue', () => {
  const [first] = parse(sample);
  const other = { ...first, award: 'Distinguished Artifact Award' };
  const saved = [first, other, { ...first, venue: 'New Venue' }];
  const source = { venue: first.venue, papers: [first,other], links: [first.sourceUrl], status: 'review',
    counts: { [first.award]: 1, [other.award]: 1 } };
  const run = (patch = {}) => auditAwards(saved, { year: 2027, sources: [{...source,...patch}] });
  assert.equal(run().verified, 1);
  assert.equal(run().partial, 1);
  assert.equal(reconcileAwards([first], [other]).accepted.length, 1);
  assert.equal(run({links: []}).verified, 0);
  assert.equal(run({papers:[first]}).verified, 0);
  assert.equal(run({papers:[first,first]}).verified, 0);
  assert.equal(run({counts:{...source.counts,[first.award]:2}}).verified, 0);
  assert.equal(run({papers:[first,{...other,authors:other.authors.toReversed()}]}).verified, 0);
  assert.equal(run({papers:[first,{...other,title:'Missing'}]}).reports[0].missing.length, 1);
});

test('a reviewed alternate author name requires the exact paper and preserves announcement spelling', () => {
  const row = { title: 'Example', year: 2027, authors: ['Alex Dow'], authorAliases: { 'Alex Dow': 'P. Alex Dow' } };
  const work = { id: 'https://openalex.org/W12', publication_year: 2027, doi: 'https://doi.org/10.48550/arxiv.2701.12345',
    title: 'Example', authorships: [{ raw_author_name: 'Dow, P. Alex', author: { id: 'https://openalex.org/A12' } }] };
  assert.equal(verify(row, work), undefined);
  assert.equal(verify({ ...row, arxivId: '2701.12345' }, work).matchedAuthors[0].name, 'Alex Dow');
});
