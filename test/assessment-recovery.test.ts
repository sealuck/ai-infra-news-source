import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { createDailyManifest, publishDaily } from '../src/app/daily.js';
import { assessDailyWithLlm, llmSettings } from '../src/app/llm-assessment.js';
import type { SourceRecord } from '../src/app/publication.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

function fixture(count: number) {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  const root = mkdtempSync(join(tmpdir(), 'news-assessment-'));
  const window = issueWindow('2026-12-23');
  const records = Array.from({ length: count }, (_, i): SourceRecord => ({
    source: 'x', scope: 'researcher', externalId: String(i + 1), revisionKey: '1',
    url: 'https://x.com/researcher/status/' + (i + 1), submitted: null,
    published: { precision: 'instant', utc: window.from },
    payload: { text: 'GPU serving technical update ' + i, author: 'researcher', links: [] },
  }));
  const manifest = createDailyManifest(window, { records, coverage: [] });
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://localhost:1234',
    AI_NEWS_LLM_MAX_CANDIDATES: '2' });
  const run = (request: typeof fetch) => assessDailyWithLlm(db, manifest, options, request, root);
  const close = () => { db.close(); rmSync(root, { recursive: true, force: true }); };
  return { db, manifest, options, run, root, close };
}

function input(init?: RequestInit) {
  return JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as {
    candidates: { alias: string }[]; repair?: { primary: string; reason: string }
  };
}
function entry({ alias }: { alias: string }) {
  return { primary: alias, eventKind: 'technical_update', topicId: 'compiler',
    title: '编译器优化推理 ' + alias.slice(0, 6), reasonToRead: '实现细节', summary: { digest: '新增推理优化。' } };
}
const reply = (...entries: unknown[]) => Response.json({ choices: [{ message: { content: JSON.stringify({ entries }) } }] });

test('only the entry with an unprovided research link is rewritten; failed references are isolated', async t => {
  const { db, manifest, run, root, close } = fixture(4);
  t.after(close);
  let batches = 0;
  const repaired: string[] = [];
  const broken: string[] = [];
  const badRef = (alias: string) => ({ ...entry({ alias }), references: ['not-in-manifest'] });
  const { assessment } = await run(async (_, init) => {
    const { candidates, repair } = input(init);
    if (repair) {
      repaired.push(repair.primary);
      assert.deepEqual(candidates.map(row => row.alias), [repair.primary]);
      return reply(repair.primary === broken[0] ? entry(candidates[0]) : badRef(repair.primary));
    }
    const [good, bad] = candidates;
    broken.push(bad.alias);
    return reply(entry(good), ++batches === 1 ? { ...entry(bad),
      summary: { digest: '无效引用。', researchLinks: [{ label: '来源', url: 'https://wrong.example/post' }] } }
      : badRef(bad.alias));
  });
  assert.deepEqual(repaired, [broken[0], broken[1], broken[1]]);
  assert.equal(assessment.entries.length, 3);
  assert(!JSON.stringify(assessment).includes('wrong.example'));
  assert(!assessment.entries.some(row => row.primary === broken[1]));
  const log = readFileSync(join(root, readdirSync(root)[0], 'errors.jsonl'), 'utf8');
  assert.match(log, /wrong.example/);
  assert.match(log, /not-in-manifest/);
  assert.match(log, /已隔离/);
  assert.match(log, /编译器优化推理/);
  assert.equal(publishDaily(db, manifest, assessment).created, 3);
});

test('after an interruption only unfinished batches are requested and a model change invalidates the cache', async t => {
  const { run, close, options } = fixture(4);
  t.after(close);
  const calls: string[][] = [];
  const request: typeof fetch = async (_, init) => {
    const { candidates } = input(init);
    calls.push(candidates.map(c => c.alias));
    return calls.length === 2 ? new Response('', { status: 503 }) : reply(...candidates.map(entry));
  };
  await assert.rejects(run(request), /503/);
  const result = await run(request);
  assert.equal(result.assessment.entries.length, 4);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1], calls[2]);
  assert.deepEqual((await run(request)).assessment, result.assessment);
  assert.equal(calls.length, 3);
  options.model = 'new-model';
  await run(request);
  assert.equal(calls.length, 5);
});

test('a malformed batch splits and resumes at the unfinished half without resending earlier batches', async t => {
  const { run, close } = fixture(4);
  t.after(close);
  const sizes: number[] = [];
  const request: typeof fetch = async (_, init) => {
    const { candidates } = input(init);
    sizes.push(candidates.length);
    if (sizes.length === 2) return Response.json({ choices: [{ message: { content: '{"entries":[' } }] });
    if (sizes.length === 4) return new Response('', { status: 503 });
    return reply(...candidates.map(entry));
  };
  await assert.rejects(run(request), /503/);
  const { assessment } = await run(request);
  assert.deepEqual(sizes, [2, 2, 1, 1, 1]);
  assert.equal(assessment.entries.length, 4);
});

test('a persistently truncated response does not prevent publishing other batches', async t => {
  const { db, run, close, manifest } = fixture(4);
  t.after(close);
  let bad = '';
  let calls = 0;
  const { assessment } = await run(async (_, init) => {
    const { candidates } = input(init);
    calls++;
    bad ||= candidates[0].alias;
    return candidates.some(c => c.alias === bad)
      ? Response.json({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] })
      : reply(...candidates.map(entry));
  });
  assert.equal(calls, 5);
  assert(!assessment.entries.some(row => row.primary === bad));
  assert.equal(publishDaily(db, manifest, assessment).created, 3);
});

test('an issue with no valid entries must stay retryable and cannot be recorded as empty', async t => {
  const { run, close } = fixture(1);
  t.after(close);
  await assert.rejects(run(async (_, init) => reply({ ...entry(input(init).candidates[0]), references: ['bad'] })), /未提供的证据/);
  const result = await run(async (_, init) => reply(entry(input(init).candidates[0])));
  assert.equal(result.assessment.entries.length, 1);
});

test('an incorrect primary can only trigger a fresh draft and cannot replace a different item', async t => {
  const { run, close } = fixture(2);
  t.after(close);
  let retries = 0;
  let good = '', broken = '';
  const { assessment } = await run(async (_, init) => {
    const { repair, candidates } = input(init);
    if (!repair) {
      [good, broken] = candidates.map(c => c.alias);
      const url = (candidates[1] as { alias: string; url: string }).url;
      return reply(entry(candidates[0]), { ...entry(candidates[1]), primary: url, title: '错误草稿' });
    }
    assert.equal(repair.primary, broken);
    assert.equal(candidates.length, 1);
    retries++;
    return reply(entry({ alias: retries === 1 ? good : broken }));
  });
  assert.equal(retries, 2);
  assert.deepEqual(assessment.entries.map(row => row.primary), [good, broken]);
  assert(!JSON.stringify(assessment).includes('错误草稿'));
});
