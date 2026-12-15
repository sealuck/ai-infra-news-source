import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importDigests } from '../src/app/import-digests.js';
import { enrichNewsFigures, entryFigures } from '../src/app/news-figures.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { articleFigures, figureSources } from '../src/collectors/news-figures.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

const blog = 'https://example.org/blog/serving';
const issue = '2026-12-12';

test('rank figures inside nested blog sections without collecting related posts, previews or tracking images', () => {
  const found = articleFigures(
    '<article><article><img src="intro.jpg" alt="Hardware architecture diagram"></article>'
    + '<article><img src="hero.jpg" alt="H200 latency"><img src="http://localhost/chart.png" alt="Latency chart">'
    + '<img src="https://127.0.0.1/chart.png" alt="Latency chart"><img width="1" src="/img" alt="Latency chart">'
    + '<img data-src="/result.png?token=hidden"><div>Figure 2. H200 cache latency</div><p>Unrelated text</p>'
    + '</article></article><article><img src="extra.png" alt="H200 chart"></article>',
    blog, 'H200 前缀缓存降低延迟').sort((a, b) => b.score - a.score);
  assert.equal(found.length, 2);
  assert.equal(found[0].image, 'https://example.org/result.png');
  assert.equal(found[0].description, 'Figure 2. H200 cache latency');
});

test('a quoted attachment points at the original author and does not inherit the quoting post’s claims', () => {
  const quote = { id: '111', author: { screen_name: 'writer' }, text: 'Chart below ' + blog,
    media: { photos: [{ url: 'https://pbs.twimg.com/media/abc.jpg?name=orig' }] } };
  const record = { source: 'x', url: 'https://x.com/reader/status/222', payload: {
    quote, text: 'Interesting', media: { photos: [
      { url: 'https://pbs.twimg.com/media/b.jpg' },
      { url: 'https://pbs.twimg.com/media/c.jpg', altText: 'Performance webinar poster' },
      { url: 'https://unrelated.org/diagram.jpg', altText: 'Performance chart' },
    ] },
  } };
  const found = figureSources([record], '实测');
  assert.deepEqual(found.pages, [blog]);
  assert.deepEqual(found.figures.map(f => [f.image, f.source]), [
    ['https://pbs.twimg.com/media/abc.jpg', 'https://x.com/writer/status/111'],
  ]);
  quote.text = 'Read more';
  record.payload.text = 'Chart below';
  assert.deepEqual(figureSources([record], '实测').figures.map(f => f.image), ['https://pbs.twimg.com/media/b.jpg']);
});

test('published figures retry on failure, stay attached to their own revision and render from the local cache in both editions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'news-figures-'));
  const path = join(dir, 'news.sqlite');
  const db = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  importDigests(db, { schemaVersion: 1, id: 'figures', source: 'test', entries: [issue, '2026-12-11'].map(date => ({
    eventId: 'official-feed:' + date, revisionKey: '1', eventKind: 'technical_update', topicId: 'runtime',
    title: '推理缓存测试', reasonToRead: '吞吐对比', reports: [{ issue: date, section: 'new' }], references: [], targets: [],
    primary: { source: 'official-feed', scope: 'developer', externalId: date, revisionKey: '1', url: blog + '/' + date,
      published: { precision: 'instant', utc: issueWindow(date).from }, submitted: null, payload: { title: 'Serving' } },
    summary: { digest: '比较 H200 上的推理吞吐。', background: { authors: ['OpenAI'], affiliations: [] } },
  })) });
  const calls: string[] = [];
  const bytes = Buffer.from('mock image reader');
  const page = async (url: string) => {
    calls.push(url);
    return '<article><img src="/latency.png" alt="Latency chart"><img src="/latency.png" alt="Latency chart"></article>';
  };
  const failure = await enrichNewsFigures(db, issue, { page, image: async url => { calls.push(url); throw Error('timeout'); } });
  assert.equal(failure.failed, 1);
  assert.deepEqual(calls, [blog + '/' + issue, 'https://example.org/latency.png']);
  const read = { page, image: async () => ({ width: 500, height: 300, bytes, format: 'png' as const }) };
  assert.equal((await enrichNewsFigures(db, issue, read)).saved, 1);
  assert.equal((await enrichNewsFigures(db, issue, read)).candidates, 0);
  assert.equal(calls.length, 3);
  const rows = db.prepare('SELECT id FROM event_revision').all().map(row => String(row.id));
  const selected = entryFigures(db, rows);
  assert.equal(selected.size, 1);
  const snapshot = publicSnapshot(path, issue, issue);
  try {
    assert.deepEqual(entryFigures(snapshot, rows), selected);
    for (const database of [db, snapshot]) {
      const server = createReviewServer(database, 0, { readOnly: database === snapshot, enrichWatchAuthors: false }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
        const html = await (await fetch(base + '/inbox')).text();
        assert.match(html, /<figure class="feed-figure">/);
        assert.match(html, /<img loading="lazy"[^>]+alt="Latency chart"/);
        assert.doesNotMatch(html, /https:\/\/example.org\/latency.png/);
        assert.equal(html.split(blog + '/' + issue).length, 2);
        const src = html.match(/src="(\/assets\/figures\/[a-f0-9]{64}\.png)"/)?.[1];
        assert.ok(src);
        const result = await fetch(base + src);
        assert.equal(result.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
        assert.equal((await fetch(base + src.replace('.png', '.jpg'))).status, 404);
      } finally { server.close(); }
    }
  } finally { snapshot.close(); }
});
